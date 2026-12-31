// The parts of the home page in the top bar: marks the one on screen, runs the phone dock and opens Install.
const nav = document.querySelector('.nav'), deck = nav.querySelector('.deck'), pull = deck.querySelector('.pull');
const links = document.getElementById('links'), menu = nav.querySelector('.menu');
const cards = [...deck.querySelectorAll('a')], inMenu = [...links.querySelectorAll('a[data-n]')];
const parts = cards.map((a) => document.querySelector(a.hash));
const after = parts[parts.length - 1].nextElementSibling;
const phone = matchMedia('(max-width:900px)');
let now = -1, up = -1, held = -1, wait = 0, x = 0, from = null;

// The pulled card sits over its number and stays inside the dock.
const place = () => {
  const a = cards[up], w = pull.offsetWidth, mid = a.offsetLeft + a.offsetWidth / 2;
  x = Math.max(0, Math.min(deck.clientWidth - w, mid - w / 2));
  pull.style.setProperty('--x', `${x}px`);
};
// Worked out from where the card comes to rest, not from where the slide has got to.
const covers = () => {
  const d = deck.getBoundingClientRect(), left = d.left + deck.clientLeft + x, top = d.top + deck.clientTop + pull.offsetTop;
  const right = left + pull.offsetWidth, bottom = top + pull.offsetHeight;
  return [...document.querySelectorAll('.copy, a[href$="#install"]')].some((e) => {
    const b = e.getBoundingClientRect();
    return b.width > 1 && b.height > 1 && b.left < right && b.right > left && b.top < bottom && b.bottom > top;
  });
};
// An open picture never covers Copy or Install: it shrinks to the name, and with the finger off the name goes too.
const settle = () => {
  if (pull.classList.contains('big') && covers()) { pull.classList.remove('big'); place(); }
  pull.classList.toggle('away', !cards[up].classList.contains('at') && covers());
};
const show = (n, big) => {
  up = n;
  pull.classList.remove('away');
  pull.classList.toggle('on', n >= 0);
  pull.classList.toggle('big', big && n >= 0);
  cards.forEach((a, k) => a.classList.toggle('at', big && k === n));
  if (n < 0 || !phone.matches) return;
  pull.style.setProperty('--c', getComputedStyle(cards[n]).getPropertyValue('--c'));
  pull.lastElementChild.innerHTML = cards[n].querySelector('.name').innerHTML;
  // Set only for an open card, so a phone that just scrolls loads no picture.
  pull.firstElementChild.style.backgroundImage = big ? `url(${cards[n].querySelector('img').getAttribute('src')})` : '';
  place();
  settle();
};

const mark = (as, n) => as.forEach((a, k) => {
  if (k === n) a.setAttribute('aria-current', 'location');
  else a.removeAttribute('aria-current');
});
const seen = parts.map(() => '0.000');
let raf = 0;
const run = () => {
  raf = 0;
  const line = innerHeight * 0.35, box = parts.map((s) => s.getBoundingClientRect());
  let n = -1;
  box.forEach((b, k) => { if (b.top <= line) n = k; });
  if (after.getBoundingClientRect().top <= line) n = -1;
  if (phone.matches && up >= 0 && n === now) settle();
  box.forEach((b, k) => {
    const p = Math.min(1, Math.max(0, (line - b.top) / b.height)).toFixed(3);
    if (p !== seen[k]) { seen[k] = p; cards[k].style.setProperty('--p', p); }
  });
  if (n === now) return;
  now = n;
  mark(cards, n);
  mark(inMenu, n);
  if (held < 0) show(n, false);
};
// The first layout read waits for load or the first scroll.
const ask = () => { raf ||= requestAnimationFrame(run); };
addEventListener('scroll', ask, { passive: true });
addEventListener('resize', ask);
addEventListener('load', ask);
if (document.readyState === 'complete') ask();
// A button that fades up into place can arrive under the card after the last scroll.
addEventListener('transitionend', (e) => { if (e.target.classList?.contains('rv') && phone.matches && up >= 0) settle(); });

// On a phone a finger held on the dock, or slid along it, opens the card under it, and letting go jumps: a phone sends no click after a long press.
const under = (e) => {
  const b = deck.getBoundingClientRect();
  return Math.max(0, Math.min(cards.length - 1, Math.floor((e.clientX - b.left - 5) / ((b.width - 10) / cards.length))));
};
const done = () => { clearTimeout(wait); from = null; held = -1; show(now, false); };
deck.addEventListener('pointerdown', (e) => {
  if (!phone.matches) return;
  from = { x: e.clientX, slid: false };
  wait = setTimeout(() => { held = under(e); show(held, true); }, 130);
});
deck.addEventListener('pointermove', (e) => {
  if (!from) return;
  if (!from.slid && Math.abs(e.clientX - from.x) > 8) { from.slid = true; clearTimeout(wait); deck.setPointerCapture(e.pointerId); }
  if (from.slid && under(e) !== held) { held = under(e); show(held, true); }
});
deck.addEventListener('pointerup', () => { const go = from ? held : -1; done(); if (go >= 0) cards[go].click(); });
deck.addEventListener('pointercancel', done);
// A mouse that leaves before it slides gets no pointerup here.
deck.addEventListener('pointerleave', () => { if (from && !from.slid) done(); });
deck.addEventListener('contextmenu', (e) => { if (phone.matches) e.preventDefault(); });
// After a jump the card goes back, so it never covers the heading it led to.
cards.forEach((a, k) => {
  a.addEventListener('click', () => a.classList.add('gone'));
  a.addEventListener('pointerleave', () => a.classList.remove('gone'));
  a.addEventListener('focus', () => { if (a.matches(':focus-visible')) show(k, true); });
  a.addEventListener('blur', () => { if (!a.matches(':hover')) a.classList.remove('gone'); show(now, false); });
});
phone.addEventListener('change', () => show(now, false));

const closeMenu = () => { links.classList.remove('open'); menu.setAttribute('aria-expanded', 'false'); };
document.addEventListener('pointerdown', (e) => {
  if (links.classList.contains('open') && !nav.querySelector('.nav-in').contains(e.target)) closeMenu();
});

// Install opens a copy of the setup box under the bar; with no script it stays a link to #install.
const go = nav.querySelector('.nav-r a[href="#install"]');
const box = document.getElementById('setupbox').cloneNode(true);
box.removeAttribute('id');
box.classList.remove('rv');
box.querySelectorAll('[id]').forEach((e) => e.removeAttribute('id'));
const quick = document.createElement('div');
quick.className = 'quick';
quick.id = 'quick';
quick.hidden = true;
quick.setAttribute('role', 'region');
quick.setAttribute('aria-label', 'Install');
quick.append(box);
nav.append(quick);
go.setAttribute('role', 'button');
go.setAttribute('aria-expanded', 'false');
go.setAttribute('aria-controls', 'quick');

// Focus moves in and back without a scroll, so the reader keeps their place.
const setQuick = (on, back) => {
  if (on) closeMenu();
  quick.hidden = !on;
  go.setAttribute('aria-expanded', String(on));
  if (on) quick.querySelector('.copy').focus({ preventScroll: true });
  else if (back) go.focus({ preventScroll: true });
};
go.addEventListener('click', (e) => { e.preventDefault(); setQuick(quick.hidden, true); });
// A button answers Space, which a link does not.
go.addEventListener('keydown', (e) => { if (e.key === ' ') { e.preventDefault(); setQuick(quick.hidden, true); } });
menu.addEventListener('click', () => setQuick(false));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !quick.hidden) setQuick(false, true); });
document.addEventListener('pointerdown', (e) => { if (!quick.hidden && !quick.contains(e.target) && !go.contains(e.target)) setQuick(false); });
nav.addEventListener('focusout', (e) => {
  const to = e.relatedTarget;
  if (!quick.hidden && to && !quick.contains(to) && to !== go) setQuick(false);
});
