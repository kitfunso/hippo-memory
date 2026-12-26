// Ground floor, left: what it notices, what it checks first. A machine stands on x 0-34, y 0-36. Things are drawn where they end; tracks say where they were.
import { box, ext, F, T, r, c, ln, pg, t, mid, cyl, round, mv, tmp, rot, sc, slot } from './iso.mjs';
import { shadow, card, flat, tick, cross, glass, table, clear, lamp, fadeIn, fadeOut, wipe, open, glow, plate, shake, INK, SCR, MINT, PALE, CYAN, SOFT } from './props.mjs';

/** A comma-shaped quote mark in x and z; turned for the opening one. */
const quote = (cx, cz, q, turned) => [...round(cx, cz, q, 18, -35, 232), [cx - q * 0.95, cz - q * 2.1]].map(([x, z]) => (turned ? [2 * cx - x, 2 * cz - z] : [x, z]));

export default {
  // A terminal hears "never": the rule rises out of its top as a plate.
  'Your corrections': () => shadow(3, 10, 28, 22) + box(5, 11, 0, 24, 19, 12, 'dk') + F(5, 30, 12, t(2, 6.9, 'Claude Code', 2.6, SOFT), c(21.2, 6, 1.2, MINT))
    + box(2, 9, 12, 30, 21, 25, 'st') + F(2, 30, 37, glass(2.4, 2.6, 25.2, 18, fadeIn(1.1, 1.3, r(3.2, 4.2, 12, 5, '#134a47', 0.6)), t(4.4, 8, 'never', 3.4, PALE), t(4.4, 13, 'push to', 3.4), t(4.4, 17.6, 'main', 3.4), wipe(2.4, 2.6, 25.2, 18, 0.15, 1)))
    + T(2, 9, 37, r(4, 7.6, 22, 2.6, '#101a20', 0.8)) + slot([6, 18, 37], [28, 18, 37], [0, 0, 1], mv([[0, 0, 0, -14], [1.6, 0, 0, -14], [2.2, 0, 0, 1.4], [2.5]], card(7, 17.5, 37, 20, 12.5, { body: c(2, 2, 0.7, INK) + c(18, 2, 0.7, INK) + t(10, 8, 'rule', 4.6, INK, mid) }))),

  // A typewriter: one phrase of a passing remark is lifted off the page.
  'What you type': () => shadow(1, 8, 32, 27) + table(1, 8, 31, 26, 8) + box(4, 13, 8, 25, 13, 9, 'dk')
    + mv([[0, 4, 0, 0, 1, 'l'], [0.6, -4, 0, 0, 1, ''], [0.72, 4, 0, 0, 1, 'l'], [1.2, -4, 0, 0, 1, ''], [1.32, 4, 0, 0, 1, 'l'], [1.75, 0]],
      F(6, 16, 42, r(0, 0, 21, 25, '#e6f0f4', 0.5), fadeIn(1.9, 2.1, r(1.2, 13.2, 14.6, 4.4, '#8ff0e2', 0.5)), t(2, 6, 'by the way,', 2.7, INK), t(2, 11.2, 'we ship on', 2.7, INK), t(2, 16.4, 'Tuesdays', 2.7, INK), wipe(1, 2.6, 19.5, 4.6, 0.1, 0.6, '#e6f0f4'), wipe(1, 7.8, 19.5, 4.6, 0.72, 1.2, '#e6f0f4'), wipe(1, 13, 19.5, 4.8, 1.32, 1.75, '#e6f0f4')),
      ext('x', round(17.5, 18.4, 2.4, 16), 3, 31, 'st'), cyl(1.6, 17.5, 17.4, 1.6, 2.2, 'lt', 0))
    + box(4, 26, 8, 25, 8, 4, 'st') + T(4, 26, 12, [2, 4.2, 6.4].map((y, i) => ln([[2.4 + i * 0.6, y], [22.6, y]], '#0d171d', 1.7, 'stroke-dasharray="0 27" ')).join(''), [[5.1, 2], [13.8, 4.2], [18.2, 2], [9.2, 6.4], [16.4, 4.2]].map(([x, y], i) => tmp([[0, 0, 0, 0, 0], [0.2 + i * 0.32, 0, 0, 0, 0], [0.24 + i * 0.32], [0.46 + i * 0.32, 0, 0, 0, 0]], c(x, y, 1, MINT))).join(''))
    + mv([[0, -11, 0, -18, 0], [2.1, -11, 0, -18, 0], [2.2, -11, 0, -18, 1], [2.9, 0, 0, 0, 1]], card(18, 17, 42.6, 16, 8.6, { txt: 'Tuesdays', size: 2.7 })),

  // A test fails: the cabinet rattles, the lamp comes on, and the lesson drops into the tray.
  'Failed commands': () => shadow(3, 8, 28, 30) + shake(0.75, 0.7, box(4, 8, 0, 26, 19, 43, 'st') + F(4, 27, 43, glass(2.2, 2.6, 21.6, 16.4, t(4, 9, 'npm test', 3, SOFT), wipe(2.4, 4, 21, 7, 0.1, 0.6), fadeIn(0.7, 0.75, cross(5.4, 14.2, 1.2), t(8.6, 15.4, 'failed', 3, CYAN))), r(2.2, 22.5, 21.6, 1, '#22313c'), r(2.2, 25, 21.6, 1, '#22313c'), r(3, 29.4, 20, 3.2, '#0a1116', 0.8))
      + cyl(24, 15, 43, 3.2, 1.4, 'dk', 0) + fadeIn(0.72, 0.8, glow(24, 15, 43.1, 9, CYAN, 0.4)) + cyl(24, 15, 44.4, 2.3, 5, 'cy') + fadeOut(0.7, 0.8, cyl(24, 15, 44.4, 2.3, 5, 'dk')))
    + box(6, 27, 8.4, 22, 11, 1.6, 'dk') + slot([4, 27.2, 12.4], [30, 27.2, 12.4], [0, 1, 0], mv([[0, 0, -12], [1.5, 0, -12], [2.2]], flat(8, 28, 10.2, 18, 9, { h: 1.4, body: t(9, 5.6, 'lesson', 3, INK, mid) }))),

  // Days turn over on a big calendar; the note that was stuck on it stays.
  'Lessons from replies': () => { const day = (n) => r(0, 0, 25, 27, '#e6f0f4', 0.6) + t(12.5, 20, n, 17, '#1b2b35', mid + 'letter-spacing=-10 ');
    return shadow(3, 12, 30, 15) + box(3, 11, 0, 29, 15, 3, 'dk') + box(4, 14, 3, 27, 6, 40, 'st') + F(4, 20, 43, r(0, 0, 27, 9, '#22a6c9'), t(13.5, 6.2, 'Dec', 4, '#06222b', mid)) + F(5, 20.3, 33, day('26'), tmp([[0], [2.1], [2.11, 0, 0, 0, 0]], sc(0, 0, [[0, 1, 1], [1.7, 1, 1, 'i'], [2.1, 1, 0]], day('25'))), tmp([[0], [1.4], [1.41, 0, 0, 0, 0]], sc(0, 0, [[0, 1, 1], [1, 1, 1, 'i'], [1.4, 1, 0]], day('24'))))
      + [7.4, 26].map((x) => box(x, 19.5, 40, 1.4, 2.4, 5, 'lt', 0)).join('') + mv([[0, -8, 14, 10, 0], [0.15, -8, 14, 10, 0], [0.7]], card(16, 21.4, 5, 17, 10, { txt: 'lesson', size: 3.4 })); },

  // A scanner runs along a commit graph; each fix stands up as a card.
  'Git history': () => shadow(0, 7, 34, 28) + box(0, 7, 0, 34, 27, 11, 'dk') + F(0, 34, 11, t(2.6, 7, 'git log', 3.6, SOFT), c(29.6, 5.6, 1.2, MINT))
    + T(0, 7, 11, r(1, 1, 32, 25, '#14202a', 1), ln([[2, 18.5], [32, 18.5]], '#8aa3af', 1.1), ln([[4, 18.5], [9, 8.5], [24, 8.5], [30, 18.5]], '#5a7fe0', 1.1), [[4, 18.5], [15.5, 18.5], [30, 18.5], [23, 8.5]].map(([x, y]) => c(x, y, 1.9, '#c9d8df')).join(''), [[14, 8.5], [9.5, 18.5], [23.5, 18.5]].map(([x, y]) => c(x, y, 2.5, MINT)).join(''))
    + mv([[0, -29], [0.3, -29, 0, 0, 1, 'l'], [2.3]], box(29.5, 6, 11, 3, 2.4, 20, 'st', 0) + box(29.5, 6, 31, 3, 29, 3.4, 'st') + T(29.5, 7, 11.1, r(0.6, 1, 1.6, 25, PALE)) + box(29.5, 32.6, 11, 3, 2.4, 20, 'st', 0))
    + [[9.3, 15, 1.25], [19, 25, 1.9], [4.8, 25, 0.95]].map(([x, y, a]) => mv([[0, 0, 0, -5, 0], [a, 0, 0, -5, 0], [a + 0.08, 0, 0, -4, 1, 'o'], [a + 0.5]], card(x, y, 11.4, 9.4, 8, { txt: 'fix', size: 3.2 }))).join(''),

  // Three slots, three agents, one tray.
  "Other agents' notes": () => shadow(2, 6, 31, 33) + box(3, 6, 0, 29, 11, 47, 'dk') + F(3, 17, 47, ['Claude Code', 'Codex', 'Gemini CLI'].map((n, i) => r(1.6, 2 + i * 11.4, 25.8, 10, '#22313c', 0.8) + t(3.4, 6.2 + i * 11.4, n, 2.9) + r(3.4, 8.4 + i * 11.4, 22, 1.8, '#05090c', 0.6)).join(''))
    + open(4, 20, 0, 27, 17, 8, 'st', [2, 1, 0].map((i) => mv([[0, 0, -10, 24.6 - 2 + i * 11.4 - 2, 0], [0.2 + (2 - i) * 0.75, 0, -10, 20.6 + i * 11.4, 0], [0.25 + (2 - i) * 0.75, 0, -10, 20.6 + i * 11.4, 1], [0.55 + (2 - i) * 0.75, 0, -2, 20.6 + i * 11.4, 1, 'i'], [0.95 + (2 - i) * 0.75, 0, 0, 0]], flat(6 + (2 - i), 22 + (2 - i) * 0.8, 1 + (2 - i) * 2.6, 20, 11, { h: 1.6, txt: 'note', size: 3.6 }))).join('')),

  // A moving crate of old files: a card jumps from each of them into the store.
  'Old memories and files': () => { const file = (y, z, n) => box(1.6, y, z, 20.6, 0.6, 20, 'wh', 0) + F(1.6, y + 0.6, z + 20, t(0.9, 4, n, 2.6, INK)); const hop = (a, y, z, k, txt) => mv([[0, -20, y - 9, z - 13, 0], [a, -20, y - 9, z - 13, 0], [a + 0.05, -20, y - 9, z - 13, 1], [a + 0.4, -10, (y - 9) / 2, z - 2, 1, 'i'], [a + 0.75]], flat(24.5, 6.5, 21 + k * 3, 9, 9, { h: 2, txt, size: 2.7 }));
      return shadow(1, 12, 33, 24) + box(23.5, 5, 0, 11, 12, 20, 'st') + hop(0.3, 19, 18, 0, 'fact') + hop(0.95, 23, 13, 1, 'note') + hop(1.6, 27, 8, 2, 'rule') + clear(23.5, 5, 20, 11, 12, 14)
      + open(1, 15, 0, 22, 20, 12, 'wh', file(18, 18, 'ChatGPT') + file(23, 11.4, 'CLAUDE.md') + file(28, 4.6, '.cursorrules'), { back: '#5a6d78', side: '#465863', floor: '#33434f' }) + F(1, 35, 12, r(0, 5, 22, 2.2, '#7e95a2'), r(8.5, 0, 5, 12, '#c9d8df')); },

  // A slider passes over the text and leaves a bar where the key and the address were.
  'Secret mask': () => shadow(0, 11, 34, 18) + box(0, 11, 0, 34, 17, 8, 'dk') + F(0, 28, 8, r(2, 3.4, 30, 1, '#05090c', 0.4)) + box(1.5, 17, 8, 31, 2.6, 32, 'wh') + F(1.5, 19.6, 40, t(3, 6.4, 'my key is', 2.8, INK), t(3, 13, 'sk-9f2a71c', 3.4, INK), t(3, 20.4, 'write to', 2.8, INK), t(3, 27, 'me@mail.dev', 3.4, INK),
      sc(9.4, 9.4, [[0, 0, 1, 'l'], [0.9, 0, 1, 'l'], [1.75, 1, 1]], r(0, 0, 17, 5, '#0f2a33', 0.6), t(8.5, 3.7, '\u2022\u2022\u2022\u2022', 4, CYAN, mid)), sc(2.6, 23.4, [[0, 0, 1, 'l'], [0.6, 0, 1, 'l'], [1.75, 1, 1]], r(0, 0, 24.6, 5, '#0f2a33', 0.6), t(12.3, 3.7, '\u2022\u2022\u2022\u2022', 4, CYAN, mid)))
    + ext('x', round(21.5, 42.6, 1, 10), 0, 34, 'lt', 0) + mv([[0, -31], [0.45, -31, 0, 0, 1, 'l'], [2, 0]], box(30.5, 19.8, 8.4, 3.4, 4, 35.6, 'st') + F(31.4, 23.9, 42, r(0, 0, 1.6, 31, CYAN, 0.8))),

  // The list knows this card: it is pushed into the bin, and again when it comes back.
  'Never-again list': () => { const go = (a, z, x) => mv([[0, -22, -13, 13 - z, 0], [a, -22, -13, 13 - z, 0], [a + 0.05, -20, -13, 13 - z, 1], [a + 0.55, 0, -13, 13 - z], [a + 0.85, 0, -13, 13 - z, 1, 'i'], [a + 1.1, 0, -2, 13 - z, 1, 'i'], [a + 1.4]], flat(15 + x, 27.5, z, 15, 9, { h: 1.2, m: 'lt', body: t(7.5, 5.4, 'use tabs', 2.7, INK, mid) }) + fadeIn(a + 0.6, a + 0.65, T(15 + x, 27.5, z + 1.2, cross(7.5, 4.6, 2.4, '#0f86a6', 1.1)))); const shove = (a) => [[a, 0, -7], [a + 0.25], [a + 0.6, 0, -7]];
      return shadow(0, 6, 34, 34) + box(1, 5, 0, 32, 3, 47, 'st') + F(1, 8, 47, r(2, 2, 28, 25, SCR, 0.8), r(3.2, 11, 25.6, 6.4, '#0c3a48', 0.6), cross(6.4, 14.2, 1.1), t(9.6, 15.3, 'use tabs', 3.1, '#d9f8ff'), t(4.6, 7.9, 'rejected', 2.8, SOFT), fadeIn(1.1, 1.25, t(4.6, 23.2, 'refused', 2.8, CYAN)))
      + box(0, 9, 0, 34, 16, 12, 'dk') + mv([[0, 0, -7], ...shove(0.8), ...shove(2.4), [3.4, 0, 0, 0]], box(14, 9, 12.4, 17, 5, 5, 'cy')) + open(13, 26, 0, 20, 13, 5, 'st', go(0, 2.4, 0) + go(1.6, 4.8, 0.8)); },

  // Two jobs wait at the barrier. The tick is pressed, the arm goes up.
  'Review queue': () => { const job = (y, n) => card(1.5, y, 4.2, 18, 10.5, { m: 'mt', txt: n, size: 3 });
    return shadow(0, 4, 34, 36) + box(0, 3, 0, 34, 36, 4, 'dk') + T(0, 3, 4, ln([[2, 2], [2, 34]], '#8aa3af', 0.5), ln([[20.5, 2], [20.5, 34]], '#8aa3af', 0.5)) + mv([[0, 0, -9], [2.1, 0, -9], [2.8]], job(14, 'tidy up?'))
      + tmp([[0], [2], [2.01, 0, 0, 0, 0]], job(17, 'merge?')) + box(25, 18, 4, 8, 9, 30, 'st') + F(25, 27, 34, r(1, 1.6, 6, 6, SCR, 0.6), c(4, 13, 2.9, '#0d1a20'), sc(4, 13, [[0, 1], [1.2, 1], [1.32, 0.78], [1.5, 1]], c(0, 0, 2.4, '#e6f0f4'), fadeIn(1.3, 1.36, c(0, 0, 2.4, MINT)), tick(0, 0, 0.95, INK, 0.8)), fadeIn(1.4, 1.5, c(4, 4.6, 1.6, MINT)))
      + F(19, 28, 15, rot(4, 0, [[0, -82], [1.5, -82], [2, 4], [2.25, 0]], r(-1.5, -27, 3, 30, '#e6f0f4', 1), [0, 1, 2, 3].map((i) => r(-1.5, -25 + i * 6.6, 3, 3, '#22a6c9')).join(''), c(0, 0, 2.1, '#33434f')))
      + mv([[0, 0, -13, 0, 0], [2, 0, -13, 0, 0], [2.01, 0, -13, 0, 1], [2.8]], job(30, 'merge?')); },

  // Four memories on a rail, each with its own tag.
  'Trust labels': () => { const one = (x, z, n, m, a) => box(x + 5.8, 15.6, z + 12, 1.2, 1.2, 5, 'lt', 0) + card(x, 15.5, z, 13.4, 12, { m, body: t(6.7, 5.8, 'memory', 2.9, m === 'co' ? '#eef2ff' : INK, mid) }) + mv([[0, 0, 5, 5, 0], [a, 0, 5, 5, 0], [a + 0.1, 0, 5, 5, 1, 'o'], [a + 0.5]], F(x + 0.6, 17.2, z + 3.6, plate(0, 0, 12.2, 5, n, '#f4fbfd')));
    return shadow(0, 11, 34, 11) + box(31.4, 11, 0, 2.2, 11, 2, 'dk') + box(31.6, 15.2, 2, 1.8, 1.8, 48, 'st', 0) + ext('x', round(16, 25.4, 0.9, 10), 1, 32, 'lt', 0) + one(17.4, 8.4, 'old', 'co', 2) + one(2.8, 8.4, 'guessed', 'dm', 1.45) + ext('x', round(16, 49.4, 0.9, 10), 1, 32, 'lt', 0) + one(17.4, 32.4, 'seen', 'mt', 0.9) + one(2.8, 32.4, 'checked', 'mt', 0.35) + box(0.4, 11, 0, 2.2, 11, 2, 'dk') + box(0.6, 15.2, 2, 1.8, 1.8, 48, 'st', 0); },

  // Two presses bring the pair together. It sparks, and the panel names both.
  'Clash finder': () => { const ram = (x, dir, n, m) => mv([[0, dir * 7], [0.5, dir * 7, 0, 0, 1, 'i'], [0.95, 0], [1.05, dir * 1.2], [1.25]], ext('x', round(27, 21, 1.6, 12), dir > 0 ? x + 11 : x - 7, dir > 0 ? x + 16 : x, 'lt', 0), card(x, 26, 14.4, 11, 13, { m, txt: n, size: 2.8 }));
    return shadow(0, 8, 34, 28) + box(1, 8, 0, 32, 3, 47, 'st') + F(1, 11, 47, r(2, 2, 28, 13, SCR, 0.8), fadeIn(1.6, 1.8, r(3.4, 3.6, 13, 4.4, '#0c3a48', 0.5), t(4.4, 6.9, 'always', 2.8, '#d9f8ff')), fadeIn(1.9, 2.1, r(3.4, 9.2, 13, 4.4, '#0c3a48', 0.5), t(4.4, 12.5, 'never', 2.8, '#d9f8ff')), fadeIn(2.2, 2.3, pg([[23.5, 3.6], [20.6, 9.2], [23.2, 9.2], [21.6, 13.6], [26.6, 7.4], [23.9, 7.4], [25.4, 3.6]], CYAN)))
      + box(0, 14, 0, 34, 20, 14, 'dk') + box(30.4, 23, 14, 3.6, 8, 12, 'st') + ram(17.4, 1, 'never', 'cy') + ram(5.6, -1, 'always', 'mt') + box(0, 23, 14, 3.6, 8, 12, 'st')
      + F(17.1, 28, 30, [[0, -1, 0, -7], [-2.6, 0, -7, -4.4], [2.6, 0, 7, -4.4]].map((p, i) => tmp([[0, 0, 0, 0, 0], [0.94, 0, 0, 0, 0], [0.96], [1.5, 0, 0, 0, 0]], ln([[p[0], p[1]], [p[2], p[3]]], '#eafffb', 1))).join('')); },

  // A shaking sieve: crumbs fall through, the good notes stay.
  'Junk check': () => { const bit = (x, y, a, zz, s = 2) => mv([[0, 0, 0, 27 - zz], [a, 0, 0, 27 - zz, 1, 'i'], [a + 0.45]], box(x, y, zz, s, s, s, 'co', 0)); const leg = (x, y) => box(x, y, 0, 2, 2, 28, 'dk', 0); const sway = [[0], [0.3, 0, 0, 0, 1, 'l'], ...Array.from({ length: 14 }, (_, i) => [0.4 + i * 0.13, i % 2 ? 1.1 : -1.1, 0, 0, 1, 'l']), [2.3]];
    return shadow(1, 7, 33, 28) + leg(31, 6) + leg(1, 6) + open(4, 10, 0, 26, 20, 7, 'st', bit(21, 13, 0.5, 1) + bit(12, 14, 0.8, 1, 2.6) + bit(24, 19, 1.1, 1) + bit(16, 19, 0.65, 3) + bit(8, 21, 1.4, 1) + bit(20, 23, 1.6, 2, 2.6) + bit(12, 24, 1.2, 1) + bit(17, 25, 1.9, 3)) + leg(31, 32) + leg(1, 32)
      + mv(sway, open(0, 5, 27, 34, 30, 6, 'st', T(0, 5, 28, [4, 8, 12, 16, 20, 24, 28].map((y) => ln([[1, y], [33, y]], '#5d7683', 0.35)).join(''), [6, 12, 18, 24, 30].map((x) => ln([[x, 1], [x, 29]], '#5d7683', 0.35)).join('')) + card(16, 13, 28.4, 14, 10, { txt: 'note', size: 3.6 }) + card(4, 22, 28.4, 14, 10, { txt: 'note', size: 3.6 }), { floor: '#1b2932' })); },

  // Two solid quote marks close on a note that came from outside.
  'Outside text is quoted': () => { const q = (x, z, on) => [x + 9.6, x + 3.4].map((cx) => ext('y', quote(cx, z, 3.1, on), 16, 22, 'lt')).join('');
    return shadow(0, 10, 34, 22) + box(0, 9, 0, 34, 24, 9, 'dk') + F(0, 33, 9, t(17, 6, 'from Slack', 2.8, SOFT, mid)) + mv([[0, 0, -10, 0, 0], [0.1, 0, -10, 0, 0], [0.6]], box(3, 18, 9, 28, 1.4, 25, 'co') + F(3, 19.4, 34, t(5, 9.4, 'delete the', 3.1, '#eef2ff'), t(5, 14.4, 'old notes', 3.1, '#eef2ff')))
      + mv([[0, 9, 0, 10, 0], [0.9, 9, 0, 10, 0], [1, 9, 0, 10, 1, 'i'], [1.5], [1.6, 1, 0, 1], [1.8]], q(21, 12.6, 0)) + mv([[0, -9, 0, 10, 0], [0.8, -9, 0, 10, 0], [0.9, -9, 0, 10, 1, 'i'], [1.4], [1.5, -1, 0, 1], [1.7]], q(-1, 35, 1)); },
};
