/** US state geography metadata, name/code normalization, and Google Maps route helpers
 * for the interactive Customer Success US map & field-visit scheduler. */

export interface StateMeta {
  code: string;
  name: string;
  lat: number;
  lng: number;
  zoom: number;
  /** [[south, west], [north, east]] */
  bounds: [[number, number], [number, number]];
}

export const US_STATES: StateMeta[] = [
  { code: "AL", name: "Alabama", lat: 32.8067, lng: -86.7911, zoom: 7, bounds: [[30.2, -88.5], [35.0, -84.9]] },
  { code: "AK", name: "Alaska", lat: 61.3707, lng: -152.4044, zoom: 4, bounds: [[54.5, -168.0], [71.3, -130.0]] },
  { code: "AZ", name: "Arizona", lat: 33.7298, lng: -111.4312, zoom: 6, bounds: [[31.3, -114.8], [37.0, -109.0]] },
  { code: "AR", name: "Arkansas", lat: 34.9697, lng: -92.3731, zoom: 7, bounds: [[33.0, -94.6], [36.5, -89.6]] },
  { code: "CA", name: "California", lat: 36.7783, lng: -119.4179, zoom: 6, bounds: [[32.5, -124.4], [42.0, -114.1]] },
  { code: "CO", name: "Colorado", lat: 39.0598, lng: -105.3111, zoom: 6, bounds: [[37.0, -109.1], [41.0, -102.0]] },
  { code: "CT", name: "Connecticut", lat: 41.5978, lng: -72.7554, zoom: 8, bounds: [[41.0, -73.7], [42.1, -71.8]] },
  { code: "DE", name: "Delaware", lat: 39.3185, lng: -75.5071, zoom: 8, bounds: [[38.4, -75.8], [39.8, -75.0]] },
  { code: "DC", name: "District of Columbia", lat: 38.9072, lng: -77.0369, zoom: 11, bounds: [[38.8, -77.15], [39.0, -76.9]] },
  { code: "FL", name: "Florida", lat: 27.7663, lng: -81.6868, zoom: 6, bounds: [[24.5, -87.6], [31.0, -80.0]] },
  { code: "GA", name: "Georgia", lat: 33.0406, lng: -83.6431, zoom: 7, bounds: [[30.4, -85.6], [35.0, -80.8]] },
  { code: "HI", name: "Hawaii", lat: 21.0943, lng: -157.4983, zoom: 7, bounds: [[18.9, -160.3], [22.3, -154.8]] },
  { code: "ID", name: "Idaho", lat: 44.2405, lng: -114.4788, zoom: 6, bounds: [[42.0, -117.2], [49.0, -111.0]] },
  { code: "IL", name: "Illinois", lat: 40.3495, lng: -88.9861, zoom: 6, bounds: [[37.0, -91.5], [42.5, -87.5]] },
  { code: "IN", name: "Indiana", lat: 39.8494, lng: -86.2583, zoom: 7, bounds: [[37.8, -88.1], [41.8, -84.8]] },
  { code: "IA", name: "Iowa", lat: 42.0115, lng: -93.2105, zoom: 7, bounds: [[40.4, -96.6], [43.5, -90.1]] },
  { code: "KS", name: "Kansas", lat: 38.5266, lng: -96.7265, zoom: 7, bounds: [[37.0, -102.1], [40.0, -94.6]] },
  { code: "KY", name: "Kentucky", lat: 37.6681, lng: -84.6701, zoom: 7, bounds: [[36.5, -89.6], [39.2, -82.0]] },
  { code: "LA", name: "Louisiana", lat: 31.1695, lng: -91.8678, zoom: 7, bounds: [[29.0, -94.0], [33.0, -89.0]] },
  { code: "ME", name: "Maine", lat: 44.6939, lng: -69.3819, zoom: 7, bounds: [[43.1, -71.1], [47.5, -66.9]] },
  { code: "MD", name: "Maryland", lat: 39.0639, lng: -76.8021, zoom: 8, bounds: [[37.9, -79.5], [39.7, -75.0]] },
  { code: "MA", name: "Massachusetts", lat: 42.2302, lng: -71.5301, zoom: 8, bounds: [[41.2, -73.5], [42.9, -69.9]] },
  { code: "MI", name: "Michigan", lat: 43.3266, lng: -84.5361, zoom: 6, bounds: [[41.7, -90.4], [48.2, -82.4]] },
  { code: "MN", name: "Minnesota", lat: 45.6945, lng: -93.9002, zoom: 6, bounds: [[43.5, -97.2], [49.4, -89.5]] },
  { code: "MS", name: "Mississippi", lat: 32.7416, lng: -89.6787, zoom: 7, bounds: [[30.2, -91.7], [35.0, -88.1]] },
  { code: "MO", name: "Missouri", lat: 38.4561, lng: -92.2884, zoom: 7, bounds: [[36.0, -95.8], [40.6, -89.1]] },
  { code: "MT", name: "Montana", lat: 46.9219, lng: -110.4544, zoom: 6, bounds: [[44.4, -116.1], [49.0, -104.0]] },
  { code: "NE", name: "Nebraska", lat: 41.1254, lng: -98.2681, zoom: 7, bounds: [[40.0, -104.1], [43.0, -95.3]] },
  { code: "NV", name: "Nevada", lat: 38.3135, lng: -117.0554, zoom: 6, bounds: [[35.0, -120.0], [42.0, -114.0]] },
  { code: "NH", name: "New Hampshire", lat: 43.4525, lng: -71.5639, zoom: 7, bounds: [[42.7, -72.6], [45.3, -70.7]] },
  { code: "NJ", name: "New Jersey", lat: 40.2989, lng: -74.5210, zoom: 8, bounds: [[38.9, -75.6], [41.4, -73.9]] },
  { code: "NM", name: "New Mexico", lat: 34.8405, lng: -106.2485, zoom: 6, bounds: [[31.3, -109.1], [37.0, -103.0]] },
  { code: "NY", name: "New York", lat: 42.1657, lng: -74.9481, zoom: 6, bounds: [[40.5, -79.8], [45.0, -71.9]] },
  { code: "NC", name: "North Carolina", lat: 35.6301, lng: -79.8064, zoom: 7, bounds: [[33.8, -84.3], [36.6, -75.5]] },
  { code: "ND", name: "North Dakota", lat: 47.5289, lng: -99.7840, zoom: 6, bounds: [[45.9, -104.1], [49.0, -96.6]] },
  { code: "OH", name: "Ohio", lat: 40.3888, lng: -82.7649, zoom: 7, bounds: [[38.4, -84.8], [42.0, -80.5]] },
  { code: "OK", name: "Oklahoma", lat: 35.5653, lng: -96.9289, zoom: 7, bounds: [[33.6, -103.0], [37.0, -94.4]] },
  { code: "OR", name: "Oregon", lat: 44.5720, lng: -122.0709, zoom: 6, bounds: [[42.0, -124.6], [46.3, -116.5]] },
  { code: "PA", name: "Pennsylvania", lat: 40.5908, lng: -77.2098, zoom: 7, bounds: [[39.7, -80.5], [42.3, -74.7]] },
  { code: "RI", name: "Rhode Island", lat: 41.6809, lng: -71.5118, zoom: 9, bounds: [[41.1, -71.9], [42.0, -71.1]] },
  { code: "SC", name: "South Carolina", lat: 33.8569, lng: -80.9450, zoom: 7, bounds: [[32.0, -83.4], [35.2, -78.5]] },
  { code: "SD", name: "South Dakota", lat: 44.2998, lng: -99.4388, zoom: 6, bounds: [[42.5, -104.1], [45.9, -96.4]] },
  { code: "TN", name: "Tennessee", lat: 35.7478, lng: -86.6923, zoom: 7, bounds: [[35.0, -90.3], [36.7, -81.6]] },
  { code: "TX", name: "Texas", lat: 31.0545, lng: -97.5635, zoom: 6, bounds: [[25.8, -106.6], [36.5, -93.5]] },
  { code: "UT", name: "Utah", lat: 40.1500, lng: -111.8624, zoom: 6, bounds: [[37.0, -114.1], [42.0, -109.0]] },
  { code: "VT", name: "Vermont", lat: 44.0459, lng: -72.7107, zoom: 7, bounds: [[42.7, -73.4], [45.0, -71.5]] },
  { code: "VA", name: "Virginia", lat: 37.7693, lng: -78.1700, zoom: 7, bounds: [[36.5, -83.7], [39.5, -75.2]] },
  { code: "WA", name: "Washington", lat: 47.4009, lng: -121.4905, zoom: 6, bounds: [[45.5, -124.8], [49.0, -116.9]] },
  { code: "WV", name: "West Virginia", lat: 38.4912, lng: -80.9545, zoom: 7, bounds: [[37.2, -82.6], [40.6, -77.7]] },
  { code: "WI", name: "Wisconsin", lat: 44.2685, lng: -89.6165, zoom: 6, bounds: [[42.5, -92.9], [47.1, -86.8]] },
  { code: "WY", name: "Wyoming", lat: 42.7560, lng: -107.3025, zoom: 6, bounds: [[41.0, -111.1], [45.0, -104.1]] },
];

export const STATE_BY_CODE = new Map<string, StateMeta>(US_STATES.map((s) => [s.code, s]));
export const STATE_BY_NAME = new Map<string, StateMeta>(US_STATES.map((s) => [s.name.toLowerCase(), s]));

export function stateCodeFromGeoName(name: string | null | undefined): string | null {
  const n = (name ?? "").trim().toLowerCase();
  if (!n) return null;
  return STATE_BY_NAME.get(n)?.code ?? (STATE_BY_CODE.has(n.toUpperCase()) ? n.toUpperCase() : null);
}

/** Deterministic small offset around a state centroid when only the state is known. */
export function stateCentroidFallback(stateCode: string | null | undefined, seed: string): { lat: number; lng: number } | null {
  const code = (stateCode ?? "").trim().toUpperCase();
  const meta = STATE_BY_CODE.get(code);
  if (!meta) return null;
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  const dLat = (((hash & 0xff) / 255) - 0.5) * 0.4;
  const dLng = ((((hash >> 8) & 0xff) / 255) - 0.5) * 0.4;
  return {
    lat: Math.round((meta.lat + dLat) * 1e5) / 1e5,
    lng: Math.round((meta.lng + dLng) * 1e5) / 1e5,
  };
}

/** Build a clickable Google Maps search URL for a firm address. */
export function googleMapsSearchUrl(address: string | null | undefined, firmName?: string | null): string | null {
  const q = [firmName, address].map((s) => (s ?? "").trim()).filter(Boolean).join(", ");
  if (!q) return null;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}`;
}

/** Build a Google Maps multi-stop driving directions URL for an ordered list of addresses. */
export function googleMapsRouteUrl(addresses: string[]): string | null {
  const clean = addresses.map((a) => a.trim()).filter(Boolean);
  if (clean.length === 0) return null;
  if (clean.length === 1) return googleMapsSearchUrl(clean[0]);
  const origin = encodeURIComponent(clean[0]);
  const destination = encodeURIComponent(clean[clean.length - 1]);
  const waypoints = clean.slice(1, -1).map((a) => encodeURIComponent(a)).join("|");
  return `https://www.google.com/maps/dir/?api=1&origin=${origin}&destination=${destination}${waypoints ? `&waypoints=${waypoints}` : ""}&travelmode=driving`;
}

/** Haversine distance in miles between two coordinates (used to sort stops cleanly). */
export function milesBetween(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 3958.8;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(Math.min(1, s)));
}
