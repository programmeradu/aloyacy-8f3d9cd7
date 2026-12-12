import { describe, expect, it } from "vitest";
import type { Itinerary } from "@/lib/itinerary-types";
import { sortItineraries } from "./sort-itineraries";

const T = 1_800_000_000;
const it_ = (id: string, arr: number, transfers: number) =>
  ({ id, departureUnix: arr - 4_700, arrivalUnix: arr, transfers, legs: [], totalDurationSec: 4_700 }) as unknown as Itinerary;

describe("sortItineraries, arrive-by", () => {
  const deadline = T + 5 * 3600;
  const pick = it_("pick", deadline - 20 * 60, 1); // planner's latest on-time option
  const earlyDirect = it_("early-direct", deadline - 3 * 3600, 0);

  it("keeps the planner's latest on-time pick ahead of a direct bus hours earlier", () => {
    expect(sortItineraries([pick, earlyDirect], "rec", deadline)[0].id).toBe("pick");
  });

  it("still lifts an on-time direct trip that lands just before the pick", () => {
    const nearDirect = it_("near-direct", deadline - 30 * 60, 0);
    expect(sortItineraries([pick, nearDirect], "rec", deadline)[0].id).toBe("near-direct");
  });

  it("never lifts a direct trip that arrives after the deadline", () => {
    const lateDirect = it_("late-direct", deadline + 5 * 60, 0);
    expect(sortItineraries([pick, lateDirect], "rec", deadline)[0].id).toBe("pick");
  });

  it("leaves the leave-now behaviour alone", () => {
    expect(sortItineraries([pick, earlyDirect], "rec")[0].id).toBe("early-direct");
  });
});
