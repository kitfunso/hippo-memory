// How it brings things back, how it learns.
import { box, ext, F, T, r, c, ln, pg, t, mid, seg, cyl, rod, round, rr, mv, tmp, rot, sc, dr, slot, M, pt } from './iso.mjs';
import { shadow, card, flat, tick, cross, agent, glass, lamp, fadeIn, fadeOut, flip, plate, grow, ball, well, INK, SCR, MINT, PALE, CYAN, SOFT } from './props.mjs';

const bubble = (x, y, z, w, h, s, size = 2.8) => box(x, y, z, w, 1, h, 'wh') + F(x, y + 1, z + h, t(w / 2, h / 2 + 1, s, size, INK, mid), pg([[3, h - 0.2], [3, h + 3.4], [7, h - 0.2]], '#e6f0f4'));
/** A round-bottomed cone of glass with liquid in it. */
const flask = (x, y, z, liquid) => { const [a, b] = pt(x, y, z), wall = `M${a - 22} ${b - 250}V${b - 160}L${a - 72} ${b - 12}a72 36 0 0 0 144 0L${a + 22} ${b - 160}V${b - 250}`; pt(x, y, z + 30); return `<ellipse cx=${a} cy=${b - 10} rx=72 ry=36 fill=#0a1319 opacity=.5 />` + liquid(a, b) + `<path fill=#cfeef5 opacity=.12 d="${wall}z"/><path class=j d="${wall}"/><ellipse class=j cx=${a} cy=${b - 250} rx=27 ry=12 />`; };
const juice = (m) => (a, b) => `<path fill=${M[m][1]} d="M${a - 45} ${b - 92}L${a - 66} ${b - 14}a66 32 0 0 0 132 0L${a + 45} ${b - 92}z"/><ellipse cx=${a} cy=${b - 92} rx=45 ry=20 fill=${M[m][0]} />`;

export default {
  // Two fitting cards jump on the message before it reaches the agent.
  'Before every message': () => { const ride = [[0, -16], [0.5, -5], [1.7, -5, 0, 0, 1, 'b'], [2.4, 0]], hopOn = (a, x, y, h, one, two) => mv([[0, 0, 0, 16, 0], [a, 0, 0, 16, 0], [a + 0.1, 0, 0, 14, 1, 'i'], [a + 0.4, 0, 0, -0.8], [a + 0.55]], card(x, y, 13, 17, h, { body: t(8.5, 4.4, one, 2.7, INK, mid) + t(8.5, 7.8, two, 2.7, INK, mid) }));
    return shadow(0, 10, 34, 24) + box(21, 8, 0, 13, 14, 16, 'st') + agent(21.8, 10, 16, 1.08, { eye: '#4a6573' }) + fadeIn(2.3, 2.5, F(21.8, 10 + 8.64, 16 + 11.23, ln([[3.13, 3.13], [4.86, 4.64], [3.13, 6.16]], MINT, 0.86), ln([[6.05, 6.26], [8.53, 6.26]], MINT, 0.86)))
      + box(0, 16, 0, 34, 16, 9, 'dk') + T(0, 16, 9, ln([[1, 4.4], [33, 4.4]], '#8aa3af', 0.6), ln([[1, 11.6], [33, 11.6]], '#8aa3af', 0.6)) + mv(ride, box(2, 18, 10.4, 20, 11, 2.4, 'lt'), hopOn(0.8, 4.2, 18.6, 27, 'run auth', 'tests'), hopOn(1.15, 3.2, 21.6, 18, 'login uses', 'cookies'), bubble(2.4, 25, 13, 18.4, 10.4, 'fix login'), rod('y', 5.6, 10.6, 1.7, 29, 30, 'st', 14, 0), rod('y', 18.4, 10.6, 1.7, 29, 30, 'st', 14, 0)); },

  // The glass passes over a board: one note has the word, the other has the idea.
  'Words and meaning': () => { const n = (y, s, a) => r(3, y, 27, 9, '#33434f', 0.5) + (a ? fadeIn(a, a + 0.15, r(3, y, 27, 9, MINT, 0.5)) : '') + t(5, y + 5.7, s, 2.9, '#e6f0f4') + (a ? fadeIn(a, a + 0.15, t(5, y + 5.7, s, 2.9, INK)) : '');
    return shadow(0, 11, 34, 14) + box(0, 12, 0, 34, 3, 50, 'dk') + F(0.5, 15, 50, r(1, 1, 31, 7.4, '#e6f0f4', 0.6), t(3, 6, 'deploy', 3, INK), n(10.4, 'deploy steps', 1), n(20.6, 'how we ship', 2.1), n(30.8, 'lunch'))
      + mv([[0, 4, 0, -2], [0.3, 4, 0, -2], [0.95, -11, 0, 27], [1.35, -11, 0, 27], [2.05, -11, 0, 17], [2.5, -11, 0, 17], [3]], F(23, 20, 8, ln([[7.4, 7], [14.6, 13.8]], '#22a6c9', 3.6), ln([[7.6, 6.6], [14.8, 13.4]], '#7cf0ff', 0.8), c(0, 0, 9.4, '#cfeef5', 'opacity=.14 '), c(0, 0, 9.4, 'none', 'stroke=#7e95a2 stroke-width=26 '), c(-0.3, -0.3, 9.5, 'none', 'stroke=#f4fbfd stroke-width=11 '))); },

  // Best matches go on the scale first. At the limit the next one waits on the floor.
  'Token budget': () => { const put = (i, a) => mv([[0, 0, 0, 16, 0], [a, 0, 0, 16, 0], [a + 0.08, 0, 0, 14, 1, 'i'], [a + 0.36]], flat(8 + (i % 2) * 2, 12, 31.4 + i * 3, 18, 13, { h: 2.2, txt: i ? 'match' : 'best', size: 3.4 }));
    return shadow(2, 9, 31, 26) + box(4, 9, 0, 27, 20, 25, 'st') + F(4, 29, 25, c(13.5, 12.4, 10.2, '#22313c'), c(13.5, 12.4, 9.2, '#e6f0f4'), [-130, -95, -60, -25, 10].map((g) => { const u = Math.cos(((g - 90) * Math.PI) / 180), v = Math.sin(((g - 90) * Math.PI) / 180); return ln([[13.5 + u * 7.2, 12.4 + v * 7.2], [13.5 + u * 8.4, 12.4 + v * 8.4]], '#5d7683', 0.6); }).join(''), pg([[19.5, 7.1], [22, 6.4], [20.7, 4.4]], '#22a6c9'), t(13.5, 18.4, 'limit', 2.7, '#0f6e88', mid), rot(13.5, 12.4, [[0, -165], [0.5, -165, 'o'], [0.8, -110], [1.1, -110, 'o'], [1.4, -55], [1.7, -55, 'o'], [2.05, 0]], ln([[-1.6, 1.4], [5.8, -5]], INK, 1)), c(13.5, 12.4, 1.3, INK))
      + cyl(17.5, 19, 25, 5, 3.6, 'dk', 0) + box(3, 9, 28.6, 29, 20, 2.6, 'lt') + put(0, 0.2) + put(1, 0.8) + put(2, 1.4) + mv([[0, 0, -20, 46, 0], [2, 0, -20, 46, 0], [2.1, 0, -20, 44, 1], [2.4, 0, -20, 42, 1, 'b'], [2.75, 0, 2, 32, 1, 'i'], [3.1]], flat(9, 31, 0, 17, 10, { m: 'dm', txt: 'over limit', size: 2.7, h: 1.8 })); },

  // The frame reads the card: the matching word lights up and the source comes out below.
  'Why this one': () => shadow(0, 9, 34, 26) + box(0, 9, 0, 34, 22, 13, 'dk') + card(4, 14, 13, 26, 30, { body: t(3, 9, 'we', 3.4, INK) + t(3, 15.4, 'deploy', 3.4, INK) + t(3, 21.6, 'on green', 3.4, INK) })
    + fadeIn(1.3, 1.45, F(4, 15, 43, r(2, 11.2, 14.4, 5.8, INK, 0.7), t(3, 15.4, 'deploy', 3.4, PALE))) + mv([[0, 0, 0, 29], [0.3, 0, 0, 29, 1, 'l'], [1.3, 0, 0, 11, 1, 'l'], [2]], box(30.4, 16, 13.4, 2.6, 4, 10, 'st') + F(3, 19, 23.4, r(0, 0, 28, 10, CYAN, 0.8, 'opacity=.13 '), r(0, 0, 28, 10, 'none', 0.8, 'stroke=#7cf0ff stroke-width=8 ')) + box(1, 16, 13.4, 2.6, 4, 10, 'st'))
    + F(0, 31, 13, r(3.6, 3, 27, 1.6, '#05090c', 0.5)) + slot([0, 31.2, 9], [34, 31.2, 9], [0, 0, -1], mv([[0, 0, 0, 13], [1.7, 0, 0, 13], [2.3]], F(5, 31.4, 9, r(0, 0, 24.4, 8, '#e6f0f4', 0.4), t(12.2, 5.2, 'from notes.md', 2.8, INK, mid)))),

  // A station sign: the old number flips over to the new one, the old plate drops.
  'New fact wins': () => { const D4 = [['8', '4'], ['0', '0'], ['8', '0'], ['0', '0']], tile = (n) => r(0, 0, 6.6, 12.6, '#0a1319', 0.5) + t(3.3, 9.6, n, 9.6, '#eafffb', mid);
    return shadow(0, 12, 34, 10) + box(29.6, 14, 0, 2.4, 2.4, 20, 'dk', 0) + box(2, 14, 0, 2.4, 2.4, 20, 'dk', 0) + box(0.4, 12, 17, 33.2, 5, 29, 'st') + F(0.4, 17, 46, t(3, 7.4, 'port', 4, PALE), c(28.4, 5.8, 1.3, MINT), D4.map(([o, n], i) => { const x = 2.4 + i * 7.3, a = 0.7 + i * 0.22; return `<g transform="translate(${x * 10} 115)">${tile(n)}${tmp([[0], [a + 0.14], [a + 0.15, 0, 0, 0, 0]], sc(0, 6.3, [[0, 1, 1], [a, 1, 1, 'i'], [a + 0.14, 1, 0.04]], `<g transform="translate(0 -63)">${tile(o)}</g>`))}${ln([[0, 6.3], [6.6, 6.3]], '#22313c', 0.5)}</g>`; }).join(''))
      + mv([[0, 0, -10, 26, 0], [1, 0, -10, 26, 0], [1.1, 0, -9, 25, 1, 'i'], [1.7]], flat(7, 27, 0, 20, 11, { m: 'co', h: 1.6, body: t(10, 7.4, '8080', 4.6, INK, mid) })); },

  // The clock runs back to a day in March; what came later goes dark.
  'Time travel': () => { const hand = (g0, l, w) => rot(15.5, 15.5, [[0, g0], [0.3, g0, 'b'], [2.2, 0]], ln([[0, 0], l], INK, w));
    return shadow(0, 9, 34, 26) + box(0, 8, 0, 34, 25, 8, 'dk') + F(0, 33, 8, flip([[0, plate(9, 1.4, 16, 5.2, '26 Dec')], [0.9, plate(9, 1.4, 16, 5.2, '14 Aug')], [1.5, plate(9, 1.4, 16, 5.2, '9 May')], [2.1, plate(9, 1.4, 16, 5.2, '3 Mar', MINT)]])) + rod('y', 17, 28.6, 17.2, 10, 15, 'st', 40) + F(1.5, 15.05, 44.1, c(15.5, 15.5, 15, '#e6f0f4'), Array.from({ length: 12 }, (_, i) => { const a = (i * Math.PI) / 6; return ln([[15.5 + Math.cos(a) * 11.6, 15.5 + Math.sin(a) * 11.6], [15.5 + Math.cos(a) * 13.4, 15.5 + Math.sin(a) * 13.4]], '#5d7683', i % 3 ? 0.6 : 1.3); }).join(''), hand(1440, [-6.4, -7], 1.5), hand(420, [5, -3.4], 2), c(15.5, 15.5, 1.7, '#22a6c9'))
      + [[23.4, 0.7, 'Dec'], [13, 1.6, 'May'], [2.6, 0, 'Mar']].map(([x, a, txt]) => card(x, 25, 8, 8, 9, { m: a ? 'co' : 'mt', ink: a ? '#eef2ff' : INK, txt, size: 3.4 }) + (a ? fadeOut(a, a + 0.4, card(x, 25, 8, 8, 9, { txt, size: 3.4 })) : '')).join(''); },

  // A ticket machine gives the card a slip with its date.
  'Says when it saw it': () => shadow(8, 11, 20, 18) + cyl(17, 19, 0, 8, 2.4, 'dk') + cyl(17, 19, 2.4, 3.2, 18, 'st', 0) + ext('y', rr(3, 19, 28, 32, 7, 5), 11, 25, 'st') + F(3, 25, 51, glass(4, 4, 20, 11.4, t(6, 8.6, 'memory', 2.8, PALE), t(6, 13, 'port 4000', 2.8, SOFT)), r(4, 18.6, 20, 1.8, '#05090c', 0.6), c(23, 26, 1.6, MINT), c(5.4, 26, 1.6, '#22313c'))
    + slot([0, 25.2, 31.4], [34, 25.2, 31.4], [0, 0, -1], mv([[0, 0, 0, 21], [0.5, 0, 0, 21, 1, 'l'], [0.8, 0, 0, 16, 1, 'l'], [1, 0, 0, 16, 1, 'l'], [1.3, 0, 0, 9, 1, 'l'], [1.5, 0, 0, 9, 1, 'l'], [2, 0, 0, 0]], F(9, 25.4, 31.6, pg([[0, 0], [16, 0], [16, 19], [13.4, 17.4], [10.7, 19], [8, 17.4], [5.4, 19], [2.6, 17.4], [0, 19]], '#f4fbfd'), t(8, 7.4, 'seen', 3.6, INK, mid), t(8, 13, '3 Mar', 4, '#0f6e88', mid)))),

  // Two candles: the good one keeps its height, the bad one burns down.
  'Good or bad mark': () => { const flame = (x, y, z, m) => { const [a, b] = pt(x, y, z); return grow(x, y, z, [[0, 1], [0.4, 0.9, 1.12, 'b'], [0.8, 1.06, 0.94, 'b'], [1.2, 0.92, 1.1, 'b'], [1.6, 1.05, 0.95, 'b'], [2, 0.94, 1.08, 'b'], [2.6, 1]], `<path fill=${M[m][0]} d="M${a} ${b - 74}c10 26 24 36 24 52a24 22 0 0 1-48 0c0-16 14-26 24-52z"/><path fill=#ffffff d="M${a} ${b - 40}c5 12 11 16 11 24a11 12 0 0 1-22 0c0-8 6-12 11-24z"/>`); };
    const one = (x, m, z, tr, sign, a) => box(x, 13, 0, 15, 16, 14, 'st') + F(x, 29, 14, c(7.5, 7, 4.6, '#0d1a20'), fadeIn(a, a + 0.1, c(7.5, 7, 4.6, m === 'mt' ? MINT : '#22a6c9')), sign) + cyl(x + 7.5, 21, 14, 6, 2, 'dk') + well(x + 7.5, 21, 15.8, 4.1, mv(tr, cyl(x + 7.5, 21, -8, 4, z + 8, 'lt'))) + mv(tr, seg([[x + 7.5, 21, z], [x + 7.5, 21, z + 2]], 'g'), flame(x + 7.5, 21, z + 1.6, m));
    return shadow(0, 13, 34, 16) + one(18.6, 'cy', 20, [[0, 0, 0, 20], [0.7, 0, 0, 20, 1, 'b'], [2.8]], cross(7.5, 7, 1.3, '#06222b', 1), 0.55) + one(0.4, 'mt', 38, [[0, 0, 0, 2], [0.7, 0, 0, 2], [2.8]], tick(7.3, 7.1, 1.2, INK, 1), 0.25); },

  // Each time the agent looks, one more cell of the battery is full.
  'Use makes it last': () => { const x = 21, y = 16, beam = (a) => tmp([[0, 0, 0, 0, 0], [a, -13, 13, -14, 0], [a + 0.02, -13, 13, -14, 1, 'b'], [a + 0.35, 0, 0, 0, 1], [a + 0.36, 0, 0, 0, 0]], ball(x - 3, y + 6, 26, 2, 'mt'));
    return shadow(8, 6, 26, 22) + cyl(x, y, 0, 12, 3, 'st') + cyl(x, y, 3, 10, 42, 'dk') + [0, 1, 2, 3].map((i) => cyl(x, y, 4.4 + i * 10, 10.2, 8.4, 'dm', 0) + (i ? fadeIn(0.1 + i * 0.75, 0.2 + i * 0.75, cyl(x, y, 4.4 + i * 10, 10.2, 8.4, 'mt')) : cyl(x, y, 4.4, 10.2, 8.4, 'mt'))).join('') + cyl(x, y, 45, 4, 3, 'lt')
      + shadow(0, 25, 12, 10) + agent(0, 25, 0, 1.15) + beam(0.5) + beam(1.25) + beam(2); },

  // An abacus: beads for the words given, beads for the words saved.
  'Token counter': () => { const row = (z, n, m, a) => ext('x', round(16, z, 0.5, 8), 2, 32, 'lt', 0) + Array.from({ length: 6 }, (_, i) => 5 - i).map((i) => { const on = i >= 6 - n, x = on ? 28.6 - (5 - i) * 4.1 : 5 + i * 4.1, k = 5 - i; return on ? mv([[0, 5 + i * 4.1 - x], [a + k * 0.22, 5 + i * 4.1 - x, 0, 0, 1, 'b'], [a + k * 0.22 + 0.3]], ball(x, 16, z, 2.3, m)) : ball(x, 16, z, 2.3, m); }).join('');
    return shadow(0, 11, 34, 12) + box(0, 10, 0, 34, 13, 3, 'dk') + box(32, 14, 3, 2, 4, 46, 'st') + box(2, 14, 26, 30, 4, 2, 'st', 0) + row(12, 4, 'mt', 1.5) + row(19.4, 5, 'mt', 1.2) + row(35, 3, 'co', 0.35) + row(42.4, 4, 'co', 0.15) + box(0, 14, 3, 2, 4, 46, 'st') + box(0, 14, 49, 34, 4, 2, 'st') + F(2, 18.2, 30, plate(0.6, 0.4, 13, 4.8, 'given', '#5a7fe0', '#0b1536')) + F(2, 18.2, 8, plate(0.6, 0.4, 13, 4.8, 'saved', MINT)); },

  // The printer writes a line for each choice, with the reason.
  'Delivery log': () => { const L6 = [['sent', 'match'], ['left out', 'too old'], ['sent', 'pinned'], ['left out', 'no room']];
    return shadow(1, 9, 32, 27) + box(2, 8, 0, 30, 13, 17, 'st') + slot([0, 19, 17], [34, 19, 17], [0, 0, 1], mv([[0, 0, 0, -34], ...[0, 1, 2, 3].flatMap((i) => [[0.3 + i * 0.55, 0, 0, -34 + i * 8.5, 1, 'l'], [0.55 + i * 0.55, 0, 0, -25.5 + i * 8.5, 1, 'l']])], F(3.2, 19, 51, r(0, 0, 27.5, 40, '#f4fbfd'), pg([[0, 0.2], [0, -1.6], [2.5, 0], [5, -1.6], [7.5, 0], [10, -1.6], [12.5, 0], [15, -1.6], [17.5, 0], [20, -1.6], [22.5, 0], [25, -1.6], [27.5, 0], [27.5, 0.2]], '#f4fbfd'), L6.map(([a, b], i) => (a === 'sent' ? r(1.2, 2.4 + i * 8, 9, 5, MINT, 0.6) : '') + t(1.9, 5.9 + i * 8, a, 2.6, INK) + t(15.4, 5.9 + i * 8, b, 2.6, a === 'sent' ? INK : '#3f5966')).join(''))))
      + box(2, 21, 0, 30, 13, 13, 'st') + T(2, 21, 13, r(3, 2, 24, 3, '#0a1116', 0.6), r(4, 7, 9, 3.6, SCR, 0.6), c(24, 8.6, 1.5, MINT)); },

  // A guess is pinned on the target, then the arrow shows where it really was.
  'Predictions': () => shadow(3, 10, 28, 14) + box(26, 9, 0, 2.4, 2.4, 18, 'dk', 0) + box(6, 9, 0, 2.4, 2.4, 18, 'dk', 0) + rod('y', 17, 28, 17.4, 12, 16, 'st', 40) + F(0, 16.05, 45.4, [[16.4, '#e6f0f4'], [12.6, '#22a6c9'], [8.8, '#e6f0f4'], [5, '#22a6c9'], [1.7, '#e6f0f4']].map(([q, f]) => c(17, 17.4, q, f)).join(''), ln([[8.4, 11.4], [19.8, 19.6]], INK, 0.7, dr(1.9, 2.3)))
    + mv([[0, -4, 22, 8, 0], [0.2, -4, 22, 8, 1], [0.7]], F(8.4, 16.4, 34, r(-5.8, -11.4, 14, 5.6, MINT, 0.6), t(1.2, -7.4, 'guess', 3, INK, mid), ln([[0, 0], [0, -6]], MINT, 0.9), c(0, 0, 1.3, MINT)))
    + fadeIn(1.75, 1.9, F(20.6, 16.6, 35.4, plate(0, 0, 11, 5.6, 'real', '#7cf0ff', INK, 3))) + mv([[0, 0, 40, 6, 0], [1.2, 0, 40, 6, 0], [1.25, 0, 34, 5, 1, 'i'], [1.6]], rod('y', 19.8, 25.8, 0.8, 16.4, 34, 'lt', 8, 0) + F(19.8, 34, 25.8, pg([[-2.6, -2.6], [0, 0], [2.6, -2.6], [2.6, 0.4], [0, 3], [-2.6, 0.4]], '#22a6c9'))),

  // The monitor finds the fault, the spanner turns, the third lamp is mint again.
  'Checkup': () => { const beat = [[2, 11], [8, 11], [10, 11], [11.6, 5], [14, 16.6], [16, 8.6], [17.4, 11], [22, 11], [23.6, 6], [25.6, 14.6], [27, 11], [30, 11]];
    return shadow(0, 10, 34, 20) + box(3, 11, 0, 28, 16, 3, 'dk') + box(14, 16, 3, 6, 6, 9, 'dk', 0) + box(0, 11, 11, 34, 15, 38, 'st') + F(0, 26, 49, glass(2, 2, 30, 19, t(4, 6, 'hippo doctor', 2.7, SOFT), `<g transform="translate(0 28)">${ln(beat, MINT, 0.9, dr(0.1, 1))}</g>`), r(2, 23, 30, 12.6, '#22313c', 0.8), [7.4, 17].map((x, i) => fadeIn(0.5 + i * 0.35, 0.6 + i * 0.35, c(x, 29.2, 3.2, MINT)) + tick(x, 29.4, 0.9, INK, 0.8)).join(''), c(26.6, 29.2, 3.2, '#22a6c9'), tmp([[0], [2.3], [2.4, 0, 0, 0, 0]], cross(26.6, 29.2, 0.9, '#eafffb', 0.8)), fadeIn(2.35, 2.5, c(26.6, 29.2, 3.2, MINT), tick(26.6, 29.4, 0.9, INK, 0.8)))
      + tmp([[0, 12, 14, 0, 0], [1.2, 12, 14, 0, 0], [1.5, 0, 0, 0, 1], [2.4, 0, 0, 0, 1], [2.8, 12, 14, 0, 0]], F(26.6, 27, 19.8, rot(0, 0, [[0, -30], [1.5, -30, 'b'], [1.9, 40, 'b'], [2.05, 0, 'b'], [2.4, 60]], ln([[3.4, 3.4], [13, 13]], '#c9d8df', 3.2), c(0, 0, 4.7, 'none', 'stroke=#c9d8df stroke-width=24 stroke-dasharray="232 63" transform=rotate(72) ')))); },

  // Two flasks, one gets a card and turns mint.
  'With and without': () => { const stand = (x, n) => box(x, 13, 0, 16, 17, 13, 'st') + F(x, 30, 13, plate(1.2, 4, 13.6, 5.4, n)), rise = (x, a) => tmp([[0, 0, 0, 0, 0], [a, 0, 0, 0, 0], [a + 0.1, 0, 0, 0, 0.9, 'l'], [a + 0.8, 0, 0, 9, 0]], ball(x, 22, 17, 1.1, 'mt'));
    return shadow(0, 13, 34, 17) + stand(17.8, 'without') + flask(25.8, 21, 13, juice('co')) + stand(0, 'with') + flask(8, 21, 13, (a, b) => juice('co')(a, b) + fadeIn(1.1, 1.8, juice('mt')(a, b)) + rise(6, 1.3) + rise(10, 1.6) + rise(8, 2)) + tmp([[0, 0, 0, 16, 0], [0.2, 0, 0, 16, 1, 'i'], [0.9, 0, 0, -10, 1, 'l'], [1.1, 0, 0, -18, 0]], card(4.3, 20.6, 42, 7.4, 6, { txt: 'note', size: 2.7 })); },
};
