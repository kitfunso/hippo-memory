// The lit house on the home page: the camera, the tour and the hand-over to the reader.
// Scenes are Web Animations made from the tracks in the drawing (src/lib/function-house). The home page imports this when the part is near.
const root = document.querySelector('#fns'), $ = (q, el = root) => el.querySelector(q), $$ = (q, el = root) => [...el.querySelectorAll(q)];
const art = $('.fn-art'), file = document.createElement('template');
// A request that hangs ends like a missing file; 15 s is far more than the 53 KB need on a slow line.
const res = await fetch(art.dataset.src, { signal: AbortSignal.timeout(15000) });
if (!res.ok) throw new Error(`function-house.svg: ${res.status}`);
file.innerHTML = await res.text();
const { at, zero, road, stops } = JSON.parse(file.content.querySelector('metadata').textContent);
if ($$('.fn-m', file.content).length !== $$('.fn-b').length) throw new Error('function-house.svg: made for another version of the page');
// Kept in a variable: Chromium sends no change event for a query that is read in each frame.
const still = matchMedia('(prefers-reduced-motion:reduce)'), narrow = matchMedia('(width<=760px)');
let calm = still.matches;
const stage = $('.fn-stage'), house = document.createElement('div'), dim = document.createElement('b');
house.className = 'fn-house'; dim.className = 'fn-dim';
// Each part of the file becomes a layer of its own, so parts can be stacked, dimmed and moved without a new paint of the rest.
house.append(...$$('svg > svg, style', file.content)); $('.fn-sign', house).after(dim);
const layers = $$(':scope > svg', house);
layers.forEach((el) => {
  const [x, y, w, h] = ['x', 'y', 'width', 'height'].map((k) => el.getAttribute(k)), [left, top] = el.matches('.fn-card') ? zero : [x, y];
  el.style.cssText = `left:${left}px;top:${top}px;width:calc(${w}px*var(--fn-z,1));height:calc(${h}px*var(--fn-z,1))`;
});
art.append(house); // Beside the noscript, which the way back still needs.
const bays = $$('.fn-bay'), pauseBtn = $('.fn-pause');
const tip = $('.fn-tip'), dark = $$('.fn-r'), groups = $$('.fn-g'), tabs = $$('.fn-gb'), fns = $$('.fn-b'), rows = fns.map((b) => b.parentElement), machines = $$('.fn-m').sort((a, b) => a.dataset.i - b.dataset.i);
const EASE = { '': 'cubic-bezier(.2,.8,.2,1)', l: 'linear', i: 'cubic-bezier(.55,0,.9,.5)', o: 'cubic-bezier(.3,1.7,.5,1)', b: 'cubic-bezier(.45,0,.3,1)' };
const RESET = 1.15, HOLD = 1.1, WIDE = 2;

// The stops that sell the product, then room by room.
const first = groups.map((g, i) => at.findIndex((a) => a[0] === i));
const TOUR = [-1, ...stops, ...[...at.keys()].filter((i) => !stops.includes(i))];

let cur = -1, step = 0, clock = 0, seen = false, lit = calm, shown = 0, once = false, stopped = calm;
let handedUntil = 0, frame = 0, last = 0, group = 0, W = 0, H = 0;
const scenes = new Map();
/** Reads the tracks of machine i once: a list of paused animations and the length of the scene. */
function scene(i) {
  if (scenes.has(i)) return scenes.get(i);
  const list = [], read = (el, key) => el.dataset[key].split(',').map((k) => k.trim().split(' '));
  let end = 0; const num = (v) => +v / 100;
  $$('[data-k],[data-r],[data-s],[data-d]', machines[i]).forEach((el) => {
    let keys;
    if (el.dataset.k) keys = read(el, 'k').map(([t, x, y, o, e = '']) => [num(t), { transform: `translate(${x}px,${y}px)`, opacity: o, easing: EASE[e] }]);
    else if (el.dataset.r) keys = read(el, 'r').map(([t, g, e = '']) => [num(t), { transform: `rotate(${g}deg)`, easing: EASE[e] }]);
    else if (el.dataset.s) keys = read(el, 's').map(([t, x, y, e = '']) => [num(t), { transform: `scale(${x},${y})`, easing: EASE[e] }]);
    else { const [a, b] = el.dataset.d.split(' ').map(num); keys = [[0, { strokeDashoffset: 1 }], [a, { strokeDashoffset: 1, easing: EASE.b }], [b, { strokeDashoffset: 0 }]]; }
    end = Math.max(end, keys[keys.length - 1][0]); list.push([el, keys]);
  });
  end = Math.max(end, 1);
  const anims = list.map(([el, keys]) => {
    const f = keys.map(([t, k]) => ({ ...k, offset: Math.min(1, t / end) }));
    if (f[0].offset > 0) f.unshift({ ...f[0], offset: 0 }); if (f[f.length - 1].offset < 1) f.push({ ...f[f.length - 1], offset: 1 });
    const a = el.animate(f, { duration: end * 1000, fill: 'both' }); a.pause(); a.cancel(); return a;
  });
  const S = { anims, end, set: (t) => anims.forEach((a) => { if (a.playState !== 'paused') a.pause(); a.currentTime = t * 1000; }), clear: () => anims.forEach((a) => a.cancel()) };
  scenes.set(i, S); return S;
}

const phone = () => narrow.matches;
function camera(jump) {
  let s, x, y;
  const m = new DOMMatrix(getComputedStyle(house).transform); flight?.cancel();
  // The large layers of a view at rest would take far too much memory with the whole house on the screen.
  root.classList.remove('fn-rest'); machines.forEach((el) => el.classList.remove('seen'));
  if (cur < 0) {
    // The whole house, always. Its painted names leave when they would be under 12px; the buttons below carry them.
    s = Math.min((W - (phone() ? 20 : 80)) / 838, H / 520); x = W / 2 - 419 * s; y = phone() ? H * 0.5 + 196 * s : H - 60 * s;
    root.classList.toggle('fn-small', s * 8.8 < 12);
  } else {
    const [, mx, my, mw, mh] = at[cur], C = Math.min(W, 1280); s = Math.min(phone() ? 7.6 : 9, (H * 0.71) / mh, (C * (phone() ? 0.87 : 0.44)) / mw);
    x = W / 2 + C * (phone() ? 0 : W < 1000 ? 0.2 : 0.165) - (mx + mw / 2) * s; y = H * (phone() ? 0.54 : 0.55) - (my + mh / 2) * s;
    // Rounded up, so no layer is stretched, and machines of about the same size share one number.
    // Set on each layer: a value inherited from the moving house makes the browser style the layers again in each frame.
    layers.forEach((el) => el.style.setProperty('--fn-k', Math.ceil(s)));
  }
  view = [x, y, s];
  house.style.transform = put(x, y, s); if (jump) rest(); else fly(m.e, m.f, m.a, x, y, s);
}
const put = (x, y, s) => `translate(${x.toFixed(2)}px,${y.toFixed(2)}px) scale(${s.toFixed(4)})`;
let flight;
/** Flies from one view to the next: far trips pull back to show the house, then dive (van Wijk and Nuij, smooth zooming and panning). */
function fly(x0, y0, s0, x1, y1, s1) {
  const R = 1.35, [ax, ay, w0] = [(W / 2 - x0) / s0, (H / 2 - y0) / s0, W / s0], [bx, by, w1] = [(W / 2 - x1) / s1, (H / 2 - y1) / s1, W / s1], u = Math.max(0.01, Math.hypot(bx - ax, by - ay));
  const r = (w, sign) => { const b = (w1 * w1 - w0 * w0 + sign * R ** 4 * u * u) / (2 * w * R * R * u); return -Math.asinh(b); };
  const r0 = r(w0, 1), S = (r(w1, -1) - r0) / R, N = 30;
  const f = Array.from({ length: N + 1 }, (_, i) => {
    if (i === N) return { transform: put(x1, y1, s1) };
    const p = (i / N) ** 0.8, q = S * p * p * (3 - 2 * p), k = Math.min(1, (w0 / (R * R) / u) * (Math.cosh(r0) * Math.tanh(R * q + r0) - Math.sinh(r0))), s = W / ((w0 * Math.cosh(r0)) / Math.cosh(R * q + r0));
    return { transform: put(W / 2 - (ax + (bx - ax) * k) * s, H / 2 - (ay + (by - ay) * k) * s, s) };
  });
  const duration = Math.min(1350, 620 + Math.abs(S) * 260); flight = house.animate(f, { duration }); flight.onfinish = rest;
  if (duration > 1000 && cur >= 0) dim.animate([{}, { opacity: 0.06, offset: 0.4 }, {}], { duration, easing: 'ease-in-out' });
}
let view = [0, 0, 1], wide = 2.5; // The first look lasts longer: the lamps come on in it.

const mark = (el, on) => (on ? el.setAttribute('aria-current', 'true') : el.removeAttribute('aria-current'));
/** The dark copy of a machine. It keeps the pose of the small move, or the part would step home at take-off. */
const twin = (n, by) => {
  const a = idle[n], part = a?.effect.target, css = part?.style.cssText; a?.commitStyles();
  const el = machines[n].cloneNode(true); if (part) part.style.cssText = css;
  el.setAttribute('class', by ? 'fn-m by' : 'fn-m'); machines[n].before(el); setTimeout(() => el.remove(), 350);
};
/** A button shows the focus ring. Pause is out, so that Play works at once. */
const ringed = () => document.activeElement?.matches('#fns button:not(.fn-pause):focus-visible');
/** Shows machine i, or the whole house for -1. */
function go(i, jump) {
  if (i === cur && i >= 0) { clock = 0; return; }
  const old = cur; cur = i; clock = 0; hover(-1); if (i >= 0) shown = i;
  const open = i >= 0 || phone() ? shown : -1; // On a phone the words stay while the camera steps back.
  const soft = !jump && !calm, beside = (n) => cur >= 0 && Math.abs(n - cur) === 1 && at[n][0] === at[cur][0];
  const near = (n) => machines[n].classList.toggle('by', beside(n));
  // The old machine stays in front until its light is out. It fades over its own dark twin, and so does the new one, so neither is ever see-through.
  if (soft && i >= 0) twin(i, machines[i].classList.contains('by')); if (soft && old >= 0) twin(old, beside(old));
  if (old >= 0) { machines[old].classList.replace('on', 'out'); setTimeout(() => { if (cur === old) return; machines[old].classList.remove('out'); scene(old).clear(); near(old); }, soft ? 350 : 0); }
  bays.forEach((b, n) => b.classList.toggle('on', n === i)); machines.forEach((m, n) => n !== old && near(n));
  if (live() && !stopped) idle.forEach((a) => a.play()); idle[i]?.cancel(); pace();
  const tops = rows.map((r) => (r.offsetParent ? r.offsetTop : 0)), was = group;
  if (i >= 0) {
    machines[i].classList.remove('out'); machines[i].classList.add('on');
    if (!calm) scene(i).set(scene(i).end);
  }
  if (open >= 0) group = at[open][0];
  root.classList.toggle('fn-near', i >= 0);
  groups.forEach((g, n) => g.classList.toggle('on', n === group && open >= 0));
  tabs.forEach((b, n) => {
    const on = n === group && open >= 0; mark(b, on); b.tabIndex = n === group ? 0 : -1;
    if (on && phone()) $('.fn-list').scrollTo({ left: b.offsetLeft - (W - b.offsetWidth) / 2, behavior: calm ? 'instant' : 'smooth' });
  });
  rows.forEach((r, n) => { r.classList.toggle('on', n === open); fns[n].tabIndex = n === (open >= 0 ? open : first[group]) ? 0 : -1; mark(fns[n], n === open); });
  // With the ring on a button nothing slides: the page scrolls to the button's place at that moment.
  const slide = soft && !ringed();
  if (slide && !phone() && old >= 0 && i >= 0 && was === group) rows.forEach((r, n) => { if (at[n][0] !== group) return; const by = tops[n] - r.offsetTop; if (by) r.animate([{ transform: `translateY(${by}px)` }, { transform: 'none' }], { duration: 420, easing: EASE[''] }); });
  // The words of a new group are there at once; only from the whole house do they fade in.
  if (open >= 0 && slide && (was !== group || old < 0)) { const fade = old < 0 && !phone(); $('p', rows[open]).getAnimations().forEach((a) => a.finish()); rows[open].parentElement.animate([{ opacity: +!fade, transform: 'translateY(10px)' }, {}], { duration: 420, easing: EASE[''] }); }
  if (open >= 0 && !calm) rows[open].style.setProperty('--p', 0);
  light(-1); camera(jump || calm);
}

function tick(now) {
  frame = 0; const dt = last ? Math.min((now - last) / 1000, 0.05) : 0; last = now; clock += dt;
  // The tour waits while a button shows the ring, or the ring would leave with the machine.
  const handed = now < handedUntil || ringed(); let done;
  if (cur >= 0) {
    const S = scene(cur), t = clock < RESET ? S.end * (1 - Math.min(1, clock / (RESET - 0.1))) ** 2 : Math.min(S.end, clock - RESET);
    S.set(t); done = clock > RESET + S.end + HOLD;
    rows[cur].style.setProperty('--p', Math.min(1, Math.max(0, (clock - RESET) / (S.end + HOLD))).toFixed(3));
    if (done && (handed || stopped)) { if (stopped) { once = false; return; } clock = 0; done = false; }
  } else done = clock > wide && !handed;
  if (done && !stopped) { wide = WIDE; step = (step + 1) % TOUR.length; go(TOUR[step]); }
  run();
}
const live = () => seen && !document.hidden && !calm;
function run() { if (!frame && live() && (!stopped || (once && cur >= 0))) frame = requestAnimationFrame(tick); }
/** The first time the house is seen, its lamps come on: the engine room first, then along the belt. */
function lights() { lit = true; const wait = (g) => ((g + 1) % groups.length + (g < groups.length ? 0 : groups.length)) * 135; dark.forEach((el, g) => { el.style.opacity = ''; el.animate([{ opacity: 0.9 }, { opacity: 0.2, offset: 0.2 }, { opacity: 0.65, offset: 0.36 }, { opacity: 0 }], { duration: 460, delay: wait(g), fill: 'backwards' }); }); }
/** Lights one room and turns the others down, or all of them for -1. */
const light = (g) => lit && dark.forEach((el, n) => { el.style.opacity = g >= 0 && cur < 0 && n !== g ? 0.66 : ''; });
function sync() {
  const on = live() && !stopped; last = 0; cancelAnimationFrame(frame); frame = 0; if (seen && !lit) lights();
  belt.forEach((a) => (on ? a.play() : a.pause())); if (!calm) idle.forEach((a, i) => i !== cur && (on ? a.play() : a.pause()));
  if (on && flight?.playState !== 'running') rest(); // A flight does this itself when it lands.
  run();
}
/** The reader takes over; the tour comes back by itself later. */
function hand(ms) { handedUntil = Math.max(handedUntil, performance.now() + ms); }
function pick(i) { hand(14000); once = true; // A chosen function plays once, also while the tour is paused.
  const n = TOUR.indexOf(i); if (n >= 0) step = n; go(i); run(); }
const move = (by) => pick((((cur < 0 ? (by > 0 ? -1 : 0) : cur) + by) % at.length + at.length) % at.length);
function setStopped(v) { stopped = v; once = false; root.classList.toggle('fn-stop', v); pauseBtn.setAttribute('aria-label', v ? 'Play the tour' : 'Pause the tour'); if (!v) handedUntil = 0; sync(); }

// Memory cards ride the whole belt at one speed.
const total = road[road.length - 1][2], belt = $$('.fn-card').map((el, n, all) => {
  const a = el.animate(road.map(([x, y, l], j) => ({ translate: `${x}px ${y}px`, offset: l / total, opacity: j === road.length - 1 ? 0 : 1 })), { duration: (total / 19) * 1000, iterations: Infinity });
  a.pause(); a.currentTime = ((n + 0.35) / all.length) * (total / 19) * 1000; return a;
});
/** The belt runs fast while the house is in view and slow beside a machine. */
const pace = () => belt.forEach((a) => a.updatePlaybackRate(cur < 0 ? 2.6 : 1));
/** The camera is at rest: beside a machine, every machine in the columns on the screen is marked for a sharp paint, and only those keep moving. */
const rest = () => {
  root.classList.toggle('fn-rest', cur >= 0);
  machines.forEach((m, i) => { const [, mx, , mw] = at[i], l = view[0] + mx * view[2], on = cur >= 0 && l <= W && l + mw * view[2] >= 0;
    m.classList.toggle('seen', on); if (calm || cur < 0 || i === cur) return; if (on && live() && !stopped) idle[i]?.play(); else idle[i]?.pause(); });
};
// Every machine that waits its turn makes one small move of its own again and again: a step back along the way its last part came, or a swing.
const idle = calm ? [] : machines.map((m, i) => {
  const ways = $$('[data-k]', m).filter((el) => el.getAttribute('opacity') !== '0').map((el) => { const k = el.dataset.k.split(',').map((q) => q.trim().split(' ').map(Number)), z = k[k.length - 1], p = k.findLast((q) => q[1] !== z[1] || q[2] !== z[2]); return p && [el, p[1] - z[1], p[2] - z[2]]; }).filter(Boolean);
  const turn = $('[data-r]', m), [el, dx, dy] = ways[ways.length - 1] ?? [turn ?? m, 0, -14], q = Math.min(24, Math.hypot(dx, dy) * 0.4) / Math.hypot(dx, dy);
  // The layer itself is scaled, which would shrink a move in `transform`; `translate` acts before the scale.
  const home = el === m ? { translate: 'none' } : { transform: 'none' };
  const there = el === m ? { translate: '0 -1.4px' } : { transform: !ways.length && turn ? 'rotate(-9deg)' : `translate(${(dx * q).toFixed(1)}px,${(dy * q).toFixed(1)}px)` };
  const a = el.animate([home, { ...there, offset: 0.2 }, { ...there, offset: 0.3 }, { ...home, offset: 0.55 }, home],
    { duration: 2100 + ((i * 377) % 1100), iterations: Infinity, easing: 'ease-in-out' });
  // The phase sits in currentTime and not in a delay, so a cancelled move starts again at home.
  a.pause(); a.currentTime = (i * 911) % 3000; return a;
});

/** The machine under a point of the stage, for the camera at v: x, y and scale. */
function hit(e, v = view) {
  const b = stage.getBoundingClientRect(), x = (e.clientX - b.left - v[0]) / v[2], y = (e.clientY - b.top - v[1]) / v[2]; let best = -1, near = 1e9;
  at.forEach(([, mx, my, mw, mh], i) => { const dx = Math.abs(x - mx - mw / 2), dy = Math.abs(y - my - mh / 2); if (dx < mw / 2 + 2 && dy < mh / 2 + 6 && dx + dy < near) { near = dx + dy; best = i; } });
  return best;
}
let hov = -1, px = 0, py = 0, down = null;
const hover = (i) => { if (i === hov) return; machines[hov]?.classList.remove('hov'); hov = i; if (i !== cur) machines[i]?.classList.add('hov');
  tip.classList.toggle('on', i >= 0 && i !== cur); if (i >= 0 && i !== cur) { const [, mx, my, mw] = at[i]; tip.textContent = fns[i].textContent; tip.style.transform = `translate(${Math.min(W - 110, Math.max(110, view[0] + (mx + mw / 2) * view[2])).toFixed()}px,${Math.max(46, view[1] + my * view[2] - 8).toFixed()}px)`; }
  stage.style.cursor = i >= 0 || cur >= 0 ? 'pointer' : 'default'; };
stage.addEventListener('pointermove', (e) => { if (e.pointerType !== 'mouse' || (e.clientX === px && e.clientY === py)) return; px = e.clientX; py = e.clientY; hand(6000); hover(hit(e)); });
stage.addEventListener('pointerleave', () => hover(-1));
// A click takes the machine that was there at the press, also in a flight; the label names the one that comes to rest there.
stage.addEventListener('pointerdown', (e) => { const m = new DOMMatrix(getComputedStyle(house).transform); down = [e.clientX, e.clientY, hit(e, [m.e, m.f, m.a])]; hand(8000); });
$('.fn-list').addEventListener('pointerdown', () => hand(8000)); // A swipe of the groups on a phone: the next step would scroll them back.
stage.addEventListener('pointerup', (e) => {
  if (!down || e.button || e.target.closest('button')) return; const dx = e.clientX - down[0], dy = e.clientY - down[1], i = down[2]; down = null;
  if (Math.abs(dx) > 36 && Math.abs(dx) > Math.abs(dy) * 1.4) return move(dx < 0 ? 1 : -1);
  if (Math.hypot(dx, dy) > 10) return;
  hover(-1); if (i >= 0 && i !== cur) pick(i); else if (cur >= 0) { hand(14000); go(-1); run(); }
});
tabs.forEach((b, g) => { b.addEventListener('click', () => pick(first[g])); b.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') { hand(4000); light(g); } }); b.addEventListener('pointerleave', () => light(-1)); });
fns.forEach((b, i) => { b.addEventListener('click', () => pick(i)); b.addEventListener('focus', () => b.matches(':focus-visible') && i !== cur && pick(i)); });
$('.fn-home').addEventListener('click', () => { hand(14000); tabs[group].focus({ preventScroll: true }); go(-1); run(); }); // The button leaves, so the focus moves on.
pauseBtn.addEventListener('click', () => setStopped(!stopped));
/** Each button that gets the focus ring brings itself into view. A return to the window has no relatedTarget: the reader may have scrolled on. */
root.addEventListener('focusin', ({ target, relatedTarget }) => relatedTarget && target.matches(':focus-visible') && target.scrollIntoView({ block: 'nearest' }));
root.addEventListener('keydown', (e) => {
  const by = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key], onTab = tabs.indexOf(e.target); if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === 'Escape' && cur >= 0) {
    if (e.target.matches('.fn-b,.fn-home')) tabs[group].focus({ preventScroll: true }); // These two leave with the machine.
    hand(14000); go(-1); return run();
  }
  if (e.target.closest('.fn-ctl')) return;
  let i; if (e.key === 'Home') i = 0; else if (e.key === 'End') i = at.length - 1; else if (!by) return;
  else if (onTab >= 0) i = first[(onTab + by + groups.length) % groups.length];
  else i = ((cur < 0 ? (by > 0 ? -1 : 0) : cur) + by + at.length) % at.length;
  e.preventDefault(); pick(i); if (onTab >= 0) tabs[at[i][0]].focus({ preventScroll: true }); else fns[i].focus({ preventScroll: true });
});

// A reader who lands right on the part gets the lit house at once; everyone else sees its lamps come on.
const box = stage.getBoundingClientRect(), landed = box.top < innerHeight && box.bottom > 0;
let small = phone();
const size = () => {
  const w = stage.clientWidth, h = stage.clientHeight; if (w === W && h === H) return; W = w; H = h;
  if (cur < 0 && small !== phone()) go(-1, true); else camera(true); // Only a phone shows words beside the whole house.
  small = phone();
};
[W, H] = [stage.clientWidth, stage.clientHeight];
new IntersectionObserver((es) => { const e = es[es.length - 1], part = Math.max(e.intersectionRatio, e.intersectionRect.height / innerHeight); seen = part > (lit ? 0.25 : 0.6); sync(); }, { threshold: [0, 0.1, 0.2, 0.25, 0.3, 0.4, 0.5, 0.6, 0.65, 0.7, 0.8, 0.9] }).observe(stage); // The lamps wait until most of the house is in view.
document.addEventListener('visibilitychange', sync);
still.addEventListener('change', (e) => {
  calm = e.matches; root.classList.toggle('fn-still', calm); if (cur >= 0) scene(cur).clear();
  setStopped(calm); if (calm) { idle.forEach((a) => a.cancel()); rows.forEach((r) => r.style.removeProperty('--p')); } // At rest, not stopped halfway.
});
if (calm) root.classList.add('fn-still');
else if (landed) { lit = true; house.animate([{ opacity: 0 }, {}], { duration: 400 }); }
else dark.forEach((el) => (el.style.opacity = 0.9));
go(calm && phone() ? 0 : -1, true);
new ResizeObserver(size).observe(stage);
$$('button').forEach((b) => (b.disabled = false)); // Last, so a script that fails leaves no button that does nothing.
