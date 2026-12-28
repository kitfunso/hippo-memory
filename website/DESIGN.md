---
name: hippo-memory.com
direction: card catalogue, warm paper and typed ink (2026-11-12 revamp)
updated: 2026-11-12
source_of_truth: true
tokens:
  font:
    display: "Newsreader"                     # h1 and h2, weight 400
    sans: "Geist"                             # body, h3, buttons
    mono: "Geist Mono"                        # code, commands, figures, ids
    loading: "self-hosted via astro.config fonts: latin woff2, display swap, metric-matched fallbacks"
  color:
    paper: "#f7f4ee"                # page
    paper_2: "#fdfbf7"              # alternate bands and cards
    paper_3: "#efe9df"              # raised: inline code, the footer
    ink: "#1f1b16"                  # primary text
    ink_2: "#5e554a"                # secondary text, 6.6:1 on paper
    ink_3: "#6b6256"                # muted text, about 5.0:1 on paper-3; the floor for any sentence
    accent: "#1d5b43"               # bottle green: links, focus, the hippo row of a chart, 7.3:1 on paper
    accent_deep: "#14402f"          # primary button hover, text on an accent tint
    warn: "#a3402a"                 # published losses and "marked wrong", 5.7:1 on paper
    rule: "rgb(31 27 22 / 0.1)"     # rows, cells and section edges; never a control's only edge
    rule_strong: "rgb(31 27 22 / 0.2)"  # control borders, the agent-prompt box
  layout:
    container: "72rem"              # the `wrap` utility in global.css; every section, the nav and the footer use it
    section_padding_y: "--section-y: 4rem, 6rem from 64rem"
    prose_measure: "--measure: 34em"
  type_scale:
    floor: "0.75rem"                # 12px; no smaller text anywhere
    h1: "2.75rem, 3.25rem from sm, 3.5rem from lg on the home; 2.5rem and 3.5rem on content pages through PageIntro"
    h1_leading: "1.05"              # --leading-display
    h2: "2rem, 2.5rem from 40rem"   # set in global.css; components add no h2 size classes
    body: "1.0625rem"               # --text-body
  links:
    color: "#1d5b43"
    underline: "decoration at 35% opacity at rest, full on hover"
  buttons: "`btn` (ink fill) and `btn-quiet` (rule-strong outline) in global.css; pages add no button classes of their own"
  touch_targets: "44px minimum on nav items, copy buttons and button-styled links; a lone text link gets a 24px tap area from .tap"
  motion:
    entrance: "one .rise keyframe on the PageIntro h1; nothing reveals on scroll"
    durations: "--duration-fast 150ms for hover, --duration-medium 400ms, one curve --ease-standard"
  home:                             # the home page and /teams/ (Lagoon, 2026-11-16), layouts/Lagoon.astro + src/styles/home.css
    bg: "#0b1014"                   # blue-black page
    mint: "#5eead4"                 # first accent and colour-bar stop
    cyan: "#22a6c9"                 # second stop
    cobalt: "#2f4bb3"               # third stop
    coral: "#ff9f8a"               # the wrong or superseded line on the /how-it-works/ decay chart, 8.8:1 on the card
    fonts: "Newsreader 400 (headings, logo, big figures), Geist (body, small labels, score table), Geist Mono (code), loaded with the same Astro <Font> tags as Base.astro"
---

# hippo-memory.com design system

Lagoon is the site's design (the `home` tokens above, `layouts/Lagoon.astro` and `src/styles/home.css`), and every new page uses it. The home page, /teams/, /benchmarks/, /how-it-works/, /local-memory/ and /vs/agentmemory/ are on it; the last four add `src/styles/lagoon-page.css`. The older guide, compare, FAQ, privacy and 404 pages still use the paper design below until they move. Everything else here holds for those pages.

**2026-11-12 revamp, "Card catalogue".** The owner rejected the dark lime Terminal Native site as AI slop and asked for a full revamp after a study of successful startup sites (32 home pages; the report is in the PR). The direction:

- **Product:** memory for coding agents that stops them repeating a corrected mistake, for developers and their teams.
- **Character:** calm, exact, a little warm.
- **World:** an archivist's card catalogue: oak, index cards, typed ink, one bottle-green accent.
- **Moments:** the hero cabinet, which files Monday's correction and hands it back on Tuesday, and the repeat-mistake chart.
- **Signature:** the index card with a `mem_` id, typed in Geist Mono.

**2026-12-26 pick, the lit house.** The owner picked it from three built directions for the 57 functions on the home page: each function is a small machine in one cutaway building, so a visitor sees one function, one picture and one line at a time, and the page looks like no other developer tool.

The chrome stays quiet: warm paper, three ink roles, hairline rules, one accent. Colour and material live only in the moments. Removed with the old site: gradient text, glows, glass panels, the background canvas, scroll reveals, the typing terminal and uppercase tracked labels.

## Client JavaScript

- `src/scripts/home-gl.js` (three.js and GSAP, about 188 KB gzipped): the home hero's glass card deck and the pinned film in 02. The page imports it when the browser is idle after the first paint is on the screen (`load` can fire before that, and opening a WebGL context then blocks until it is), and the film builds its scene only when its section is within 1.5 screens; the film's layout class is set at once so anchor links land where they aim. The CSS deck (`.hero-fallback`) holds the first screen until the WebGL deck draws. Both scenes link their shaders in the background before the first draw (`warm`); a new pass or material must join that list, or its first draw blocks the page. Lighthouse mobile scored 76 with both scenes at load, 93 to 96 deferred (16 Nov 2026), and 99 to 100 this way (23 Dec 2026, local build).
- The home page's inline scripts: the film-layout switch at the top of the page (it sets the pinned film's height before any section paints, so a section link lands once), the Recall demo, the tabs, copy buttons, command marquees, the colour rails and the 5,882-square call grid (painted when it is one screen away).
- `src/scripts/function-house.js` (about 5 KB gzipped, no library): the tour of the lit house on the home page. The page imports it when the browser is idle and the part is within 1.5 screens; the script then fetches the drawing, `/function-house.svg` (about 53 KB gzipped, drawn at build time by `src/lib/function-house/`), and makes each room, machine and card a layer it can move. Layers seen close up are laid out at the camera's zoom, because Safari stretches a layer instead of painting it again. The drawing is a file of its own because inline it took the mobile Lighthouse score from 100 to 97 (26 Dec 2026, local build). All 57 names and lines are in the HTML, and the part has its final height before the script runs. Motion stops off screen, in a hidden tab and on the pause button; reduced motion shows the house at rest, and with no script, or when one of its files fails, it is a still picture beside the full list.
- `RoundsScale.astro` (CSS only): the home #results figure (rounds 3, 4 and 5) and the /benchmarks/ figure (rounds 3 to 6) on one axis, each row on its own with no line between rounds (they are different runs); the home page's `.rv` reveal adds `.in`, which slides the markers in from 100. Under reduced motion it shows at rest.
- The eight #product panels act out their captions in CSS only (opacity, transform, stroke-dashoffset in home.css, started by the panel's `.rv.in`); the rest frame is the static figure, and reduced motion shows only that.
- `Lagoon.astro`'s inline jump script: a visit to a section link such as /#results from another page would paint the hero, then jump about 7,700 px; the page stays hidden until the target section is parsed, then scrolls to it and shows; a missing target shows at the end of parsing, with a 4 s fallback.
- `src/scripts/reveal.js` (about 0.3 KB, on /benchmarks/, /how-it-works/, /local-memory/ and /vs/agentmemory/): adds `.in` to each `.rv` block and to the decay chart as it scrolls into view, as the home page's reveal does, so every section fades in, the rounds markers slide in row by row and the decay lines draw. All motion is CSS (`home.css`, `lagoon-page.css`); under reduced motion, and with no script, everything shows at rest. The decay chart is CSS now, so it no longer needs its own reveal state.
- The /teams/ pilot script (a module script with `src/lib/pilot-prefill.mjs`): fills the form from an agent's prefill link, clears the values from the address, then loads Turnstile. Turnstile reads the whole address, so it loads from this script and never from a static tag.
- `src/scripts/teams-console.js` (a module script, in its own tag beside the pilot script): the /teams/ console's filter, person chips, memory picking, seat map and project count. The only words it writes are the chip captions ("taught it", "recalled") and the label a mouse hover shows on a square (its person, or "another developer", and its project), and the four views switch with CSS alone. `src/scripts/teams-pick.js` holds its pick rules (no DOM), so one test covers them. The pictures are drawn at build time (`src/lib/teams-art.ts`); script only places the teacher line, from their chip to the chosen square, and one line per recaller (example data, two for each picked memory), from that square back to their chip, all on one lane above the wall. It also runs the console's motion, ported from the picked mockup because a still console read as a picture, not a product: the wall lands square by square, a random square lights as if recalled, packets run the route, fan and wire lines, and the proof strip and install squares draw once in view. Each loop runs only while its part is on screen and the tab is visible, and none starts under reduced motion.
- `src/scripts/teams-views.js` (a module script): the /teams/ console's People and Audit log picks, Tom's removal, their filters, the 1 to 4 and "/" keys and seat map clicks, so those views answer like the picked mockup; a file of its own because `teams-console.js` holds the wall.
- `public/hero-cabinet.webp`: the poster on the share cards (`scripts/make-images.mjs`).
- `CardCabinet.astro` (an inline SVG with a small inline script, about 52 KB gzipped with its page): the card-cabinet figure beside the /how-it-works/ intro. It tours the days by itself, pauses while the reader drags it or uses the arrow keys, and holds still under reduced motion. The generator script was removed; edit the component by hand.
- `DecayCurve.tsx`: the one Preact island, on /how-it-works/ (it renders once; CSS draws it).
- `CopyButton.astro` (about 0.6 KB, only on a page that has a copy button): copies the command and says so in the button and to a screen reader.
- `src/layouts/Base.astro`: the scroll-edge fade.
- The home page's inline script also lets a visitor move the "works with" row: CSS cannot turn a drifting transform into a scroll place, so the script does that when a mouse, pen, finger, focus, key or scroll takes the row, and hands the place back to the drift after 3 s of rest. Under reduced motion the row stays a still wrapped list.

## Identity

Developer tool, receipts-led. The site argues with numbers and publishes its own
bad results, each linked to its source file. The home page runs: the hero, 01 a Recall
demo on a sample store, 02 a film that follows one memory, 03 what hippo does, 04 repeat
mistakes per 100 chances with its caveat, 05 zero model calls to store a memory, 06 one
memory with three readers, 07 memory you own, the dashboard, questions, install.

## Hierarchy grammar

Display h2, muted body. No eyebrow above a heading, no tagline, no helper text and no secondary label: if a screen needs one to make sense, fix the layout (owner rule, 2026-11-09). Hierarchy comes from size and ink role, not weight: Newsreader at 400, Geist at 400 and 500. One primary action per view: the filled nav Install button (GitHub stars sit quietly beside it). A page with its own primary action (/teams: the pilot) turns the nav button to an outline. Under the hero sit the agents hippo works with, as one sentence, and three proof cells, each linked to the file that holds its numbers. The losses sit under the public-test table.

## /teams console

`/teams/` is an app shell (`html.console`, `src/styles/teams.css`): the top bar, side panel, views and status bar of the team edition. Home.css loads there and styles `.bar`, `.box`, `.cells i`, `.view`, `.board`, `.log`, `.side` and `.more`, so every rule sits under `html.console` and every class carries `c-`.

- Headings are Geist 500, with no Newsreader. Body is Geist 14px/20px; Geist Mono sets ids and group names. Nothing is smaller than 12px.
- Colour and outline changes use two durations (150 ms, 300 ms) and one curve. The script motion copied from the mockup has its own timings and also moves things: squares land and flash, route lines draw, dots run along them, and the proof strip and install squares draw once. Nothing moves under reduced motion. The pictures are SVG or HTML squares drawn at build time.
- The window width sizes the wall of squares, so the first screen stops at the height the wall fills and a tall half-screen window has no empty band. In the 7-day section `--c-n` sets how many of the 120 squares go in a row, so Days 2 to 6 end about level with Day 1. After a layout change, look at 390, 960, 1265, 1440, 1920 and 2560 px.
- Mint (`--amber`) marks the active or chosen thing: the open view, the selected cell and chip, switches that are on, ticked boxes, lit seats, the Day 7 card, the wire and the identity-provider border. The pilot button is white.
- A click on a seat map square sets the seats field, which stays the accessible control. The prefill sets the seats field with no input event, so the script reads it at load and again after a hash change.
- In the audit log an event sits at its time as a share of its lane. Past 72% its word goes left of the mark so it stays inside the lane.
- Exception to the no-secondary-label rule above: the "Example data" labels and the "Added when you keep the team edition" chips, because a picture of made-up data or of a feature outside the pilot key must say so.

## Copy rules

Numbers over adjectives. No em dashes in UI strings. No "not X, it's Y"
contrast constructions (one earned exception: "Numbers, not adjectives.").
No rhetorical scaffolding, no market-speak hedging. British English with -ise endings: `check-build.mjs`
fails on the American forms listed in `scripts/us-uk.json`. Forgetting
means wrong, superseded or unused, never age (ROADMAP FE4).

## Accessibility floor

AA 4.5:1 for all prose (ink-3 is the floor), 3:1 for non-text glyphs.
Skip link, landmarks (labeled when repeated), one h1 per page, no skipped
heading levels, scope attrs on all comparison tables, aria-current on the
active nav item, the wordmark links home, visible focus (accent outline), full
prefers-reduced-motion handling, 44px touch targets. `scroll-padding-top` on
html keeps focus and anchor targets clear of the sticky header (WCAG 2.4.11), so
sections carry no `scroll-mt`. A scroll container that overflows and holds no
link joins the tab order (Base.astro), so a keyboard can scroll it. Print and
"Save as PDF" use dark ink on white with no nav chips, copy buttons or hero scene
(the `@media print` block in global.css).

## Comparison surfaces

The home page says who should use another tool and links each vs page; the full
matrix stays in the README on GitHub. Scroll containers get a right-edge fade
on mobile. Every comparison page ships at least one number
(the receipts strip pattern).

## Rules taken from Astryx (2026-11-09)

Meta's Astryx design system (github.com/meta/astryx) is the reference for these. The site
uses its rules, not its React components.
- Spacing sits on a 4px grid; the focus ring is 2px at a 3px offset.
- Motion has two durations and one curve; reduced motion stops all of it.
- A command block a reader can run as shown has a copy button. Example blocks do not.
- Every section has a stable id, so a person or an agent can link to it.
- Token names say what the token is for (`accent`, `accent-deep`, `warn`).
- `npm run build` fails on a word glued to a link, a duplicate id, a DESIGN.md colour the
  code does not use, or visible text that differs from `text-snapshot/`.
