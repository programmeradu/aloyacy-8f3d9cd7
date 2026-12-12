// Bumped when the arrival-promise planner changes how it picks the trip, so a
// promise saved by an older planner is re-planned the next time it is shown.
//   2: arrive-by searches near the deadline and picks the latest on-time
//      option; the leave time is the route card's own start time.
export const PROMISE_PLAN_VERSION = 2;
