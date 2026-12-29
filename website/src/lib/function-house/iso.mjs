// The drawing kit: isometric solids as short SVG paths. x runs right (and up on screen), y toward the viewer, z up. 1 unit = K viewBox units.
export const K = 10;
const az = (118 * Math.PI) / 180, el = Math.PI / 6;
const X = [Math.sin(az), Math.cos(az) * Math.sin(el)], Y = [-Math.cos(az), Math.sin(az) * Math.sin(el)], Z = -Math.cos(el);
const V = [Math.cos(az) * Math.cos(el), Math.sin(az) * Math.cos(el), Math.sin(el)];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2], rn = Math.round;

let box0 = null;
/** Runs `draw` and returns its markup with the screen box it covers. */
export function measure(draw) { box0 = [1e9, 1e9, -1e9, -1e9]; const svg = draw(); const b = box0; box0 = null; return { svg, box: b }; }
/** World to screen, in viewBox units. */
export function pt(x, y, z = 0) {
  const p = [rn((x * X[0] + y * Y[0]) * K), rn((x * X[1] + y * Y[1] + z * Z) * K)];
  if (box0) { box0[0] = Math.min(box0[0], p[0]); box0[1] = Math.min(box0[1], p[1]); box0[2] = Math.max(box0[2], p[0]); box0[3] = Math.max(box0[3], p[1]); }
  return p;
}
const join = (n, first) => (n < 0 || first ? `${n}` : ` ${n}`);
/** Path data through screen points, relative and short. */
export function d(ps, close) {
  let s = `M${ps[0][0]}${join(ps[0][1])}l`;
  for (let i = 1; i < ps.length; i++) s += join(ps[i][0] - ps[i - 1][0], i === 1) + join(ps[i][1] - ps[i - 1][1]);
  return s + (close ? 'z' : '');
}
const P3 = (list) => list.map((p) => pt(...p));

const memo = new Map();
// Materials: [top, front, left]. Mint = a memory, cyan = a stop or a fault, cobalt = outside or asleep, light = words and paper.
export const M = {
  st: ['#6d8a99', '#3b5160', '#22313c'], dk: ['#33434f', '#1e2b34', '#121b22'], lt: ['#f4fbfd', '#c9d8df', '#7e95a2'],
  mt: ['#b8fff2', '#5eead4', '#239482'], cy: ['#8ff2ff', '#22a6c9', '#12637d'], co: ['#7d97f2', '#3a57c4', '#1f3182'],
  dm: ['#4c7a78', '#2f5f5b', '#1c3f3d'], wh: ['#ffffff', '#eef6f9', '#a7bac4'], bm: ['#16242c', '#0b1319', '#060b0f'],
};
// The light of a room: its steel, and four steps for wall and floor, from shade to full light.
export const HUES = {
  mt: { st: ['#c6f5ee', '#4b8188', '#17484c'], dk: ['#3b6a6e', '#1d4349', '#0d272c'], wall: ['#0b2a2d', '#114246', '#17605f', '#1f8379'], floor: ['#123a3c', '#1c5a59', '#2f9488', '#52cdbb'], edge: '#8ff5e6' },
  cy: { st: ['#c4ecf9', '#437f9c', '#10465f'], dk: ['#356a83', '#1a4358', '#0b2938'], wall: ['#092838', '#0d3f56', '#125d7c', '#1a7fa3'], floor: ['#0e384c', '#165a77', '#2391b4', '#4cc6e6'], edge: '#8fe6fb' },
  co: { st: ['#d2dcff', '#5b74bd', '#223179'], dk: ['#4657a0', '#26346e', '#131b45'], wall: ['#10183d', '#1a275f', '#273a8a', '#354eb4'], floor: ['#18235a', '#263784', '#4059c4', '#6f8af0'], edge: '#b3c3ff' },
};
export let hue = 'mt';
/** Everything drawn from here on stands in this light. */
export function light(h) { hue = h; M.st = HUES[h].st; M.dk = HUES[h].dk; memo.clear(); }
export const gid = (m) => (m === 'st' || m === 'dk' ? m + hue : m);
/** Soft gradients for the round things of one material. */
export const gradient = (m, [t, f, l]) => `<linearGradient id=fk-c-${m}><stop offset=0 stop-color=${l} /><stop offset=.42 stop-color=${f} /><stop offset=.7 stop-color=${t} stop-opacity=1 /><stop offset=1 stop-color=${f} /></linearGradient>`
  + `<radialGradient id=fk-b-${m} cx=.36 cy=.3 r=.8><stop offset=0 stop-color=${t} /><stop offset=.45 stop-color=${f} /><stop offset=1 stop-color=${l} /></radialGradient>`;
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
export function shade(m, n) {
  const q = n.map((v) => rn(v * 5) / 5), key = m + q;
  if (!memo.has(key)) {
    const c = M[m].map(hex), w = [Math.max(0, q[2]) ** 2, Math.max(0, q[1]) ** 2, Math.max(0, -q[0]) ** 2 + Math.max(0, -q[2]) ** 2], s = w[0] + w[1] + w[2] || 1;
    memo.set(key, '#' + [0, 1, 2].map((i) => rn((c[0][i] * w[0] + c[1][i] * w[1] + c[2][i] * w[2]) / s).toString(16).padStart(2, '0')).join(''));
  }
  return memo.get(key);
}
export const face = (pts3, fill, x = '') => `<path fill=${fill} ${x}d="${d(P3(pts3), 1)}"/>`;
export const seg = (pts3, c = 'h', x = '') => `<path class=${c} ${x}d="${d(P3(pts3))}"/>`;
/** A box with a light line on its near edges. */
export function box(x, y, z, w, dp, h, m, hi = 1) {
  const a = x + w, b = y + dp, c = z + h, [t, f, l] = M[m];
  return (h > 0.05 ? face([[x, y, z], [x, b, z], [x, b, c], [x, y, c]], l) + face([[x, b, z], [a, b, z], [a, b, c], [x, b, c]], f) : '')
    + face([[x, y, c], [x, b, c], [a, b, c], [a, y, c]], t)
    + (hi && Math.max(w, dp, h) > 4 ? seg([[x, y, c], [x, b, c], [a, b, c]]) + (h > 3 ? seg([[x, b, c], [x, b, z]], 'g') : '') : '');
}
/** Any outline pushed along an axis: 'z' (x,y outline), 'y' (x,z outline), 'x' (y,z outline). */
export function ext(ax, pts, a0, a1, m, hi = 1) {
  const to = ax === 'z' ? (u, v, w) => [u, v, w] : ax === 'y' ? (u, v, w) => [u, w, v] : (u, v, w) => [w, u, v];
  const n = pts.length; let area = 0;
  for (let i = 0; i < n; i++) { const p = pts[i], q = pts[(i + 1) % n]; area += p[0] * q[1] - q[0] * p[1]; }
  const s = Math.sign(area), runs = [];
  for (let i = 0; i < n; i++) {
    const p = pts[i], q = pts[(i + 1) % n], du = q[0] - p[0], dv = q[1] - p[1], len = Math.hypot(du, dv); if (len < 1e-6) continue;
    const nrm = to((s * dv) / len, (-s * du) / len, 0); if (dot(nrm, V) <= 0.01) { runs.push(null); continue; }
    const col = shade(m, nrm), last = runs[runs.length - 1];
    if (last && last.col === col && len < 6) last.line.push(q); else runs.push({ col, line: [p, q] });
  }
  const cap = ax === 'x' ? a0 : a1, capN = ax === 'x' ? [-1, 0, 0] : to(0, 0, 1);
  const dep = (r) => { const c = r.line[r.line.length >> 1]; return dot(to(c[0], c[1], (a0 + a1) / 2), V); };
  const sides = runs.filter(Boolean).sort((a, b) => dep(a) - dep(b)).map((r) => face([...r.line.map((p) => to(p[0], p[1], a0)), ...[...r.line].reverse().map((p) => to(p[0], p[1], a1))], r.col)).join('');
  const capPts = pts.map((p) => to(p[0], p[1], cap));
  return sides + face(capPts, shade(m, capN)) + (hi ? seg([...capPts, capPts[0]]) : '');
}
export const round = (cx, cy, r, n = 28, from = 0, to = 360) => { const o = []; const full = to - from >= 360; for (let i = 0; i < n + (full ? 0 : 1); i++) { const t = ((from + ((to - from) * i) / n) * Math.PI) / 180; o.push([cx + r * Math.cos(t), cy + r * Math.sin(t)]); } return o; };
/** Rounded rectangle outline. */
export const rr = (x, y, w, h, r, n = 3) => [[x + w - r, y + h - r, 0], [x + r, y + h - r, 90], [x + r, y + r, 180], [x + w - r, y + r, 270]].flatMap(([cx, cy, a]) => round(cx, cy, r, n, a, a + 90));
/** An upright cylinder. Its side is one path with a soft gradient. */
export function cyl(cx, cy, z, r, h, m, hi = 1) {
  const [x, y1] = pt(cx, cy, z), [, y0] = pt(cx, cy, z + h), R = rn(r * K), S = rn((r * K) / 2);
  pt(cx - r * 0.7, cy - r * 0.7, z + h); pt(cx + r * 0.7, cy + r * 0.7, z); pt(cx - r, cy, z); pt(cx + r, cy, z);
  return (h > 0.05 ? `<path fill=url(#fk-c-${gid(m)}) d="M${x - R} ${y0}V${y1}a${R} ${S} 0 0 0 ${2 * R} 0V${y0}z"/>` : '') + `<ellipse ${hi ? 'class=o ' : ''}cx=${x} cy=${y0} rx=${R} ry=${S} fill=${M[m][0]} />`;
}
/** A round disc or rod along y (faces the viewer) or along x. */
export const rod = (ax, u, v, r, a0, a1, m, n = 26, hi = 1) => ext(ax, round(u, v, r, n), a0, a1, m, hi);

// Flat drawings on a face. Inside, units are world units, u to the right and v down (front, left) or toward the viewer (top).
const mat = (a, b, [x, y]) => `matrix(${[...a, ...b].map((v) => +v.toFixed(4))} ${x} ${y})`;
export const F = (x, y, z, ...c) => `<g transform="${mat(X, [0, -Z], pt(x, y, z))}">${c.join('')}</g>`;
export const L = (x, y, z, ...c) => `<g transform="${mat(Y, [0, -Z], pt(x, y, z))}">${c.join('')}</g>`;
export const T = (x, y, z, ...c) => `<g transform="${mat(X, Y, pt(x, y, z))}">${c.join('')}</g>`;
const k = (v) => rn(v * K);
export const r = (x, y, w, h, fill, rx = 0, at = '') => `<rect x=${k(x)} y=${k(y)} width=${k(w)} height=${k(h)} fill=${fill}${rx ? ` rx=${k(rx)}` : ''} ${at}/>`;
export const c = (x, y, q, fill, at = '') => `<circle cx=${k(x)} cy=${k(y)} r=${k(q)} fill=${fill} ${at}/>`;
export const ln = (pts, stroke, w = 0.5, at = '') => `<path fill=none stroke=${stroke} stroke-width=${k(w)} ${at}d="${d(pts.map((p) => [k(p[0]), k(p[1])]))}"/>`;
export const pg = (pts, fill, at = '') => `<path fill=${fill} ${at}d="${d(pts.map((p) => [k(p[0]), k(p[1])]), 1)}"/>`;
/** Words on a face. 2.6 units is the floor: 12 px once the camera is close. */
export function t(x, y, s, size = 2.8, fill = '#cbd8de', at = '') {
  if (size < 2.6) throw new Error(`text too small: ${s}`);
  return `<text x=${k(x)} y=${k(y)} font-size=${k(size)} fill=${fill} ${at}>${s.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</text>`;
}
export const mid = 'text-anchor=middle ';

// Motion. A thing is drawn where it ends; its track says where it was, in seconds and world units: [t, x, y, z, opacity, ease].
const ms = (v) => rn(v * 100);
const track = (tr) => tr.map(([at, x = 0, y = 0, z = 0, o = 1, e = '']) => { const p = [rn((x * X[0] + y * Y[0]) * K), rn((x * X[1] + y * Y[1] + z * Z) * K)]; return [ms(at), p[0], p[1], o, e].join(' ').trim(); }).join();
export const mv = (tr, ...q) => `<g data-k="${track(tr)}">${q.join('')}</g>`;
/** Same, but not there when the scene is over. */
export const tmp = (tr, ...q) => `<g opacity=0 data-k="${track(tr)}">${q.join('')}</g>`;
/** Turn about a point of the current plane: [t, degrees, ease]. */
export const rot = (x, y, tr, ...q) => `<g transform="translate(${k(x)} ${k(y)})"><g data-r="${tr.map(([a, g, e = '']) => `${ms(a)} ${g} ${e}`.trim())}">${q.join('')}</g></g>`;
/** Scale about a point of the current plane: [t, sx, sy, ease]. */
export const sc = (x, y, tr, ...q) => `<g transform="translate(${k(x)} ${k(y)})"><g data-s="${tr.map(([a, sx, sy = sx, e = '']) => `${ms(a)} ${sx} ${sy} ${e}`.trim())}">${q.join('')}</g></g>`;
/** Draws a line from its start to its end between two times. Pass the attribute to seg, ln. */
export const dr = (t0, t1) => `pathLength=1 data-d="${ms(t0)} ${ms(t1)}" `;
let clips = 0;
/** Shows only what lies on one side of the line p-q (dir points to the open side): a slot things come out of. */
export function slot(p, q, dir, ...body) {
  const id = `fk${++clips}`, keep = box0; box0 = null; const [a, b] = P3([p, q]), v = pt(...dir), n = Math.hypot(...v) / 1500, w = [b[0] - a[0], b[1] - a[1]];
  const at = (o, i) => [rn(o[0] + (v[0] / n) * i), rn(o[1] + (v[1] / n) * i)], A = [rn(a[0] - w[0]), rn(a[1] - w[1])], B = [rn(b[0] + w[0]), rn(b[1] + w[1])];
  box0 = keep; return `<clipPath id=${id}><path d="${d([A, B, at(B, 1), at(A, 1)], 1)}"/></clipPath><g clip-path=url(#${id})>${body.join('')}</g>`;
}
