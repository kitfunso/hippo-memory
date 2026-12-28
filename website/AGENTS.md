# hippo website: rules for agents

Static Astro + Tailwind v4, deployed to Cloudflare Pages as hippo-memory.com. `DESIGN.md` holds
the design rules and `README.md` the dev and deploy commands. Read both before a change.

## Rules

- **A new page uses `layouts/Lagoon.astro`** with `src/styles/lagoon-page.css`; copy `src/pages/local-memory.astro`. `layouts/Base.astro` takes no new page.
- **Wording is locked.** A layout, docs or accuracy task changes no visible text. A text change
  needs the owner's ask. `npm run build` compares each page with `text-snapshot/` and fails on a
  difference. When the owner asked for the change, run `npm run snapshot` and commit the result.
- **No eyebrow, tagline, helper text or secondary label.** If a screen needs one to make sense,
  fix the layout.
- **The README is the source** for the comparison table and the FAQ. Edit them there, never here.
  A page that answers one buyer question keeps that question in its own `buyerQa` list, as `/claude-code/` does.
- **No new client JavaScript** without a line in `DESIGN.md` that says why. The site ships one
  Preact island, the copy button's script, the layout script (scroll fade), the card-cabinet figure's inline script,
  the /teams/ pilot script and the /teams/ console scripts (`src/scripts/teams-console.js`, `src/scripts/teams-views.js`).
  The home page is the exception: it ships three.js and GSAP, loaded after first paint (`DESIGN.md`).
- **Tokens** live in `src/styles/global.css`: `paper`, `paper-2`, `paper-3`, `ink`, `ink-2`, `ink-3`,
  `accent`, `accent-deep`, `warn`, `rule`, `rule-strong`, `text-body`, `--duration-fast`,
  `--duration-medium`, `--ease-standard`, `--leading-display`, `--measure`, `--section-y`. Use them;
  do not write a hex or a duration in a component. Files that draw outside CSS carry their own
  hexes: `src/components/DecayCurve.tsx`, `src/lib/function-house/`,
  `src/styles/function-house.css` and `scripts/make-images.mjs`.
  Change them with the token. The home page has its own palette in `src/styles/home.css`.
- **A copy button** goes only on a command block a reader can run as shown (`<Cmd copy>`).
  Example blocks get none.

## Components (`src/components`)

- `LagoonNav`, `LagoonFooter`: on every Lagoon page. `Nav`, `Footer`: on every page still on `Base`. `Nav` reads build-time stats from `src/lib/stats.ts`.
- `PageIntro`: the h1 and lead of a content page. `Section`: one titled block; its id is the
  slug of its title (`src/lib/slug.ts`), and `split` puts the heading in a left column from lg up.
- `Cmd`: a terminal or config block. `CopyButton`: its copy button, with the click handler.
- `VsTable`: hippo against one system, from the README table. `Faq`: a pick of README answers.
- `RepeatMistakes`: Z0 round bars (round 3, or a `data` prop such as round 4), with no words of its own. `DecayCurve.tsx`: the only Preact island.
- `RoundsScale`: the home #results figure, rounds 3, 4 and 5 on one 0 to 100 axis. Its rates, arm names and cost come from `repeatMistakes`, `repeatMistakesR4` (without the capture-off control) and `repeatMistakesR5` in `src/content/site.ts`; it has no script, and the home page's `.rv` reveal starts its motion.
- `HowItWorks`: the two stores and the decay curve on /how-it-works/. `CardCabinet`: the figure beside that page's intro. Its generator script was removed; edit the component by hand.
- `Head`: the shared head tags (canonical, share card, JSON-LD). `Beacon`: the analytics script.
  `Base` and the home page use both.
- The home page (`src/pages/index.astro`) is one standalone page with its own styles
  (`src/styles/home.css`) and WebGL module (`src/scripts/home-gl.js`); it uses no other component than `RoundsScale` and `FunctionHouse`.
  `scripts/check-readme-sync.mjs` makes it keep the Z0 caveat. Its scoreboard shows only the
  official-setup rows, the ones comparable with published scores; /benchmarks/ states every loss in its own copy.
- `FunctionHouse`: the lit house under the home page's #product cards. When a function ships, add its line to `src/content/functions.ts`
  and a machine of the same name to `src/lib/function-house/rooms-*.mjs`; the build stops if one is missing.

## Checks before a PR

```bash
npm --prefix website ci
npm --prefix website run build   # README guard, astro build, then scripts/check-build.mjs
```

`check-build.mjs` fails on a word glued to a link or inline code, a duplicate id, a `DESIGN.md`
colour the code does not use, an American spelling, layers that Safari would show blurry, and
visible text that differs from `text-snapshot/`. The blur check reads the stylesheet and the layer names, not the picture, so after
a change to the zoom or the layers, also look close up in Safari. After a
deploy, run Lighthouse on the changed pages: every page scores 100 in each category today.
