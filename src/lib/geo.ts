// Great-circle distance in kilometres. Good enough for "how far is this
// delivery partner from the restaurant" — road distance would need a routing
// provider, which this project does not have credentials for.
const EARTH_RADIUS_KM = 6371;
export const ORDER_PREPARATION_MINUTES = 10;

/** Parse a coordinate without treating a missing or blank value as zero. */
export function parseCoordinate(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

export function haversineKm(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const lat1 = toRad(a.latitude);
  const lat2 = toRad(b.latitude);

  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function isValidCoordinate(latitude: unknown, longitude: unknown): boolean {
  return (
    typeof latitude === "number" &&
    typeof longitude === "number" &&
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    Math.abs(latitude) <= 90 &&
    Math.abs(longitude) <= 180 &&
    !(latitude === 0 && longitude === 0)
  );
}

/**
 * Estimate a delivery window from vendor prep time and customer-to-vendor
 * distance. This is a planning estimate (straight-line distance adjusted for
 * road routing and average city speed), not a live-traffic navigation ETA.
 */
export function estimateTravelMinutes(distanceKm: number): number {
  const safeDistance = Number.isFinite(distanceKm) ? Math.max(0, distanceKm) : 0;
  const estimatedRoadKm = safeDistance * 1.25;
  return Math.max(0, Math.ceil((estimatedRoadKm / 22) * 60));
}

export function estimateDeliveryWindow(distanceKm: number): { min: number; max: number } {
  const min = Math.max(ORDER_PREPARATION_MINUTES, Math.min(180, ORDER_PREPARATION_MINUTES + estimateTravelMinutes(distanceKm)));
  return { min, max: Math.min(190, min + 10) };
}
