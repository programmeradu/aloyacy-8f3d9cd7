// Demo JCC Smart account, so the linked Pass screen (balance from the trip
// history, pass name and end date, the ending and expired warnings) can be
// checked without a real rider's credentials.
//
// Off unless the Worker has the secret JCC_DEMO_PASSWORD (12+ characters).
// Even then it answers only an exact demo address together with that secret,
// so a rider cannot reach it by accident. The tokens it hands out are
// HMAC-signed with the same secret, and the sync only serves fixtures for a
// token whose signature checks out. Nothing here calls JCC.

import type { MotionTx } from "./jcc.functions";

export const JCC_DEMO_PASSWORD_ENV = "JCC_DEMO_PASSWORD";

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const TOKEN_PREFIX = "aloya-demo";
const TOKEN_TTL_MS = 12 * HOUR;

/**
 * Scenarios, by the exact address used to link:
 * - demo@aloya.cy          weekly pass activated 5 days ago (2 days left, the ending warning)
 * - demo+active@aloya.cy   monthly pass activated 3 days ago (27 days left, active)
 * - demo+tomorrow@aloya.cy weekly pass activated 6 days ago (ends tomorrow)
 * - demo+expired@aloya.cy  weekly pass activated 9 days ago (ended 2 days ago)
 */
export const DEMO_SCENARIOS = {
  "demo@aloya.cy": "ending",
  "demo+active@aloya.cy": "active",
  "demo+tomorrow@aloya.cy": "tomorrow",
  "demo+expired@aloya.cy": "expired",
} as const;

export type DemoScenario = (typeof DEMO_SCENARIOS)[keyof typeof DEMO_SCENARIOS];

const SCENARIO_SET = new Set<string>(Object.values(DEMO_SCENARIOS));

/** The configured demo secret, or null when the demo is off. */
export function demoSecret(env: Record<string, string | undefined> = process.env): string | null {
  const v = env[JCC_DEMO_PASSWORD_ENV];
  return typeof v === "string" && v.length >= 12 ? v : null;
}

function demoScenarioFor(email: string): DemoScenario | null {
  const key = email.trim().toLowerCase() as keyof typeof DEMO_SCENARIOS;
  return Object.prototype.hasOwnProperty.call(DEMO_SCENARIOS, key) ? DEMO_SCENARIOS[key] : null;
}

/** True for an address the demo owns, whether or not the demo is on. */
export function isDemoEmail(email: string): boolean {
  return demoScenarioFor(email) != null;
}

const enc = new TextEncoder();

function timingSafeEqual(a: string, b: string): boolean {
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sign(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(`jcc-demo:${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(payload))));
}

export type DemoTokens = { accessToken: string; refreshToken: string; expiresAt: number };

async function issueTokens(
  secret: string,
  scenario: DemoScenario,
  now: number,
): Promise<DemoTokens> {
  const exp = now + TOKEN_TTL_MS;
  const access = `${TOKEN_PREFIX}.a.${scenario}.${exp}`;
  const refresh = `${TOKEN_PREFIX}.r.${scenario}.${exp + 30 * DAY}`;
  return {
    accessToken: `${access}.${await sign(secret, access)}`,
    refreshToken: `${refresh}.${await sign(secret, refresh)}`,
    expiresAt: exp,
  };
}

/** Whether a token has the demo shape (signature not checked). */
export function looksLikeDemoToken(token: string): boolean {
  return token.startsWith(`${TOKEN_PREFIX}.`);
}

async function readToken(
  secret: string,
  token: string,
  kind: "a" | "r",
  now: number,
): Promise<DemoScenario | null> {
  const parts = token.split(".");
  if (parts.length !== 5 || parts[0] !== TOKEN_PREFIX || parts[1] !== kind) return null;
  const [, , scenario, expRaw, sig] = parts;
  if (!SCENARIO_SET.has(scenario)) return null;
  const exp = Number(expRaw);
  if (!Number.isFinite(exp) || exp <= now) return null;
  const expected = await sign(secret, parts.slice(0, 4).join("."));
  return timingSafeEqual(sig, expected) ? (scenario as DemoScenario) : null;
}

export type DemoLoginResult =
  | {
      ok: true;
      tokens: DemoTokens;
      profile: { firstName: string; lastName: string; email: string };
    }
  | { ok: false; error: string };

/**
 * The demo answer for a login, or null when the login is not for the demo
 * (the caller then goes to JCC as usual). A demo address with the demo off,
 * or with the wrong password, never reaches JCC.
 */
export async function demoLogin(
  email: string,
  password: string,
  now = Date.now(),
  env?: Record<string, string | undefined>,
): Promise<DemoLoginResult | null> {
  const scenario = demoScenarioFor(email);
  if (!scenario) return null;
  const secret = demoSecret(env);
  if (!secret || !timingSafeEqual(password, secret)) {
    return { ok: false, error: "Wrong email or password." };
  }
  return {
    ok: true,
    tokens: await issueTokens(secret, scenario, now),
    profile: { firstName: "Demo", lastName: "Rider", email: email.trim().toLowerCase() },
  };
}

/** Refresh for a demo token pair, or null when the token is not a demo token. */
export async function demoRefresh(
  accessToken: string,
  refreshToken: string,
  now = Date.now(),
  env?: Record<string, string | undefined>,
): Promise<{ ok: true; tokens: DemoTokens } | { ok: false; error: string } | null> {
  if (!looksLikeDemoToken(accessToken) && !looksLikeDemoToken(refreshToken)) return null;
  const secret = demoSecret(env);
  const scenario = secret ? await readToken(secret, refreshToken, "r", now) : null;
  if (!secret || !scenario) return { ok: false, error: "Session expired." };
  return { ok: true, tokens: await issueTokens(secret, scenario, now) };
}

export type DemoSyncResult =
  | {
      ok: true;
      balanceEur: number | null;
      passName: string;
      transactions: MotionTx[];
      syncedAt: number;
    }
  | { ok: false; code: "expired" };

/** Fixture sync for a demo token, or null when the token is not a demo token. */
export async function demoSync(
  accessToken: string,
  now = Date.now(),
  env?: Record<string, string | undefined>,
): Promise<DemoSyncResult | null> {
  if (!looksLikeDemoToken(accessToken)) return null;
  const secret = demoSecret(env);
  const scenario = secret ? await readToken(secret, accessToken, "a", now) : null;
  if (!scenario) return { ok: false, code: "expired" };
  const transactions = demoTransactions(scenario, now);
  const latestNamed = transactions.find((t) => t.passName.trim());
  return {
    ok: true,
    balanceEur: transactions[0]?.balanceEur ?? null,
    passName: latestNamed?.passName ?? "",
    transactions,
    syncedAt: now,
  };
}

const STOPS = [
  "Solomou Square",
  "Makarios Avenue",
  "University of Cyprus",
  "Strovolos Municipality",
  "Eleftheria Square",
  "Engomi Centre",
];
const ROUTES = ["150", "140", "22", "16"];

/**
 * Newest-first transactions for a scenario: a stored-value top-up, a few
 * single fares, the pass activation, then rides on the pass, each carrying
 * the running Balance the way JCC does. Times are offset from `now`, so the
 * pass dates always land relative to today.
 */
export function demoTransactions(scenario: DemoScenario, now: number): MotionTx[] {
  const activatedDaysAgo = { ending: 5, active: 3, tomorrow: 6, expired: 9 }[scenario];
  const passName = scenario === "active" ? "Monthly 18+" : "Weekly 18+";
  const passPrice = scenario === "active" ? 107 : 33.4;

  type Row = { ago: number; type: string; typeName: string; price: number; pass?: boolean };
  const rows: Row[] = [
    { ago: 10 * DAY + 2 * HOUR, type: "Topup", typeName: "Top-up", price: -(passPrice + 16.6) },
    { ago: 9.5 * DAY, type: "EntryValidation", typeName: "Single fare", price: 2 },
    {
      ago: activatedDaysAgo * DAY,
      type: "ValidationWithActivation",
      typeName: "Validation with activation",
      price: passPrice,
      pass: true,
    },
    {
      ago: activatedDaysAgo * DAY - 9 * HOUR,
      type: "EntryValidation",
      typeName: "Validation",
      price: 0,
      pass: true,
    },
    {
      ago: 2 * DAY + 3 * HOUR,
      type: "EntryValidation",
      typeName: "Validation",
      price: 0,
      pass: true,
    },
    {
      ago: 1 * DAY + 4 * HOUR,
      type: "EntryValidation",
      typeName: "Validation",
      price: 0,
      pass: true,
    },
    { ago: 5 * HOUR, type: "EntryValidation", typeName: "Validation", price: 0, pass: true },
  ];
  // Rides after the pass ended are single fares off the balance.
  const passEndsAgo = (activatedDaysAgo - (scenario === "active" ? 30 : 7)) * DAY;

  rows.sort((a, b) => b.ago - a.ago); // oldest first, to run the balance
  let balance = 4.6;
  const out: MotionTx[] = rows.map((row, i) => {
    const onPass = !!row.pass && row.ago > passEndsAgo;
    const price = row.pass && !onPass && row.type !== "ValidationWithActivation" ? 2 : row.price;
    balance = Math.round((balance - price) * 100) / 100;
    const at = new Date(now - row.ago).toISOString();
    return {
      id: `${at}|${row.type}|demo-${i}`,
      at,
      type: onPass || row.type === "Topup" ? row.type : "EntryValidation",
      typeName: onPass || row.type === "Topup" ? row.typeName : "Single fare",
      priceEur: Math.abs(price),
      balanceEur: balance,
      stopName: row.type === "Topup" ? "JCC Smart online" : STOPS[i % STOPS.length],
      route: row.type === "Topup" ? "" : ROUTES[i % ROUTES.length],
      passName: onPass ? passName : "",
    };
  });
  return out.sort((a, b) => +new Date(b.at) - +new Date(a.at));
}
