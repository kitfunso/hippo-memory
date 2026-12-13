import { describe, expect, it } from "vitest";
import { HOME_CAMERA, fitCam, pinchOf, pinchStep, zoomAt } from "./camera";
import { squarify } from "./squarify";

describe("squarify", () => {
  it("fills the box exactly and keeps areas proportional to values", () => {
    const vals = [60, 30, 20, 10, 5];
    const rects = squarify(vals, 0, 0, 400, 200);
    const area = rects.reduce((s, r) => s + r.w * r.h, 0);
    expect(area).toBeCloseTo(400 * 200, 3);
    const total = vals.reduce((a, b) => a + b, 0);
    rects.forEach((r, i) => expect((r.w * r.h) / (400 * 200)).toBeCloseTo(vals[i] / total, 6));
  });
});

describe("camera", () => {
  const W = 800;
  const H = 400;

  it("zoomAt keeps the layout point under the cursor fixed", () => {
    const cam = zoomAt(HOME_CAMERA, 2, 300, 150, W, H);
    expect(cam.k).toBe(2);
    expect((300 - cam.x) / cam.k).toBeCloseTo(300, 6);
    expect((150 - cam.y) / cam.k).toBeCloseTo(150, 6);
  });

  it("fitCam centres a tile", () => {
    const t = { x: 100, y: 50, w: 200, h: 100 };
    const cam = fitCam(t, W, H);
    expect(cam.k).toBe(4);
    expect(t.x * cam.k + cam.x + (t.w * cam.k) / 2).toBeCloseTo(W / 2, 6);
    expect(t.y * cam.k + cam.y + (t.h * cam.k) / 2).toBeCloseTo(H / 2, 6);
  });
});

describe("pinchStep", () => {
  const W = 800;
  const H = 400;

  it("zooms by the spread ratio about the pinch centre", () => {
    const prev = pinchOf(300, 200, 500, 200);
    const next = pinchOf(250, 200, 550, 200);
    const { cam } = pinchStep(HOME_CAMERA, prev, next, W, H);
    expect(cam.k).toBeCloseTo(1.5, 6);
    expect((400 - cam.x) / cam.k).toBeCloseTo(400, 6);
  });
});
