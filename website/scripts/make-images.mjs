#!/usr/bin/env node
// Draws public/favicon.svg, favicon-48.png and apple-touch-icon.png from public/logo.svg, and a 1200x630 Open Graph
// card per built page: home is a screenshot of the built home page, the rest show their <title> beside its hero art. Run after
// `astro build`, then build again; needs Chrome (or CHROME=<path>). `--social <file.png>` also draws the GitHub preview.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const pub = join(root, 'public');
const BG = '#0b1014', CARD = '#131b21', LINE = '#36444f', FG = '#eef6f9', SOFT = '#cbd8de', MINT = '#5eead4'; // home.css :root
const TILE = '#111417'; // the home page header
const CHROME = process.env.CHROME
  || { win32: 'C:/Program Files/Google/Chrome/Application/chrome.exe', darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' }[process.platform]
  || 'google-chrome';

// public/logo.svg is the one source of the mark, so a new icon is that file swapped and this script rerun.
function readLogo(file) {
  const m = /<svg\b([^>]*)>([\s\S]*)<\/svg>/.exec(readFileSync(file, 'utf8'));
  const box = m && /\bviewBox="([^"]+)"/.exec(m[1]);
  if (!box) throw new Error(`${file}: needs a root <svg> with a viewBox`);
  const [x, y, w, h] = box[1].trim().split(/[\s,]+/).map(Number);
  // Root attributes such as shape-rendering stay; size and the default namespace belong to the tile.
  const attrs = m[1].replace(/\s(?:xmlns|viewBox|width|height)="[^"]*"/g, '').trim();
  return { x, y, w, h, attrs, body: m[2] };
}
const logo = readLogo(join(pub, 'logo.svg'));
const side = Math.max(logo.w, logo.h) * 1.25;
const mark = (size, tile = TILE) =>
  `<svg xmlns="http://www.w3.org/2000/svg"${size ? ` width="${size}" height="${size}"` : ''} viewBox="0 0 ${side} ${side}"${logo.attrs ? ` ${logo.attrs}` : ''}>`
  + `<rect width="${side}" height="${side}" fill="${tile}"/>`
  + `<g transform="translate(${(side - logo.w) / 2 - logo.x} ${(side - logo.h) / 2 - logo.y})">${logo.body}</g></svg>`;

const font = (pkg, file) => readFileSync(join(root, 'node_modules', '@fontsource', pkg, 'files', file)).toString('base64');
const faces = [['Newsreader', 'newsreader', 'newsreader-latin-400-normal.woff2', 400], ['Geist Mono', 'geist-mono', 'geist-mono-latin-400-normal.woff2', 400]]
  .map(([family, pkg, file, weight]) => `@font-face{font-family:'${family}';font-weight:${weight};src:url(data:font/woff2;base64,${font(pkg, file)}) format('woff2')}`)
  .join('');

const tmp = mkdtempSync(join(tmpdir(), 'hippo-images-'));
function shoot(html, width, height, out) {
  const page = join(tmp, 'page.html');
  writeFileSync(page, `<!doctype html><html><head><meta charset="utf-8"><style>${faces}*{margin:0;box-sizing:border-box}html,body{width:${width}px;height:${height}px;overflow:hidden;background:${BG}}svg{display:block}</style></head><body>${html}</body></html>`);
  execFileSync(CHROME, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--force-device-scale-factor=1',
    `--user-data-dir=${join(tmp, 'profile')}`, '--virtual-time-budget=3000',
    `--window-size=${width},${height}`, `--screenshot=${out}`, pathToFileURL(page).href,
  ], { stdio: 'ignore' });
}

const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.webp': 'image/webp', '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.json': 'application/json', '.txt': 'text/plain',
};
// The release bar names a version, so the card leaves it out and does not date.
const NO_BAR = '<style>.announce{display:none}</style></head>';
// `/?art` is the hero's glass cards alone, the picture on every other card.
const ART_ONLY = '<style>.announce,.skip{display:none}header,.hero-copy{visibility:hidden}</style></head>';

/** Serves dist/ on a free local port, since the home page loads its modules and WebGL hero over http. */
function serveDist() {
  const server = createServer((req, res) => {
    const { pathname, search } = new URL(req.url ?? '/', 'http://localhost');
    const path = decodeURIComponent(pathname);
    const file = join(dist, path.endsWith('/') ? join(path, 'index.html') : path);
    if (!file.startsWith(dist) || !existsSync(file) || statSync(file).isDirectory()) return res.writeHead(404).end();
    const body = readFileSync(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' })
      .end(path === '/' ? body.toString('utf8').replace('</head>', search === '?art' ? ART_ONLY : NO_BAR) : body);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

/** The home page as a visitor sees it, laid out 1440 px wide and scaled down to the card. */
async function shootHome(url, width, height, out) {
  const scale = width / 1440;
  await promisify(execFile)(CHROME, [
    '--headless=new', '--hide-scrollbars', '--no-first-run', '--enable-unsafe-swiftshader', '--use-angle=swiftshader',
    `--force-device-scale-factor=${scale}`, `--user-data-dir=${join(tmp, 'profile-home')}`, '--virtual-time-budget=9000',
    `--window-size=1440,${Math.round(height / scale)}`, `--screenshot=${out}`, url,
  ]);
}

// <title> text arrives HTML-escaped from dist, so it goes back into HTML as is.
const card = (title, path, width, height, art) => {
  const text = title.replace(/\s*\|\s*hippo(-memory)?\s*$/, '');
  const size = text.length > 48 ? 54 : 62;
  return `<div style="position:relative;display:flex;flex-direction:column;justify-content:space-between;height:${height}px;padding:64px 72px;color:${FG}">`
    + `<img src="${art}" style="position:absolute;left:${Math.round(width * 0.27)}px;top:0;width:${width}px;-webkit-mask-image:linear-gradient(90deg,transparent 12%,#000 40%)">`
    + `<div style="display:flex;align-items:center;gap:18px;font:400 40px Newsreader">${mark(52, BG)}<span>hippo</span></div>`
    + `<h1 style="position:relative;text-wrap:balance;font:400 ${size}px/1.08 Newsreader;max-width:${Math.round(width * 0.47)}px">${text}</h1>`
    + `<div style="position:relative;display:flex;gap:28px;align-items:center;font:400 24px 'Geist Mono';color:${SOFT}">`
    + `<span style="border:1px solid ${LINE};border-radius:12px;padding:14px 20px;background:${CARD};color:${FG}"><span style="color:${MINT};margin-right:12px">$</span>npm install -g hippo-memory</span>`
    + `<span>hippo-memory.com${path === '/' ? '' : path}</span></div></div>`;
};

function pages(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    if (e.isDirectory()) return pages(full);
    if (e.name !== 'index.html') return [];
    const path = `/${relative(dist, dir).split(/[\\/]/).filter(Boolean).join('/')}/`.replace('//', '/');
    const title = (readFileSync(full, 'utf8').match(/<title>([^<]*)<\/title>/) || [])[1];
    if (!title) throw new Error(`no <title> in ${full}`);
    return [{ path, title }];
  });
}

try {
  const built = pages(dist);
  if (!built.length) throw new Error('no pages in dist/: run astro build first');
  writeFileSync(join(pub, 'favicon.svg'), `${mark()}\n`);
  shoot(mark(48), 48, 48, join(pub, 'favicon-48.png'));
  shoot(mark(180), 180, 180, join(pub, 'apple-touch-icon.png'));
  rmSync(join(pub, 'og'), { recursive: true, force: true });
  mkdirSync(join(pub, 'og'));
  const drawn = {};
  const server = await serveDist();
  try {
    const home = `http://127.0.0.1:${server.address().port}/`;
    await shootHome(home, 1200, 630, join(pub, 'og', 'home.png'));
    const art = join(tmp, 'art.png');
    await shootHome(`${home}?art`, 1200, 630, art);
    for (const { path, title } of built) {
      const slug = path.replace(/^\/|\/$/g, '').replace(/\//g, '-') || 'home';
      if (path !== '/') shoot(card(title, path, 1200, 630, pathToFileURL(art).href), 1200, 630, join(pub, 'og', `${slug}.png`));
      drawn[slug] = title;
    }
    const social = process.argv.indexOf('--social');
    if (social > 0) await shootHome(home, 1280, 640, resolve(process.argv[social + 1]));
  } finally {
    server.close();
  }
  // check-build.mjs compares these with each page's title, so a card cannot keep an old caption.
  writeFileSync(join(root, 'scripts', 'og-titles.json'), `${JSON.stringify(drawn, null, 2)}\n`);
  console.log(`wrote favicon.svg, favicon-48.png, apple-touch-icon.png and ${built.length} cards in public/og/`);
} finally {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
