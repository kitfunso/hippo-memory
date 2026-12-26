// Draws the lit house of the home page at build time as one SVG file: rooms from house.mjs, one machine for each function from rooms-1 to rooms-4.
// Without script the page shows the file as a picture; with script src/scripts/function-house.js takes its parts and moves them.
import { K, M, HUES, light, measure, pt } from './iso.mjs';
import { rooms, shell, signs, works, gates, edges, bay, road, dark, panes, defs } from './house.mjs';
import ground from './rooms-1.mjs';
import stores from './rooms-2.mjs';
import recall from './rooms-3.mjs';
import team from './rooms-4.mjs';
import { flat } from './props.mjs';

const scenes = { ...ground, ...stores, ...recall, ...team };
const MAX_KB = 350, CARDS = 28, WORDS = ['rule', 'lesson', 'fix', 'decision', 'note', 'fact', 'policy'];
// The tour opens with these six, because they sell the product best.
const STOPS = ['Your corrections', 'Failed commands', 'Before every message', 'Fading', 'One store, many agents', 'Handoff'];
// The picture's frame in house units; .fn-pic in function-house.css places it by the same numbers.
const FRAME = [-150, -570, 1504, 656];
const LINES = `.fn-house path,.fn-house ellipse{stroke-linejoin:round;stroke-linecap:round}
.fn-house .h{fill:none;stroke:#d8f4f2;stroke-opacity:.5;stroke-width:2.6}
.fn-house .g{fill:none;stroke:#d8f4f2;stroke-opacity:.22;stroke-width:2.4}
.fn-house .j{fill:none;stroke:#d8f4f2;stroke-opacity:.6;stroke-width:2.4}
.fn-house .q{fill:none;stroke:#05090c;stroke-opacity:.25;stroke-width:3}
.fn-house .v{fill:none;stroke:#eafffb;stroke-opacity:.75;stroke-width:4}
.fn-house .o{stroke:#d8f4f2;stroke-opacity:.45;stroke-width:2.4}
.fn-house .k{fill:none;stroke:#7e95a2;stroke-width:16}
.fn-house .m{fill:none;stroke:#5eead4;stroke-width:9}`;
// The still picture shows the whole house by day: no stage light, no dark rooms, no words under 12 px.
const STILL = `svg.fn-house>svg{overflow:visible}svg.fn-house :is(.fn-bay,.fn-r,.fn-m text,.fn-card text){display:none}
svg.fn-house text{font-family:Newsreader,Georgia,serif}@media(max-width:${Math.round((FRAME[2] * 12) / 8.8)}px){svg.fn-house .fn-sign{display:none}}`;

const n1 = (v) => +(v / K).toFixed(2);
/** A file is XML, so every attribute needs its quotes. */
const quoted = (s) => s.replace(/<[a-z][^>]*>/gi, (tag) => tag.replace(/=([^"\s>]+)/g, '="$1"'));
/** One part of the house as an SVG of its own, so the script can stack, light and move it. `box` is in drawing units. */
const part = (cls, [x0, y0, x1, y1], svg, { dx = 0, dy = 0, pad = 0, at = '' } = {}) => {
  const [x, y, w, h] = [x0 - pad, y0 - pad, x1 - x0 + 2 * pad, y1 - y0 + 2 * pad];
  return `<svg class="${cls}" ${at}x="${n1(x + dx)}" y="${n1(y + dy)}" width="${n1(w)}" height="${n1(h)}" viewBox="${x} ${y} ${w} ${h}">${svg}</svg>`;
};
const layer = (cls, draw, pad = 6) => { const { svg, box } = measure(draw); return part(cls, box, svg, { pad }); };

/** The machines of one room, their stage lights and the box of each on the drawing. */
function furnish(group, gi, first) {
  if (!rooms[gi]) throw new Error(`[function-house] no room for the group "${group.name}". Fix: add one to rooms in src/lib/function-house/house.mjs.`);
  const { x: [a, b], z, hue } = rooms[gi], pitch = (b - a - 6) / group.fns.length, wide = rooms[gi].wide ? 78 : 34;
  if (pitch < wide) throw new Error(`[function-house] no space for ${group.fns.length} machines in the room "${group.name}". Fix: make the room wider in src/lib/function-house/house.mjs, or move a function to another group.`);
  // Eight rows of the list cover the group buttons on a touch tablet.
  if (!rooms[gi].wide && group.fns.length >= 8) throw new Error(`[function-house] too many functions for the list of the group "${group.name}". Fix: keep seven at most and move the rest to another group.`);
  light(hue);
  const made = group.fns.map(([name], j) => {
    if (!scenes[name]) throw new Error(`[function-house] no machine for "${name}". Fix: draw one under that name in src/lib/function-house/rooms-1.mjs to rooms-4.mjs.`);
    const x = a + 5 + pitch * j + (pitch - (rooms[gi].wide ? 78 : 36)) / 2 + 1, [dx, dy] = pt(x, 0, z), { svg, box: q } = measure(scenes[name]), stage = measure(() => bay(wide, x - a, b - x - wide, hue));
    return {
      at: [gi, n1(dx + q[0]), n1(dy + q[1]), n1(q[2] - q[0]), n1(q[3] - q[1])],
      bay: part('fn-bay', stage.box, stage.svg, { dx, dy }),
      svg: part('fn-m', q, svg, { dx, dy, pad: 8, at: `data-i="${first + j}" ` }),
    };
  });
  // Right to left, so a machine that stands nearer the viewer is painted later.
  return { z, made, html: made.map((m) => m.svg).reverse().join('') };
}

/** Memory cards on their way through the house, and the spot their way is measured from. */
function belt(way) {
  const total = way[way.length - 1][2], { svg, box } = measure(() => flat(-7, -4.5, 0.2, 14, 9, { h: 1.4, txt: '@@', size: 2.7 }));
  return { zero: [n1(box[0] - 4), n1(box[1] - 4)], html: Array.from({ length: CARDS }, (_, n) => {
    const l = ((n + 0.35) / CARDS) * total, j = way.findIndex((p) => p[2] > l), [a, b] = [way[j - 1], way[j]], q = (l - a[2]) / (b[2] - a[2]);
    return part('fn-card', box, svg.replace('@@', WORDS[n % WORDS.length]), { pad: 4, dx: a[0] + (b[0] - a[0]) * q, dy: a[1] + (b[1] - a[1]) * q });
  }).join('') };
}

/** Soft gradients for round things, two for each material. */
function gradients() {
  const steel = Object.entries({ ...M, ...Object.fromEntries(Object.entries(HUES).flatMap(([h, { st, dk }]) => [['st' + h, st], ['dk' + h, dk]])) });
  return steel.map(([m, [t, f, l]]) => `<linearGradient id=fk-c-${m}><stop offset=0 stop-color=${l} /><stop offset=.42 stop-color=${f} /><stop offset=.7 stop-color=${t} stop-opacity=1 /><stop offset=1 stop-color=${f} /></linearGradient>`
    + `<radialGradient id=fk-b-${m} cx=.36 cy=.3 r=.8><stop offset=0 stop-color=${t} /><stop offset=.45 stop-color=${f} /><stop offset=1 stop-color=${l} /></radialGradient>`).join('');
}

/**
 * The house as an SVG file. Its metadata holds what the script needs: the group and box of each machine, the way the cards take and the first stops of the tour.
 * @param {readonly { readonly name: string; readonly fns: readonly (readonly [string, string])[] }[]} groups
 * @returns {string}
 */
export function drawHouse(groups) {
  let count = 0;
  const floors = groups.map((g, gi) => { const f = furnish(g, gi, count); count += g.fns.length; return f; }), made = floors.flatMap((f) => f.made);
  const names = groups.flatMap((g) => g.fns.map(([name]) => name)), stops = STOPS.map((name) => names.indexOf(name));
  if (stops.includes(-1)) throw new Error(`[function-house] no function "${STOPS[stops.indexOf(-1)]}" for the tour. Fix: put its new name in STOPS in src/lib/function-house/draw.mjs.`);
  light('mt');
  const way = road(), cards = belt(way), data = { at: made.map((m) => m.at), zero: cards.zero, road: way.map(([x, y, l]) => [n1(x), n1(y), l]), stops };
  const body = defs.replace('GRADS', gradients()) + layer('fn-l', shell) + [...floors].sort((a, b) => a.z - b.z).map((f) => f.html).join('')
    + rooms.map((R) => layer('fn-r', () => dark(R), 0)).join('') + layer('fn-r', panes, 0) + layer('fn-l fn-sign', () => signs(groups.map((g) => g.name)))
    + made.map((m) => m.bay).join('') + layer('fn-l fn-edge', edges) + layer('fn-l fn-belt', works) + cards.html + layer('fn-l fn-over', gates);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" class="fn-house" width="${FRAME[2]}" height="${FRAME[3]}" viewBox="${FRAME.join(' ')}"><metadata>${JSON.stringify(data)}</metadata><style>${LINES}\n${STILL}</style>${quoted(body)}</svg>`;
  if (svg.length > MAX_KB * 1024) throw new Error(`[function-house] the drawing is ${Math.round(svg.length / 1024)} KB, over ${MAX_KB} KB. Fix: use fewer shapes in the new machine.`);
  return svg;
}
