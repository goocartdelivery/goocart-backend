// Turns a free-text address into coordinates so admins never have to look
// up or type latitude/longitude by hand when onboarding a vendor.
//
// Uses OpenStreetMap's Nominatim search API — no API key/account needed,
// which matters since this project has no geocoding credentials of its
// own. Nominatim's usage policy caps public requests at ~1/second and
// requires an identifying User-Agent; this is admin-only, low-volume
// traffic (one lookup per vendor create/edit), well within that limit.
const NOMINATIM_URL = "https://nominatim.openstreetmap.org/search";
const NOMINATIM_REVERSE_URL = "https://nominatim.openstreetmap.org/reverse";

export type ReverseGeocodeResult = {
  displayName: string;
  address: Record<string, string>;
  area: string | null;
  city: string | null;
  state: string | null;
  pincode: string | null;
  country: string | null;
};

export async function reverseGeocodeCoordinates(latitude: number, longitude: number): Promise<ReverseGeocodeResult | null> {
  try {
    const url = `${NOMINATIM_REVERSE_URL}?format=jsonv2&lat=${encodeURIComponent(latitude)}&lon=${encodeURIComponent(longitude)}&zoom=18&addressdetails=1`;
    const res = await fetch(url, { headers: { "User-Agent": "Goocart-Admin/1.0 (reverse geocoding)" } });
    if (!res.ok) return null;
    const result = await res.json() as { display_name?: string; address?: Record<string, string> };
    const address = result.address ?? {};
    const city = address.city ?? address.town ?? address.village ?? address.municipality ?? null;
    return {
      displayName: String(result.display_name ?? "").trim(),
      address,
      area: address.suburb ?? address.neighbourhood ?? address.residential ?? null,
      city,
      state: address.state ?? null,
      pincode: address.postcode ?? null,
      country: address.country ?? null,
    };
  } catch {
    return null;
  }
}

// A small set of service-area centroids keeps local onboarding usable when
// Nominatim is unavailable (for example, on a development machine without
// outbound network access). These are intentionally city-level fallbacks;
// a later edit can replace them with a precise geocoded address.
const FALLBACK_LOCATIONS: Array<{ matches: string[]; latitude: number; longitude: number }> = [
  { matches: ["vijayawada"], latitude: 16.5062, longitude: 80.6480 },
  // APSRTC Bus Stand, Jangareddigudem — same center as customer serviceArea.ts
  { matches: ["jangareddigudem", "jangareddy gudem", "jangareddygudem"], latitude: 17.117022, longitude: 81.295422 },
  { matches: ["eluru"], latitude: 16.7107, longitude: 81.0952 },
  { matches: ["rajahmundry"], latitude: 17.0005, longitude: 81.8040 },
  { matches: ["hyderabad"], latitude: 17.3850, longitude: 78.4867 },
];

// Default centroid used only when Nominatim and city fallbacks all fail.
// Prefer creating the vendor with the typed address stored rather than
// rejecting onboarding because map lookup was unavailable.
const DEFAULT_SERVICE_LOCATION = { latitude: 17.117022, longitude: 81.295422 };

export function fallbackGeocodeAddress(query: string): { latitude: number; longitude: number } | null {
  const normal = query.toLowerCase();
  const match = FALLBACK_LOCATIONS.find((location) => location.matches.some((name) => normal.includes(name)));
  return match ? { latitude: match.latitude, longitude: match.longitude } : null;
}

export async function geocodeAddress(query: string): Promise<{ latitude: number; longitude: number } | null> {
  const trimmed = query.trim();
  if (!trimmed) return null;

  try {
    const url = `${NOMINATIM_URL}?format=json&limit=1&countrycodes=in&q=${encodeURIComponent(trimmed)}`;
    const res = await fetch(url, { headers: { "User-Agent": "Goocart-Admin/1.0 (vendor onboarding geocoding)" } });
    if (!res.ok) return null;

    const results = (await res.json()) as Array<{ lat?: string; lon?: string }>;
    const first = results[0];
    if (!first?.lat || !first?.lon) return null;

    const latitude = Number(first.lat);
    const longitude = Number(first.lon);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
    return { latitude, longitude };
  } catch {
    return null;
  }
}

/** Resolve coordinates for vendor onboarding. Never returns null for a non-empty query. */
export async function resolveVendorLocation(query: string): Promise<{ latitude: number; longitude: number; approximate: boolean }> {
  const trimmed = query.trim();
  if (!trimmed) return { ...DEFAULT_SERVICE_LOCATION, approximate: true };

  const precise =
    (await geocodeAddress(trimmed)) ??
    (await geocodeAddress(`${trimmed}, India`)) ??
    fallbackGeocodeAddress(trimmed);

  if (precise) return { ...precise, approximate: false };
  return { ...DEFAULT_SERVICE_LOCATION, approximate: true };
}
