// Post-build guard: glued inline tags, duplicate ids, DESIGN.md colour drift, American spelling, locked visible text,
// share cards drawn from an old page title, bar charts without bars, layers that Safari would show blurry, phone faults.
// Run by `npm run build`; `--update` rewrites text-snapshot/ instead of comparing against it.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SITE = fileURLToPath(new URL('..', import.meta.url));
const DIST = join(SITE, 'dist');
const SNAP = join(SITE, 'text-snapshot');
const UPDATE = process.argv.includes('--update');
const GLUE = [/[A-Za-z0-9:;,.)]<(a|code|strong|em)[ >]/g, /<\/(a|code|strong|em)>[A-Za-z(]/g];
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ', middot: '·' };
const TEXT_FIX = 'Site wording is locked: if this change is meant, run "npm --prefix website run snapshot" and commit website/text-snapshot.';
const CARD_TITLES = join(SITE, 'scripts', 'og-titles.json');
const CARD_FIX = 'Fix: after "astro build", run "node scripts/make-images.mjs", then "npm run build", and commit public/og and scripts/og-titles.json.';
// Site prose is British English with -ise endings (DESIGN.md Copy rules); proper names keep their own spelling.
const US_UK = JSON.parse(readFileSync(join(SITE, 'scripts', 'us-uk.json'), 'utf8'));
const KEEP = ['MIT License', 'Recursive Summarization'];
const PRICE = /[£$€]\s?[\dN]|per developer|a developer a month/i;
const TEST_SITEKEY = /[123]x0{20}(AA|AB|BB|FF)/;
// The text snapshot masks numbers, so the spoken rates of the home figure and the /teams proof strip are pinned here; check-bars.mjs measures the drawn bars.
const FIGURE_LABEL = 'aria-label="Repeat mistakes per 100 chances. Round 6, Opus 5.5: hippo with capture off 28.4 (95% interval 18.4 to 38.5), hippo 15.5 (95% interval 11 to 20.1). Round 7, Opus 5.5: hippo with capture off 25.0, hippo 18.8. Round 4, Sonnet 5.5: built-in memory 81, hippo 42. Round 5, Sonnet 5.5: built-in memory 83.0, hand-written perfect rules 12.6, hippo 10.9."';
const TEAMS_MARKS = ['data-tall="27"', 'data-tall="17"', 'data-seed="7"', 'aria-label="Repeat mistakes per 100 chances: hippo with capture off 27, hippo 17"'];
/** @type {string[]} */
const fails = [];

/** @param {string} msg */
const fail = (msg) => fails.push(`[check-build] FAIL ${msg}`);

/** @param {string} dir @param {RegExp} ext @returns {string[]} */
function walk(dir, ext) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return walk(path, ext);
    return ext.test(name) ? [path] : [];
  });
}

/** @param {string} html @param {string[]} tags @returns {string} */
const strip = (html, tags) => tags.reduce((s, t) => s.replace(new RegExp(`<${t}\\b[\\s\\S]*?</${t}>`, 'gi'), ''), html);

/** @returns {{slug: string, html: string}[]} */
function readPages() {
  return walk(DIST, /^(index|404)\.html$/).sort().map((file) => {
    const rel = relative(DIST, file).split(sep).join('/').replace(/\/?(index\.html|\.html)$/, '');
    return { slug: rel.replaceAll('/', '-') || 'home', html: readFileSync(file, 'utf8') };
  });
}

/** @param {string} html @returns {string[]} 40 characters of context around each glued tag */
function gluedSnippets(html) {
  const code = strip(html, ['script', 'style', 'pre']);
  return GLUE.flatMap((re) => [...code.matchAll(re)].map((m) => code.slice(Math.max(0, m.index - 20), m.index + m[0].length + 20).replace(/\s+/g, ' ')));
}

/** @param {string} html @returns {string[]} */
function duplicateIds(html) {
  const seen = new Set();
  const dupes = new Set();
  for (const m of strip(html, ['script', 'style']).matchAll(/\sid="([^"]*)"/g)) (seen.has(m[1]) ? dupes : seen).add(m[1]);
  return [...dupes];
}

/** @returns {string[]} lower-case hexes from the DESIGN.md front matter */
function designHexes() {
  const front = readFileSync(join(SITE, 'DESIGN.md'), 'utf8').split(/^---\s*$/m)[1] ?? '';
  return [...new Set((front.match(/#[0-9a-f]{6}\b/gi) ?? []).map((h) => h.toLowerCase()))];
}

/** @param {string[]} hexes @returns {string[]} hexes that no source file uses */
function unusedHexes(hexes) {
  const files = ['src', 'scripts'].flatMap((d) => walk(join(SITE, d), /\.(css|astro|ts|tsx|mjs)$/));
  const code = files.filter((f) => basename(f) !== 'check-build.mjs').map((f) => readFileSync(f, 'utf8').toLowerCase()).join('\n');
  return hexes.filter((h) => !code.includes(h));
}

/** @param {string} e entity body without & and ; @param {string} whole @returns {string} */
function decode(e, whole) {
  if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? whole;
  return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
}

/** @param {string} html @returns {string} visible text, numbers masked so build-time stats do not flake */
function visibleText(html) {
  return strip(html, ['script', 'style', 'svg', 'noscript'])
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\s+/g, ' ') // like a browser: re-wrapping a source line must not change the text
    .replace(/<\/(p|li|h[1-6]|tr|div|section|summary|figcaption|dt|dd|title)>|<br\s*\/?>/gi, '\n')
    .replace(/<(?:"[^"]*"|'[^']*'|[^>"'])*>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, e) => decode(e, whole))
    .split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).filter(Boolean).join('\n')
    .replace(/\d[\d,.]*[kM]?/g, 'N');
}

/** @param {string} html @returns {string[]} "us -> uk" for each American spelling in prose, titles, descriptions and alt text */
function americanSpellings(html) {
  const meta = [...html.matchAll(/<meta\b[^>]*>/gi)]
    .map((m) => m[0])
    .filter((t) => /(name|property)="(description|og:description|twitter:description|og:title|twitter:title)"/i.test(t))
    .map((t) => (t.match(/content="([^"]*)"/i) || [])[1] ?? '');
  const alt = [...html.matchAll(/\salt="([^"]*)"/gi)].map((m) => m[1]);
  const prose = KEEP.reduce((s, k) => s.replaceAll(k, ''), [visibleText(strip(html, ['pre', 'code', 'kbd'])), ...meta, ...alt].join('\n'));
  const hits = (prose.match(/[A-Za-z]+/g) ?? []).filter((w) => Object.hasOwn(US_UK, w.toLowerCase()));
  return [...new Set(hits.map((w) => `${w} -> ${US_UK[w.toLowerCase()]}`))];
}

/** @param {string} want @param {string} got @returns {string} empty when equal */
function firstDiff(want, got) {
  const a = want.split('\n');
  const b = got.split('\n');
  let i = 0;
  while (i < Math.max(a.length, b.length) && a[i] === b[i]) i++;
  if (i === Math.max(a.length, b.length)) return '';
  const cut = (/** @type {string|undefined} */ s) => (s === undefined ? '(end of text)' : s.slice(0, 70));
  return `first difference at line ${i + 1}: expected "${cut(a[i])}", got "${cut(b[i])}"`;
}

/** A bar takes its width from its number, and a rule of another chart on the same class can hide it (home.css `.bar` did).
 * @param {string} html @param {string} css @returns {string[]} */
function brokenBars(html, css) {
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  return [...html.matchAll(/<ul class="lp-bars">([\s\S]*?)<\/ul>/g)].flatMap(([, list]) => {
    const rows = list.split('<li').slice(1);
    if (!rows.length) return ['a bar chart has no rows'];
    return rows.flatMap((row) => {
      const rate = (row.match(/class="n">([\d.]+)/) || [])[1];
      const [, cls, width] = row.match(/class="([\w-]+)" aria-hidden="true"><span style="width:([\d.]+)%/) || [];
      if (!rate || width !== rate) return [`the bar of ${rate ?? 'a row without a number'} is ${width ? `${width}% wide` : 'missing'}`];
      const styled = rules.filter(([, sel]) => new RegExp(`\\.${cls}(?![\\w-])`).test(sel));
      const alien = styled.find(([, sel]) => sel.split(',').some((s) => s.includes(`.${cls}`) && !s.includes('.lp-bars ')));
      if (alien) return [`the class "${cls}" of a chart bar also has the rule "${alien[1].trim()}" of another figure`];
      return styled.some(([, sel, body]) => sel.trim().endsWith(`.${cls}`) && /(^|;)height:/.test(body)) ? [] : [`the class "${cls}" of a chart bar has no height in the CSS`];
    });
  });
}

/** @param {string} html @param {string} css @returns {string[]} phone faults, and the footer's Changelog link */
function phoneFaults(html, css) {
  const code = (strip(html, ['script', 'style']).match(/<code\b[\s\S]*?<\/code>/g) ?? []).join(' ');
  const loose = code.replace(/<span class="nw">[^<]*<\/span>/g, '').replace(/<[^>]*>/g, ' ').match(/(?<![\w-])--[a-z][\w-]*/);
  return [
    loose && `the flag ${loose[0]} can break between its hyphens. Fix: keep src/middleware.mjs wrapping flags in code.`,
    html.includes('class="menu"') && !html.includes("e.key === 'Escape'") && 'Escape does not close the menu. Fix: LagoonNav.astro.',
    !/<footer\b[\s\S]*CHANGELOG\.md[\s\S]*<\/footer>/.test(html) && 'the footer lost the Changelog link. Fix: LagoonFooter.astro.',
    /\.cmdline code\{[^}]*(nowrap|ellipsis)/.test(css) && 'an install command is cut off. Fix: let .cmdline code wrap (home.css).',
  ].filter(Boolean);
}

/** @param {{slug: string, html: string}[]} pages */
function syncSnapshots(pages) {
  mkdirSync(SNAP, { recursive: true });
  for (const p of pages) writeFileSync(join(SNAP, `${p.slug}.txt`), `${visibleText(p.html)}\n`);
  const slugs = new Set(pages.map((p) => `${p.slug}.txt`));
  readdirSync(SNAP).filter((n) => n.endsWith('.txt') && !slugs.has(n)).forEach((n) => unlinkSync(join(SNAP, n)));
}

/** @param {{slug: string, html: string}[]} pages */
function compareSnapshots(pages) {
  for (const { slug, html } of pages) {
    const file = join(SNAP, `${slug}.txt`);
    if (!existsSync(file)) { fail(`${slug}: no text snapshot. ${TEXT_FIX}`); continue; }
    const diff = firstDiff(readFileSync(file, 'utf8').replace(/\r\n/g, '\n').replace(/\n$/, ''), visibleText(html));
    if (diff) fail(`${slug}: visible text changed (${diff}). ${TEXT_FIX}`);
  }
}

/** Safari stretches a layer instead of painting it again, so each kind seen close up must be in the large rule. */
function blurryLayers() {
  const css = readFileSync(join(SITE, 'src', 'styles', 'function-house.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = css.match(/([^{}]+)\{\s*--fn-z\s*:\s*var\(\s*--fn-k\s*,\s*[\d.]+\s*\)\s*;?\s*\}/);
  if (!rule) return fail('function-house.css: no rule sets --fn-z from --fn-k, so every layer will be blurry close up in Safari. Fix: give the close-up layers --fn-z:var(--fn-k,8) in one rule.');
  const kinds = new Set([...readFileSync(join(DIST, 'function-house.svg'), 'utf8').matchAll(/<svg class="(fn-[^"]*)"/g)].map((m) => m[1]));
  if (!kinds.size) return fail('function-house.css: no layer kinds found in function-house.svg, so no layer was checked. Fix: match the pattern in check-build.mjs to what draw.mjs writes.');
  const selectors = rule[1].split(/,(?![^()]*\))/).map((s) => s.trim());
  for (const state of ['.fn-m.seen', '.fn-near.fn-rest .fn-l:not(.fn-sign)']) {
    if (!selectors.includes(state)) fail(`function-house.css: without "${state}" those layers will be blurry close up in Safari. Fix: name it in the rule that sets --fn-z from --fn-k.`);
  }
  const large = selectors.join(',').replace(/:not\([^)]*\)/g, '');
  for (const kind of kinds) {
    const names = kind.split(' ');
    // Dark rooms and painted names are hidden close up.
    if (names.includes('fn-r') || names.includes('fn-sign')) continue;
    if (!names.some((n) => new RegExp(`\\.${n}(?![\\w-])`).test(large))) fail(`function-house.css: the layer "${kind}" will be blurry close up in Safari. Fix: name it in the rule that sets --fn-z from --fn-k.`);
  }
}

/** A share card is an image of the page title, so a title change needs the cards drawn again.
 * @param {{slug: string, html: string}[]} pages */
function staleCards(pages) {
  const drawn = existsSync(CARD_TITLES) ? JSON.parse(readFileSync(CARD_TITLES, 'utf8')) : {};
  for (const { slug, html } of pages) {
    if (slug === '404') continue;
    const title = (html.match(/<title>([^<]*)<\/title>/) || [])[1];
    if (drawn[slug] === undefined) fail(`${slug}: no share card is drawn for this page. ${CARD_FIX}`);
    else if (drawn[slug] !== title) fail(`${slug}: the share card shows "${drawn[slug]}", the page title is "${title}". ${CARD_FIX}`);
  }
}

/** The bar counts its parts in home-parts.ts and the page writes its own numbers, so the two must agree.
 * @param {string} html @returns {string[]} ids of the parts with another number in the bar than on the page */
function wrongParts(html) {
  const deck = html.split('class="deck"')[1]?.split('</nav>')[0] ?? '';
  const ids = [...deck.matchAll(/href="#([\w-]+)"/g)].map((m) => m[1]);
  return ids.filter((id, i) => html.slice(html.indexOf(`id="${id}"`)).match(/class="num"[^>]*>0(\d)/)?.[1] !== String(i + 1));
}

function main() {
  if (!existsSync(DIST)) { console.error('[check-build] FAIL dist/ is missing. Fix: run "astro build" first.'); process.exit(1); }
  const pages = readPages();
  const css = walk(DIST, /\.css$/).map((f) => readFileSync(f, 'utf8')).join('\n');
  for (const { slug, html } of pages) {
    const glued = gluedSnippets(html);
    if (glued.length) fail(`${slug}: ${glued.length} inline tags glued to a word, e.g. "${glued[0]}". Fix: put the tag on the same source line as the word, or keep compressHTML: true in astro.config.mjs.`);
    duplicateIds(html).forEach((id) => fail(`${slug}: id="${id}" appears twice on the page. Fix: give each element a unique id.`));
    [...new Set(brokenBars(html, css))].forEach((m) => fail(`${slug}: ${m}. Fix: RepeatMistakes.astro and the .lp-bars rules in lagoon-page.css.`));
    phoneFaults(html, css).forEach((m) => fail(`${slug}: ${m}`));
    const us = americanSpellings(html);
    if (/gbrain/i.test(html)) fail(`${slug}: the page names gbrain. Fix: take it out; gbrain never goes on the site (owner rule, 18 Nov 2026).`);
    if (us.length) fail(`${slug}: American spelling (${us.join(', ')}). Fix: use the British form, or add a proper name to KEEP in check-build.mjs.`);
    if (slug === 'teams' && PRICE.test(visibleText(html))) fail(`${slug}: the page shows a price. Fix: take it out; no price goes on the site until the enterprise items ship (owner rule, 13 Dec 2026).`);
    if (slug === 'home') wrongParts(html).forEach((id) => fail(`${slug}: #${id} has another number in the top bar than on the page. Fix: the order in src/content/home-parts.ts or the .num in index.astro.`));
    if (slug === 'home' && !html.includes(FIGURE_LABEL)) fail(`${slug}: Figure 1 lost its spoken rates. Fix: restore the aria-label in RoundsBars.astro or the rates in site.ts.`);
    if (slug === 'teams') TEAMS_MARKS.filter((m) => !html.includes(m)).forEach((m) => fail(`${slug}: the proof strip lost ${m}. Fix: restore the tall count, seed or aria-label in teams.astro (rates come from repeatMistakesR6.bars).`));
    if (slug === 'teams' && /<script\b[^>]*challenges\.cloudflare\.com\/turnstile/i.test(html)) fail(`${slug}: Turnstile loads from a static tag. Fix: load it from the pilot script after the fragment is cleared, never from a tag.`);
    if (TEST_SITEKEY.test(html) && process.env.ALLOW_TEST_SITEKEY !== '1') fail(`${slug}: the pilot form uses the Turnstile test key. Fix: set enterprise.turnstileSiteKey to the real site key.`);
  }
  const redirects = existsSync(join(DIST, '_redirects')) ? readFileSync(join(DIST, '_redirects'), 'utf8') : '';
  if (!/^\/sitemap\.xml \/sitemap-index\.xml 301$/m.test(redirects) || !existsSync(join(DIST, 'sitemap-index.xml'))) fail('/sitemap.xml no longer redirects to sitemap-index.xml, so crawlers holding the old URL get a 404. Fix: keep the rule in public/_redirects.');
  const hexes = designHexes();
  unusedHexes(hexes).forEach((h) => fail(`DESIGN.md: ${h} is in the front matter but nowhere in src/ or scripts/. Fix: correct DESIGN.md or the code.`));
  staleCards(pages);
  blurryLayers();
  if (UPDATE) syncSnapshots(pages); else compareSnapshots(pages);
  if (fails.length) { console.error(fails.join('\n')); process.exit(1); }
  const tail = UPDATE ? `wrote ${pages.length} text snapshots` : 'text matches snapshot';
  console.log(`[check-build] OK: ${pages.length} pages, 0 glued inline tags, 0 duplicate ids, 0 American spellings, ${hexes.length} design hexes found, ${tail}`);
}

main();
