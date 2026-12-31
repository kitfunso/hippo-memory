# hippo website: rules for agents

Static Astro with plain CSS, deployed to Cloudflare Pages as hippo-memory.com. `DESIGN.md` holds
the design rules and `README.md` the dev and deploy commands. Read both before a change.

## Rules

- **A new page uses `layouts/Page.astro`** (the dark Lagoon shell with `src/styles/lagoon-page.css`); copy `src/pages/local-memory.astro`. There is no other look.
- **Wording is locked.** A layout, docs or accuracy task changes no visible text. A text change
  needs the owner's ask. `npm run build` compares each page with `text-snapshot/` and fails on a
  difference. When the owner asked for the change, run `npm run snapshot` and commit the result.
- **No eyebrow, tagline, helper text or secondary label.** If a screen needs one to make sense,
  fix the layout.
- **The README is the source** for the comparison table and the FAQ. Edit them there, never here.
  The exception: `/vs/agentmemory/`, `/vs/supermemory/` and `/vs/claude-mem/` hold their own checked rows (`rows` in the page), so edit those in the page.
  A page that answers one buyer question keeps that question in its own `buyerQa` list, as `/claude-code/` does.
- **No new client JavaScript** without a line in `DESIGN.md` that says why. The site ships one
  Preact island, the copy button's script, the reveal and scroll-fade scripts, the card-cabinet figure's inline script,
  the focus line in `TestBars`,
  the /teams/ pilot script and the /teams/ console scripts (`src/scripts/teams-console.js`, `src/scripts/teams-views.js`).
  The home page is the exception: it ships three.js and GSAP, loaded after first paint (`DESIGN.md`).
- **Tokens** live in `src/styles/home.css` (`:root`): `--bg`, `--bg2`, `--card`, `--card2`, `--line`, `--line2`,
  `--fg`, `--soft`, `--mute`, `--amber` (the mint accent), `--display`, `--body`, `--mono`. Use them;
  do not write a hex or a duration in a component. Files that draw outside CSS carry their own
  hexes: `src/components/DecayCurve.tsx`, `src/lib/function-house/`,
  `src/styles/function-house.css`, `src/assets/mark.svg` and `scripts/make-images.mjs`.
  Change them with the token. The classes of the content pages (`lp-*`) live in `src/styles/lagoon-page.css`; use them before you add one.
- **A copy button** goes only on a command block a reader can run as shown (`<Cmd copy>`).
  Example blocks get none.

## Components (`src/components`)

- `LagoonNav`, `LagoonFooter`: on every page. `PageLinks`: the guide, compare and site links above the footer of the home page and of every page on `layouts/Page.astro`; add a new guide or compare page to it.
- `PageIntro`: the h1 and lead of a content page. `Section`: one titled block; its id is the
  slug of its title (`src/lib/slug.ts`).
- `Cmd`: a terminal or config block. `CopyButton`: its copy button, with the click handler.
- `VsTable`: hippo against one system, from the README table. `CompareTable`: the table it draws; the three vs pages with their own rows use it directly. `Faq`: a pick of README answers.
- `RepeatMistakes`: Z0 round bars (rounds 6 and 7 together, or a `data` prop such as round 4), with no words of its own. `DecayCurve.tsx`: the only Preact island.
- `RoundsBars`: Figure 1 of the home #results, rounds 6, 7, 4 and 5 as grouped bars. Its rates, intervals and notes come from `repeatMistakesR6`, `repeatMistakesR7`, `repeatMistakesR4` (without the capture-off control), `repeatMistakesR5` and `roundNotes` in `src/content/site.ts`. An error bar needs a published interval of that one bar.
- `TestBars`: Figure 2, hippo and the two best other systems of each public test, from the rows of the scores table. The tests that hippo leads come first, then the rest by hippo's rank. A test with several published setups shows the one where hippo ranks highest, and the caption says so. Both figures share `src/styles/figures.css`, and `scripts/check-bars.mjs` works every bar out again.
- `RoundsScale`: rounds on one 0 to 100 axis, on /benchmarks/.
- `HowItWorks`: the two stores and the decay curve on /how-it-works/. `CardCabinet`: the figure beside that page's intro. Its generator script was removed; edit the component by hand.
- `WhoSees`: the five drawn rooms on /shared-memory/. The page holds the words (`whoSees`); a new row needs a room of the same name in `src/lib/function-house/who-sees.mjs`.
- `Head`: the shared head tags (canonical, share card, JSON-LD). `Beacon`: the analytics script.
  `layouts/Lagoon.astro` uses both.
- The home page (`src/pages/index.astro`) is one standalone page with its own styles
  (`src/styles/home.css`) and WebGL module (`src/scripts/home-gl.js`); it uses no other component than `RoundsBars`, `TestBars`, `FunctionHouse` and `PageLinks`.
  `scripts/check-readme-sync.mjs` makes it keep the Z0 caveat. Its scoreboard shows only the
  official-setup rows, the ones comparable with published scores; /benchmarks/ states every loss in its own copy.
- `PartsBar`: the seven parts of the home page, in the top bar on a PC and in a dock on a phone; the home page alone uses it. Their list is `src/content/home-parts.ts`, in page order.
- `FunctionHouse`: the lit house under the home page's #product cards. When a function ships, add its line to `src/content/functions.ts`
  and a machine of the same name to `src/lib/function-house/rooms-*.mjs`; the build stops if one is missing.

## Checks before a PR

```bash
npm --prefix website ci
npm --prefix website run build   # README guard, astro build, then scripts/check-build.mjs and scripts/check-bars.mjs
```

`check-build.mjs` fails on a word glued to a link or inline code, a duplicate id, a `DESIGN.md`
colour the code does not use, an American spelling, a bar chart without bars, layers that Safari would show blurry, and
visible text that differs from `text-snapshot/`. The blur check reads the stylesheet and the layer names, not the picture, so after
a change to the zoom or the layers, also look close up in Safari. After a
deploy, run Lighthouse on the changed pages: every page scores 100 in each category today.
