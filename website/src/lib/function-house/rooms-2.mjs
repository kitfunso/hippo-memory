// Where it keeps things, how it tidies up.
import { box, ext, F, T, r, c, ln, pg, t, mid, seg, cyl, rod, round, mv, tmp, rot, sc, dr, slot, M, pt } from './iso.mjs';
import { shadow, card, flat, tick, glass, clear, fadeIn, fadeOut, glow, plate, grow, ball, tube, drawer, INK, SCR, MINT, PALE, CYAN, SOFT } from './props.mjs';

export default {
  // The card drops into its slot with a date; the gauge beside it fills to a strength.
  'New memories': () => shadow(0, 8, 34, 24) + box(0, 8, 0, 34, 23, 12, 'dk') + F(0, 31, 12, t(4.4, 7.2, 'date', 2.8), t(18.6, 7.2, 'strength', 2.8)) + cyl(29, 18, 12, 5, 2, 'st')
    + tube(29, 18, 14, 3.6, 31, grow(29, 18, 14, [[0, 1, 0.02], [1, 1, 0.02, 'b'], [2.3, 1, 1.05], [2.6, 1, 1]], cyl(29, 18, 14, 3, 23, 'mt'))) + T(1, 19, 12, r(0, 0, 22, 3, '#0a1116', 0.8))
    + slot([0, 21.4, 12], [30, 21.4, 12], [0, 0, 1], mv([[0, 0, 0, 24, 0], [0.15, 0, 0, 24, 1, 'i'], [0.6, 0, 0, -1.6], [0.85]], card(2, 20, 10, 20, 24, { body: t(10, 8.6, '26 Dec', 4.4, INK, mid) + t(10, 14.4, 'new', 3.2, INK, mid) + t(10, 18.6, 'memory', 3.2, INK, mid) }))),

  // Lines from many notes gather on one clipboard.
  'Merged lessons': () => { const row = (i, s, x, y) => mv([[0, x, y, 4, 0], [0.2 + i * 0.55, x, y, 4, 0], [0.3 + i * 0.55, x, y, 4, 1], [0.95 + i * 0.55]], F(6.4, 18.4, 34 - i * 8.6, r(0, 0, 21.6, 7, MINT, 0.6), tick(2.6, 3.5, 0.8, INK, 0.7), t(5.4, 4.5, s, 2.7, INK)));
    return shadow(3, 10, 28, 20) + box(26, 8, 0, 2, 2, 30, 'dk', 0) + box(5, 8, 0, 2, 2, 30, 'dk', 0) + box(3, 14, 4, 28, 3, 43, 'st') + F(5, 17.4, 43.4, r(0, 0, 24, 37, '#e6f0f4', 0.6), t(1.8, 6, 'releases', 3.4, INK)) + box(11, 16, 43, 12, 3.4, 4.4, 'lt') + box(1.5, 13, 1.6, 31, 8, 2.4, 'dk')
      + row(2, 'tell all', 2, 12) + row(1, 'tag it', 15, 8) + row(0, 'run tests', -16, 6); },

  // The pin goes in. The notes around it fade, the pinned one does not.
  'Pinned rules': () => { const n = (x, z, w, h, a) => card(x, 16, z, w, h, { m: 'dm', txt: 'note', size: 3 }) + (a ? fadeOut(a, a + 0.7, card(x, 16, z, w, h, { txt: 'note', size: 3 })) : '');
    return shadow(0, 10, 34, 14) + box(28, 8, 0, 2, 3, 40, 'dk', 0) + box(4, 8, 0, 2, 3, 40, 'dk', 0) + box(0, 12, 4, 34, 3, 46, 'st') + F(0, 15, 50, r(1.6, 1.6, 30.8, 42.8, '#16232c', 0.6)) + n(19, 7, 12.6, 11, 1.7) + n(3, 7, 13.4, 11, 1.4) + n(20.6, 21.6, 11, 10, 2)
      + card(3, 16, 21, 16, 25, { body: t(8, 15.4, 'always', 3.4, INK, mid) + t(8, 20, 'test', 3.4, INK, mid) }) + mv([[0, 0, 16, 6, 0], [0.2, 0, 16, 6, 1], [0.8, 0, 9, 3, 1, 'i'], [1]], rod('y', 11, 41.6, 1.1, 17, 20, 'lt', 12, 0) + rod('y', 11, 41.6, 3, 20, 22, 'lt', 22) + rod('y', 11, 41.6, 1.8, 22, 25, 'lt', 18)); },

  // A cabinet with a drawer for each kind.
  'Decisions and playbooks': () => { const names = ['decisions', 'policies', 'step lists', 'skills', 'incidents'];
    return shadow(4, 5, 30, 20) + box(5, 4, 0, 28, 16, 50, 'dk') + F(5, 20, 50, r(0.8, 0.8, 26.4, 48, '#0a1218', 0.4)) + [4, 3, 2, 1, 0].map((i) => drawer(6.6, 20, 1.6 + (4 - i) * 9.5, 24.8, 8, 4 + i * 3.4, 0.15 + i * 0.42, names[i], box(8.6, 22 + i * 3.4, 3 + (4 - i) * 9.5, 20, 0.8, 8.4, 'mt'))).join(''); },

  // Points on a glass board, and the strings between them.
  'Link map': () => { const P = [[7.4, 11, 'decision'], [25.4, 11, 'policy'], [7.4, 32, 'customer'], [25, 32, 'brief']], H = [16.4, 21.4];
    return shadow(0, 12, 34, 12) + box(1, 11, 0, 32, 12, 4, 'dk') + clear(0.5, 16, 4, 33, 2, 44) + F(0.5, 18, 48, P.map(([x, y], i) => ln([H, [x, y]], '#7fe9da', 0.7, dr(0.5 + i * 0.4, 1 + i * 0.4))).join(''), ln([[7.4, 11], [25.4, 11]], CYAN, 0.5, dr(2.1, 2.5)), ln([[7.4, 32], [25, 32]], CYAN, 0.5, dr(2.3, 2.7)),
      sc(...H, [[0, 0], [0.15, 0, 0, 'o'], [0.6, 1]], c(0, 0, 4.2, MINT), t(0, 0.9, 'page', 2.7, INK, mid)), P.map(([x, y, n], i) => sc(x, y, [[0, 0], [0.85 + i * 0.4, 0, 0, 'o'], [1.2 + i * 0.4, 1]], c(0, 0, 2.7, i % 2 ? '#5a7fe0' : '#22a6c9'), c(0, 0, 1, '#eafffb')) + t(Math.max(8, x), i < 2 ? y - 4.6 : y + 6.6, n, 2.7, '#eef6f9', mid)).join('')); },

  // Asleep under a dust sheet: the sheet lifts and one card comes back.
  'Dormant shelf': () => { const s = (x, z) => card(x, 19.4, z, 8.6, 12, { m: 'co', txt: 'faded', size: 2.6, ink: '#eef2ff' });
    return shadow(1, 8, 32, 14) + box(1, 7, 0, 32, 2, 48, 'dk') + box(31, 9, 0, 2, 12, 48, 'st') + box(3, 9, 2, 28, 12, 2, 'st') + s(21.4, 4) + s(12.4, 4) + s(3.6, 4) + box(3, 9, 24, 28, 12, 2, 'st') + F(3, 21, 27, plate(5.6, 0, 16.8, 5, '180 days')) + s(21.4, 26) + s(3.6, 26) + box(1, 9, 0, 2, 12, 48, 'st') + box(1, 7, 48, 32, 14, 1.6, 'st')
      + tmp([[0], [0.3, 0, 0, 0, 1, 'i'], [0.9, 0, 5, 14, 0]], F(1, 21.4, 50, pg([[0, 0], [32, 0], [32.6, 24], [27, 22.4], [22, 25], [16, 22.6], [10, 25.4], [5, 22.8], [-0.6, 24.6]], '#9fb3bd'), ln([[9, 1], [8, 21]], '#7e95a2', 0.6), ln([[21, 1], [22.4, 22]], '#7e95a2', 0.6)))
      + mv([[0, 0, -16, 26, 1], [1.2, 0, -16, 26, 1, 'b'], [1.7, 0, -4, 24, 1, 'b'], [2.4]], card(10.4, 30, 0.4, 13, 14, { m: 'co', txt: 'faded', size: 3, ink: '#eef2ff' }), fadeIn(1.4, 2.2, card(10.4, 30, 0.4, 13, 14, { txt: 'restored', size: 2.6 }))); },

  // A light bar passes under the lid and a plain text file slides out.
  'Readable copy': () => shadow(1, 8, 32, 30) + box(1, 7, 0, 32, 21, 27, 'st') + F(1, 28, 27, r(3, 9.4, 26, 3, '#0a1116', 0.6), r(3, 3, 9, 3.4, SCR, 0.5), c(27, 4.6, 1.3, MINT), r(3, 17, 26, 0.6, '#22313c'), r(13, 19.5, 6, 1, '#22313c', 0.4))
    + T(1, 7, 27, r(3, 3, 26, 14, '#0d1a20', 0.6)) + flat(9, 10.6, 27.1, 14, 10, { h: 0.7, txt: 'lesson', size: 3 }) + mv([[0, -21], [0.2, -21, 0, 0, 1, 'l'], [0.8, 0, 0, 0, 1, 'l'], [1.4, -21, 0, 0, 1, 'l'], [2, 0]], T(27, 10, 28, r(-2.4, 0, 5.6, 14, PALE, 0, 'opacity=.35 '), r(-0.6, 0, 2, 14, '#ffffff')))
    + ext('x', [[7, 28.4], [7, 32], [2.5, 47], [1, 46]], 1, 33, 'st') + box(3, 27, 14, 28, 11, 1.2, 'dk') + slot([0, 28.2, 17.6], [34, 28.2, 17.6], [0, 1, 0], mv([[0, 0, -17], [0.9, 0, -17, 0, 1, 'l'], [2.2, 0, -1, 0, 1], [2.5]], box(6, 28.4, 15.4, 22, 15, 0.8, 'wh') + T(6, 28.4, 16.2, t(2, 5, 'lesson.md', 3, INK), t(2, 9.4, 'plain text', 2.8, '#2c4a57')))),

  // The sun comes up and the sweeper makes its round.
  'Daily run': () => { const bit = (x, y, a, s = 1.8) => fadeOut(a, a + 0.12, box(x, y, 3, s, s, s, 'co', 0)), W = [[0, -21], [0.5, -21, 0, 0, 1, 'l'], [1.3, 0, 0, 0, 1, 'l'], [1.55, 1, -11, 0, 1, 'l'], [2.4, -21, -11, 0, 1, 'l'], [3, 0, 0, 0, 1]];
    return shadow(0, 4, 34, 34) + box(0, 3, 0, 34, 2, 48, 'st') + F(0, 5, 48, r(3, 3, 28, 25, '#1b2f6b')) + mv([[0, 0, 0, -21], [2.4, 0, 0, 1], [2.8]], F(0, 5, 48, c(17, 15.4, 11.5, PALE, 'opacity=.14 '), c(17, 15.4, 8.6, PALE, 'opacity=.2 '), c(17, 15.4, 6, '#d9fff8'))) + F(0, 5, 48, r(0, 28, 34, 17.2, M.st[1]), r(1.5, 27.4, 31, 1.8, '#c9d8df', 0.4), r(16.2, 3, 1.6, 25, '#c9d8df'), r(3, 14.4, 28, 1.4, '#c9d8df'), ln([[3, 28], [3, 3], [31, 3], [31, 28]], '#c9d8df', 1.2))
      + box(0, 5, 0, 34, 33, 3, 'dk') + [20, 11, 2].map((x) => flat(x + 1.6, 7.6, 3, 8, 7, { h: 1.6, txt: 'note', size: 2.8 })).join('') + bit(27, 19, 1.55) + bit(18, 20, 1.75, 2.4) + bit(9, 19, 2.1) + bit(4, 21, 2.3) + bit(8, 31, 0.75, 2.4) + bit(15, 30, 0.95) + bit(23, 32, 1.2) + mv(W, cyl(27, 30.5, 3, 5.4, 3, 'lt'), cyl(27, 30.5, 6, 2.2, 1, 'mt')); },

  // A press makes one card of three; the pale originals slide out.
  'Merge': () => { const P = [[0, 0, 0, 0], [0.35, 0, 0, 0, 1, 'i'], [0.8, 0, 0, -13.6], [1.25, 0, 0, -13.6], [1.9, 0]]; const old = (i) => mv([[0, 0, -16, 6, 0], [1.3, 0, -16, 6, 0], [1.35, 0, -14, 6, 1], [2.1 + i * 0.12, 0, 0, 0, 1]], flat(5 + i * 1.6, 30 - i * 1, 1 + i * 1.5, 20, 11, { m: 'dm', txt: 'note', size: 3.6, h: 1.1 }));
      return shadow(0, 8, 34, 32) + box(1, 8, 0, 32, 20, 10, 'dk') + box(30, 15, 10, 3, 5, 36, 'st') + mv([[0, 0, 0, 0, 0], [0.8, 0, 0, 0, 0], [0.81]], flat(7, 11, 10, 20, 13, { h: 3.4, txt: 'one note', size: 3.6 })) + tmp([[0], [0.8], [0.81, 0, 0, 0, 0]], [0, 1, 2].map((i) => flat(7 + (i - 1) * 1.4, 11, 10 + i * 3.4, 20, 13, { h: 1.5, txt: 'note', size: 3.6 })).join(''))
      + mv(P, cyl(17, 18, 31, 3, 16, 'lt', 0), box(4.6, 9, 27, 25, 18, 4.4, 'st')) + box(1, 15, 10, 3, 5, 36, 'st') + box(0, 9, 45, 34, 17, 6, 'st') + F(0, 26, 51, r(3, 2, 28, 1.6, '#22313c', 0.4)) + F(1, 28, 10, r(2, 3, 26, 1, '#05090c', 0.4)) + old(0) + old(1) + old(2); },

  // Twins on two stands. The floor opens under the weaker one.
  'Remove twins': () => { const bars = (n, a) => [0, 1, 2, 3].map((i) => r(2 + i * 2.9, 9, 2, 4, i < n ? (a ? '#2f5f5b' : MINT) : '#0d1a20', 0.4)).join(''), twin = (x) => card(x + 1, 20, 18, 13, 16, { body: t(6.5, 7, 'use', 3, INK, mid) + t(6.5, 11.4, 'UTC', 3, INK, mid) });
    return shadow(0, 13, 34, 17) + box(18, 12, 0, 15.6, 17, 18, 'st') + F(18, 29, 18, bars(1, 1), fadeOut(1.4, 1.9, r(2, 9, 2, 4, MINT, 0.4))) + mv([[0, 0, 0, 0, 0], [0.95, 0, 0, 0, 0], [1.05]], T(18, 12, 18, r(1.4, 5, 12.8, 9, '#05090c', 0.4), r(1.4, 5, 12.8, 1.4, '#22313c'))) + slot([18, 21, 18], [34, 21, 18], [0, 0, 1], tmp([[0], [1.05, 0, 0, 0, 1, 'i'], [1.6, 0, 0, -19, 1], [1.61, 0, 0, -19, 0]], twin(18.3)))
      + box(0, 12, 0, 15.6, 17, 18, 'st') + F(0, 29, 18, bars(4)) + fadeIn(1.7, 2.1, glow(7.8, 20, 18.1, 8, MINT, 0.4)) + mv([[0], [1.65, 0, 0, 0, 1, 'o'], [1.8, 0, 0, 3, 1, 'i'], [2.05]], twin(0.4)); },

  // A row of lamps: the one that is used stays bright, the others go quiet.
  'Fading': () => { const L4 = [[27.6, 14, 1.6], [20, 18, 0], [12.4, 22, 1.2], [4.8, 26, 0.8]];
    return shadow(0, 10, 34, 26) + L4.map(([x, y, a], i) => { const on = !a, h = 10 + (3 - i) * 5, cap = cyl(x, y, h, 2.6, 3.4, 'lt', 0); const bulb = (m) => cap + ball(x, y, h + 8.6, 5.4, m);
      return box(x - 4.6, y - 5, 0, 9.2, 10, h, 'dk') + F(x - 4.6, y + 5, h, on ? t(4.6, 5, 'used', 2.8, MINT, mid) : i === 3 ? t(4.6, 5, 'unused', 2.6, SOFT, mid) : '') + (on ? glow(x, y, h + 0.1, 5, MINT, 0.5) + bulb('mt') + [0.6, 1.5, 2.4].map((q) => tmp([[0, 0, 0, 0, 0], [q, 0, 0, 0, 0], [q + 0.05, 0, 0, 0, 0.9], [q + 0.6, 0, 0, 0, 0]], grow(x, y, h + 8.6, [[0, 1], [q, 1], [q + 0.6, 1.7]], `<circle class=j cx=${pt(x, y, h + 8.6)[0]} cy=${pt(x, y, h + 8.6)[1]} r=60 />`))).join('') : bulb('dm') + fadeOut(a - 0.4, a + 1.3, bulb('mt'))); }).join(''); },

  // The big switch goes over to the new tool and the old card goes dark.
  'Tool switch': () => { const blade = [[0, -86], [0.6, -86, 0, 'i'], [1, 6], [1.2, 0]].map(([a, g, , e]) => [a, g, e]);
    return shadow(0, 8, 34, 26) + box(1, 8, 0, 32, 4, 49, 'dk') + F(1, 12, 49, r(1.6, 1.6, 28.8, 32, '#14202a', 0.6), plate(2.6, 3, 13, 5, 'old tool', '#5a7fe0', '#0b1536'), plate(16.6, 3, 13, 5, 'new tool', MINT, INK), r(6.4, 10, 4.4, 5, '#7e95a2', 0.5), r(21.4, 10, 4.4, 5, '#7e95a2', 0.5), r(12, 25, 8, 7, '#3b5160', 0.6), fadeIn(1, 1.1, c(23.6, 12.4, 5, MINT, 'opacity=.3 ')))
      + F(1, 14, 49, rot(16, 28.4, blade, ln([[0, 0], [10.4, -20.6]], '#c9d8df', 2.6), ln([[0.7, -1], [10, -19.4]], '#f4fbfd', 0.6), ln([[7.6, -15], [10.4, -20.6]], '#0f2a33', 3.6), c(0, 0, 2.2, '#33434f'), c(0, 0, 0.9, '#c9d8df')))
      + box(0, 18, 0, 34, 16, 6, 'st') + card(18.6, 24, 6, 13, 10, { txt: 'new note', size: 2.6 }) + card(3, 24, 6, 13, 10, { m: 'co', ink: '#eef2ff', txt: 'old note', size: 2.6 }) + fadeOut(1.1, 2, card(3, 24, 6, 13, 10, { txt: 'old note', size: 2.6 })); },

  // A hoist lifts the best card from the project bench to the shared deck.
  'Share up': () => { const P = [[0, -18.6, 9, -26.8], [0.4, -18.6, 9, -26.8, 1, 'b'], [1.5, -18.6, 9, 2, 1, 'b'], [2.3, 0, 0, 2], [2.6]];
    return shadow(0, 8, 34, 28) + box(31, 9, 0, 2, 2, 33, 'dk', 0) + box(17.4, 9, 0, 2, 2, 33, 'dk', 0) + box(31, 23, 0, 2, 2, 33, 'dk', 0) + box(16, 8, 33, 18, 18, 3.6, 'st') + box(17, 25.6, 28, 16, 1.4, 7, 'lt') + F(17, 27, 35, t(8, 4.9, 'shared', 3.2, INK, mid)) + box(17.4, 23, 0, 2, 2, 33, 'dk', 0) + card(20, 11, 36.6, 12, 9, { txt: 'lesson', size: 2.8 }) + box(1, 20, 0, 15, 15, 7, 'st') + F(1, 35, 7, t(7.5, 5, 'project', 2.8, SOFT, mid))
      + flat(3, 23, 7, 11, 9, { m: 'dm', txt: 'lesson', size: 2.7, h: 1.4 }) + mv(P, card(20, 17.6, 36.8, 12, 9, { txt: 'best', size: 3.2 }), seg([[26, 18, 46], [26, 18, 56]], 'v'), seg([[22, 18, 46], [26, 18, 50], [30, 18, 46]], 'v'))
      + box(2, 15, 0, 2.4, 2.4, 54, 'dk', 0) + box(1, 14.6, 53, 33, 3.4, 2.6, 'lt'); },
};
