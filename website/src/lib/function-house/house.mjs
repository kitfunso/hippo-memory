// The building without its machines: earth, floors, walls, roof, lifts, the belt and the road the memory cards take.
import { box, ext, F, T, r, ln, t, face, seg, cyl, pt, rod, round, HUES, light } from './iso.mjs';
export const D = 66, S = 95, G = 0, UP = S, TOP = 2 * S, B = -S, SL = 11;
const CUT = '#0a1217', CUT2 = '#060b0f';

// Rooms in the order of the groups: x from-to, floor height, the colour of their light. No two neighbours share one.
export const rooms = [
  { x: [4, 288], z: G, hue: 'mt' }, { x: [292, 576], z: G, hue: 'cy' }, { x: [580, 866], z: G, hue: 'co' },
  { x: [616, 866], z: UP, hue: 'cy' }, { x: [324, 612], z: UP, hue: 'mt' }, { x: [28, 320], z: UP, hue: 'co' },
  { x: [28, 244], z: TOP, hue: 'cy' }, { x: [248, 546], z: TOP, hue: 'co' }, { x: [520, 866], z: B, hue: 'mt', wide: true }, // Its machines are twice as wide.
];
const front = (x0, x1, z0, z1, y, fill, at) => face([[x0, y, z0], [x1, y, z0], [x1, y, z1], [x0, y, z1]], fill, at);
const floorAt = (x0, x1, z, fill, at) => face([[x0, 0, z], [x1, 0, z], [x1, D, z], [x0, D, z]], fill, at);
const left = (x, y0, y1, z0, z1, fill, at) => face([[x, y0, z0], [x, y1, z0], [x, y1, z1], [x, y0, z1]], fill, at);

/** A pool of light on the floor, cut at the wall and at both ends of the room. */
const pool = (cx, z, rx, ry, x0, x1, fill) => face(round(cx, 22, 1, 44).map(([u, v]) => [Math.min(x1, Math.max(x0, cx + (u - cx) * rx)), Math.min(D, Math.max(0, 22 + (v - 22) * ry)), z]), fill);
/** The same light on the wall behind: narrow at the lamp, wide at the floor. */
const cone = (cx, z, top, foot, x0, x1, fill) => face([[cx - foot, z], [cx - top, z + S - SL], [cx + top, z + S - SL], [cx + foot, z]].map(([x, v]) => [Math.min(x1, Math.max(x0, x)), 0, v]), fill);
function room(R) {
  const [a, b] = R.x, z = R.z, h = S - SL, n = R.wide ? 3 : Math.round((b - a) / 95), w = b - a, { wall, floor, edge } = HUES[R.hue];
  let s = front(a, b, z, z + h, 0, wall[1]) + floorAt(a, b, z, floor[1]);
  const lamps = Array.from({ length: n }, (_, j) => a + ((j + 0.5) * w) / n);
  for (const x of lamps) s += cone(x, z, 12, 44, a, b, wall[2]) + cone(x, z, 7, 25, a, b, wall[3]) + pool(x, z, 46, 34, a, b, floor[2]) + pool(x, z, 28, 21, a, b, floor[3]);
  for (let x = a + 40; x < b - 8; x += 40) s += seg([[x, 0, z], [x, D, z]], 'q');
  for (const x of lamps) s += seg([[x, 24, z + h], [x, 24, z + h - 7]], 'g') + face([[x - 5, 24, z + 68], [x + 5, 24, z + 68], [x + 2, 24, z + 74], [x - 2, 24, z + 74]], '#0b1319') + `<ellipse cx=${pt(x, 24, z + 68)[0]} cy=${pt(x, 24, z + 68)[1]} rx=46 ry=13 fill=${edge} />`;
  return s;
}
/** The stage light of one machine that stands on x 0 to w. l and r say how far the room goes on either side. */
export function bay(w, l, r, hue) {
  const { wall, floor, edge } = HUES[hue], c = w / 2, q = w / 34, x0 = -Math.min(l, 34), x1 = w + Math.min(r, 34);
  return cone(c, 0, 13 * q, 34 * q, x0, x1, wall[2]) + cone(c, 0, 8 * q, 23 * q, x0, x1, wall[3]) + pool(c, 0, 40 * q, 34, x0, x1, floor[2]) + pool(c, 0, 27 * q, 25, x0, x1, floor[3])
    + face([[c - 7, 24, 74], [c + 7, 24, 74], [c + 3, 24, 82], [c - 3, 24, 82]], '#0b1319') + `<ellipse cx=${pt(c, 24, 74)[0]} cy=${pt(c, 24, 74)[1]} rx=64 ry=18 fill=${edge} />`;
}
/** The stub of a wall between two rooms, cut on a slope so nothing behind it is lost. */
const stub = (x, z) => { const p = [[0, 0], [24, 0], [24, 5], [9, S - SL], [0, S - SL]].map(([y, v]) => [y, v + z]); return ext('x', p, x, x + 4, 'bm', 0) + face([[x, 24, z], [x + 4, 24, z], [x + 4, 24, z + 5], [x, 24, z + 5]], CUT) + face([[x, 24, z + 5], [x + 4, 24, z + 5], [x + 4, 9, z + S - SL], [x, 9, z + S - SL]], CUT) + seg([[x, 24, z], [x, 24, z + 5], [x, 9, z + S - SL]], 'g'); };
/** The names of the rooms, printed on the edges of their floors. */
export const signs = (names) => rooms.map((R, i) => F(R.x[0] + 2, D, R.z, t(0, 8.3, names[i], 8.8, '#cfe3e8', 'class=w '))).join('');
const slab = (x0, x1, z, y0 = -4) => left(x0, y0, D, z - SL, z, CUT2) + front(x0, x1, z - SL, z, D, CUT);
/** Works roof: teeth with a lit pane on their upright side. */
function saw(x0, x1, n, z) {
  const w = (x1 - x0) / n; let s = box(x0, -4, z - SL, x1 - x0, D + 4, SL, 'bm', 0) + front(x0, x1, z - SL, z, D, CUT);
  for (let i = n - 1; i >= 0; i--) {
    const a = x0 + i * w, b = a + w, h = 21;
    s += face([[a, -4, z + h], [b, -4, z], [b, D, z], [a, D, z + h]], '#142530') + left(a, -4, D, z, z + h, '#0b2024');
    for (let j = 0; j < 4; j++) s += left(a, -1 + j * 16.6, 12.6 + j * 16.6, z + 3.4, z + h - 3, j === 1 || j === 2 ? '#8ff5e6' : '#4fc9bc');
    s += face([[a, D, z], [b, D, z], [a, D, z + h]], '#0a1218') + seg([[b, -4, z], [a, -4, z + h], [a, D, z + h], [b, D, z]], 'v');
  }
  return s;
}
function earth() {
  let s = F(-190, D, -SL, r(0, 0, 712, 74, 'url(#fk-e)')) + F(518, D, B - SL, r(0, 0, 392, 40, 'url(#fk-e)'));
  for (const [x, y, w] of [[-150, 17, 210], [20, 31, 260], [120, 16, 160], [300, 24, 190], [330, 42, 120], [-90, 44, 130]]) s += F(x, D, -SL, ln([[0, y], [w * 0.3, y + 2], [w * 0.62, y - 1], [w, y + 1]], '#5a7482', 0.45, 'opacity=.45 '));
  for (const x of [26, 150, 292, 436]) s += F(x, D, -SL, r(0, 0, 14, 58, 'url(#fk-p)'), ln([[0, 0], [0, 54]], '#9fb6c0', 0.35, 'opacity=.3 '));
  return s;
}
/** Everything behind the machines. */
export function shell() {
  const at = (z) => rooms.filter((R) => R.z === z).map(room).join('');
  const end = (z, x) => left(x, -4, 0, z, z + S - SL, CUT2) + front(x, x, z, z, 0, CUT);
  light('mt'); let s = earth();
  // road and doorstep
  s += box(-190, 44, -6, 190, 22, 6, 'bm', 0) + seg([[-190, 66, 0], [0, 66, 0]], 'v');
  // basement
  s += front(866, 910, B, S * 2 - SL, 0, '#081214') + floorAt(866, 910, B, HUES.mt.floor[0]) + at(B) + left(516, -4, D, B, -SL, '#060b0f') + front(516, 520, B, -SL, D, CUT) + slab(516, 910, B);
  // ground, first and top floor
  s += floorAt(0, 910, G, '#0a1318') + at(G) + stub(288, G) + stub(576, G) + end(G, 0) + slab(0, 910, G);
  s += floorAt(0, 910, UP, '#0a1318') + front(0, 28, UP, UP + S - SL, 0, HUES.co.wall[1]) + floorAt(0, 28, UP, HUES.co.floor[1]) + at(UP) + stub(612, UP) + stub(320, UP) + end(UP, 0) + slab(0, 910, UP);
  s += saw(548, 868, 3, TOP + 0.01);
  s += floorAt(0, 552, TOP, '#0a1318') + front(0, 28, TOP, TOP + S - SL, 0, HUES.cy.wall[1]) + floorAt(0, 28, TOP, HUES.cy.floor[1]) + at(TOP) + stub(244, TOP) + stub(546, TOP) + end(TOP, 0) + slab(0, 552, TOP);
  // lift tower head over the roof
  s += box(868, 20, TOP - SL, 42, 46, 52, 'dk') + F(872, 66, TOP + 38, r(0, 0, 34, 24, '#0f1a22', 1), r(2, 2, 14, 20, '#123a3c', 0.6), r(18, 2, 14, 20, '#123a3c', 0.6)) + box(864, 16, TOP + 47, 50, 54, 5, 'dk') + rod('y', 889, TOP + 62, 8, 40, 44, 'st') + box(886, 38, TOP + 52, 6, 8, 11, 'dk', 0);
  // roof of the top floor, chimney, tank, mast
  s += saw(0, 552, 5, TOP + S);
  s += cyl(96, 14, TOP + S + 14, 9, 30, 'st') + cyl(96, 14, TOP + S + 44, 10.5, 4, 'lt') + cyl(96, 14, TOP + S + 48, 7.5, 0.02, 'dk', 0);
  return s;
}
const belt = (x0, x1, z) => box(x0, 53, z, x1 - x0, 11, 5, 'bm', 0) + T(x0, 53, z + 5, ln([[0.5, 5.5], [x1 - x0, 5.5]], '#5b7c8a', 9, 'opacity=.5 ')) + F(x0, 64, z + 5, r(0, 0.5, x1 - x0, 1.1, '#5eead4'));
const post = (x, y, z, h) => box(x, y, z, 1.6, 1.6, h, 'bm', 0) + seg([[x, y + 1.6, z], [x, y + 1.6, z + h]], 'v');
/** In front of the machines: belts, lifts, the door. */
export function works() {
  let s = belt(520, 892, B) + belt(-190, 892, G);
  s += [0, 1].map((i) => post(868 + 38 * (1 - i), 46, B, S * 3 - SL * 2)).join('') + belt(14, 892, UP);
  s += post(24, 47, UP, S + 18) + post(2, 47, UP, S + 18) + belt(12, 566, TOP);
  return s;
}
export function gates() {
  const door = (x, z, h, m = 'bm') => box(x, 47, z, 4, 3, h, m, 0) + box(x, 47, z + h, 4, 19, 4, m) + box(x, 63.5, z, 4, 2.5, h, m, 0) + seg([[x, 47, z + h + 4], [x, 66, z + h + 4], [x, 66, z]], 'v');
  let s = door(290, G, 26) + door(-3, G, 36) + door(576, G, 26);
  s += post(868, 64, B, S * 3 - SL * 2) + post(906, 64, B, S * 3 - SL * 2) + post(24, 64, UP, S + 18) + post(2, 64, UP, S + 18) + box(1, 46, UP + S + 18, 26, 20, 2, 'st');
  s += seg([[566, 58, TOP + 5], [566, 58, TOP + 26]], 'h') + box(564, 56, TOP, 4, 4, 27, 'lt', 0) + seg([[566, 58, TOP + 27], [760, 58, TOP + 33], [1000, 58, TOP + 47], [1500, 58, TOP + 90]], 'v');
  return s;
}
/** One thin lit edge for each beam: it stays bright when the rooms are turned down. */
export const edges = () => [[516, 910, B], [0, 910, G], [0, 910, UP], [0, 552, TOP], [548, 868, TOP], [0, 552, TOP + S]].map(([a, b, z]) => seg([[a, D, z], [b, D, z]], 'v') + seg([[a, 0, z], [a, D, z]], 'g')).join('');
/** The part of a room you can see: darkened while its lamps are off. */
export const dark = ({ x: [x0, x1], z }) => { const a = x0 < 30 ? 0 : x0, b = x1 > 860 ? 910 : x1 + 4; return face([...(a ? [[a, 0, z + 46]] : [[0, 0, z + S - SL], [0, D, z + S - SL], [0, D, z + S - 5]]), [b, 0, z + 46], [b, 0, z], [b, D, z], [a, D, z], [a, 0, z]], '#04080b'); };
/** The lit panes of the roof, dark until the last lamp is on. */
export const panes = () => [[0, 552, 5, TOP + S], [548, 868, 3, TOP]].map(([a, b, n, z]) => Array.from({ length: n }, (_, i) => left(a + (i * (b - a)) / n, -4, D, z, z + 21, '#04080b')).join('')).join('');
/** The way of one memory card: screen points with the distance to each, for a steady speed. */
export function road() {
  const y = 58, P = [[-190, 0], [889, 0], [889, UP], [14, UP], [14, TOP], [566, TOP], [570, TOP + 13], [760, TOP + 19], [900, TOP + 27]]; let len = 0;
  return P.map(([x, z], i) => { if (i) len += Math.hypot(x - P[i - 1][0], z - P[i - 1][1]); return [...pt(x, y, z + 5), Math.round(len)]; });
}
export const defs = `<svg width=0 height=0 aria-hidden=true><defs>
<linearGradient id=fk-e x1=0 y1=0 x2=0 y2=1><stop offset=0 stop-color=#1a2832 /><stop offset=1 stop-color=#0b1014 stop-opacity=0 /></linearGradient>
<linearGradient id=fk-p x1=0 y1=0 x2=0 y2=1><stop offset=0 stop-color=#4a616d /><stop offset=1 stop-color=#4a616d stop-opacity=0 /></linearGradient>
GRADS</defs></svg>`;
