/**
 * Agent-facing tools for finding places with scores. Designed so the common
 * questions take one call: "good Japanese near X I haven't tried", "is X any
 * good", "which of my Want to Try are best around here", "what has Sam
 * been to". Every place comes back in the same compact shape (places/shape.ts).
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Category } from "@beli/contract";
import { z } from "zod";
import { AppContext, fail, guard, ok } from "../context.js";
import {
  boundsAround,
  filterBusinesses,
  hoursLines,
  isUuid,
  matchCuisines,
  parseNear,
  priceCodes,
  resolvePerson,
  round1,
  toPlace,
  type BusinessLike,
  type LatLng,
  type Member,
  type Place,
} from "../places/shape.js";

const CATEGORY = {
  restaurant: "RES",
  bar: "BAR",
  coffee: "COFFEE",
  bakery: "BAKERY",
  dessert: "DESSERT",
  other: "OTHER",
} as const satisfies Record<string, Category>;

const categoryInput = z
  .enum(["restaurant", "bar", "coffee", "bakery", "dessert", "other"])
  .default("restaurant")
  .describe("Kind of place. Default restaurant.");

const areaInputs = {
  near: z
    .string()
    .optional()
    .describe('Centre point as "lat,lng", e.g. "40.6782,-73.9442". Use your own knowledge of where a neighborhood, landmark or address is.'),
  radius_mi: z
    .number()
    .positive()
    .max(25)
    .optional()
    .describe("With near: roughly how far out to look, in miles (a square, so corners reach ~1.4x). Default 1. Every result has distance_mi."),
  neighborhood: z
    .string()
    .optional()
    .describe('Beli neighborhood name, e.g. "Park Slope", "West Village".'),
  city: z.string().optional().describe('Beli city name, e.g. "New York, NY", "Seattle, WA".'),
  cuisine: z
    .array(z.string())
    .optional()
    .describe('Any of these cuisines, e.g. ["Japanese"] or ["Pizza", "Italian"]. Unknown names are rejected with suggestions.'),
};

const PLACE_FIELDS =
  "Each place: id, name, rec_score (0-10, Beli's prediction of how much the user will like it; " +
  "the score on the app's Recs page), rating_count (how many Beli members rated it), " +
  "neighborhood, city, cuisines, price, distance_mi (when near is given), link.";

type Row = { business: BusinessLike };

export function registerPlaceTools(server: McpServer, ctx: AppContext): void {
  const pause = () => ctx.throttle();

  async function cuisinesOrError(requested?: string[]): Promise<string[] | string | undefined> {
    if (!requested?.length) return undefined;
    await pause();
    const { matched, unknown } = matchCuisines(requested, await ctx.client.allCuisines());
    if (unknown.length) {
      return (
        "Unknown cuisine: " +
        unknown
          .map((u) =>
            u.did_you_mean.length ? `"${u.name}" (did you mean ${u.did_you_mean.map((d) => `"${d}"`).join(", ")}?)` : `"${u.name}"`,
          )
          .join("; ") +
        ". Use Beli's cuisine names, e.g. Japanese, Sushi, Ramen, Italian, Pizza, Mexican, Thai, Korean, Chinese, Indian, Mediterranean."
      );
    }
    return matched;
  }

  /** Ids of places on your Been and Want to Try for a category; best effort. */
  async function yourLists(category: Category) {
    const been = new Set<number>();
    const wtt = new Set<number>();
    try {
      await pause();
      for (const r of (await ctx.client.getBeen(category)).results) been.add(r.business.id);
      await pause();
      for (const rows of Object.values(await ctx.client.getWantToTry(category))) {
        for (const r of rows) wtt.add(r.business.id);
      }
    } catch {
      return null;
    }
    return { been, wtt };
  }

  async function personOrError(person: string): Promise<Member | string> {
    if (isUuid(person)) return { id: person.trim(), username: person.trim() };
    await pause();
    const res = await ctx.client.searchMembers(person.trim().replace(/^@/, ""));
    const members: Member[] = res.results.map((m) => ({
      id: m.id,
      username: m.username,
      full_name: m.full_name ?? null,
      following: m.following,
    }));
    if (!members.length) return `No Beli member matches "${person}". Try their username.`;
    const r = resolvePerson(person, members);
    if ("person" in r) return r.person;
    return (
      `"${person}" matches several members; call again with one of these usernames as person:\n` +
      r.candidates
        .map((m) => `- ${m.username}${m.full_name ? ` (${m.full_name})` : ""}${m.following ? ", you follow them" : ""}`)
        .join("\n")
    );
  }

  // ------------------------------------------------------------------ find_places
  server.registerTool(
    "find_places",
    {
      title: "Find places near an area, ranked by score",
      description:
        "The main search: places in an area ranked by Rec score, as on the Beli app's Recs page. " +
        "Use for any 'where should I eat/drink' question. Give the area as near (+ radius_mi) " +
        "or neighborhood and/or city; filter by cuisine, max_price, open_now, not_been. " +
        "Places the user has been to or saved are marked (you_have_been, on_your_want_to_try), " +
        "not hidden, unless not_been is set. " +
        PLACE_FIELDS +
        " For hours, website or the all-members average score, follow up with place_details.",
      inputSchema: {
        ...areaInputs,
        category: categoryInput,
        max_price: z.enum(["$", "$$", "$$$", "$$$$"]).optional().describe("Most expensive price level to include."),
        open_now: z.boolean().optional().describe("Only places open right now."),
        not_been: z.boolean().optional().describe("Only places the user has not been to."),
        sort: z
          .enum(["score", "distance", "trending"])
          .default("score")
          .describe("score (default), distance (needs near) or trending."),
        limit: z.number().int().min(1).max(50).default(15),
        page: z.number().int().min(1).default(1).describe("For more results; see has_more."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard(async (a) => {
      if (!a.near && !a.neighborhood && !a.city) {
        return fail("Give an area: near (\"lat,lng\"), neighborhood, or city.");
      }
      if (a.sort === "distance" && !a.near) return fail('sort "distance" needs near ("lat,lng").');
      let centre: LatLng | undefined;
      try {
        centre = a.near ? parseNear(a.near) : undefined;
      } catch (e) {
        return fail((e as Error).message);
      }
      const cuisines = await cuisinesOrError(a.cuisine);
      if (typeof cuisines === "string") return fail(cuisines);
      const category = CATEGORY[a.category];

      const filters: Array<{ key: string; value: Array<string | number> | boolean }> = [];
      if (cuisines?.length) filters.push({ key: "CUISINE", value: cuisines });
      if (a.neighborhood) filters.push({ key: "NEIGHBORHOOD", value: [a.neighborhood] });
      if (a.city) filters.push({ key: "CITY", value: [a.city] });
      if (a.max_price) filters.push({ key: "PRICECODE", value: priceCodes(a.max_price) });
      if (a.open_now) filters.push({ key: "OPEN_NOW", value: true });
      if (a.not_been) filters.push({ key: "HASBEEN", value: false });

      await pause();
      const res = await ctx.client.userRecScores({
        category,
        page: a.page,
        page_size: a.limit,
        sort_method: a.sort === "distance" ? "Distance" : a.sort === "trending" ? "Trending" : "Score",
        coords: centre ? `${centre.lat},${centre.lng}` : null,
        filters,
        bounds: centre ? boundsAround(centre, a.radius_mi ?? 1) : null,
        for_map_view: false,
        ...(centre ? {} : { location_permission_disabled: true }),
      });
      const mine = await yourLists(category);
      const places = res.results.map((r) =>
        toPlace(r.business, {
          rec_score: r.expected_percentile,
          rating_count: r.count,
          ...(centre ? { distance_mi: r.distance_mi } : {}),
          ...(mine
            ? { you_have_been: mine.been.has(r.business_id), on_your_want_to_try: mine.wtt.has(r.business_id) }
            : {}),
        }),
      );
      const out: Record<string, unknown> = {
        total_matching: res.count,
        page: res.page,
        has_more: !res.is_last_page,
        scores_personalized: res.personalized ?? null,
        places,
      };
      if (!places.length) {
        out.hint = a.neighborhood || a.city
          ? "No matches. Neighborhood and city must be Beli's exact names; try near with coordinates instead, a bigger radius_mi, or fewer filters."
          : "No matches. Try a bigger radius_mi or fewer filters.";
      }
      return ok(out);
    }),
  );

  // ------------------------------------------------------------------ lookup_place
  server.registerTool(
    "lookup_place",
    {
      title: "Look up a place by name",
      description:
        "Find a specific place by name, e.g. to answer 'is X any good?'. Returns up to 5 matches " +
        "with id, name, address, rec_score and rating_count (see find_places). Pass city or near " +
        "to pick the right location of a chain. Use the id with place_details, save_place.",
      inputSchema: {
        name: z.string().describe("Place name, e.g. \"Lilia\"."),
        city: z.string().optional().describe('e.g. "Brooklyn, NY".'),
        near: z.string().optional().describe('"lat,lng" to bias results.'),
        category: categoryInput,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard(async ({ name, city, near, category }) => {
      if (near) {
        try {
          parseNear(near);
        } catch (e) {
          return fail((e as Error).message);
        }
      }
      await pause();
      const { predictions } = await ctx.client.searchPlaces(name, city ?? "", near ?? " ");
      const top = predictions.slice(0, 5);
      const ids = top.map((p) => p.business).filter((b): b is number => typeof b === "number");
      const scores = ids.length ? await ctx.client.recScoresFor(ids, CATEGORY[category], pause) : new Map();
      const matches = top.map((p) => {
        const id = typeof p.business === "number" ? p.business : null;
        const s = id != null ? scores.get(id) : undefined;
        return {
          id,
          name: p.structured_formatting?.main_text ?? null,
          address: p.structured_formatting?.secondary_text ?? null,
          rec_score: round1(s?.rec_score),
          rating_count: s?.rating_count ?? null,
          ...(id == null ? { note: "Not on Beli yet, so no scores." } : {}),
        };
      });
      return ok(matches.length ? { matches } : { matches, hint: "No matches; check the spelling or add city." });
    }),
  );

  // ------------------------------------------------------------------ place_details
  server.registerTool(
    "place_details",
    {
      title: "Details and scores for one place",
      description:
        "Everything about one place by id (from find_places, lookup_place or get_list): " +
        "rec_score, avg_score (0-10 average across all Beli members), rating_count, hours " +
        "and open_now, website, phone, whether it takes reservations or delivers, and its Beli link.",
      inputSchema: {
        id: z.number().int().describe("Beli place id."),
        category: categoryInput,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard(async ({ id, category }) => {
      await pause();
      const detail = await ctx.client.businessById(id);
      const list = (detail as { results?: unknown[] }).results;
      const b = (Array.isArray(list) ? list[0] : detail) as
        | (BusinessLike & Record<string, unknown>)
        | undefined;
      if (!b) return fail(`No place with id ${id}.`);
      const scores = await ctx.client.businessScores(id, pause);
      const hoursNow = b.hours_now as { open_now?: boolean | null } | undefined;
      return ok({
        ...toPlace(b, { rec_score: scores.rec_score, rating_count: scores.rating_count }),
        avg_score: scores.avg_score,
        status: b.status ?? null,
        open_now: hoursNow?.open_now ?? null,
        hours: hoursLines(b.businessHoursConfig),
        website: b.website ?? null,
        phone: b.phone_number ?? null,
        takes_reservations: b.has_res_links ?? null,
        delivers: b.has_delivery_links ?? null,
        lat: b.lat ?? null,
        lng: b.lng ?? null,
        category: CATEGORY[category],
      });
    }),
  );

  // ------------------------------------------------------------------ get_list
  server.registerTool(
    "get_list",
    {
      title: "Been or Want to Try list, yours or a friend's",
      description:
        "Read a Been or Want to Try list: the user's own, or a friend's with person (a name " +
        "or username, e.g. \"Sam\" or \"samlee\"; people the user follows win ties). " +
        "Optionally narrowed by area and cuisine like find_places. Been places carry " +
        "been.score (the list owner's own 0-10 score) and been.last_visit; every returned " +
        "place also has rec_score and rating_count for the user. Sort by score (been: the " +
        "owner's score; want_to_try: rec_score), distance (needs near) or recent (been only).",
      inputSchema: {
        list: z.enum(["been", "want_to_try"]),
        person: z.string().optional().describe("Whose list; omit for the user's own."),
        category: categoryInput,
        ...areaInputs,
        radius_mi: areaInputs.radius_mi.describe("With near: only places within this many miles."),
        sort: z.enum(["score", "distance", "recent"]).default("score"),
        limit: z.number().int().min(1).max(100).default(25),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard(async (a) => {
      if (a.sort === "distance" && !a.near) return fail('sort "distance" needs near ("lat,lng").');
      if (a.sort === "recent" && a.list !== "been") return fail('sort "recent" is for the been list.');
      let centre: LatLng | undefined;
      try {
        centre = a.near ? parseNear(a.near) : undefined;
      } catch (e) {
        return fail((e as Error).message);
      }
      const cuisines = await cuisinesOrError(a.cuisine);
      if (typeof cuisines === "string") return fail(cuisines);
      let owner: Member | undefined;
      if (a.person) {
        const p = await personOrError(a.person);
        if (typeof p === "string") return fail(p);
        owner = p;
      }
      const category = CATEGORY[a.category];
      const filter = {
        cuisines,
        neighborhood: a.neighborhood,
        city: a.city,
        near: centre,
        radiusMi: centre ? a.radius_mi : undefined,
      };

      let rows: Array<Row & { score?: number | null; latest_visit_date?: string | null; distance_mi?: number }>;
      await pause();
      if (a.list === "been") {
        const res = await ctx.client.getBeen(category, owner?.id);
        rows = filterBusinesses(res.results as typeof rows, filter);
      } else {
        const res = await ctx.client.getWantToTry(category, owner?.id);
        rows = filterBusinesses(Object.values(res).flat() as typeof rows, filter);
      }
      const total = rows.length;

      // Scores for want_to_try are needed before sorting; for been, only for what is returned.
      let scores = new Map<number, { rec_score: number | null; rating_count: number | null }>();
      const byScore = (x: number | null | undefined) => (typeof x === "number" ? x : -1);
      if (a.list === "want_to_try" && a.sort === "score" && rows.length) {
        scores = await ctx.client.recScoresFor(rows.map((r) => r.business.id), category, pause);
        rows.sort((x, y) => byScore(scores.get(y.business.id)?.rec_score) - byScore(scores.get(x.business.id)?.rec_score));
      } else if (a.sort === "distance") {
        rows.sort((x, y) => (x.distance_mi ?? Infinity) - (y.distance_mi ?? Infinity));
      } else if (a.sort === "recent") {
        rows.sort((x, y) => String(y.latest_visit_date ?? "").localeCompare(String(x.latest_visit_date ?? "")));
      } else {
        rows.sort((x, y) => byScore(y.score) - byScore(x.score));
      }
      rows = rows.slice(0, a.limit);
      if (!scores.size && rows.length) {
        scores = await ctx.client.recScoresFor(rows.map((r) => r.business.id), category, pause);
      }

      const places: Place[] = rows.map((r) => {
        const s = scores.get(r.business.id);
        return toPlace(r.business, {
          rec_score: s?.rec_score,
          rating_count: s?.rating_count,
          ...(centre ? { distance_mi: r.distance_mi } : {}),
          ...(a.list === "been"
            ? { been: { score: round1(r.score), last_visit: r.latest_visit_date ?? null } }
            : {}),
        });
      });
      return ok({
        owner: owner ? { username: owner.username, name: owner.full_name ?? null } : "you",
        list: a.list,
        total_matching: total,
        places,
      });
    }),
  );

  // ------------------------------------------------------------------ find_person
  server.registerTool(
    "find_person",
    {
      title: "Find a Beli member",
      description:
        "Search Beli members by name or username. Returns id, username, name and whether the " +
        "user follows them, followed people first. get_list accepts a name directly, so this is " +
        "only needed when a name is ambiguous.",
      inputSchema: { query: z.string() },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard(async ({ query }) => {
      await pause();
      const res = await ctx.client.searchMembers(query.trim().replace(/^@/, ""));
      const people = res.results
        .map((m) => ({ id: m.id, username: m.username, name: m.full_name ?? null, you_follow: !!m.following }))
        .sort((x, y) => Number(y.you_follow) - Number(x.you_follow))
        .slice(0, 10);
      return ok({ people });
    }),
  );

  // ------------------------------------------------------------------ save / unsave
  server.registerTool(
    "save_place",
    {
      title: "Save to Want to Try",
      description: "Add a place (by id) to the user's Want to Try list. WRITE.",
      inputSchema: { id: z.number().int(), category: categoryInput, confirm: z.boolean().optional() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard(async ({ id, category, confirm }) => {
      ctx.assertWrite(confirm);
      await pause();
      await ctx.client.bookmark({ businessId: id, category: CATEGORY[category] });
      return ok({ saved: id, list: "want_to_try" });
    }),
  );

  server.registerTool(
    "unsave_place",
    {
      title: "Remove from Want to Try",
      description: "Remove a place (by id) from the user's Want to Try list. WRITE.",
      inputSchema: { id: z.number().int(), category: categoryInput, confirm: z.boolean().optional() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    guard(async ({ id, category, confirm }) => {
      ctx.assertWrite(confirm);
      await pause();
      await ctx.client.unbookmark({ businessId: id, category: CATEGORY[category] });
      return ok({ removed: id, list: "want_to_try" });
    }),
  );
}
