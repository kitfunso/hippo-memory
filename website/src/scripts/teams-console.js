// The /teams console: filter, person chips, memory picking, the teacher line, the seat map and the project count.
// It writes no words, only numbers and names from the page's own attributes, and it toggles classes.
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const NS = 'http://www.w3.org/2000/svg';

const board = $('.c-board');
const wall = $('.c-wall');
const cells = $$('.c-c', wall);
const picked = cells.filter((c) => c.dataset.pick !== undefined);
const chips = $$('.c-chip', board);
const read = $('.c-read');
const sent = $('.c-sent', read);
const meta = $('.c-v-stored .c-meta');
const svg = $('.c-routes', board);
const input = $('.c-filter input');
const named = (name) => chips.some((b) => b.dataset.person === name);

let pick = picked[0];
let who = pick.dataset.author;
let q = '';

const fill = (name, text) => $$(`[data-f="${name}"]`, read).forEach((el) => { el.textContent = text; });

function route() {
  svg.replaceChildren();
  const chip = chips.find((b) => b.dataset.person === pick.dataset.author);
  const b = board.getBoundingClientRect();
  if (innerWidth < 760 || !chip || !pick.classList.contains('on') || b.width === 0) return;
  const rel = (el) => {
    const r = el.getBoundingClientRect();
    return { l: r.left - b.left, r: r.right - b.left, t: r.top - b.top, b: r.bottom - b.top };
  };
  const g = parseFloat(getComputedStyle(pick.parentNode).columnGap);
  const cell = rel(pick);
  const a = rel(chip);
  const gaps = [...new Set(cells.map((c) => rel(c).l - g / 2))];
  const gx = cell.l - g / 2;
  const mid = (a.l + a.r) / 2;
  const x0 = gx > a.l + 10 && gx < a.r - 10 ? gx : gaps.reduce((p, x) => (Math.abs(x - mid) < Math.abs(p - mid) ? x : p));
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
  const hit = (c) => c.title.toLowerCase().includes(q);
  const pickOn = !q || hit(pick);
  let n = 0;
  for (const c of cells) {
    const on = c === pick && pickOn;
    const sel = !on && (q ? hit(c) : c.dataset.author === who);
    if (on || sel) n++;
    c.classList.toggle('on', on);
    c.classList.toggle('sel', sel);
    c.classList.toggle('dim', Boolean(q) && !on && !sel);
  }
  for (const b of chips) {
    const lit = pickOn && b.dataset.person === pick.dataset.author;
    b.setAttribute('aria-pressed', String(b.dataset.person === who));
    b.classList.toggle('lit', lit);
    if (lit) $('.c-t', b).textContent = pick.dataset.created;
  }
  const d = pick.dataset;
  for (const [name, text] of Object.entries({ author: d.author, created: d.created, recalls: d.recalls, sessions: d.sessions, id: d.id, project: d.project, last: d.last })) fill(name, text);
  sent.classList.toggle('c-r1', d.recalls === '1');
  sent.classList.toggle('c-s1', d.sessions === '1');
  $('.c-m0', meta).hidden = Boolean(q);
  $('.c-m1', meta).hidden = !q || n === 0;
  $('.c-m2', meta).hidden = !q || n > 0;
  $('.c-n', meta).textContent = n;
  route();
}

board.addEventListener('click', (e) => {
  const chip = e.target.closest('.c-chip');
  const cell = e.target.closest('.c-c');
  if (chip) {
    const name = chip.dataset.person;
    who = who === name ? null : name;
    const own = cells.filter((c) => c.dataset.author === name);
    if (who) pick = own.find((c) => c.dataset.pick !== undefined) ?? own[0] ?? pick;
  } else if (cell) {
    pick = cell;
    who = named(cell.dataset.author) ? cell.dataset.author : null;
  } else return;
  paint();
});
read.addEventListener('click', (e) => {
  if (!e.target.closest('.c-next')) return;
  pick = picked[(picked.indexOf(pick) + 1) % picked.length];
  who = pick.dataset.author;
  paint();
});
input.addEventListener('input', () => {
  q = input.value.trim().toLowerCase();
  paint();
});

let frame = 0;
new ResizeObserver(() => {
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(route);
}).observe(board);

// The seat map: the prefill sets the seats field with no input event, so it is read once here and again after a hash change.
const seats = $('input[name=seats]');
const map = $('#seat-map');
const squares = $$('i', map);
const drawSeats = () => squares.forEach((s, i) => s.classList.toggle('u', i < +seats.value));
seats.addEventListener('input', drawSeats);
addEventListener('hashchange', drawSeats);
map.addEventListener('click', (e) => {
  const i = squares.indexOf(e.target);
  if (i < 0) return;
  seats.value = i + 1;
  drawSeats();
});
drawSeats();

const limits = $$('.c-lim input');
$('.c-lim ul').addEventListener('change', () => {
  $('#limit-count').textContent = limits.filter((i) => i.checked).length;
});

// Above 1100 px the answer side is never blank, so the open question stays open.
for (const s of $$('.c-qa summary')) {
  s.addEventListener('click', (e) => {
    if (innerWidth > 1100 && s.parentNode.open) e.preventDefault();
  });
}
