export type Coordinates = { latitude: number; longitude: number };
export type GeoJsonPolygon = { type: "Polygon"; coordinates: number[][][] };
export type ServiceZone = {
  service: string;
  active?: boolean;
  priority?: number;
  radiusKm?: number;
  pincodes?: string[];
  polygon?: GeoJsonPolygon;
};

export function normalizeServiceKey(value: unknown): string {
  return String(value ?? "").trim().toUpperCase().replace(/[\s-]+/g, "_");
}

function isValidPolygon(value: unknown): value is GeoJsonPolygon {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const polygon = value as Record<string, unknown>;
  if (polygon.type !== "Polygon" || !Array.isArray(polygon.coordinates) || polygon.coordinates.length < 1 || polygon.coordinates.length > 25) return false;
  return polygon.coordinates.every((rawRing) => {
    if (!Array.isArray(rawRing) || rawRing.length < 4 || rawRing.length > 1000) return false;
    const ring = rawRing as unknown[];
    const valid = ring.every((point) => Array.isArray(point) && point.length >= 2 && Number.isFinite(point[0]) && Number.isFinite(point[1])
      && Number(point[0]) >= -180 && Number(point[0]) <= 180 && Number(point[1]) >= -90 && Number(point[1]) <= 90);
    if (!valid) return false;
    const first = ring[0] as number[];
    const last = ring[ring.length - 1] as number[];
    if (first[0] !== last[0] || first[1] !== last[1]) return false;
    const openRing = ring.slice(0, -1) as number[][];
    if (openRing.length < 3 || new Set(openRing.map(([longitude, latitude]) => `${longitude},${latitude}`)).size !== openRing.length) return false;
    for (let i = 0; i < openRing.length; i += 1) {
      const nextI = (i + 1) % openRing.length;
      for (let j = i + 1; j < openRing.length; j += 1) {
        const nextJ = (j + 1) % openRing.length;
        if (i === j || nextI === j || nextJ === i) continue;
        if (segmentsIntersect(openRing[i], openRing[nextI], openRing[j], openRing[nextJ])) return false;
      }
    }
    return true;
  });
}

function orientation(a: number[], b: number[], c: number[]): number {
  const value = (b[1] - a[1]) * (c[0] - b[0]) - (b[0] - a[0]) * (c[1] - b[1]);
  if (Math.abs(value) < 1e-12) return 0;
  return value > 0 ? 1 : 2;
}

function onSegment(a: number[], b: number[], point: number[]): boolean {
  return point[0] <= Math.max(a[0], b[0]) + 1e-12 && point[0] + 1e-12 >= Math.min(a[0], b[0])
    && point[1] <= Math.max(a[1], b[1]) + 1e-12 && point[1] + 1e-12 >= Math.min(a[1], b[1]);
}

function segmentsIntersect(a: number[], b: number[], c: number[], d: number[]): boolean {
  const o1 = orientation(a, b, c); const o2 = orientation(a, b, d);
  const o3 = orientation(c, d, a); const o4 = orientation(c, d, b);
  if (o1 !== o2 && o3 !== o4) return true;
  if (o1 === 0 && onSegment(a, b, c)) return true;
  if (o2 === 0 && onSegment(a, b, d)) return true;
  if (o3 === 0 && onSegment(c, d, a)) return true;
  if (o4 === 0 && onSegment(c, d, b)) return true;
  return false;
}

function pointInRing(point: Coordinates, ring: number[][]): boolean {
  const longitude = point.longitude;
  const latitude = point.latitude;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const cross = (longitude - xi) * (yj - yi) - (latitude - yi) * (xj - xi);
    if (Math.abs(cross) < 1e-10 && longitude >= Math.min(xi, xj) - 1e-10 && longitude <= Math.max(xi, xj) + 1e-10
      && latitude >= Math.min(yi, yj) - 1e-10 && latitude <= Math.max(yi, yj) + 1e-10) return true;
    const crosses = (yi > latitude) !== (yj > latitude)
      && longitude < ((xj - xi) * (latitude - yi)) / (yj - yi) + xi;
    if (crosses) inside = !inside;
  }
  return inside;
}

function pointInPolygon(point: Coordinates, polygon: GeoJsonPolygon): boolean {
  const [outer, ...holes] = polygon.coordinates;
  return pointInRing(point, outer)
    && !holes.some((hole) => pointInRing(point, hole));
}

export function isValidServiceabilityConfig(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const zones = (value as Record<string, unknown>).zones;
  if (!Array.isArray(zones) || zones.length > 50) return false;
  return zones.every((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const zone = raw as Record<string, unknown>;
    const service = normalizeServiceKey(zone.service);
    if (!/^[A-Z0-9][A-Z0-9_]{1,39}$/.test(service)) return false;
    if (zone.active !== undefined && typeof zone.active !== "boolean") return false;
    if (zone.priority !== undefined && (typeof zone.priority !== "number" || !Number.isInteger(zone.priority) || zone.priority < 0 || zone.priority > 1000)) return false;
    if (zone.radiusKm !== undefined && (typeof zone.radiusKm !== "number" || !Number.isFinite(zone.radiusKm) || zone.radiusKm <= 0 || zone.radiusKm > 500)) return false;
    if (zone.pincodes !== undefined && (!Array.isArray(zone.pincodes) || zone.pincodes.length > 1000 || zone.pincodes.some((pin) => typeof pin !== "string" || !/^\d{6}$/.test(pin)))) return false;
    if (zone.polygon !== undefined && !isValidPolygon(zone.polygon)) return false;
    return zone.radiusKm !== undefined || (Array.isArray(zone.pincodes) && zone.pincodes.length > 0) || zone.polygon !== undefined;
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
 * Return the effective vendor radius without allowing malformed legacy values
 * to accidentally make a vendor global. Missing/invalid radii are therefore
 * treated as unavailable until an administrator corrects the record.
 */
export function validServiceRadiusKm(value: unknown): number | null {
  const radius = Number(value);
  return Number.isFinite(radius) && radius > 0 && radius <= 500 ? radius : null;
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
  const service = normalizeServiceKey(input.service);
  const matching = zones.filter((zone) => zone && typeof zone === "object" && zone.active !== false && normalizeServiceKey(zone.service) === service);
  if (!matching.length) return { available: false, distanceKm: null, reason: "NO_ZONE" };

  const pincode = String(input.pincode ?? "").replace(/\s/g, "");
  const configuredPincodes = matching.flatMap((zone) => Array.isArray(zone.pincodes) ? zone.pincodes.map(String) : []);
  if (pincode && configuredPincodes.includes(pincode)) return { available: true, distanceKm: null, reason: "MATCH" };

  const branchLocation = isCoordinates(input.branchLocation) ? input.branchLocation : null;
  if (!input.customerLocation) return { available: false, distanceKm: null, reason: "LOCATION_REQUIRED" };
  const distance = branchLocation ? distanceKm(branchLocation, input.customerLocation) : null;
  const covered = matching.some((zone) => (distance !== null && typeof zone.radiusKm === "number" && Number.isFinite(zone.radiusKm) && zone.radiusKm >= 0 && distance <= zone.radiusKm)
    || (zone.polygon !== undefined && isValidPolygon(zone.polygon) && pointInPolygon(input.customerLocation!, zone.polygon)));
  return { available: covered, distanceKm: distance === null ? null : Math.round(distance * 100) / 100, reason: covered ? "MATCH" : distance === null ? "LOCATION_REQUIRED" : "OUTSIDE_ZONE" };
}

export function getMatchingZonePriority(input: {
  serviceability: unknown;
  service: string;
  branchLocation?: unknown;
  customerLocation?: Coordinates;
  pincode?: string;
}): number {
  const rules = input.serviceability && typeof input.serviceability === "object" ? input.serviceability as Record<string, unknown> : {};
  const zones = Array.isArray(rules.zones) ? rules.zones as ServiceZone[] : [];
  const service = normalizeServiceKey(input.service);
  return zones.filter((zone) => zone && typeof zone === "object" && zone.active !== false && normalizeServiceKey(zone.service) === service)
    .filter((zone) => evaluateBranchCoverage({ branchLocation: input.branchLocation, serviceability: { zones: [zone] }, service, customerLocation: input.customerLocation, pincode: input.pincode }).available)
    .reduce((maximum, zone) => Math.max(maximum, Number(zone.priority) || 0), 0);
}
