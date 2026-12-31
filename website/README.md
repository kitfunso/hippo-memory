# hippo website

Marketing landing page for [hippo-memory](https://github.com/kitfunso/hippo-memory).
Static Astro 7 + plain CSS + one Preact island, deployed to Cloudflare Pages.
Rules for agents and the component list are in `AGENTS.md`; design rules are in `DESIGN.md`.

## Develop

```bash
npm install
npm run dev       # local dev server
npm run build     # drift guard + astro build -> dist/ + build guard
npm run snapshot  # accept a wording change: rewrite text-snapshot/ from dist/
npm run preview   # serve the built dist/
```

## Images

`scripts/make-images.mjs` draws `logo.svg` and `logo-dark.svg` (the repo README shows them by their address) and
one 1200x630 Open Graph card per page (`public/og/<slug>.png`). The home card is a screenshot of the built home page without its
release bar; the other cards show the page's `<title>` beside the glass cards of the home page hero. The header, the footer and
every picture take the mark from `src/assets/mark.svg`, so a new mark means replacing that one file and rerunning the script. The
browser tab and Google's results keep the pixel hippo (`favicon*` and the touch icon, which Google may choose), and no script draws those. The script reads the built pages,
so after adding a page, changing a title or changing the home page hero run `npm run build`,
then `node scripts/make-images.mjs`, then `npm run build` again so the page links its own
card; a page without one uses `/og/home.png`. It needs Chrome (`CHROME=<path>` if Chrome
is not in its default place). It records each card's title in `scripts/og-titles.json`, and
`npm run build` fails when a page title differs from its card's, so a card never keeps an old
caption. The card link carries a hash of the image (`/og/home.png?v=<hash>`), because X and
LinkedIn keep an image they fetched under the same link. `--social <file.png>` also draws the 1280x640 GitHub social
preview, which is uploaded by hand in the repo settings.

## Deploy (Cloudflare Pages)

```bash
npm run deploy   # newest-master check + build + wrangler pages deploy dist
```

Production: https://hippo-memory.com (apex custom domain on Cloudflare Pages). The
hippo-memory.pages.dev subdomain still serves the same deployment; canonical tags point
to the apex.

After a production deploy is live, submit the changed URLs to IndexNow. The search
engines fetch the key file (`public/<key>.txt`) from the site, so never run it before the
deploy.

```bash
node scripts/indexnow.mjs --dry-run   # print the payload, send nothing
node scripts/indexnow.mjs             # every URL in dist/sitemap-0.xml
node scripts/indexnow.mjs https://hippo-memory.com/faq/   # only the URLs given
```

## Notes

- **Analytics**: Cloudflare Web Analytics is wired in `src/components/Beacon.astro`, gated on
  `PUBLIC_CF_BEACON_TOKEN`. To enable, either set that env var at build
  (`PUBLIC_CF_BEACON_TOKEN=... npm run build`) OR just flip on Web Analytics in the CF
  Pages dashboard (edge-injected, zero code - the simpler path). No cookies.
- **Content**: hand-written copy lives in `src/content/site.ts` and the pages. The
  comparison table and the FAQ are parsed out of the root `README.md` at build
  (`src/content/readme.ts`), so edit them there. Every claim is sourced to the README;
  the sequential-learning magnitude retracted in README v1.7.9 is deliberately absent.
- **For AI assistants**: `public/llms.txt` is the llmstxt.org index of the site and repo;
  `/llms-full.txt` serves the README of the commit in `LLMS_README` (`src/content/readme-parse.mjs`), with its links made
  absolute, so it never names a command that waits for a release. Each release moves that commit (`docs/release-policy.md`).
- **Drift guard** (`scripts/check-readme-sync.mjs`, run by `npm run build` and by the
  `website` job of CI): fails if the README's comparison table or FAQ stops parsing, if an
  FAQ answer would carry markdown into its plain-text JSON-LD, or if hand-written copy (the test
  count, the LoCoMo rows, the hero proofs) drifts from the README. The README is the
  source of truth.
- **Build guard** (`scripts/check-build.mjs`, run by `npm run build` after `astro build`
  and by the `website` job of `.github/workflows/ci.yml`, which runs when the merge is
  armed): fails on a word glued to a
  link or inline code, a duplicate id on a page, a `DESIGN.md` colour the code does not
  use, layers that Safari would show blurry, and visible text that differs from
  `text-snapshot/`. Each failure line says how to
  fix it.
- **One Preact island** only (`DecayCurve.tsx`, `client:visible`); everything else is
  static `.astro` + CSS + small inline scripts.
