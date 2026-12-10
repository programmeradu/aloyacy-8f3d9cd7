// When does the rider's period pass (daily, weekly, monthly...) run out?
//
// JCC's BusFare/Transactions history shows a pass being switched on as a
// transaction whose type contains "Activation" (ValidationWithActivation and
// friends), with the pass name in its Name field. Neither JCC nor the public
// top-up portal tells us the end date, so we take the duration from the pass
// name and count from the activation. Pure, no I/O, so it is unit tested.

export type PassTx = {
  at: string; // ISO datetime from JCC
  type: string;
  typeName?: string;
  passName: string;
};

export type StoredPassPeriod = {
  passPeriodName?: string;
  passStartedAt?: number;
  passEndsAt?: number;
};

export type PassState = "active" | "ending" | "expired";

export type PassStatus = {
  name: string;
  startedAt: number; // unix ms
  endsAt: number; // unix ms
  daysLeft: number; // whole days, rounded up, 0 once expired
  state: PassState;
  // True when no activation was seen and the start is the oldest use of the
  // pass in the window, so the real end may be earlier.
  estimated: boolean;
};

import { cyWallToMs } from "./cy-time";

const DAY_MS = 24 * 60 * 60 * 1000;
/** At or under this many days left the pass shows as ending. */
export const PASS_ENDING_DAYS = 2;

// Lowercase, strip Greek and Latin accents so "Εβδομαδιαία" matches "εβδομαδιαια".
function fold(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

// Stems only: \\w does not cover Greek letters.
const DAY_WORD = "(?:days?|ημερ|ημ\\.|μερ|d\\b)";
const WEEK_WORD = "(?:weeks?|wk|εβδομ)";
const MONTH_WORD = "(?:months?|μην)";
const YEAR_WORD = "(?:years?|ετ|χρον)";

/**
 * The validity of a period pass in days, read from its name, or null when
 * the name does not describe a period (a plain stored-value fare, say).
 */
export function passDurationDays(name: string | null | undefined): number | null {
  const n = fold(name ?? "").trim();
  if (!n) return null;
  let m = n.match(new RegExp(`(\\d{1,3})\\s*-?\\s*${DAY_WORD}`));
  if (m) return Number(m[1]) || null;
  m = n.match(new RegExp(`(\\d{1,2})\\s*-?\\s*${WEEK_WORD}`));
  if (m) return Number(m[1]) * 7 || null;
  m = n.match(new RegExp(`(\\d{1,2})\\s*-?\\s*${MONTH_WORD}`));
  if (m) return Number(m[1]) * 30 || null;
  m = n.match(new RegExp(`(\\d{1,2})\\s*-?\\s*${YEAR_WORD}`));
  if (m) return Number(m[1]) * 365 || null;
  // JS \b only knows ASCII letters, so Greek stems are matched as plain
  // substrings.
  if (/\b(annual|yearly|year)\b|ετησι|ετους/.test(n)) return 365;
  if (/\b(monthly|month)\b|μηνιαι|μηνα|μηνος/.test(n)) return 30;
  if (/\b(weekly|week)\b|εβδομαδ/.test(n)) return 7;
  if (/\b(daily|day)\b|ημερησι|ημερα/.test(n)) return 1;
  return null;
}

/**
 * A JCC transaction time as unix ms, or NaN. Handles ISO with or without an
 * offset (no offset means the Cyprus clock), "2026-12-07 8:15 AM" with an
 * optional "(UTC+02:00)", and "07/12/2026 08:15".
 */
export function parseTxTime(raw: string): number {
  const s = (raw ?? "").trim();
  if (!s) return NaN;
  const h12 = (h: number, ap?: string) =>
    !ap ? h : ap.toUpperCase() === "PM" ? (h % 12) + 12 : h % 12;
  const offset = s.match(/UTC\s*([+-])(\d{1,2}):?(\d{2})/i);
  let m = s.match(
    /(\d{4})-(\d{2})-(\d{2})[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(AM|PM)?/i,
  );
  if (m) {
    if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s) && !/\s(AM|PM)/i.test(s)) return Date.parse(s);
    const [y, mo, d, hh, mi, ss] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? "0"].map(Number);
    const hour = h12(hh, m[7]);
    if (offset) {
      const sign = offset[1] === "-" ? -1 : 1;
      const off = sign * (Number(offset[2]) * 60 + Number(offset[3])) * 60_000;
      return Date.UTC(y, mo - 1, d, hour, mi, ss) - off;
    }
    return cyWallToMs(y, mo, d, hour, mi) + ss * 1000;
  }
  m = s.match(
    /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[\s,T]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?/i,
  );
  if (m) {
    const hour = h12(Number(m[4] ?? 0), m[7]);
    return cyWallToMs(Number(m[3]), Number(m[2]), Number(m[1]), hour, Number(m[5] ?? 0));
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const [y, mo, d] = s.split("-").map(Number);
    return cyWallToMs(y, mo, d);
  }
  return Date.parse(s);
}

function isActivation(tx: PassTx): boolean {
  return /activation/i.test(tx.type) || /activation|ενεργοποι/i.test(fold(tx.typeName ?? ""));
}

function toStatus(
  name: string,
  startedAt: number,
  endsAt: number,
  now: number,
  estimated: boolean,
): PassStatus {
  const left = endsAt - now;
  const daysLeft = left <= 0 ? 0 : Math.ceil(left / DAY_MS);
  const state: PassState =
    left <= 0 ? "expired" : daysLeft <= PASS_ENDING_DAYS ? "ending" : "active";
  return { name, startedAt, endsAt, daysLeft, state, estimated };
}

/**
 * The current period pass, from the JCC history and the last activation we
 * stored. Returns null when nothing in either says a period pass exists.
 *
 * Order of trust:
 * 1. The newest activation in `transactions` whose name has a duration.
 * 2. The stored activation (it outlives JCC's 30-day window).
 * 3. With neither, the oldest use of the newest period pass in the window,
 *    marked `estimated`.
 */
export function computePassStatus(
  transactions: readonly PassTx[],
  now: number,
  stored?: StoredPassPeriod | null,
): PassStatus | null {
  const dated = transactions
    .map((tx) => ({ tx, at: parseTxTime(tx.at) }))
    .filter((x) => Number.isFinite(x.at))
    .sort((a, b) => b.at - a.at);

  const activation = dated.find(
    (x) => isActivation(x.tx) && passDurationDays(x.tx.passName) != null,
  );
  const storedOk =
    stored &&
    stored.passStartedAt &&
    stored.passEndsAt &&
    stored.passEndsAt > stored.passStartedAt &&
    stored.passPeriodName;

  if (activation && (!storedOk || activation.at >= (stored!.passStartedAt as number))) {
    const days = passDurationDays(activation.tx.passName) as number;
    return toStatus(
      activation.tx.passName.trim(),
      activation.at,
      activation.at + days * DAY_MS,
      now,
      false,
    );
  }
  if (storedOk) {
    return toStatus(
      stored!.passPeriodName as string,
      stored!.passStartedAt as number,
      stored!.passEndsAt as number,
      now,
      false,
    );
  }

  // No activation seen: estimate from the run of uses of the newest pass.
  const newest = dated.find((x) => passDurationDays(x.tx.passName) != null);
  if (!newest) return null;
  const name = newest.tx.passName.trim();
  const days = passDurationDays(name) as number;
  let start = newest.at;
  for (const x of dated) {
    if (x.at > newest.at) continue;
    if (x.tx.passName.trim() !== name) break;
    if (newest.at - x.at >= days * DAY_MS) break;
    start = x.at;
  }
  return toStatus(name, start, start + days * DAY_MS, now, true);
}
