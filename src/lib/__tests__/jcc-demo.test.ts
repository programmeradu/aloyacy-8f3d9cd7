import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computePassStatus } from "../pass-status";
import {
  demoLogin,
  demoRefresh,
  demoSecret,
  demoSync,
  demoTransactions,
  isDemoEmail,
} from "../jcc-demo.server";
import { callServerFn } from "./server-fn";

const SECRET = "test-demo-secret-0123456789";
const ENV = { JCC_DEMO_PASSWORD: SECRET };
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-10T10:00:00Z");

describe("demo switch", () => {
  it("is off without the secret, or with a short one", () => {
    expect(demoSecret({})).toBeNull();
    expect(demoSecret({ JCC_DEMO_PASSWORD: "short" })).toBeNull();
    expect(demoSecret(ENV)).toBe(SECRET);
  });

  it("owns only the exact demo addresses", () => {
    expect(isDemoEmail("demo@aloya.cy")).toBe(true);
    expect(isDemoEmail(" Demo@Aloya.cy ")).toBe(true);
    expect(isDemoEmail("demo+tomorrow@aloya.cy")).toBe(true);
    expect(isDemoEmail("demo@aloya.com")).toBe(false);
    expect(isDemoEmail("rider@gmail.com")).toBe(false);
  });
});

describe("demoLogin", () => {
  it("leaves normal riders to JCC", async () => {
    expect(await demoLogin("rider@gmail.com", SECRET, NOW, ENV)).toBeNull();
  });

  it("refuses the demo address when the demo is off", async () => {
    const out = await demoLogin("demo@aloya.cy", "anything-at-all", NOW, {});
    expect(out).toEqual({ ok: false, error: "Wrong email or password." });
  });

  it("refuses the demo address with the wrong password", async () => {
    const out = await demoLogin("demo@aloya.cy", "not-the-secret-123", NOW, ENV);
    expect(out).toEqual({ ok: false, error: "Wrong email or password." });
  });

  it("issues signed tokens for the right password", async () => {
    const out = await demoLogin("demo@aloya.cy", SECRET, NOW, ENV);
    expect(out?.ok).toBe(true);
    if (!out?.ok) return;
    expect(out.tokens.accessToken).toMatch(/^aloya-demo\.a\.ending\./);
    expect(out.tokens.expiresAt).toBeGreaterThan(NOW);
    expect(out.profile).toEqual({ firstName: "Demo", lastName: "Rider", email: "demo@aloya.cy" });
  });
});

describe("demoSync and demoRefresh", () => {
  async function tokensFor(email: string) {
    const out = await demoLogin(email, SECRET, NOW, ENV);
    if (!out?.ok) throw new Error("login failed");
    return out.tokens;
  }

  it("ignores real JCC tokens", async () => {
    expect(await demoSync("eyJhbGciOi.real.jwt", NOW, ENV)).toBeNull();
    expect(await demoRefresh("eyJhbGciOi.real.jwt", "refresh-1", NOW, ENV)).toBeNull();
  });

  it("rejects a forged or tampered token", async () => {
    const t = await tokensFor("demo@aloya.cy");
    const forged = t.accessToken.replace(".ending.", ".active.");
    expect(await demoSync(forged, NOW, ENV)).toEqual({ ok: false, code: "expired" });
    expect(await demoSync(t.accessToken, NOW, { JCC_DEMO_PASSWORD: "another-secret-xyz" })).toEqual(
      {
        ok: false,
        code: "expired",
      },
    );
    expect(await demoSync(t.accessToken, NOW, {})).toEqual({ ok: false, code: "expired" });
  });

  it("expires the access token and refreshes it with the refresh token", async () => {
    const t = await tokensFor("demo@aloya.cy");
    const later = NOW + 13 * 60 * 60 * 1000;
    expect(await demoSync(t.accessToken, later, ENV)).toEqual({ ok: false, code: "expired" });
    const r = await demoRefresh(t.accessToken, t.refreshToken, later, ENV);
    expect(r?.ok).toBe(true);
    if (!r?.ok) return;
    const s = await demoSync(r.tokens.accessToken, later, ENV);
    expect(s?.ok).toBe(true);
  });

  it("serves the weekly pass, balance and history for demo@aloya.cy", async () => {
    const t = await tokensFor("demo@aloya.cy");
    const s = await demoSync(t.accessToken, NOW, ENV);
    expect(s?.ok).toBe(true);
    if (!s?.ok) return;
    expect(s.passName).toBe("Weekly 18+");
    expect(s.balanceEur).toBe(19.2);
    expect(s.transactions.length).toBeGreaterThanOrEqual(6);
    const activation = s.transactions.find((x) => x.type === "ValidationWithActivation");
    expect(activation && NOW - Date.parse(activation.at)).toBe(5 * DAY);
    const status = computePassStatus(s.transactions, NOW);
    expect(status).toMatchObject({
      name: "Weekly 18+",
      daysLeft: 2,
      state: "ending",
      estimated: false,
    });
  });
});

describe("demoTransactions scenarios", () => {
  it("active: monthly pass, many days left", () => {
    const s = computePassStatus(demoTransactions("active", NOW), NOW);
    expect(s).toMatchObject({ name: "Monthly 18+", daysLeft: 27, state: "active" });
  });

  it("tomorrow: weekly pass ending tomorrow", () => {
    const s = computePassStatus(demoTransactions("tomorrow", NOW), NOW);
    expect(s).toMatchObject({ daysLeft: 1, state: "ending" });
  });

  it("expired: pass ended, later rides charged as single fares", () => {
    const txs = demoTransactions("expired", NOW);
    const s = computePassStatus(txs, NOW);
    expect(s).toMatchObject({ state: "expired", daysLeft: 0 });
    expect(txs[0].passName).toBe("");
    expect(txs[0].priceEur).toBe(2);
    expect(txs[0].balanceEur).toBe(15.2);
  });

  it("never runs the balance negative", () => {
    for (const sc of ["ending", "active", "tomorrow", "expired"] as const) {
      expect(demoTransactions(sc, NOW).every((x) => x.balanceEur >= 0)).toBe(true);
    }
    expect(demoTransactions("active", NOW)[0].balanceEur).toBe(19.2);
  });

  it("is newest first with a running balance", () => {
    const txs = demoTransactions("ending", NOW);
    for (let i = 1; i < txs.length; i++) {
      expect(Date.parse(txs[i - 1].at)).toBeGreaterThan(Date.parse(txs[i].at));
    }
    expect(txs.every((x) => NOW - Date.parse(x.at) <= 10.5 * DAY)).toBe(true);
  });
});

describe("server functions route the demo", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("JCC_DEMO_PASSWORD", SECRET);
    fetchMock.mockReset();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("logs in and syncs the demo without calling JCC", async () => {
    const { jccLogin, jccSync } = await import("../jcc.functions");
    const login = await callServerFn(jccLogin, { email: "demo@aloya.cy", password: SECRET });
    expect(login.ok).toBe(true);
    if (!login.ok) return;
    const sync = await callServerFn(jccSync, {
      accessToken: login.tokens.accessToken,
      cardUid: "1234567890",
      period: "Last30",
    });
    expect(sync.ok).toBe(true);
    if (sync.ok) expect(sync.passName).toBe("Weekly 18+");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses the demo address with the demo off, still without calling JCC", async () => {
    vi.stubEnv("JCC_DEMO_PASSWORD", "");
    const { jccLogin } = await import("../jcc.functions");
    const login = await callServerFn(jccLogin, { email: "demo@aloya.cy", password: "whatever-1" });
    expect(login).toEqual({ ok: false, error: "Wrong email or password." });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
