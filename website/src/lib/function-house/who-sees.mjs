// The five rooms of "Who sees a memory" (WhoSees.astro), in the kit of the lit house. The saved note is the lamp: a room is lit where the note is seen.
import { HUES, M, box, ext, F, face, gid, gradient, light, ln, pt, r, round, seg, cyl } from './iso.mjs';
import { agent, ball, clear, shadow, INK, MINT } from './props.mjs';

const W = 84, D = 44, H = 58, SLAB = 6, LAMP = 40;
M.off = ['#40535f', '#283842', '#18242c'];

const within = (v, a, b) => Math.min(b, Math.max(a, v));
/** A pool of light on the floor and the same light on the wall, cut at both ends of the room. */
const pool = (cx, rx, ry, a, b, fill) => face(round(cx, 24, 1, 36).map(([u, v]) => [within(cx + (u - cx) * rx, a, b), within(24 + (v - 24) * ry, 0, D), 0]), fill);
const cone = (cx, z, top, foot, a, b, fill) => face([[within(cx - foot, a, b), 0, 0], [cx - top, 0, z], [cx + top, 0, z], [within(cx + foot, a, b), 0, 0]], fill);
const shell = (a, b, wall, floor) => face([[a, 0, 0], [b, 0, 0], [b, 0, H], [a, 0, H]], wall) + face([[a, 0, 0], [b, 0, 0], [b, D, 0], [a, D, 0]], floor);
function lit(a = 0, b = W, hue = 'mt', cx = (a + b) / 2) {
  const { wall, floor } = HUES[hue], q = (b - a) / W;
  return shell(a, b, wall[1], floor[1]) + cone(cx, LAMP, 12 * q, 40 * q, a, b, wall[2]) + cone(cx, LAMP, 8 * q, 25 * q, a, b, wall[3]) + pool(cx, 40 * q, 24, a, b, floor[2]) + pool(cx, 26 * q, 16, a, b, floor[3]);
}
/** The wall between two projects, cut on a slope so nothing behind it is lost. */
const stub = (x) => { const side = [[22, 0], [22, 5], [8, H]]; return ext('x', [[0, 0], ...side, [0, H]], x, x + 2.4, 'bm', 0) + face([...side.map(([y, z]) => [x, y, z]), ...side.toReversed().map(([y, z]) => [x + 2.4, y, z])], '#16242c') + seg([...side, [0, H]].map(([y, z]) => [x, y, z])); };
const slab = () => face([[0, 0, -SLAB], [0, D, -SLAB], [0, D, 0], [0, 0, 0]], '#060b0f') + face([[0, D, -SLAB], [W, D, -SLAB], [W, D, 0], [0, D, 0]], '#0a1217');
const edges = (front) => seg([[0, D, 0], [W, D, 0]], front) + seg([[0, D, 0], [0, 0, 0], [0, 0, H], [W, 0, H]], 'g');
const dark = () => shell(0, W, '#0e171d', '#131f27') + slab();

/** Lines in place of words, so no picture needs reading. */
const writing = (w, h, ink) => [0.28, 0.52, 0.76].map((v, i) => ln([[w * 0.14, h * v], [w * (i === 2 ? 0.6 : 0.86), h * v]], ink, 1)).join('');
const cords = (x, z, w) => [x - w / 2 + 3, x + w / 2 - 3].map((u) => seg([[u, 24, z], [u, 24, H + 6]], 'g')).join('');
const halo = (x, y, z, rx = 220) => { const [a, b] = pt(x, y, z); return `<ellipse cx=${a} cy=${b} rx=${rx} ry=180 fill=url(#lp-glow) />`; };
const sheet = (x, y, z, w, h) => box(x, y, z, w, 1.2, h, 'mt') + F(x, y + 1.2, z + h, writing(w, h, INK));
/** The saved note hangs in the room as its lamp. */
const note = (x, z, w = 22, h = 14) => cords(x, z + h, w) + halo(x, 24, z + h / 2, w > 22 ? 300 : 220) + sheet(x - w / 2, 23, z, w, h);
const noNote = (x, z, w = 22, h = 14) => cords(x, z + h, w) + F(x - w / 2, 24, z + h, r(0, 0, w, h, 'none', 0.6, 'stroke=#7e95a2 stroke-width=7 stroke-dasharray="20 16" '));

// Each figure is drawn once at the origin and moved, so its copies are the same bytes and cost almost nothing once compressed.
const at = (x, y, svg) => `<g transform="translate(${pt(x, y).join(' ')})">${svg}</g>`;
const bots = (spots, o = { eye: MINT }) => { const one = shadow(0, 0, 16, 10) + agent(0, 0, 0, 1.45, o); return spots.map(([x, y]) => at(x, y, one)).join(''); };
const people = (spots) => { const one = shadow(-4.6, -4, 9.6, 8) + cyl(0, 0, 0, 5.4, 14, 'co', 0) + ball(0, 0, 14.5, 5.4, 'co') + ball(0, 0, 24, 4.4, 'lt') + box(-5.5, 6, 7, 11, 0.8, 13, 'wh') + F(-5.5, 6.8, 20, writing(11, 13, '#5d7683')); return spots.map(([x, y]) => at(x, y, one)).join(''); };
const ROW = [[58, 8], [32, 13], [6, 18]];

const scenes = {
  // One note lights every agent.
  project: () => lit() + note(44, 36) + bots(ROW),
  // The same room, and the note is not there.
  other: () => noNote(44, 36) + bots(ROW, { m: 'off', eye: '#4f6875' }),
  // Three projects with walls between them, and one note over them all.
  every: () => lit(0, 28, 'mt') + lit(28, 56, 'cy') + lit(56, W, 'co') + bots([[63, 14]]) + stub(55) + bots([[35, 14]]) + stub(27) + bots([[6, 14]]) + note(35, 42, 58, 12),
  // Each person holds a paper copy.
  commits: () => lit() + note(44, 40) + people([[68, 20], [44, 23], [20, 26]]),
  // The note is behind glass: the agent sees it and adds nothing.
  readonly: () => lit(0, W, 'mt', 50) + shadow(36, 10, 32, 16) + box(36, 8, 0, 32, 18, 12, 'dk') + halo(52, 16, 22) + sheet(42, 16, 14, 20, 15) + clear(37, 9, 12, 30, 16, 24) + bots([[9, 23]]),
};

light('mt');
const [x0] = pt(0, 0), [x1] = pt(W, D), [, y0] = pt(W, 0, H + 6), [, y1] = pt(0, D, -SLAB), defs = ['dk', 'co', 'lt'].map((m) => gradient(gid(m), M[m])).join('');
/** One SVG for each room: the dark room, then what its lamp shows (.lp-lit, which lagoon-page.css fades in). The first holds the gradients of all five, so keep them on one page. */
export const rooms = Object.fromEntries(Object.entries(scenes).map(([name, draw], i) => [name, `<svg class="lp-room" viewBox="${x0 - 6} ${y0 - 6} ${x1 - x0 + 12} ${y1 - y0 + 12}" aria-hidden="true">${i ? '' : `<defs>${defs}<radialGradient id=lp-glow><stop offset=0 stop-color=#5eead4 stop-opacity=.55 /><stop offset=1 stop-color=#5eead4 stop-opacity=0 /></radialGradient></defs>`}${dark()}<g class="lp-lit">${draw()}</g>${edges(name === 'other' ? 'g' : 'v')}</svg>`]));
