// Local persistence for the user's Motion bus card.
// Phase 1: manual balance entry. Phase 2: optional JCC link that auto-syncs
// balance + transactions through our server proxy. Nothing leaves the device
// except the credentials you explicitly type into the Link sheet.

const KEY = "aloya.motionpass.v1";

export type MotionTxSnapshot = {
  id: string;
  at: string; // ISO datetime from JCC
  type: string; // Topup | EntryValidation | ValidationWithActivation | ...
  typeName: string;
  priceEur: number;
  balanceEur: number;
  stopName: string;
  route: string;
  passName: string;
};

export type JccLink = {
  email: string;
  displayName: string;
  accessToken: string;
  refreshToken: string;
  // Unix ms when the access token expires (decoded from JWT exp claim).
  expiresAt: number;
  linkedAt: number;
};

export type MotionPassOption = {
  code: string;
  name: string;
  priceEur: number;
  validityDays: number | null;
  companyCode: string;
};

export type MotionPass = {
  number: string;
  holder?: string;
  // Tier label printed on the card face (e.g. "18+ Standard", "65+", "Student").
  tier?: string;
  // Valid-until date as printed on the card (DD/MM/YYYY).
  validUntil?: string;
  balanceEur: number;
  balanceUpdatedAt: number;
  // Card type confirmed by the public verify endpoint (e.g. "Motion").
  cardType?: string | null;
  topups: { id: string; amountEur: number; at: number }[];
  jcc?: JccLink;
  transactions: MotionTxSnapshot[];
  lastSyncAt: number;
  passName?: string;
  // The latest period pass (weekly, monthly...) seen activating in the JCC
  // history. Kept here so the end date survives after the activation drops
  // out of JCC's 30-day window. Unix ms.
  passPeriodName?: string;
  passStartedAt?: number;
  passEndsAt?: number;
  // Eligible passes for this card (from the public top-up portal).
  // Optional — only set after a public sync has run.
  passes?: MotionPassOption[];
  passesUpdatedAt?: number;
  // The card's own balance (public check or typed by the rider) as it stood
  // when JCC was linked. JCC then owns balanceEur; unlinking restores this.
  ownBalanceEur?: number;
  ownBalanceUpdatedAt?: number;
};

const empty = (): MotionPass => ({
  number: "",
  holder: "",
  balanceEur: 0,
  balanceUpdatedAt: 0,
  topups: [],
  transactions: [],
  lastSyncAt: 0,
});

export function readPass(): MotionPass {
  if (typeof window === "undefined") return empty();
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return empty();
    const parsed = JSON.parse(raw) as Partial<MotionPass>;
    return {
      ...empty(),
      ...parsed,
      topups: parsed.topups ?? [],
      transactions: parsed.transactions ?? [],
    };
  } catch {
    return empty();
  }
}

export function writePass(pass: MotionPass) {
  if (typeof window === "undefined") return;
  localStorage.setItem(KEY, JSON.stringify(pass));
  window.dispatchEvent(new Event("aloya:motionpass"));
}

/**
 * Attach a JCC account. The card's own balance is kept aside so an unlink
 * can put it back; relinking without an unlink keeps the first snapshot.
 */
export function attachJccLink(pass: MotionPass, link: JccLink): MotionPass {
  const own = pass.jcc
    ? { ownBalanceEur: pass.ownBalanceEur, ownBalanceUpdatedAt: pass.ownBalanceUpdatedAt }
    : { ownBalanceEur: pass.balanceEur, ownBalanceUpdatedAt: pass.balanceUpdatedAt };
  return { ...pass, ...own, jcc: link };
}

export function clearJccLink(pass: MotionPass): MotionPass {
  // Strip account-linked state but keep the card number and offline topups.
  const next: MotionPass = { ...pass, transactions: [], lastSyncAt: 0 };
  if (pass.jcc) {
    // While linked the balance and its stamp came from JCC. Put back the
    // card's own balance from before the link; with none on record, show
    // no balance and no stamp ("Tap to check") rather than a stale JCC one.
    next.balanceEur = pass.ownBalanceEur ?? 0;
    next.balanceUpdatedAt = pass.ownBalanceUpdatedAt ?? 0;
  }
  delete next.ownBalanceEur;
  delete next.ownBalanceUpdatedAt;
  delete next.jcc;
  delete next.passName;
  delete next.passPeriodName;
  delete next.passStartedAt;
  delete next.passEndsAt;
  return next;
}

/**
 * Reshape a card date into DD/MM/YYYY without judging it. Accepts
 * "24092036", "30/09/27", "30-09-2027", "30.09.2027", "3/9/2027".
 * Returns null when the input has no recognisable day, month and year.
 */
export function reshapeCardDate(raw: string | null | undefined): string | null {
  const s = (raw ?? "").trim();
  if (!s) return null;
  const digits = s.replace(/\D/g, "");
  let d: string, m: string, y: string;
  const parts = s.match(/^\s*(\d{1,2})\s*[/.\-\s]\s*(\d{1,2})\s*[/.\-\s]\s*(\d{2}|\d{4})\s*$/);
  if (parts) {
    [, d, m, y] = parts;
  } else if (/^\d+$/.test(s.replace(/\s/g, "")) && (digits.length === 8 || digits.length === 6)) {
    d = digits.slice(0, 2);
    m = digits.slice(2, 4);
    y = digits.slice(4);
  } else {
    return null;
  }
  if (y.length === 2) y = `20${y}`;
  return `${d.padStart(2, "0")}/${m.padStart(2, "0")}/${y}`;
}

/** Card validity dates before this year are OCR or typing misreads. */
export const VALID_UNTIL_MIN_YEAR = 2015;

/**
 * The printed "valid until" date as DD/MM/YYYY, or "" when it is not a real
 * calendar date or is before 2015 (a misread the rider should re-enter).
 */
export function normalizeValidUntil(raw: string | null | undefined): string {
  const shaped = reshapeCardDate(raw);
  if (!shaped) return "";
  const [dd, mm, yyyy] = shaped.split("/");
  const d = Number(dd);
  const m = Number(mm);
  const y = Number(yyyy);
  if (y < VALID_UNTIL_MIN_YEAR || y > 2100) return "";
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return "";
  return shaped;
}

export function formatCardNumber(num: string): string {
  const clean = num.replace(/\D/g, "");
  // Motion plastic shows 10 digits in 2+4+4 groups; longer UIDs from
  // 16-digit chip serials get grouped in fours.
  if (clean.length <= 10) {
    if (clean.length <= 2) return clean;
    if (clean.length <= 6) return `${clean.slice(0, 2)} ${clean.slice(2)}`;
    return `${clean.slice(0, 2)} ${clean.slice(2, 6)} ${clean.slice(6, 10)}`;
  }
  return clean.match(/.{1,4}/g)?.join(" ") ?? clean;
}

export function maskedNumber(num: string): string {
  const clean = num.replace(/\D/g, "");
  if (clean.length < 4) return "•••• •••• ••";
  const last4 = clean.slice(-4);
  return `•••• •••• ${last4.slice(0, 2)} ${last4.slice(2)}`;
}
