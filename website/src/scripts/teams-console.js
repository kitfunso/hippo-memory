import { firstMatch, matches, nextPick } from './teams-pick.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const NS = 'http://www.w3.org/2000/svg';

const board = $('.c-board');
const wall = $('.c-wall');
const cells = $$('.c-c', wall);
const data = JSON.parse($('#c-wall-data').textContent);
const info = new Map(cells.map((c, i) => {
  const [a, p, id, created, recalls, sessions, last, pickAt] = data.cells[i];
  const author = a < 0 ? data.anon : data.authors[a];
  const project = data.projects[p];
  return [c, { author, project, id, created, recalls, sessions, last, pick: pickAt, text: `${author}, ${project}`.toLowerCase() }];
}));
const picked = cells.filter((c) => info.get(c).pick >= 0);
const chips = $$('.c-chip', board);
const read = $('.c-read');
const sent = $('.c-sent', read);
const meta = $('.c-v-stored .c-meta');
const svg = $('.c-routes', board);
const input = $('.c-filter input');
const named = (name) => chips.some((b) => b.dataset.person === name);
const whoOf = (c) => (named(info.get(c).author) ? info.get(c).author : null);

let pick = picked[0];
let who = info.get(pick).author;
let q = '';

const fill = (name, text) => $$(`[data-f="${name}"]`, read).forEach((el) => { el.textContent = text; });

function route() {
  svg.replaceChildren();
  const chip = chips.find((b) => b.dataset.person === info.get(pick).author);
  const b = board.getBoundingClientRect();
  if (innerWidth < 760 || !chip || !pick.classList.contains('on') || b.width === 0) return;
  const rel = (el) => {
    const r = el.getBoundingClientRect();
    return { l: r.left - b.left, r: r.right - b.left, t: r.top - b.top, b: r.bottom - b.top };
  };
  const g = parseFloat(getComputedStyle(pick.parentNode).columnGap);
  const cell = rel(pick);
  const a = rel(chip);
  const gx = cell.l - g / 2;
  const mid = (a.l + a.r) / 2;
  const x0 = gx > a.l + 10 && gx < a.r - 10
    ? gx
    : [...new Set(cells.map((c) => rel(c).l - g / 2))].reduce((p, x) => (Math.abs(x - mid) < Math.abs(p - mid) ? x : p));
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', `M${x0} ${a.b}V${rel(wall).t - 12}H${gx}V${(cell.t + cell.b) / 2}H${cell.l}`);
  const end = document.createElementNS(NS, 'rect');
  end.setAttribute('x', x0 - 3);
  end.setAttribute('y', a.b - 3);
  end.setAttribute('width', 6);
  end.setAttribute('height', 6);
  svg.append(path, end);
}

function paint() {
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
    const lit = pickOn && b.dataset.person === d.author;
    b.setAttribute('aria-pressed', String(b.dataset.person === who));
    b.classList.toggle('lit', lit);
    if (lit) $('.c-t', b).textContent = d.created;
  }
  for (const [name, text] of Object.entries({ author: d.author, created: d.created, recalls: d.recalls, sessions: d.sessions, id: d.id, project: d.project, last: d.last })) fill(name, text);
  sent.classList.toggle('c-r1', d.recalls === 1);
  sent.classList.toggle('c-s1', d.sessions === 1);
  $('.c-m0', meta).hidden = Boolean(q);
  $('.c-m1', meta).hidden = !q || n === 0;
  $('.c-m2', meta).hidden = !q || n > 0;
  $('.c-n', meta).textContent = n;
  route();
}

board.addEventListener('click', (e) => {
  const chip = e.target.closest('.c-chip:enabled');
  const cell = e.target.closest('.c-c');
  if (chip) {
    const name = chip.dataset.person;
    who = who === name ? null : name;
    const own = cells.filter((c) => info.get(c).author === name);
    if (who) pick = firstMatch(own.filter((c) => info.get(c).pick >= 0), own, info, q) ?? pick;
  } else if (cell && matches(info.get(cell), q)) {
    pick = cell;
    who = whoOf(cell);
  } else return;
  paint();
});
read.addEventListener('click', (e) => {
  if (!e.target.closest('.c-next')) return;
  const next = nextPick(picked, cells, info, q, pick);
  if (!next) return;
  pick = next;
  who = whoOf(next);
  paint();
});
function applyFilter() {
  q = input.value.trim().toLowerCase();
  if (!matches(info.get(pick), q)) {
    const hit = firstMatch(picked, cells, info, q);
    if (hit) {
      pick = hit;
      who = whoOf(hit);
    }
  }
  paint();
}
input.addEventListener('input', applyFilter);

let frame = 0;
new ResizeObserver(() => {
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(route);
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

addEventListener('pageshow', () => {
  applyFilter();
  drawSeats();
  countLimits();
});

// Above 1100 px the answer side is never blank, so the open question stays open.
for (const s of $$('.c-qa summary')) {
  s.addEventListener('click', (e) => {
    if (innerWidth > 1100 && s.parentNode.open) e.preventDefault();
  });
}
