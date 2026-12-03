import { z } from "zod";
import { Business } from "./business.js";
import { Category, IntId, Uuid } from "./common.js";

/**
 * A filter on the Recs list. Multi-value keys take an array, binary ones a
 * boolean. Confirmed live (2026-12-03):
 *   CUISINE / NEIGHBORHOOD / CITY  -> ["Japanese"], ["Park Slope"], ["New York, NY"]
 *   PRICECODE                      -> [1, 2]  ($ and $$)
 *   OPEN_NOW                       -> true
 *   HASBEEN                        -> false   (only places you have not been)
 */
export const RecsFilter = z.object({
  key: z.string(),
  value: z.union([z.array(z.union([z.string(), z.number()])), z.boolean()]),
});
export type RecsFilter = z.infer<typeof RecsFilter>;

/** Map area, as the app's map view sends it. */
export const Bounds = z.object({
  northLatitude: z.number(),
  southLatitude: z.number(),
  eastLongitude: z.number(),
  westLongitude: z.number(),
});
export type Bounds = z.infer<typeof Bounds>;

export const RecsSort = z.enum(["Score", "Distance", "Trending", "Price", "Name"]);

/** POST /api/user-rec-scores/ -- the app's Recs page. A read, despite POST. */
export const UserRecScoresRequest = z
  .object({
    user: Uuid,
    category: Category,
    page: z.number().int().min(1),
    page_size: z.number().int().min(1),
    sort_method: RecsSort,
    /** "lat,lng"; distances are measured from here. */
    coords: z.string().nullable(),
    filters: z.array(RecsFilter),
    bounds: Bounds.nullable(),
    for_map_view: z.boolean(),
    location_permission_disabled: z.boolean().optional(),
  })
  .passthrough();
export type UserRecScoresRequest = z.infer<typeof UserRecScoresRequest>;

export const RecsItem = z
  .object({
    business_id: IntId,
    /** The 0-10 Rec score (not a percentile, despite the name). */
    expected_percentile: z.number().nullable().optional(),
    /** Number of members who have rated the place. */
    count: z.number().int().nullable().optional(),
    distance_mi: z.number().nullable().optional(),
    business: Business,
  })
  .passthrough();
export type RecsItem = z.infer<typeof RecsItem>;

export const UserRecScoresResponse = z
  .object({
    count: z.number().int(),
    page: z.number().int(),
    page_size: z.number().int(),
    is_last_page: z.boolean(),
    /** false when Beli has too little data on the user to personalise. */
    personalized: z.boolean().optional(),
    results: z.array(RecsItem),
  })
  .passthrough();
export type UserRecScoresResponse = z.infer<typeof UserRecScoresResponse>;

/** POST /api/rec-score/ with a list of businesses: Rec scores in one call. */
export const RecScoreBatchRequest = z
  .object({
    user: Uuid,
    businesses: z.array(IntId),
    category: Category,
    avg_only: z.boolean(),
    return_expected_percentiles: z.boolean(),
    allow_databusinessfloat_fallback: z.boolean(),
  })
  .passthrough();

export const RecScoreBatchResponse = z
  .object({
    results: z.array(
      z
        .object({
          business_id: IntId,
          /** The 0-10 Rec score. (`expected_percentile` here is a rank.) */
          expected_percentile_score: z.number().nullable().optional(),
          count: z.number().int().nullable().optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();
export type RecScoreBatchResponse = z.infer<typeof RecScoreBatchResponse>;

/** GET /api/cuisine/all-cuisines/ -- the cuisine names filters accept. */
export const CuisineListResponse = z
  .object({ results: z.array(z.object({ value: z.string() }).passthrough()) })
  .passthrough();
