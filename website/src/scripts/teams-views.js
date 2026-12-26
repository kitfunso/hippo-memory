// The /teams console's People and Audit log views, filter keys and seat map clicks. teams-console.js holds the wall.
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const still = matchMedia('(prefers-reduced-motion:reduce)');

const app = $('.c-app');
const filters = $$('.c-filter input');
const [, peopleInput, auditInput] = filters;
const people = $('.c-v-people');
const audit = $('.c-v-audit');
const persons = $$('tr[data-person]', people);
const list = $$('.c-under li:not(.c-nothing)', people);
const rows = $$('.c-log tbody tr', audit);
const marks = $$('.c-mark', audit);
const clear = $('.c-clear', people);
const cut = $('.c-cut', people);
const squares = $$('.c-seatrow i', people);
const used = squares.filter((s) => s.classList.contains('u')).length;
const tom = persons.find((tr) => tr.dataset.person === 'Tom Okafor');
const tomChip = $('.c-cap2').closest('.c-chip');

let who = null;
let pick = rows.find((tr) => tr.classList.contains('c-pick'));
let gone = false;
let added = false;
let timers = [];

const cellsOf = (el) => [...el.children].map((c) => c.textContent);
const hit = (cells, q) => cells.join(' ').toLowerCase().includes(q);
// A row is by the person, or names them at the start of its detail (a key made for them, their removal).
const about = (li) => {
  const [, actor, , target] = cellsOf(li);
  return !who || actor === who || target.startsWith(who);
};
const there = (el) => added || !el.classList.contains('c-removal');

function paintPeople() {
  const q = peopleInput.value.trim().toLowerCase();
  let shown = 0;
  for (const tr of persons) {
    const name = tr.dataset.person;
    tr.hidden = !name.toLowerCase().includes(q);
    shown += !tr.hidden;
    tr.classList.toggle('c-pick', name === who);
    $('.c-person', tr).setAttribute('aria-pressed', String(name === who));
  }
  $('.c-nobody', people).hidden = shown > 0;
  let lines = 0;
  for (const li of list) {
    li.hidden = !there(li) || !about(li) || !hit(cellsOf(li), q);
    lines += !li.hidden;
  }
  $('.c-under .c-nothing', people).hidden = lines > 0;
  clear.hidden = !who;
  $('span', clear).textContent = who ?? '';

  const seats = used - (gone ? 1 : 0);
  $$('.c-used', people).forEach((el) => { el.textContent = seats; });
  squares.forEach((s, i) => s.classList.toggle('u', i < seats));
  tom.classList.toggle('c-off', gone);
  tomChip.classList.toggle('c-gone', gone);
  $('.c-key', tom).textContent = gone ? 'revoked' : 'active';
  cut.textContent = gone ? 'Reset the example' : "Remove Tom's access";
}

function paintAudit() {
  const q = auditInput.value.trim().toLowerCase();
  for (const tr of rows) tr.hidden = !there(tr) || !hit(cellsOf(tr), q);
  const shown = rows.filter((tr) => !tr.hidden);
  if (pick.hidden && shown.length) pick = shown[0];
  for (const tr of rows) {
    tr.classList.toggle('c-pick', tr === pick);
    $('button', tr).setAttribute('aria-pressed', String(tr === pick));
  }
  for (const m of marks) {
    m.hidden = rows[m.dataset.i].hidden;
    m.classList.toggle('c-pick', rows[m.dataset.i] === pick);
  }
  $('.c-count', audit).textContent = shown.length;
  $('.c-nothing', audit).hidden = shown.length > 0;
  const pre = $('pre', audit);
  const html = shown.length ? pick.dataset.rec : '';
  if (pre.innerHTML !== html) pre.innerHTML = html;
  if (shown.length) $('.c-rec').textContent = pre.textContent.replace(/\n\s*/g, ' ');
}

function paint() {
  paintPeople();
  paintAudit();
}

function removeTom() {
  timers.forEach(clearTimeout);
  timers = [];
  gone = !gone;
  added = false;
  const fresh = $$('.c-removal', app).filter((el) => !el.classList.contains('c-mark'));
  fresh.forEach((el) => el.classList.remove('c-new'));
  if (gone) {
    peopleInput.value = '';
    if (who !== tom.dataset.person) who = null;
    const add = () => {
      added = true;
      if (!still.matches) fresh.forEach((el) => el.classList.add('c-new'));
      paint();
      const ul = $('.c-under ul', people);
      ul.scrollTop = ul.scrollHeight;
      // The class goes after the flash, or showing the view again would replay it.
      timers.push(setTimeout(() => fresh.forEach((el) => el.classList.remove('c-new')), 2400));
    };
    if (still.matches) return add();
    timers.push(setTimeout(add, 650));
  }
  paint();
}

people.addEventListener('click', (e) => {
  if (e.target.closest('.c-cut')) return removeTom();
  if (e.target.closest('.c-clear')) {
    const row = persons.find((tr) => tr.dataset.person === who);
    who = null;
    paintPeople();
    $('.c-person', row).focus({ preventScroll: true });
    return;
  }
  const tr = e.target.closest('tr[data-person]');
  if (!tr) return;
  who = who === tr.dataset.person ? null : tr.dataset.person;
  paintPeople();
});

audit.addEventListener('click', (e) => {
  const el = e.target.closest('[data-i]');
  if (!el) return;
  pick = rows[el.dataset.i];
  paintAudit();
});

peopleInput.addEventListener('input', paintPeople);
auditInput.addEventListener('input', paintAudit);

// The wall's box belongs to teams-console.js, so it is cleared by an input event.
const empty = (input) => {
  if (!input.value) return;
  input.value = '';
  input.dispatchEvent(new Event('input'));
};
$('.c-views').addEventListener('change', () => filters.forEach(empty));
for (const input of filters) {
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    empty(input);
    input.blur();
  });
}

let seen = false;
new IntersectionObserver((es) => { seen = es.at(-1).isIntersecting; }).observe(app);
const views = $$('.c-views input');
addEventListener('keydown', (e) => {
  if (!seen || e.ctrlKey || e.metaKey || e.altKey || e.target.matches('input:not([type=radio],[type=checkbox]),textarea,select,[contenteditable]')) return;
  if (views[e.key - 1]) views[e.key - 1].click();
  else if (e.key === '/') {
    const box = filters.find((i) => i.getClientRects().length);
    if (!box) return;
    e.preventDefault();
    box.focus();
  }
});

const field = $('input[name=seats]');
const map = $$('#seat-map i');
$('#seat-map').addEventListener('click', (e) => {
  const n = map.indexOf(e.target) + 1;
  if (!n) return;
  field.value = n;
  field.dispatchEvent(new Event('input'));
});

addEventListener('pageshow', paint);
paint();
