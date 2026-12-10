// Saves a finished trip to trip_history once per trip, so suggestions and
// usage numbers see real completed rides. Called from every place a trip can
// be shown as arrived (live phase engine, single and multi-leg Trip complete).
import { getDeviceId } from "./pwa";
import type { ActiveTrip } from "./trip-store";

const KEY = "aloya.recordedTrips.v1";

function tripKey(active: ActiveTrip): string {
  return `${active.option?.id ?? "trip"}:${active.startedAt}`;
}

function alreadyRecorded(key: string): boolean {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) ?? "[]") as string[];
    return list.includes(key);
  } catch {
    return false;
  }
}

function markRecorded(key: string) {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) ?? "[]") as string[];
    list.push(key);
    localStorage.setItem(KEY, JSON.stringify(list.slice(-50)));
  } catch {}
}

export function recordCompletedTrip(active: ActiveTrip | null | undefined, routeShort?: string | null) {
  if (typeof window === "undefined" || !active) return;
  const key = tripKey(active);
  if (alreadyRecorded(key)) return;
  markRecorded(key);
  void (async () => {
    try {
      const [{ recordTripHistory }, { getDeviceToken, getAccessToken }] = await Promise.all([
        import("./suggestions.functions"),
        import("./pwa"),
      ]);
      const [token, accessToken] = await Promise.all([getDeviceToken(), getAccessToken()]);
      if (!token) return;
      await recordTripHistory({
        data: {
          deviceId: getDeviceId(),
          deviceToken: token,
          accessToken,
          from: { lat: active.from.lat, lng: active.from.lng, label: active.from.label.slice(0, 200) || "Start" },
          to: { lat: active.to.lat, lng: active.to.lng, label: active.to.label.slice(0, 200) || "Destination" },
          routeShort: routeShort ? String(routeShort).slice(0, 16) : null,
          source: "completed",
        },
      });
    } catch {}
  })();
}
