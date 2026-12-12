// "Get me to Larnaca by 16:00 tomorrow."
//
// An *arrival promise* is a commitment the rider makes and Aloya keeps
// watching: a target arrival time, an origin and a destination. Until the
// rider leaves, a server-side watcher re-plans the trip, recomputes how much
// earlier they should set off given weather, recent route delays, rush hour
// and active disruptions, and nudges them at fixed escalation points.
//
// Everything in this file is pure so the exact same rules — the ladder, the
// buffer maths, the nudge escalation, the copy — run on the web, in the
// native app and inside the cron worker, and can be unit-tested without a
// database, a clock, or a network.

// ---------------------------------------------------------------------------
// Ladder
// ---------------------------------------------------------------------------

/** How close to the target the rider is willing to cut it. */
export type MarginPref = "relaxed" | "normal" | "tight";

/** Seconds of slack the rider wants between arriving and the target time. */
export const MARGIN_SEC: Record<MarginPref, number> = {
  relaxed: 20 * 60,
  normal: 10 * 60,
  tight: 2 * 60,
};

export type LadderVerdict = "comfortable" | "tight" | "late";

/** Minimal structural shape of an itinerary — matches the planner DTO. */
export type ItineraryLike = {
  id: string;
  departureUnix: number;
  arrivalUnix: number;
  totalDurationSec: number;
  transfers: number;
  legs: ReadonlyArray<{
    kind: string;
    routeShort?: string;
    durationSec?: number;
    /** Ride legs: when the bus leaves the stop. */
    board?: { departureUnix?: number };
  }>;
  source?: string;
};

export type LadderRung = {
  itineraryId: string;
  /** When the rider must physically set off (includes the access walk). */
  leaveByUnix: number;
  /** When the first bus leaves its stop, when known. */
  boardUnix?: number;
  arrivalUnix: number;
  /** Seconds between arriving and the target. Negative means late. */
  slackSec: number;
  verdict: LadderVerdict;
  transfers: number;
  /** Route chain, e.g. ["30", "410"] — walk-only trips give []. */
  routes: string[];
  /** True for the rung we recommend. */
  recommended: boolean;
};

/** A wait at the first stop longer than this means the plan is anchored on "now", not on the bus. */
const LEAVE_REBASE_WAIT_SEC = 8 * 60;

/**
 * When the rider sets off. The planner's `departureUnix` is already the start
 * of the first leg (the walk to the stop), so it is the leave time as is: the
 * same "Leaves 12:45" the route card shows. Subtracting the walk again here
 * once told riders to leave seven minutes before the card did.
 *
 * Only when the plan starts with a long wait at the stop (a live option
 * anchored on "now") is the leave time moved to the bus minus the walk, the
 * same rule the timetable planner uses to re-base its options.
 */
export function leaveByUnixFor(it: ItineraryLike): number {
  const boardUnix = firstBoardUnixFor(it);
  if (boardUnix == null) return it.departureUnix;
  let walkSec = 0;
  for (const leg of it.legs) {
    if (leg.kind === "ride") break;
    if (leg.kind === "walk" && typeof leg.durationSec === "number") walkSec += leg.durationSec;
  }
  const leave = boardUnix - walkSec;
  return leave - it.departureUnix > LEAVE_REBASE_WAIT_SEC ? leave : it.departureUnix;
}

/** When the first bus of the trip leaves its stop, or null for a walk-only trip. */
export function firstBoardUnixFor(it: ItineraryLike): number | null {
  const ride = it.legs.find((l) => l.kind === "ride");
  const t = ride?.board?.departureUnix;
  return typeof t === "number" && Number.isFinite(t) ? t : null;
}

export function routeChain(it: ItineraryLike): string[] {
  const out: string[] = [];
  for (const leg of it.legs) {
    if (leg.kind === "ride" && leg.routeShort) out.push(leg.routeShort);
  }
  return out;
}

function verdictFor(slackSec: number, marginSec: number): LadderVerdict {
  if (slackSec < 0) return "late";
  return slackSec >= marginSec ? "comfortable" : "tight";
}

/**
 * Turn planner output into the rider-facing ladder:
 * "leave 14:35 → arrive 15:48, 12 min to spare".
 *
 * Rungs are ordered by departure so the list reads like a timetable. The
 * recommendation is the *latest* option that still clears the rider's margin —
 * nobody wants to leave two hours early when one hour does the job. When
 * nothing clears the margin we recommend the least-late option so the screen
 * still answers "what is my best shot?" instead of going blank.
 */
export function buildDepartureLadder(
  itineraries: readonly ItineraryLike[],
  targetArrivalUnix: number,
  margin: MarginPref = "normal",
  maxRungs = 4,
): LadderRung[] {
  const marginSec = MARGIN_SEC[margin];
  const seen = new Set<number>();
  const all: LadderRung[] = [];

  for (const it of itineraries) {
    const leaveByUnix = leaveByUnixFor(it);
    // Collapse near-identical departures (same minute) — they read as noise.
    const bucket = Math.round(leaveByUnix / 60);
    if (seen.has(bucket)) continue;
    seen.add(bucket);
    const slackSec = targetArrivalUnix - it.arrivalUnix;
    const boardUnix = firstBoardUnixFor(it);
    all.push({
      itineraryId: it.id,
      leaveByUnix,
      ...(boardUnix != null ? { boardUnix } : {}),
      arrivalUnix: it.arrivalUnix,
      slackSec,
      verdict: verdictFor(slackSec, marginSec),
      transfers: it.transfers,
      routes: routeChain(it),
      recommended: false,
    });
  }

  all.sort((a, b) => a.leaveByUnix - b.leaveByUnix);
  if (all.length === 0) return [];

  // Drop dominated options. "Leave 02:17 → arrive 10:46" next to
  // "Leave 03:39 → arrive 09:48" reads as nonsense: the earlier departure
  // costs the rider 82 extra minutes at home *and* lands later (it sits out a
  // long transfer). Keep an option only when nothing that leaves later or at
  // the same minute also arrives no later.
  const kept: LadderRung[] = [];
  let bestArrival = Number.POSITIVE_INFINITY;
  for (let i = all.length - 1; i >= 0; i--) {
    const r = all[i];
    if (r.arrivalUnix >= bestArrival) continue;
    bestArrival = r.arrivalUnix;
    kept.unshift(r);
  }
  all.length = 0;
  all.push(...kept);

  const onTime = all.filter((r) => r.slackSec >= marginSec);

  const pick = onTime.length
    ? onTime[onTime.length - 1]
    : // least late / closest to the target
      all.reduce((best, r) => (Math.abs(r.slackSec) < Math.abs(best.slackSec) ? r : best), all[0]);

  // Keep the recommendation plus the rungs closest to it in time.
  const trimmed =
    all.length <= maxRungs
      ? all
      : all
          .slice()
          .sort(
            (a, b) =>
              Math.abs(a.leaveByUnix - pick.leaveByUnix) -
              Math.abs(b.leaveByUnix - pick.leaveByUnix),
          )
          .slice(0, maxRungs)
          .sort((a, b) => a.leaveByUnix - b.leaveByUnix);

  return trimmed.map((r) => ({ ...r, recommended: r.itineraryId === pick.itineraryId }));
}

export function recommendedRung(ladder: readonly LadderRung[]): LadderRung | null {
  return ladder.find((r) => r.recommended) ?? ladder[0] ?? null;
}

/** True when no option in the ladder actually lands before the target. */
export function isUnmakeable(ladder: readonly LadderRung[]): boolean {
  return ladder.length > 0 && ladder.every((r) => r.slackSec < 0);
}
