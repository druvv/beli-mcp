import { describe, expect, it } from "vitest";
import {
  boundsAround,
  distanceMi,
  filterBusinesses,
  hoursLines,
  matchCuisines,
  parseNear,
  priceCodes,
  resolvePerson,
  toPlace,
} from "../places/shape.js";

const KNOWN = ["Japanese", "Sushi", "Ramen", "Italian", "Pizza", "Mexican", "Thai", "Middle Eastern", "Bagels"];

describe("place helpers", () => {
  it("parses near and explains a bad one", () => {
    expect(parseNear(" 40.6782, -73.9442 ")).toEqual({ lat: 40.6782, lng: -73.9442 });
    expect(() => parseNear("Park Slope")).toThrow(/lat,lng/);
    expect(() => parseNear("140,10")).toThrow();
  });

  it("builds a box roughly radius miles each way", () => {
    const c = { lat: 40.68, lng: -73.97 };
    const b = boundsAround(c, 1);
    expect(distanceMi(c, { lat: b.northLatitude, lng: c.lng })).toBeCloseTo(1, 1);
    expect(distanceMi(c, { lat: c.lat, lng: b.eastLongitude })).toBeCloseTo(1, 1);
    expect(b.westLongitude).toBeLessThan(b.eastLongitude);
  });

  it("turns a max price into every code up to it", () => {
    expect(priceCodes("$")).toEqual([1]);
    expect(priceCodes("$$$")).toEqual([1, 2, 3]);
    expect(() => priceCodes("cheap")).toThrow(/max_price/);
  });

  it("matches cuisines loosely and suggests for unknown ones", () => {
    const r = matchCuisines(["japanese", "pizzas", "middle-eastern", "Sushis"], KNOWN);
    expect(r.matched).toEqual(["Japanese", "Pizza", "Middle Eastern", "Sushi"]);
    expect(r.unknown).toEqual([]);
    const bad = matchCuisines(["Japenese", "Bagel shop", "Zzzzzz"], KNOWN);
    expect(bad.matched).toEqual([]);
    expect(bad.unknown[0]).toEqual({ name: "Japenese", did_you_mean: ["Japanese"] });
    expect(bad.unknown[1]!.did_you_mean).toContain("Bagels");
    expect(bad.unknown[2]!.did_you_mean).toEqual([]);
  });

  it("filters list rows by area and cuisine and adds distance", () => {
    const rows = [
      { business: { id: 1, name: "A", neighborhood: "Park Slope", city: "New York, NY", cuisines: ["Japanese"], lat: 40.677, lng: -73.98 } },
      { business: { id: 2, name: "B", neighborhood: "West Village", city: "New York, NY", cuisines: ["Italian"], lat: 40.735, lng: -74.0 } },
      { business: { id: 3, name: "C", neighborhood: "park slope", city: "New York, NY", cuisines: ["Pizza"], lat: 40.67, lng: -73.98 } },
    ];
    expect(filterBusinesses(rows, { neighborhood: "Park Slope" }).map((r) => r.business.id)).toEqual([1, 3]);
    expect(filterBusinesses(rows, { cuisines: ["japanese"] }).map((r) => r.business.id)).toEqual([1]);
    const near = filterBusinesses(rows, { near: { lat: 40.68, lng: -73.975 }, radiusMi: 1 });
    expect(near.map((r) => r.business.id)).toEqual([1, 3]);
    expect(near[0]!.distance_mi).toBeLessThan(1);
  });

  it("resolves a person: exact username, then the one followed match", () => {
    const people = [
      { id: "1", username: "samjones", full_name: "SJ" },
      { id: "2", username: "samlee", full_name: "Sam Lee", following: true },
      { id: "3", username: "SamBG", full_name: "Sammy" },
    ];
    expect(resolvePerson("sam", people)).toEqual({ person: people[1] });
    expect(resolvePerson("@SamBG", people)).toEqual({ person: people[2] });
    const r = resolvePerson("sa", [people[0]!, people[2]!]);
    expect("candidates" in r && r.candidates.length).toBe(2);
  });

  it("shapes a place compactly", () => {
    const p = toPlace(
      { id: 5183, name: "Ramen DANBO", neighborhood: "Park Slope", city: "New York, NY", cuisines: ["Ramen"], price: 2, quick_link: "https://beliapp.co/x" },
      { rec_score: 8.5038, rating_count: 4540, distance_mi: 0.3333 },
    );
    expect(p).toEqual({
      id: 5183, name: "Ramen DANBO", rec_score: 8.5, rating_count: 4540, neighborhood: "Park Slope",
      city: "New York, NY", cuisines: ["Ramen"], price: "$$", distance_mi: 0.3, link: "https://beliapp.co/x",
    });
  });

  it("renders hours lines", () => {
    expect(hoursLines({ hours: [{ day: "Monday", hours: ["11 AM - 3 PM", "5 PM - 10 PM"] }, { day: "Tuesday", hours: [] }] }))
      .toEqual(["Monday: 11 AM - 3 PM, 5 PM - 10 PM", "Tuesday: Closed"]);
    expect(hoursLines(null)).toBeNull();
  });
});
