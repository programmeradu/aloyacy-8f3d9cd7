import { describe, expect, it } from "vitest";
import {
  arriveByProbeBases,
  arriveByScore,
  fastestTravelSec,
  filterDominatedArriveBy,
  mergeTrips,
  pickArriveBy,
  rankArriveBy,
  tripIdentity,
} from "./arrive-by";

// 2026-12-12 in Nicosia (UTC+2): clock helper in local minutes.
const DAY = Date.UTC(2026, 11, 12, 0, 0, 0) / 1000 - 2 * 3600;
const at = (hh: number, mm: number) => DAY + hh * 3600 + mm * 60;

function opt(id: string, dep: [number, number], arr: [number, number], transfers = 1, walk = 1100) {
  return {
    id,
    departureUnix: at(...dep),
    arrivalUnix: at(...arr),
    transfers,
    totalWalkMeters: walk,
    legs: [
      { kind: "walk" },
      { kind: "ride", routeId: "9:400", board: { stopId: "9:A", departureUnix: at(...dep) + 420 } },
    ],
  };
}

describe("arrive-by ranking", () => {
  const deadline = at(17, 0);
  const early = opt("early", [12, 45], [14, 3]);
  const good = opt("good", [15, 22], [16, 40]);
  const late = opt("late", [15, 52], [17, 10]);

  it("picks the latest option that still arrives by the deadline (17:00 → the 16:40)", () => {
    expect(pickArriveBy([early, good, late], deadline)?.id).toBe("good");
    expect(pickArriveBy([late, early, good], deadline)?.id).toBe("good");
  });

  it("never recommends, or even lists, an option that arrives after the deadline when one is on time", () => {
    const ranked = rankArriveBy([late, early, good], deadline);
    expect(ranked.map((r) => r.id)).toEqual(["good", "early"]);
  });

  it("falls back to the least-late option when nothing is on time", () => {
    const later = opt("later", [16, 30], [17, 45]);
    expect(rankArriveBy([later, late], deadline).map((r) => r.id)).toEqual(["late", "later"]);
  });

  it("breaks arrival ties by the later departure, then fewer changes", () => {
    const a = opt("a", [15, 10], [16, 40], 1);
    const b = opt("b", [15, 20], [16, 40], 1);
    const c = opt("c", [15, 20], [16, 40], 0);
    expect(rankArriveBy([a, b], deadline)[0].id).toBe("b");
    expect(rankArriveBy([a, b, c], deadline)[0].id).toBe("c");
  });

  it("lets the planner's change penalty outweigh a few minutes of slack", () => {
    const direct = opt("direct", [15, 25], [16, 40], 0);
    const twoChanges = opt("two", [15, 35], [16, 50], 2);
    const penalty = (it: { transfers: number }) => it.transfers * 9 * 60;
    expect(rankArriveBy([twoChanges, direct], deadline, penalty)[0].id).toBe("direct");
  });

  it("scores late options after every on-time one", () => {
    expect(arriveByScore({ arrivalUnix: at(14, 3) }, deadline)).toBeLessThan(
      arriveByScore({ arrivalUnix: at(17, 1) }, deadline),
    );
  });
});

describe("arrive-by dominance", () => {
  const deadline = at(17, 0);
  it("drops an earlier departure on the same line when a later one is on time", () => {
    const early = opt("early", [12, 45], [14, 3]);
    const good = opt("good", [15, 22], [16, 40]);
    expect(filterDominatedArriveBy([early, good], deadline).map((x) => x.id)).toEqual(["good"]);
  });
  it("keeps an earlier option that needs fewer changes", () => {
    const early = opt("early", [12, 45], [14, 3], 0);
    const good = opt("good", [15, 22], [16, 40], 1);
    expect(filterDominatedArriveBy([early, good], deadline).map((x) => x.id).sort()).toEqual(["early", "good"]);
  });
  it("never lets a late option dominate", () => {
    const late = opt("late", [15, 52], [17, 10], 0);
    const good = opt("good", [15, 22], [16, 40], 1);
    expect(filterDominatedArriveBy([late, good], deadline).map((x) => x.id).sort()).toEqual(["good", "late"]);
  });
});

describe("arrive-by search bases", () => {
  it("searches again just before the latest moment the quickest trip could leave", () => {
    const fastest = fastestTravelSec([opt("x", [12, 45], [14, 3])]);
    expect(fastest).toBe(78 * 60);
    const bases = arriveByProbeBases({ deadlineUnix: at(17, 0), firstBaseUnix: at(12, 19), fastestTravelSec: fastest });
    // latest leave 15:42 → bases 15:32, 15:07, 14:27
    expect(bases).toEqual([at(15, 32), at(15, 7), at(14, 27)]);
  });
  it("adds nothing when the deadline is close and the first search covers it", () => {
    expect(
      arriveByProbeBases({ deadlineUnix: at(14, 0), firstBaseUnix: at(12, 19), fastestTravelSec: 78 * 60 }),
    ).toEqual([]);
  });
  it("adds nothing without a trip to measure", () => {
    expect(arriveByProbeBases({ deadlineUnix: at(17, 0), firstBaseUnix: at(12, 0), fastestTravelSec: null })).toEqual([]);
  });
  it("honours maxProbes", () => {
    expect(
      arriveByProbeBases({ deadlineUnix: at(17, 0), firstBaseUnix: at(9, 0), fastestTravelSec: 3600, maxProbes: 2 }),
    ).toHaveLength(2);
  });
});

describe("merging searches", () => {
  it("keeps two departures of the same line as two trips", () => {
    const a = opt("a", [12, 45], [14, 3]);
    const b = opt("b", [15, 22], [16, 40]);
    const aAgain = { ...opt("a2", [12, 45], [14, 3]) };
    expect(tripIdentity(a)).not.toBe(tripIdentity(b));
    expect(mergeTrips([a], [aAgain, b]).map((x) => x.id)).toEqual(["a", "b"]);
  });
});
