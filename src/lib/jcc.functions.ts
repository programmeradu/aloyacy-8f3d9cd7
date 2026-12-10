// Server-side proxy for the JCC Smart APIs that power Cyprus Motion cards.
// All calls must go through here because apihub.jcc.com.cy locks CORS to
// jccsmart.com. We never log credentials and never persist them server-side —
// the client holds (access, refresh) tokens in localStorage and re-asks the
// password only when the refresh token has expired.

import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { demoLogin, demoRefresh, demoSync } from "./jcc-demo.server";

const API = "https://apihub.jcc.com.cy";
const BROWSER_HEADERS = {
  accept: "application/json, text/plain, */*",
  "accept-language": "en",
  origin: "https://www.jccsmart.com",
  referer: "https://www.jccsmart.com/",
  "user-agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
} as const;

// JCC sends the password as an array of char codes (trivial obfuscation
// over HTTPS — we mirror it so we look like a normal browser session).
function passwordToCodes(pw: string): number[] {
  return Array.from(pw, (c) => c.charCodeAt(0));
}

// Best-effort decode of the JWT `exp` claim. Returns unix ms.
function expFromJwt(token: string): number {
  try {
    const [, body] = token.split(".");
    const json = JSON.parse(
      Buffer.from(body.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"),
    );
    return typeof json.exp === "number" ? json.exp * 1000 : Date.now() + 30 * 60 * 1000;
  } catch {
    return Date.now() + 30 * 60 * 1000;
  }
}

type Tokens = { accessToken: string; refreshToken: string; expiresAt: number };

// ============================================================
// Login
// ============================================================
export const jccLogin = createServerFn({ method: "POST" })
  .inputValidator(
    z.object({
      email: z.string().email().max(254),
      password: z.string().min(1).max(200),
    }).parse,
  )
  .handler(async ({ data }) => {
    // Demo account (off unless JCC_DEMO_PASSWORD is set): never reaches JCC.
    const demo = await demoLogin(data.email, data.password);
    if (demo)
      return demo.ok
        ? { ok: true as const, tokens: demo.tokens, profile: demo.profile }
        : { ok: false as const, error: demo.error };
    const res = await fetch(`${API}/smartauthms/api/v1/Account/Login`, {
      method: "POST",
      headers: { ...BROWSER_HEADERS, "content-type": "application/json" },
      body: JSON.stringify({
        email: data.email,
        password: passwordToCodes(data.password),
      }),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      // 101 = invalid credentials per JCC's error map.
      // JCC returns 400 for malformed payload, 403 for wrong credentials,
      // and 401 occasionally for locked sessions.
      const isAuth =
        res.status === 401 ||
        res.status === 403 ||
        /errorCode"?:\s*101/.test(text) ||
        /wrong email or password/i.test(text);
      // Try to extract JCC's own message so the user sees the real reason.
      let jccMsg = "";
      try {
        const j = JSON.parse(text) as { message?: string };
        if (j?.message) jccMsg = String(j.message).split("\n")[0];
      } catch {
        /* not json */
      }
      return {
        ok: false as const,
        error: isAuth
          ? "Wrong email or password."
          : jccMsg
            ? `JCC: ${jccMsg}`
            : `JCC login failed (${res.status}).`,
      };
    }

    const body = (await res.json()) as {
      accessToken?: string;
      refreshToken?: string;
      firstName?: string;
      lastName?: string;
      email?: string;
    };
    if (!body.accessToken || !body.refreshToken) {
      return { ok: false as const, error: "Login succeeded but no token returned." };
    }
    return {
      ok: true as const,
      tokens: {
        accessToken: body.accessToken,
        refreshToken: body.refreshToken,
        expiresAt: expFromJwt(body.accessToken),
      } satisfies Tokens,
      profile: {
        firstName: body.firstName ?? "",
        lastName: body.lastName ?? "",
        email: body.email ?? data.email,
      },
    };
  });

// ============================================================
// Refresh access token
// ============================================================
export const jccRefresh = createServerFn({ method: "POST" })
  .inputValidator(
    z.object({
      accessToken: z.string().min(10).max(4000),
      refreshToken: z.string().min(10).max(500),
    }).parse,
  )
  .handler(async ({ data }) => {
    const demo = await demoRefresh(data.accessToken, data.refreshToken);
    if (demo)
      return demo.ok
        ? { ok: true as const, tokens: demo.tokens }
        : { ok: false as const, error: demo.error };
    const res = await fetch(`${API}/smartauthms/api/v1/Token/Refresh`, {
      method: "POST",
      headers: { ...BROWSER_HEADERS, "content-type": "application/json" },
      body: JSON.stringify(data),
    });
    if (!res.ok) return { ok: false as const, error: "Session expired." };
    const body = (await res.json()) as { accessToken?: string; refreshToken?: string };
    if (!body.accessToken || !body.refreshToken) {
      return { ok: false as const, error: "Refresh returned no token." };
    }
    return {
      ok: true as const,
      tokens: {
        accessToken: body.accessToken,
        refreshToken: body.refreshToken,
        expiresAt: expFromJwt(body.accessToken),
      } satisfies Tokens,
    };
  });

// ============================================================
// Sync — fetch last-30 transactions for a card.
// Derives the current balance from the most recent transaction's Balance field
// (JCC's Status endpoint returns 400 for pass-style cards, so this is the
// canonical source).
// ============================================================
type TxField = { name: string; type: string; value: string | number | null };
export type MotionTx = {
  id: string;
  at: string; // ISO
  type: string; // raw enum (Topup, EntryValidation, ValidationWithActivation, ...)
  typeName: string; // human label from JCC
  priceEur: number;
  balanceEur: number;
  stopName: string;
  route: string;
  passName: string;
};

function pickField(fields: TxField[], name: string): string | number | null {
  return fields.find((f) => f.name === name)?.value ?? null;
}

export const jccSync = createServerFn({ method: "POST" })
  .inputValidator(
    z.object({
      accessToken: z.string().min(10).max(4000),
      cardUid: z.string().regex(/^\d{6,20}$/, "Card UID must be 6-20 digits"),
      period: z.enum(["Today", "Yesterday", "Last7", "Last30"]).default("Last30"),
    }).parse,
  )
  .handler(async ({ data }) => {
    const demo = await demoSync(data.accessToken);
    if (demo) return demo.ok ? demo : { ok: false as const, code: "expired" as const };
    const url =
      `${API}/smartms/api/v1/BusFare/Transactions` +
      `?cardUID=${encodeURIComponent(data.cardUid)}&period=${data.period}`;

    const res = await fetch(url, {
      headers: { ...BROWSER_HEADERS, authorization: `Bearer ${data.accessToken}` },
    });

    if (res.status === 401) return { ok: false as const, code: "expired" as const };
    if (res.status === 400) {
      const body = await res.text().catch(() => "");
      const isWrong = /Wrong cardUID/i.test(body);
      let jccMsg = "";
      try {
        const j = JSON.parse(body) as { message?: string };
        if (j?.message) jccMsg = String(j.message).split("\n")[0];
      } catch {
        /* not json */
      }
      return {
        ok: false as const,
        code: "card" as const,
        error: isWrong
          ? "JCC doesn't recognize this card number. Double-check the 10 to 16 digits on the back."
          : jccMsg
            ? `JCC: ${jccMsg}`
            : `JCC rejected the request (${res.status}).`,
      };
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      let jccMsg = "";
      try {
        const j = JSON.parse(body) as { message?: string };
        if (j?.message) jccMsg = String(j.message).split("\n")[0];
      } catch {
        /* not json */
      }
      return {
        ok: false as const,
        code: "http" as const,
        error: jccMsg ? `JCC: ${jccMsg}` : `JCC sync failed (${res.status}).`,
      };
    }

    const raw = (await res.json()) as Array<{
      date: string;
      price: number;
      stopName: string;
      type: string;
      typeName: string;
      fields: TxField[];
    }>;

    const withBalance = new Set<string>();
    const txs: MotionTx[] = (Array.isArray(raw) ? raw : []).map((r) => {
      const fields = Array.isArray(r.fields) ? r.fields : [];
      const id = `${r.date}|${r.type}|${r.stopName}`;
      const balRaw = pickField(fields, "Balance");
      const bal =
        balRaw === null || balRaw === ""
          ? NaN
          : typeof balRaw === "number"
            ? balRaw
            : Number(
                String(balRaw)
                  .replace(",", ".")
                  .replace(/[^\d.-]/g, ""),
              );
      if (Number.isFinite(bal)) withBalance.add(id);
      return {
        id,
        at: r.date,
        type: r.type,
        typeName: r.typeName,
        priceEur: Number(r.price ?? 0),
        balanceEur: Number.isFinite(bal) ? bal : 0,
        stopName: r.stopName,
        route: String(pickField(fields, "Route") ?? ""),
        passName: String(pickField(fields, "Name") ?? ""),
      };
    });

    // Sort newest-first. The live balance is the Balance on the newest
    // transaction that carries one; with no transactions in the window we
    // return null so the client keeps the balance it already has.
    txs.sort((a, b) => +new Date(b.at) - +new Date(a.at));
    const latestWithBalance = txs.find((t) => withBalance.has(t.id));
    const latestNamed = txs.find((t) => t.passName.trim());

    return {
      ok: true as const,
      balanceEur: latestWithBalance ? latestWithBalance.balanceEur : null,
      passName: latestNamed?.passName.trim() ?? "",
      transactions: txs,
      syncedAt: Date.now(),
    };
  });
