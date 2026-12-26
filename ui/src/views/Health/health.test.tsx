/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { BAND_NAME, BAND_RGB } from "./canvas/riskColor";
import { DecayCard } from "./DecayCard";

describe("T10: token coverage", () => {
  // Vite reads the sources, so the ui project needs no Node types (CI installs ui/ alone).
  const sources = import.meta.glob<string>(["../../**/*.{css,ts,tsx}", "!../../**/*.test.{ts,tsx}"], { query: "?raw", import: "default", eager: true });
  const tokens = sources["../../tokens.css"] ?? "";

  it("defines every var(--x) used under ui/src in tokens.css :root, in the same rule, or inline from a component", () => {
    const names = (text: string) => [...text.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]);
    const root = new Set(names(/:root\s*\{([^}]*)\}/.exec(tokens)?.[1] ?? ""));
    const files = Object.keys(sources);
    const inline = new Set<string>();
    for (const file of files.filter((f) => /\.tsx?$/.test(f))) {
      for (const m of sources[file].matchAll(/["'](--[a-z0-9-]+)["']/g)) inline.add(m[1]);
    }
    const missing: string[] = [];
    let used = 0;
    for (const file of files) {
      const text = sources[file];
      const rules = file.endsWith(".css") ? [...text.matchAll(/[^{}]+\{([^{}]*)\}/g)].map((m) => m[1]) : [text];
      for (const body of rules) {
        const own = new Set(file.endsWith(".css") ? names(body) : []);
        for (const m of body.matchAll(/var\((--[a-z0-9-]+)/g)) {
          used++;
          if (!root.has(m[1]) && !own.has(m[1]) && !inline.has(m[1])) missing.push(`${m[1]} in ${file}`);
        }
      }
    }
    expect(missing).toEqual([]);
    expect(root.size).toBeGreaterThan(10);
    expect(used).toBeGreaterThan(10);
  });

  it("defines every token in tokens.css exactly once at :root", () => {
    const names = [...tokens.matchAll(/^\s*(--[a-z0-9-]+)\s*:/gm)].map((m) => m[1]);
    expect(names.length).toBeGreaterThan(10);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe("tablet header", () => {
  it("gives the search a second row from 761 to 1023 px, so Refresh stays on the screen", () => {
    // jsdom lays nothing out, so the rule text is the check.
    const css = import.meta.glob<string>("./health.css", { query: "?raw", import: "default", eager: true })["./health.css"] ?? "";
    const block = css.split("@media (min-width: 761px) and (max-width: 1023px) {")[1]?.split("\n}")[0] ?? "";
    expect(block).toMatch(/\.top \{[^}]*flex-wrap: wrap;/);
    expect(block).toMatch(/\.top-break \{[^}]*flex: 0 0 100%;/);
  });
});

describe("decay outlook", () => {
  it("paints each band in the colour the map legend gives it", () => {
    const row: [number, number, number] = [1, 1, 1];
    const { container } = render(<DecayCard decay={{ now: row, in7d: row, in30d: row, pinned: 0 }} />);
    const heads = [...container.querySelectorAll(".hd")].map((h) => h.textContent ?? "");
    const bars = [...container.querySelectorAll<HTMLElement>(".dbar i")].slice(0, 3);
    expect(heads).toEqual(["Strong", "Fading", "At risk"]);
    expect(bars.map((b) => b.style.background)).toEqual(heads.map((h) => `rgb(${BAND_RGB[BAND_NAME.indexOf(h)].join(", ")})`));
  });
});
