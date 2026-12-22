import { chipPick, firstMatch, matches, nextPick } from './teams-pick.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const NS = 'http://www.w3.org/2000/svg';
const still = matchMedia('(prefers-reduced-motion:reduce)');

const board = $('.c-board');
const wall = $('.c-wall');
const cells = $$('.c-c', wall);
const data = JSON.parse($('#c-wall-data').textContent);
const info = new Map(cells.map((c, i) => {
  const [a, p, id, created, recalls, sessions, last, pickAt, recalled, rows] = data.cells[i];
  const author = a < 0 ? data.anon : data.authors[a];
  const project = data.projects[p];
  const recallers = recalled.map(([who, at]) => [data.authors[who], at]);
  const trace = rows.map(([time, who, op, target]) => [time, data.authors[who], op, target]);
  return [c, { author, project, id, created, recalls, sessions, last, pick: pickAt, recallers, trace, text: `${author}, ${project}`.toLowerCase() }];
}));
const picked = cells.filter((c) => info.get(c).pick >= 0);
const chips = $$('.c-chip', board);
const read = $('.c-read');
const sent = $('.c-sent', read);
const log = $('.c-tl', read);
const none = $('.c-none', read);
const meta = $('.c-v-stored .c-meta');
const svg = $('.c-routes', board);
const input = $('.c-filter input');
const named = (name) => chips.some((b) => b.dataset.person === name);
const whoOf = (c) => (named(info.get(c).author) ? info.get(c).author : null);

let pick = picked[0];
let q = '';
const dots = [];

const fill = (name, text) => $$(`[data-f="${name}"]`, read).forEach((el) => { el.textContent = text; });

function route(draw) {
  svg.replaceChildren();
  dots.forEach((el) => el.getAnimations().forEach((a) => a.cancel()));
  const b = board.getBoundingClientRect();
  if (!pick.classList.contains('on') || b.width === 0) return;
  const rel = (el) => {
    const r = el.getBoundingClientRect();
    return { l: r.left - b.left, r: r.right - b.left, t: r.top - b.top, b: r.bottom - b.top };
  };
  const g = parseFloat(getComputedStyle(pick.parentNode).columnGap);
  const cell = rel(pick);
  const gx = cell.l - g / 2;
  const lane = rel(wall).t - (innerWidth < 760 ? 8 : 12);
  const d = info.get(pick);
  [d.author, ...d.recallers.map(([who]) => who)].forEach((who, i) => {
    const chip = chips.find((c) => c.dataset.person === who);
    if (!chip) return;
    const a = rel(chip);
    const x = i === 0 && gx > a.l + 10 && gx < a.r - 10 ? gx : (a.l + a.r) / 2;
    const path = document.createElementNS(NS, 'path');
    const mid = (cell.t + cell.b) / 2;
    // The teacher's line runs to the memory; a recaller's runs from the memory back to them.
    path.setAttribute('d', i ? `M${cell.l} ${mid}H${gx}V${lane}H${x}V${a.b}` : `M${x} ${a.b}V${lane}H${gx}V${mid}H${cell.l}`);
    if (!i) path.dataset.taught = '';
    const end = document.createElementNS(NS, 'rect');
    end.setAttribute('x', x - 3);
    end.setAttribute('y', a.b - 3);
    end.setAttribute('width', 6);
    end.setAttribute('height', 6);
    svg.append(path, end);
    if (!draw || still.matches) return;
    path.setAttribute('pathLength', 1);
    path.style.strokeDasharray = 1;
    path.animate([{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }], { duration: i ? 620 : 380, delay: i && named(d.author) ? 420 : 0, fill: 'both', easing: 'cubic-bezier(.4,0,.2,1)' });
  });
}

function paint(draw) {
  const who = whoOf(pick);
  const pickOn = matches(info.get(pick), q);
  let n = 0;
  for (const c of cells) {
    const on = c === pick && pickOn;
    const sel = !on && (q ? matches(info.get(c), q) : info.get(c).author === who);
    if (on || sel) n++;
    c.classList.toggle('on', on);
    c.classList.toggle('sel', sel);
    c.classList.toggle('dim', Boolean(q) && !on && !sel);
  }
  read.classList.toggle('c-blank', !pickOn);
  const d = info.get(pick);
  for (const b of chips) {
    const taught = pickOn && b.dataset.person === d.author;
    const at = taught ? d.created : pickOn ? d.recallers.find(([who]) => who === b.dataset.person)?.[1] : undefined;
    b.setAttribute('aria-pressed', String(taught));
    b.classList.toggle('lit', at !== undefined);
    if (at !== undefined) {
      $('.c-k', b).textContent = taught ? 'taught it' : 'recalled';
      $('.c-t', b).textContent = at;
    }
  }
  for (const [name, text] of Object.entries({ author: d.author, created: d.created, recalls: d.recalls, sessions: d.sessions, id: d.id, project: d.project, last: d.last })) fill(name, text);
  log.replaceChildren(...d.trace.map((row) => {
    const li = document.createElement('li');
    li.append(...row.map((text) => Object.assign(document.createElement('span'), { textContent: text })));
    return li;
  }));
  none.hidden = d.trace.length > 0;
  sent.classList.toggle('c-r1', d.recalls === 1);
  sent.classList.toggle('c-s1', d.sessions === 1);
  $('.c-m0', meta).hidden = Boolean(q);
  $('.c-m1', meta).hidden = !q || n === 0;
  $('.c-m2', meta).hidden = !q || n > 0;
  $('.c-n', meta).textContent = n;
  route(draw);
}

board.addEventListener('click', (e) => {
  const chip = e.target.closest('.c-chip:enabled');
  const cell = e.target.closest('.c-c');
  if (chip) {
    const r = chipPick(chip.dataset.person, picked, cells, info, q);
    if (!r.pick) return;
    if (r.q !== q) {
      input.value = '';
      q = '';
    }
    pick = r.pick;
  } else if (cell && matches(info.get(cell), q)) pick = cell;
  else return;
  paint(true);
});
read.addEventListener('click', (e) => {
  if (!e.target.closest('.c-next')) return;
  const next = nextPick(picked, cells, info, q, pick);
  if (!next) return;
  pick = next;
  paint(true);
});
// The hover label is for a mouse only: a touch would leave it stuck over the wall.
const tip = Object.assign(document.createElement('div'), { className: 'c-tip', hidden: true });
tip.setAttribute('aria-hidden', 'true');
board.append(tip);
wall.addEventListener('pointermove', (e) => {
  const cell = e.pointerType === 'mouse' && e.target.closest('.c-c');
  tip.hidden = !cell;
  if (!cell) return;
  const { author, project } = info.get(cell);
  const [b, r] = [board.getBoundingClientRect(), cell.getBoundingClientRect()];
  tip.textContent = `${author === data.anon ? author[0].toLowerCase() + author.slice(1) : author}, ${project}`;
  tip.style.left = `${Math.min(r.left - b.left, b.width - tip.offsetWidth - 8)}px`;
  tip.style.top = `${r.top - b.top - 30}px`;
});
wall.addEventListener('pointerleave', () => { tip.hidden = true; });
addEventListener('scroll', () => { tip.hidden = true; }, { passive: true });
function applyFilter() {
  q = input.value.trim().toLowerCase();
  if (!matches(info.get(pick), q)) pick = firstMatch(picked, cells, info, q) ?? pick;
  paint();
}
input.addEventListener('input', applyFilter);

let frame = 0;
let first = true;
new ResizeObserver(() => {
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(() => {
    // A pick can change the readout's height, and that resize must not swap drawing lines for still ones.
    route(first || svg.getAnimations({ subtree: true }).some((a) => a.playState === 'running'));
    first = false;
  });
}).observe(board);

const seats = $('input[name=seats]');
const map = $('#seat-map');
const squares = $$('i', map);
const drawSeats = () => squares.forEach((s, i) => s.classList.toggle('u', i < +seats.value));
seats.addEventListener('input', drawSeats);
addEventListener('hashchange', drawSeats);
drawSeats();

const limits = $$('.c-lim input');
const countLimits = () => {
  $('#limit-count').textContent = limits.filter((i) => i.checked).length;
};
$('.c-lim ul').addEventListener('change', countLimits);
countLimits();

addEventListener('pageshow', (e) => {
  // A fresh load is already painted, and a repaint would cut the first line draw short.
  if (e.persisted || input.value) applyFilter();
  drawSeats();
  countLimits();
});

// Above 1100 px the answer side is never blank, so the open question stays open.
for (const s of $$('.c-qa summary')) {
  s.addEventListener('click', (e) => {
    if (innerWidth > 1100 && s.parentNode.open) e.preventDefault();
  });
}

// Motion: each loop runs only while its part is on screen and the tab is visible, and none starts under reduced motion.
const watch = (el) => {
  const w = { on: false };
  new IntersectionObserver((es) => { w.on = es.at(-1).isIntersecting; }).observe(el);
  return w;
};
const live = (w) => w.on && !document.hidden && !still.matches;
const dot = (cls, parent) => {
  const el = document.createElement('i');
  el.className = cls;
  parent.append(el);
  return el;
};
const fly = (el, d, ms) => {
  el.style.offsetPath = `path('${d}')`;
  return el.animate([{ offsetDistance: '0%', opacity: 1 }, { offsetDistance: '100%', opacity: 1 }], { duration: ms, easing: 'cubic-bezier(.5,0,.3,1)' });
};
const fan = $('.c-fan');
// The fan's lines are drawn in a stretched viewBox, so each one is scaled to pixels inside .c-fan for the packet.
const wires = () => {
  const s = $$('svg', fan).find((el) => el.getClientRects().length);
  const [f, r, v] = [fan.getBoundingClientRect(), s.getBoundingClientRect(), s.viewBox.baseVal];
  return $('path', s).getAttribute('d').split(/(?=M)/).map((d) => d.replace(/([\d.]+) ([\d.]+)/g, (_, x, y) => `${r.left - f.left + (x * r.width) / v.width} ${r.top - f.top + (y * r.height) / v.height}`));
};

if (still.matches) wall.classList.remove('c-in');
else {
  const [onBoard, onFan] = [watch(board), watch(fan)];
  const [spark, ping] = [dot('c-packet', fan), dot('c-ping', $('.c-wire'))];
  setTimeout(() => wall.classList.remove('c-in'), 1600);
  const run = (line, i, ms) => fly((dots[i] ??= dot('c-packet', board)), line.getAttribute('d'), ms);
  setInterval(() => {
    if (!live(onBoard)) return;
    const [taught, recalls] = [$('path[data-taught]', svg), $$('path:not([data-taught])', svg)];
    // A re-route removes these lines, so a finish that was already queued by then starts nothing.
    const back = () => recalls.forEach((line, i) => line.isConnected && run(line, i + 1, 1100 + i * 300));
    if (taught) run(taught, 0, 900).onfinish = back;
    else back();
  }, 6000);
  setInterval(() => {
    const el = cells[Math.floor(Math.random() * cells.length)];
    if (!live(onBoard) || el.matches('.on,.h0,.dim')) return;
    el.classList.add('c-hit');
    el.addEventListener('animationend', () => el.classList.remove('c-hit'), { once: true });
  }, 420);
  setInterval(() => {
    if (!live(onFan)) return;
    const all = wires();
    fly(spark, all[Math.floor(Math.random() * all.length)], 900);
  }, 1300);
  setInterval(() => {
    if (live(onFan) && innerWidth > 1100) ping.animate([{ left: 0, opacity: 1 }, { left: '100%', opacity: 1, offset: 0.45 }, { left: '100%', opacity: 1, offset: 0.55 }, { left: 0, opacity: 1 }], { duration: 2400, easing: 'ease-in-out' });
  }, 4200);
  // The proof strip and the install squares draw once, when they scroll into view.
  for (const el of [$('.c-strip'), $('.c-cal')]) {
    el.classList.add('c-wait');
    const o = new IntersectionObserver((es) => {
      if (!es.some((e) => e.isIntersecting)) return;
      el.classList.remove('c-wait');
      o.disconnect();
    }, { rootMargin: '0px 0px -15% 0px' });
    o.observe(el);
  }
}
