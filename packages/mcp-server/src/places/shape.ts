/**
 * Pure helpers behind the agent-facing place tools: areas, filters, and the
 * one compact "place" shape every tool returns. No I/O here, so it is tested
 * directly.
 */

export interface LatLng {
  lat: number;
  lng: number;
}

export interface Bounds {
  northLatitude: number;
  southLatitude: number;
  eastLongitude: number;
  westLongitude: number;
}

/** The shape every place-returning tool uses. Omitted fields are unknown. */
export interface Place {
  id: number;
  name: string;
  /** Beli's 0-10 prediction of how much you will like it (the Recs page score). */
  rec_score?: number | null;
  /** How many Beli members have rated it. */
  rating_count?: number | null;
  neighborhood?: string | null;
  city?: string | null;
  cuisines?: string[];
  price?: string | null;
  distance_mi?: number | null;
  /** Set when the list owner (you, unless a person was given) has been. */
  been?: { score: number | null; last_visit: string | null };
  /** You have been there (on find_places). */
  you_have_been?: boolean;
  /** It is on your Want to Try. */
  on_your_want_to_try?: boolean;
  link?: string | null;
}

/** Anything with the Beli business fields we use. */
export interface BusinessLike {
  id: number;
  name: string;
  neighborhood?: string | null;
  city?: string | null;
  cuisines?: string[];
  price_key?: string | null;
  price?: number | null;
  quick_link?: string | null;
  lat?: number | null;
  lng?: number | null;
}

export const round1 = (v: number | null | undefined): number | null =>
  typeof v === "number" && Number.isFinite(v) ? Math.round(v * 10) / 10 : null;

export function toPlace(b: BusinessLike, extra: Partial<Place> = {}): Place {
  // `price` (1-4) is the price level; `price_key` is not (Ramen Danbo: price 2, price_key "$").
  const price = typeof b.price === "number" && b.price > 0 ? "$".repeat(b.price) : null;
  const place: Place = {
    id: b.id,
    name: b.name,
    rec_score: round1(extra.rec_score),
    rating_count: extra.rating_count ?? null,
    neighborhood: b.neighborhood ?? null,
    city: b.city ?? null,
    cuisines: b.cuisines ?? [],
    price,
  };
  if (extra.distance_mi != null) place.distance_mi = round1(extra.distance_mi);
  if (extra.been) place.been = extra.been;
  if (extra.you_have_been !== undefined) place.you_have_been = extra.you_have_been;
  if (extra.on_your_want_to_try !== undefined) place.on_your_want_to_try = extra.on_your_want_to_try;
  place.link = b.quick_link ?? null;
  return place;
}

/** "40.68,-73.97" -> {lat, lng}. Throws an error that says what is wrong. */
export function parseNear(near: string): LatLng {
  const m = near.trim().match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
  const lat = m ? Number(m[1]) : NaN;
  const lng = m ? Number(m[2]) : NaN;
  if (!m || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw new Error(
      `near must be "lat,lng" in decimal degrees, e.g. "40.6782,-73.9442" (got "${near}"). ` +
        "To search by name instead, use neighborhood or city.",
    );
  }
  return { lat, lng };
}

const MI_PER_DEG_LAT = 69.0;

/** A box `radiusMi` from the centre in each direction. */
export function boundsAround(c: LatLng, radiusMi: number): Bounds {
  const dLat = radiusMi / MI_PER_DEG_LAT;
  const dLng = radiusMi / (MI_PER_DEG_LAT * Math.max(Math.cos((c.lat * Math.PI) / 180), 0.01));
  return {
    northLatitude: c.lat + dLat,
    southLatitude: c.lat - dLat,
    eastLongitude: c.lng + dLng,
    westLongitude: c.lng - dLng,
  };
}

export function distanceMi(a: LatLng, b: LatLng): number {
  const r = 3958.8;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(h));
}

/** "$$" -> [1, 2]: everything up to and including that price. */
export function priceCodes(maxPrice: string): number[] {
  const n = maxPrice.trim().length;
  if (!/^\$+$/.test(maxPrice.trim()) || n > 4) {
    throw new Error(`max_price must be "$", "$$", "$$$" or "$$$$" (got "${maxPrice}").`);
  }
  return Array.from({ length: n }, (_, i) => i + 1);
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

/**
 * Map requested cuisines onto Beli's names, case- and punctuation-
 * insensitively. Unknown ones come back with up to five suggestions.
 */
export function matchCuisines(
  requested: string[],
  known: string[],
): { matched: string[]; unknown: Array<{ name: string; did_you_mean: string[] }> } {
  const byNorm = new Map(known.map((k) => [norm(k), k]));
  const matched: string[] = [];
  const unknown: Array<{ name: string; did_you_mean: string[] }> = [];
  for (const r of requested) {
    const n = norm(r);
    const hit = byNorm.get(n) ?? byNorm.get(n.replace(/s$/, "")) ?? byNorm.get(`${n}s`);
    if (hit) {
      matched.push(hit);
      continue;
    }
    const scored = known
      .map((k) => {
        const kn = norm(k);
        const score = kn.startsWith(n) || n.startsWith(kn) ? 0 : kn.includes(n) || n.includes(kn) ? 1 : editDistance(kn, n);
        return { k, score };
      })
      .filter((x) => x.score <= Math.max(2, Math.floor(n.length / 3)))
      .sort((a, b) => a.score - b.score || a.k.localeCompare(b.k));
    unknown.push({ name: r, did_you_mean: scored.slice(0, 5).map((x) => x.k) });
  }
  return { matched, unknown };
}

function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i]![j] = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
  }
  return dp[a.length]![b.length]!;
}

export interface ListFilter {
  cuisines?: string[];
  neighborhood?: string;
  city?: string;
  near?: LatLng;
  radiusMi?: number;
}

/** Filter list rows (Been / Want to Try) locally; adds distance when `near` is given. */
export function filterBusinesses<T extends { business: BusinessLike }>(
  rows: T[],
  f: ListFilter,
): Array<T & { distance_mi?: number }> {
  const cuisines = f.cuisines?.map(norm);
  const eq = (a?: string | null, b?: string) => !b || (a != null && norm(a) === norm(b));
  const out: Array<T & { distance_mi?: number }> = [];
  for (const row of rows) {
    const b = row.business;
    if (!eq(b.neighborhood, f.neighborhood) || !eq(b.city, f.city)) continue;
    if (cuisines?.length && !(b.cuisines ?? []).some((c) => cuisines.includes(norm(c)))) continue;
    if (f.near) {
      if (typeof b.lat !== "number" || typeof b.lng !== "number") continue;
      const d = distanceMi(f.near, { lat: b.lat, lng: b.lng });
      if (f.radiusMi !== undefined && d > f.radiusMi) continue;
      out.push({ ...row, distance_mi: d });
    } else {
      out.push({ ...row });
    }
  }
  return out;
}

export interface Member {
  id: string;
  username: string;
  full_name?: string | null;
  following?: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s: string) => UUID_RE.test(s.trim());

/**
 * Pick the member a name or username means, or say it is ambiguous.
 * Order: exact username; then the single followed person whose name or
 * username matches; then the only result.
 */
export function resolvePerson(
  query: string,
  members: Member[],
): { person: Member } | { candidates: Member[] } {
  const q = norm(query.replace(/^@/, ""));
  const exact = members.find((m) => norm(m.username) === q);
  if (exact) return { person: exact };
  const matches = (m: Member) =>
    norm(m.username).includes(q) || norm(m.full_name ?? "").includes(q) ||
    (m.full_name ?? "").toLowerCase().split(/\s+/).some((w) => norm(w) === q);
  const followed = members.filter((m) => m.following && matches(m));
  if (followed.length === 1) return { person: followed[0]! };
  if (members.length === 1) return { person: members[0]! };
  const ranked = [...members].sort((a, b) => Number(!!b.following) - Number(!!a.following));
  return { candidates: ranked.slice(0, 8) };
}

/** Human hours from the business page config, e.g. ["Monday: 11 AM - 11 PM"]. */
export function hoursLines(config: unknown): string[] | null {
  const hours = (config as { hours?: Array<{ day?: string; hours?: string[] }> } | null)?.hours;
  if (!Array.isArray(hours) || !hours.length) return null;
  return hours.map((h) => `${h.day}: ${(h.hours ?? []).join(", ") || "Closed"}`);
}
