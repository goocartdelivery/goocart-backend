export type Coordinates = { latitude: number; longitude: number };
export type ServiceZone = {
  service: string;
  radiusKm?: number;
  pincodes?: string[];
};

export function isValidServiceabilityConfig(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const zones = (value as Record<string, unknown>).zones;
  if (!Array.isArray(zones) || zones.length > 50) return false;
  return zones.every((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const zone = raw as Record<string, unknown>;
    const service = String(zone.service ?? "").trim().toUpperCase().replace(/[\s-]+/g, "_");
    if (!/^[A-Z0-9][A-Z0-9_]{1,39}$/.test(service)) return false;
    if (zone.radiusKm !== undefined && (typeof zone.radiusKm !== "number" || !Number.isFinite(zone.radiusKm) || zone.radiusKm <= 0 || zone.radiusKm > 500)) return false;
    if (zone.pincodes !== undefined && (!Array.isArray(zone.pincodes) || zone.pincodes.length > 1000 || zone.pincodes.some((pin) => typeof pin !== "string" || !/^\d{6}$/.test(pin)))) return false;
    return zone.radiusKm !== undefined || (Array.isArray(zone.pincodes) && zone.pincodes.length > 0);
  });
}

export function isCoordinates(value: unknown): value is Coordinates {
  if (!value || typeof value !== "object") return false;
  const point = value as Record<string, unknown>;
  return typeof point.latitude === "number" && Number.isFinite(point.latitude) && point.latitude >= -90 && point.latitude <= 90
    && typeof point.longitude === "number" && Number.isFinite(point.longitude) && point.longitude >= -180 && point.longitude <= 180;
}

export function distanceKm(from: Coordinates, to: Coordinates): number {
  const radians = (degrees: number) => degrees * Math.PI / 180;
  const dLat = radians(to.latitude - from.latitude);
  const dLon = radians(to.longitude - from.longitude);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(radians(from.latitude)) * Math.cos(radians(to.latitude)) * Math.sin(dLon / 2) ** 2;
  return 6371.0088 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Evaluate an explicitly configured branch service zone. Missing coverage is
 * unavailable by design; no default radius or city-name inference is used.
 */
export function evaluateBranchCoverage(input: {
  branchLocation: unknown;
  serviceability: unknown;
  service: string;
  customerLocation?: Coordinates;
  pincode?: string;
}): { available: boolean; distanceKm: number | null; reason: "MATCH" | "NO_ZONE" | "OUTSIDE_ZONE" | "LOCATION_REQUIRED" } {
  const rules = input.serviceability && typeof input.serviceability === "object" ? input.serviceability as Record<string, unknown> : {};
  const zones = Array.isArray(rules.zones) ? rules.zones as ServiceZone[] : [];
  const service = input.service.trim().toUpperCase().replace(/[\s-]+/g, "_");
  const matching = zones.filter((zone) => zone && typeof zone === "object" && String(zone.service).toUpperCase().replace(/[\s-]+/g, "_") === service);
  if (!matching.length) return { available: false, distanceKm: null, reason: "NO_ZONE" };

  const pincode = String(input.pincode ?? "").replace(/\s/g, "");
  const configuredPincodes = matching.flatMap((zone) => Array.isArray(zone.pincodes) ? zone.pincodes.map(String) : []);
  if (pincode && configuredPincodes.includes(pincode)) return { available: true, distanceKm: null, reason: "MATCH" };

  const branchLocation = isCoordinates(input.branchLocation) ? input.branchLocation : null;
  if (!input.customerLocation || !branchLocation) return { available: false, distanceKm: null, reason: "LOCATION_REQUIRED" };
  const distance = distanceKm(branchLocation, input.customerLocation);
  const covered = matching.some((zone) => typeof zone.radiusKm === "number" && Number.isFinite(zone.radiusKm) && zone.radiusKm >= 0 && distance <= zone.radiusKm);
  return { available: covered, distanceKm: Math.round(distance * 100) / 100, reason: covered ? "MATCH" : "OUTSIDE_ZONE" };
}
