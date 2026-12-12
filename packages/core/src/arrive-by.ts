// Arrive-by planning rules, shared by the browser timetable search, the
// Worker planner and the arrival-promise watcher.
//
// The timetable engine only searches forwards from a departure time, so a
// single search from "now" returns the earliest trips: "be there by 17:00"
// came back as a bus at 12:45 that lands at 14:03, three hours early. An
// arrive-by trip is planned by searching again from just before the latest
// moment the rider could leave, then ranking what arrives on time by how late
// it lets them arrive (less waiting around at the other end).
//
// Everything here is pure so web, Worker and tests run the same rules.

export type ArriveByComparable = {
  departureUnix: number;
  arrivalUnix: number;
  transfers: number;
  totalWalkMeters: number;
};

/** How far before "deadline minus fastest trip" each extra search starts. */
export const ARRIVE_BY_PROBE_LEADS_SEC = [10 * 60, 35 * 60, 75 * 60] as const;
/** An extra search this close to one already run adds nothing new. */
export const ARRIVE_BY_PROBE_MIN_GAP_SEC = 15 * 60;
/** Departures within this many seconds read as the same moment to a rider. */
const SAME_MINUTE_SEC = 60;
/** Walking within this many metres reads as the same effort. */
const WALK_TOLERANCE_M = 75;

/** Door-to-door seconds of the quickest option, or null when there is none. */
export function fastestTravelSec(its: ReadonlyArray<ArriveByComparable>): number | null {
  let best: number | null = null;
  for (const it of its) {
    const sec = it.arrivalUnix - it.departureUnix;
    if (sec > 0 && (best === null || sec < best)) best = sec;
  }
  return best;
}

/**
 * Where to run the extra forward searches: a little before the latest moment
 * the quickest trip could leave and still arrive on time. Bases at or before
 * the first search (plus a gap) are skipped, since that search already covers
 * them. Returned latest first.
 */
export function arriveByProbeBases(args: {
  deadlineUnix: number;
  firstBaseUnix: number;
  fastestTravelSec: number | null;
  maxProbes?: number;
}): number[] {
  const { deadlineUnix, firstBaseUnix, fastestTravelSec: fastest } = args;
  if (fastest == null || fastest <= 0) return [];
  const latestLeave = deadlineUnix - fastest;
  const out: number[] = [];
  for (const lead of ARRIVE_BY_PROBE_LEADS_SEC) {
    const base = Math.floor((latestLeave - lead) / 60) * 60;
    if (base < firstBaseUnix + ARRIVE_BY_PROBE_MIN_GAP_SEC) continue;
    if (out.some((b) => Math.abs(b - base) < ARRIVE_BY_PROBE_MIN_GAP_SEC)) continue;
    out.push(base);
  }
  return out.slice(0, args.maxProbes ?? out.length);
}

/**
 * Rank score for an arrive-by option; lower is better.
 *
 * On time: the minutes it leaves the rider waiting at the destination, plus
 * the planner's usual penalty for changes and long walks (so a 16:40 direct
 * bus beats a 16:50 arrival that needs two changes). Late options always rank
 * after every on-time one, least late first.
 */
export function arriveByScore(
  it: Pick<ArriveByComparable, "arrivalUnix">,
  deadlineUnix: number,
  penaltySec = 0,
): number {
  const slack = deadlineUnix - it.arrivalUnix;
  if (slack >= 0) return slack + penaltySec;
  return 10_000_000 + -slack + penaltySec;
}

/** True when `a` makes `b` pointless for an arrive-by trip. */
export function dominatesArriveBy(
  a: ArriveByComparable,
  b: ArriveByComparable,
  deadlineUnix: number,
): boolean {
  if (a.arrivalUnix > deadlineUnix) return false;
  // a leaves no earlier, arrives on time, with no more changes or walking…
  const leaveOk = a.departureUnix >= b.departureUnix - SAME_MINUTE_SEC;
  const changesOk = a.transfers <= b.transfers;
  const walkOk = a.totalWalkMeters <= b.totalWalkMeters + WALK_TOLERANCE_M;
  if (!leaveOk || !changesOk || !walkOk) return false;
  // …and is clearly better on one of them, or b is late and a is not.
  return (
    b.arrivalUnix > deadlineUnix ||
    a.departureUnix > b.departureUnix + SAME_MINUTE_SEC ||
    a.transfers < b.transfers ||
    a.totalWalkMeters < b.totalWalkMeters - WALK_TOLERANCE_M ||
    // Same departure, same effort: the later arrival waits less at the other end.
    (Math.abs(a.departureUnix - b.departureUnix) <= SAME_MINUTE_SEC && a.arrivalUnix > b.arrivalUnix + SAME_MINUTE_SEC)
  );
}

/** Pareto front for arrive-by: leave as late as possible, change and walk as little as possible. */
export function filterDominatedArriveBy<T extends ArriveByComparable>(
  options: T[],
  deadlineUnix: number,
): T[] {
  return options.filter((c, i) =>
    options.every((o, j) => i === j || !dominatesArriveBy(o, c, deadlineUnix)),
  );
}

/**
 * Order options for an arrive-by trip: on-time options first by how close to
 * the deadline they arrive, then the later departure, then fewer changes.
 * When anything arrives on time, late options are dropped; when nothing
 * does, the least-late come first so the screen still answers "best shot".
 */
export function rankArriveBy<T extends ArriveByComparable>(
  options: readonly T[],
  deadlineUnix: number,
  penaltySec: (it: T) => number = () => 0,
): T[] {
  const anyOnTime = options.some((it) => it.arrivalUnix <= deadlineUnix);
  const pool = anyOnTime ? options.filter((it) => it.arrivalUnix <= deadlineUnix) : [...options];
  return pool
    .map((it) => ({ it, s: arriveByScore(it, deadlineUnix, penaltySec(it)) }))
    .sort(
      (a, b) =>
        a.s - b.s ||
        b.it.departureUnix - a.it.departureUnix ||
        a.it.transfers - b.it.transfers,
    )
    .map((x) => x.it);
}

/** The option to recommend for an arrive-by trip, or null when there are none. */
export function pickArriveBy<T extends ArriveByComparable>(
  options: readonly T[],
  deadlineUnix: number,
): T | null {
  return rankArriveBy(options, deadlineUnix)[0] ?? null;
}

/**
 * Stable identity of one concrete trip (which buses, boarded when), so
 * results from several searches merge without collapsing the 12:45 and the
 * 15:30 departures of the same route into one.
 */
export function tripIdentity(it: {
  legs: ReadonlyArray<{
    kind: string;
    routeId?: string;
    board?: { stopId?: string; departureUnix?: number };
  }>;
  departureUnix: number;
}): string {
  const rides = it.legs
    .filter((l) => l.kind === "ride")
    .map((l) => `${(l.routeId ?? "").replace(/^\d+:/, "")}@${(l.board?.stopId ?? "").replace(/^\d+:/, "")}@${l.board?.departureUnix ?? ""}`);
  return rides.length > 0 ? rides.join(">") : `walk@${it.departureUnix}`;
}

/** Merge several searches' results, first occurrence wins. */
export function mergeTrips<T extends Parameters<typeof tripIdentity>[0]>(...lists: ReadonlyArray<readonly T[]>): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const list of lists) {
    for (const it of list) {
      const k = tripIdentity(it);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(it);
    }
  }
  return out;
}
