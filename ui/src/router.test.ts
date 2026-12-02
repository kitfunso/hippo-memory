import { describe, expect, it } from "vitest";
import { DEFAULT_ORIGINS, LESSONS_ROUTE, type Route, parseHash, routeHash } from "./router";

describe("hash router", () => {
  const cases: [string, Route][] = [
    ["#/", { view: "health", projectKey: null, memoryId: null }],
    ["", { view: "health", projectKey: null, memoryId: null }],
    ["#/board", { view: "board" }],
    ["#/p/p%3Ahippo", { view: "health", projectKey: "p:hippo", memoryId: null }],
    ["#/p/global", { view: "health", projectKey: "global", memoryId: null }],
    ["#/p/p%3Ahippo/m/mem_1", { view: "health", projectKey: "p:hippo", memoryId: "mem_1" }],
    ["#/lessons", { view: "lessons", days: 7, origins: [...DEFAULT_ORIGINS] }],
    ["#/lessons?days=30", { view: "lessons", days: 30, origins: [...DEFAULT_ORIGINS] }],
    ["#/lessons?o=rule,mistake", { view: "lessons", days: 7, origins: ["rule", "mistake"] }],
    ["#/lessons?days=30&o=mistake,auto", { view: "lessons", days: 30, origins: ["mistake", "auto"] }],
    ["#/lessons?o=rule,mistake,written,teammate,auto", { view: "lessons", days: 7, origins: ["rule", "mistake", "written", "teammate", "auto"] }],
  ];

  it.each(cases)("parses %s", (hash, route) => {
    expect(parseHash(hash)).toEqual(route);
  });

  it.each(cases.filter(([hash]) => hash !== ""))("round-trips %s", (hash, route) => {
    expect(routeHash(route)).toBe(hash);
  });

  it("falls back to the overview for unknown or malformed hashes", () => {
    const overview = { view: "health", projectKey: null, memoryId: null };
    expect(parseHash("#/nope")).toEqual(overview);
    expect(parseHash("#/p")).toEqual(overview);
    expect(parseHash("#/p/%E0%A4%A")).toEqual(overview);
    expect(parseHash("#/p/a/x/b")).toEqual(overview);
    expect(parseHash("#/board/extra")).toEqual(overview);
  });

  it("falls back to the default window and kinds for bad lessons values", () => {
    const defaults = { view: "lessons", days: 7, origins: [...DEFAULT_ORIGINS] };
    for (const hash of ["#/lessons?days=8", "#/lessons?days=", "#/lessons?o=foo", "#/lessons?o=", "#/lessons?o=rule,foo", "#/lessons?o=rule,rule", "#/lessons?days=x&o=y&z"]) {
      expect(parseHash(hash)).toEqual(defaults);
    }
    expect(parseHash("#/lessons?days=30&o=foo")).toEqual({ ...defaults, days: 30 });
  });

  it("sends a lessons path with more segments to the overview, and leaves other routes' queries alone", () => {
    const overview = { view: "health", projectKey: null, memoryId: null };
    expect(parseHash("#/lessons/extra")).toEqual(overview);
    expect(parseHash("#/lessons?days=30/extra")).toEqual(overview);
    expect(parseHash("#/board?days=30")).toEqual(overview);
    expect(parseHash("#/p/a?x=1")).toEqual({ view: "health", projectKey: "a?x=1", memoryId: null });
  });

  it("writes the kinds in chip order and leaves defaults out of the hash", () => {
    expect(routeHash({ view: "lessons", days: 7, origins: ["teammate", "written", "mistake", "rule"] })).toBe("#/lessons");
    expect(routeHash(LESSONS_ROUTE)).toBe("#/lessons");
    expect(routeHash({ view: "lessons", days: 30, origins: ["auto", "rule"] })).toBe("#/lessons?days=30&o=rule,auto");
    expect(routeHash({ view: "lessons", days: 7, origins: ["rule", "mistake", "written", "teammate", "auto"] })).toBe(
      "#/lessons?o=rule,mistake,written,teammate,auto",
    );
  });

  it("reads kinds given in any order", () => {
    expect(parseHash("#/lessons?o=auto,rule")).toEqual({ view: "lessons", days: 7, origins: ["rule", "auto"] });
  });

  it("encodes keys that hold slashes or colons", () => {
    const route: Route = { view: "health", projectKey: "p:a/b", memoryId: "x y" };
    expect(parseHash(routeHash(route))).toEqual(route);
  });
});
