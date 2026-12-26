// Things many machines share: the memory card, paper, a small agent, ticks and crosses, the shadow under a machine.
import { box, F, T, r, ln, c, t, mid, face, ext, rr, seg, cyl, M, mv, tmp, sc, pt, L, pg, gid } from './iso.mjs';
export const INK = '#0a2a27', SCR = '#0a1318', BAR = '#4a6573', MINT = '#5eead4', PALE = '#b8fff2', CYAN = '#7cf0ff', SOFT = '#cbd8de';
export const shadow = (x, y, w, dp) => face([[x - 1.5, y, 0], [x - 1.5, y + dp + 2.5, 0], [x + w - 1, y + dp + 2.5, 0], [x + w, y, 0]], '#05090c', 'opacity=.5 ');
/** The words on a card. A card without words, or with words that do not fit, stops the build. */
const say = (w, h, o) => { const size = o.size ?? 2.8; if (!o.txt || o.txt.length * size * 0.6 > w - 0.5) throw new Error(`card ${w} wide, words: ${o.txt}`); return t(w / 2, h / 2 + 1, o.txt, size, o.ink ?? INK, mid); };
/** A memory card that stands and faces the viewer. */
export const card = (x, y, z, w = 14, h = 9, o = {}) => box(x, y, z, w, 0.9, h, o.m ?? 'mt', 1) + F(x, y + 0.9, z + h, o.body ?? say(w, h, o));
/** A memory card that lies flat. */
export const flat = (x, y, z, w = 11, dp = 8, o = {}) => box(x, y, z, w, dp, o.h ?? 0.9, o.m ?? 'mt', 1) + T(x, y, z + (o.h ?? 0.9), o.body ?? say(w, dp, o));
export const tick = (x, y, s = 1, stroke = MINT, w = 0.8, at = '') => ln([[x - 1.6 * s, y], [x - 0.4 * s, y + 1.3 * s], [x + 1.9 * s, y - 1.6 * s]], stroke, w, at);
export const cross = (x, y, s = 1, stroke = CYAN, w = 0.8) => ln([[x - 1.4 * s, y - 1.4 * s], [x + 1.4 * s, y + 1.4 * s]], stroke, w) + ln([[x + 1.4 * s, y - 1.4 * s], [x - 1.4 * s, y + 1.4 * s]], stroke, w);
/** A coding agent: a small rolling terminal with a prompt for a face. */
export const agent = (x, y, z, s = 1, o = {}) => cyl(x + 2.4 * s, y + 7 * s, z, 1.3 * s, 1.6 * s, 'dk', 0) + cyl(x + 8.6 * s, y + 7 * s, z, 1.3 * s, 1.6 * s, 'dk', 0)
  + ext('y', rr(x, z + 1.4 * s, 11 * s, 9 * s, 1.6 * s, 2), y, y + 8 * s, o.m ?? 'lt') + F(x, y + 8 * s, z + 10.4 * s, r(1.2 * s, 1.3 * s, 8.6 * s, 6.2 * s, SCR, 0.9 * s), ln([[2.9 * s, 2.9 * s], [4.5 * s, 4.3 * s], [2.9 * s, 5.7 * s]], o.eye ?? MINT, 0.8 * s), ln([[5.6 * s, 5.8 * s], [7.9 * s, 5.8 * s]], o.eye ?? MINT, 0.8 * s));
/** A screen on a front face: the glass and what is on it. */
export const glass = (x, y, w, h, ...q) => r(x, y, w, h, SCR, 0.8) + q.join('');
/** A table: top and two side panels. */
export const table = (x, y, w, dp, h, m = 'st') => box(x + w - 1.6, y, 0, 1.6, dp, h - 1.4, 'dk') + box(x + 1.6, y, 0, w - 3.2, 1.4, h - 1.4, 'dk', 0) + box(x, y, 0, 1.6, dp, h - 1.4, 'dk') + box(x - 0.6, y - 0.4, h - 1.4, w + 1.2, dp + 0.8, 1.4, m);
/** A clear box: three pale faces and its edges. */
export const clear = (x, y, z, w, dp, h, tint = '#cfeef5') => { const a = x + w, b = y + dp, q = z + h; return face([[x, y, z], [x, b, z], [x, b, q], [x, y, q]], tint, 'opacity=.08 ') + face([[x, b, z], [a, b, z], [a, b, q], [x, b, q]], tint, 'opacity=.1 ') + face([[x, y, q], [x, b, q], [a, b, q], [a, y, q]], tint, 'opacity=.2 ') + seg([[x, y, q], [x, b, q], [a, b, q], [a, y, q], [x, y, q]], 'j') + seg([[x, b, q], [x, b, z], [a, b, z], [a, b, q]], 'j') + seg([[x, b, z], [x, y, z], [x, y, q]], 'j'); };
export const lamp = (x, y, z, on = 'cy') => cyl(x, y, z, 1.7, 0.8, 'dk', 0) + cyl(x, y, z + 0.8, 1.2, 1.8, on, 0);
/** Something that appears between two times. */
export const fadeIn = (a, b, ...q) => mv([[0, 0, 0, 0, 0], [a, 0, 0, 0, 0], [b]], ...q);
/** Something that is there at first and gone by b. */
export const fadeOut = (a, b, ...q) => tmp([[0], [a], [b, 0, 0, 0, 0]], ...q);
/** Uncovers words from left to right, as if typed. */
export const wipe = (x, y, w, h, a, b, fill = SCR) => tmp([[0], [b], [b + 0.01, 0, 0, 0, 0]], sc(x + w, y, [[0, 1, 1, 'l'], [a, 1, 1, 'l'], [b, 0, 1]], r(-w, 0, w, h, fill, 0.8)));
/** A flip-book: each picture stays until the next one; the last one stays for good. */
export const flip = (list) => list.map(([a, q], i) => { const b = list[i + 1]?.[0]; return b ? tmp([[0, 0, 0, 0, a ? 0 : 1], [a, 0, 0, 0, a ? 0 : 1], [a + 0.01], [b], [b + 0.01, 0, 0, 0, 0]], q) : mv([[0, 0, 0, 0, 0], [a, 0, 0, 0, 0], [a + 0.01]], q); }).join('');
/** An open box with things in it. */
export function open(x, y, z, w, dp, h, m, inside = '', o = {}) {
  const a = x + w, b = y + dp, q = z + h, [top, f, l] = M[m];
  return face([[x, y, z], [a, y, z], [a, y, q], [x, y, q]], o.back ?? '#1b2831') + face([[a, y, z], [a, b, z], [a, b, q], [a, y, q]], o.side ?? '#101920') + face([[x, y, z], [a, y, z], [a, b, z], [x, b, z]], o.floor ?? '#0c141a') + inside
    + face([[x, y, z], [x, b, z], [x, b, q], [x, y, q]], l) + face([[x, b, z], [a, b, z], [a, b, q], [x, b, q]], f) + face([[x, y, q], [a, y, q], [a, b, q], [x, b, q], [x, y, q], [x + 1, y + 1, q], [x + 1, b - 1, q], [a - 1, b - 1, q], [a - 1, y + 1, q], [x + 1, y + 1, q]], top) + seg([[x, y, q], [x, b, q], [a, b, q]]);
}
/** A soft pool of light on a flat top. */
export const glow = (x, y, z, q, fill = MINT, o = 0.35) => T(x, y, z, c(0, 0, q, fill, `opacity=${o * 0.5} `) + c(0, 0, q * 0.62, fill, `opacity=${o} `));
/** Words on a front face with a plate behind them. */
export const plate = (x, y, w, h, s, fill = '#e6f0f4', ink = INK, size = 2.6) => r(x, y, w, h, fill, 0.6) + t(x + w / 2, y + h / 2 + size * 0.34, s, size, ink, mid);
/** Shakes what is in it for a moment. */
export const shake = (a, by, ...q) => mv([[0, 0, 0, 0, 1, 'l'], [a, 0, 0, 0, 1, 'l'], [a + 0.05, by, 0, 0, 1, 'l'], [a + 0.12, -by, 0, 0, 1, 'l'], [a + 0.19, by * 0.7, 0, 0, 1, 'l'], [a + 0.26, -by * 0.5, 0, 0, 1, 'l'], [a + 0.34]], ...q);
/** Scales what is in it about a point of the scene. */
export const grow = (x, y, z, tr, ...q) => { const [a, b] = pt(x, y, z); return `<g transform="translate(${a} ${b})"><g data-s="${tr.map(([s, u, v = u, e = '']) => `${Math.round(s * 100)} ${u} ${v} ${e}`.trim())}"><g transform="translate(${-a} ${-b})">${q.join('')}</g></g></g>`; };
export const ball = (x, y, z, q, m = 'lt', at = '') => { const [a, b] = pt(x, y, z); pt(x, y, z + q); return `<circle cx=${a} cy=${b} r=${Math.round(q * 10)} fill=url(#fk-b-${gid(m)}) ${at}/>`; };
/** An upright glass tube with something in it. */
export const tube = (x, y, z, q, h, inside = '') => { const [a, b] = pt(x, y, z), [, u] = pt(x, y, z + h), R = Math.round(q * 10), S = Math.round(q * 5); return inside + `<path fill=#cfeef5 opacity=.13 d="M${a - R} ${u}V${b}a${R} ${S} 0 0 0 ${2 * R} 0V${u}z"/><path class=j d="M${a - R} ${u}V${b}a${R} ${S} 0 0 0 ${2 * R} 0V${u}"/><ellipse class=j cx=${a} cy=${u} rx=${R} ry=${S} /><path class=j d="M${a - R + 16} ${u + S + 20}V${b - 20}"/>`; };
/** A drawer that slides toward the viewer by `out`, from time a. The box behind it is only a dark front. */
export function drawer(x, y, z, w, h, out, a, label, inside = '', m = 'st', size = 2.7) {
  const s = [[0, 0, 1], [a, 0, 1], [a + 0.5, 1, 1]], sy = [[0, 1, 0], [a, 1, 0], [a + 0.5, 1, 1]], go = [[0, 0, -out], [a, 0, -out], [a + 0.5]];
  return T(x, y, z + h, sc(0, 0, sy, r(0.4, 0, w - 0.8, out, '#0a1218'))) + mv(go, inside) + L(x, y, z + h, sc(0, 0, s, r(0, 0, out, h, M[m][2]))) + mv(go, box(x - 0.6, y + out, z - 0.4, w + 1.2, 1.5, h + 0.8, m) + F(x, y + out + 1.5, z + h, plate(1.6, (h - 4.6) / 2, w - 3.2, 4.6, label, '#e6f0f4', INK, size)));
}
/** A mouse pointer on a front face. */
export const cursor = (x, y, s = 1) => pg([[0, 0], [0, 8], [2, 6.3], [3.5, 9.4], [5, 8.7], [3.6, 5.7], [6.2, 5.4]].map(([a, b]) => [x + a * s, y + b * s]), '#ffffff', 'stroke=#0b1319 stroke-width=5 ');
/** A door key on a front face, ring at the top. */
export const key = (x, y, col) => c(x, y, 2.6, 'none', `stroke=${col} stroke-width=14 `) + ln([[x, y + 2.8], [x, y + 11]], col, 1.5) + ln([[x, y + 10.4], [x + 2.6, y + 10.4]], col, 1.3) + ln([[x, y + 7.6], [x + 2, y + 7.6]], col, 1.3);
let wells = 0;
/** A round hole seen from above: things rise out of it with a round lower edge. */
export const well = (x, y, z, q, ...body) => { const [a, b] = pt(x, y, z), R = Math.round(q * 10), id = `fw${++wells}`; return `<clipPath id=${id}><path d="M${a - R} ${b}a${R} ${Math.round(R / 2)} 0 0 0 ${2 * R} 0V${b - 1200}h${-2 * R}z"/></clipPath><g clip-path=url(#${id})>${body.join('')}</g>`; };
