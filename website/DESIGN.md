---
name: hippo-memory.com
direction: Lagoon, a blue-black page with a mint, cyan and cobalt colour bar (home page 2026-11-16, every page 2026-12-27)
updated: 2026-12-29
source_of_truth: true
tokens:                             # in src/styles/home.css unless a line names another file
  font:
    display: "Newsreader"                     # h1, h2, the logo and big figures, weight 400
    sans: "Geist"                             # body, h3, buttons, small labels
    mono: "Geist Mono"                        # code, commands, ids
    loading: "self-hosted via astro.config fonts: latin woff2, display swap, metric-matched fallbacks; layouts/Lagoon.astro preloads the four faces a first screen paints"
  color:
    bg: "#0b1014"                   # page
    bg2: "#0f161b"                  # alternate bands
    card: "#131b21"                 # cards, tables and figures
    card2: "#1b252d"                # raised: inline code, hover
    line: "#26323b"                 # rows, cells and section edges; never a control's only edge
    line2: "#36444f"                # control borders
    fg: "#eef6f9"                   # headings and primary text
    soft: "#cbd8de"                 # body text, 13.1:1 on the page
    mute: "#9aaab3"                 # small text, 6.5:1 on card2; the floor for any sentence
    mint: "#5eead4"                 # --amber: links, focus, the hippo row of a chart or table, first colour-bar stop
    cyan: "#22a6c9"                 # second stop
    cobalt: "#2f4bb3"               # third stop
    sheet: "#fdfbf7"                # figures.css: the white sheet of the two home result figures
    ink: "#1f1b16"                  # figures.css: text and bar outlines on that sheet, 16.6:1
    coral: "#ff9f8a"                # lagoon-page.css: the wrong or superseded line on the /how-it-works/ decay chart, 8.8:1 on the card
  layout:
    container: "1200px"             # `.wrap`; every section, the nav and the footer use it
    section_padding_y: "clamp(56px, 7vw, 96px) on content pages (.lp-sec in lagoon-page.css)"
    prose_measure: "44rem (.lp-body), 40em for the lead (.lp-lead)"
  type_scale:
    floor: "12px"                   # no smaller text anywhere
    h1: "clamp(44px, 5.6vw, 76px) at 1.02 through PageIntro (.ptop h1)"
    h2: "clamp(30px, 3.4vw, 44px) on content pages (.lp-sec h2); clamp(34px, 4.4vw, 58px) on the home page"
    body: "17px on content pages, 16.5px on a phone"
  links: "mint, underline at 40% opacity at rest, full on hover (.lp .link)"
  buttons: "`.btn` with `.btn-w` (white fill, the primary) or `.btn-g` (outline); pages add no button classes of their own"
  touch_targets: "44px minimum on nav items, copy buttons and button-styled links; a lone text link gets a bigger tap area from .tap; the link groups above the footer use 36px rows"
  motion:
    entrance: "a .rv block fades up 18px once, when a tenth of it is on screen (scripts/reveal.js); a block longer than ten screens carries no .rv"
    durations: "150ms for hover, 700ms for the reveal"
---

# hippo-memory.com design system

Lagoon is the site's design: `layouts/Lagoon.astro` and `src/styles/home.css`. Every page uses it. The home page and `/teams/` stand on it directly; every other page gets `src/styles/lagoon-page.css`, its scripts and the link groups above the footer from `layouts/Page.astro`.

**2026-12-29, results as paper figures.** The owner picked white sheets with the bar colours of the dark page for the home results, and one figure for all 12 public memory tests in two blocks, the tests that hippo leads first.

**2026-12-27, one look.** The owner asked why `/local-memory/` still had the old cream look, so the last 20 pages moved to Lagoon and the paper design ("card catalogue", 2026-11-12) was deleted with Tailwind, which only those pages used. Only the drawn index cards in the figures keep the paper tones.

**2026-12-26 pick, the lit house.** The owner picked it from three built directions for the 57 functions on the home page: each function is a small machine in one cutaway building, so a visitor sees one function, one picture and one line at a time, and the page looks like no other developer tool.

The chrome of a content page stays quiet: three text tones, hairline rules, one accent. Colour lives in the figures.

## Client JavaScript

- `src/scripts/home-gl.js` (three.js and GSAP, about 188 KB gzipped): the home hero's glass card deck and the pinned film in 03. The page imports it when the browser is idle after the first paint is on the screen (`load` can fire before that, and opening a WebGL context then blocks until it is), and the film builds its scene only when its section is within 1.5 screens; the film's layout class is set at once so anchor links land where they aim. The CSS deck (`.hero-fallback`) holds the first screen until the WebGL deck draws. Both scenes link their shaders in the background before the first draw (`warm`); a new pass or material must join that list, or its first draw blocks the page. Lighthouse mobile scored 76 with both scenes at load, 93 to 96 deferred (16 Nov 2026), and 99 to 100 this way (23 Dec 2026, local build).
- The home page's inline scripts: the film-layout switch at the top of the page (it sets the pinned film's height before any section paints, so a section link lands once), the Recall demo, the tabs, copy buttons, command marquees, the colour rails and the 5,882-square call grid (painted when it is one screen away).
- `src/scripts/function-house.js` (about 5 KB gzipped, no library): the tour of the lit house on the home page. The page imports it when the browser is idle and the part is within 1.5 screens; the script then fetches the drawing, `/function-house.svg` (about 53 KB gzipped, drawn at build time by `src/lib/function-house/`), and makes each room, machine and card a layer it can move. Layers seen close up are laid out at the camera's zoom, because Safari stretches a layer instead of painting it again. The drawing is a file of its own because inline it took the mobile Lighthouse score from 100 to 97 (26 Dec 2026, local build). All 57 names and lines are in the HTML, and the part has its final height before the script runs. Motion stops off screen, in a hidden tab and on the pause button; reduced motion shows the house at rest, and with no script, or when one of its files fails, it is a still picture beside the full list.
- `src/scripts/parts-bar.js` (no library, home page only, part of the page's last module script): marks the part on screen in the top bar and fills its progress line, opens the card under a finger on the phone dock, keeps that picture off Copy and Install, and closes the menu on a tap outside. CSS cannot know which part is on screen. Its Install button opens a copy of #setupbox under the bar, made at run time so the page file does not grow, and the reader keeps their place. With no script the seven links still work and Install is a link to #install.
- `RoundsBars.astro` and `TestBars.astro` (drawn with CSS, `src/styles/figures.css`): the two figures of the home #results on white sheets, with serif captions and one 0 to 100 axis each. Mint is hippo; the greys and the hatch are everything else. Mint and light grey are weak on white, so each bar has a dark outline and no word or number is mint: hippo's are dark and bold. Text on the sheet is 6.8:1 or more, names on the dark bars 5.5:1. Under 1200 px the bars of Figure 2 lie down with their names beside them. A chosen test opens its full chart through radio buttons, so it works with no script. `TestBars` has one inline script line: Close hides the chart that holds the Close button, and CSS cannot move the keyboard focus, so the line puts it back on the test. The line "Choose a test to see every system." is part of the figure the owner approved on 29 December 2026.
- `RoundsScale.astro` (CSS only): the /benchmarks/ figure (rounds 3 to 6) on one axis, each row on its own with no line between rounds (they are different runs).
- `WhoSees.astro` (CSS only; adds about 4.4 KB gzipped to its page): the five rooms of "Who sees a memory" on /shared-memory/, drawn at build time by `src/lib/function-house/who-sees.mjs` in the kit of the lit house. The saved note is the lamp, so a room is lit where the note is seen and dark where it is not; a tick or a cross and the row's words say the same. The page's `.rv` reveal lights the rooms one after another. Reduced motion, print and no script show them lit. The rooms hold no words, and the words are a list with an h3 for each row.
- `DemoClip.astro` (a module script, on /shared-memory/): under "Who sees a memory", a still of the three-client demo for everybody. When 40% of it is in view and the visitor has not asked for reduced motion, the script lays a muted video over it and plays it once, with the browser's controls; if play is refused or the file fails, the video goes and the still stays. A clip box under 1097 px (windows to 1162 px) gets the upright cut, at most 420 px wide, because the wide cut's 28 px text would fall under 16 px. No poster, so nothing loads early.
- The eight #product panels act out their captions in CSS only (opacity, transform, stroke-dashoffset in home.css, started by the panel's `.rv.in`); the rest frame is the static figure, and reduced motion shows only that.
- `Lagoon.astro`'s inline jump script: a visit to a section link such as /#product from another page would paint the hero, then jump past the whole film; the page stays hidden until the target section is parsed, then scrolls to it and shows; a missing target shows at the end of parsing, with a 4 s fallback.
- `src/scripts/reveal.js` (about 0.3 KB, on every content page): adds `.in` to each `.rv` block and to the decay chart as it scrolls into view, as the home page's reveal does, so every section fades in, the rounds markers slide in row by row and the decay lines draw. All motion is CSS (`home.css`, `lagoon-page.css`); under reduced motion, and with no script, everything shows at rest. The decay chart is CSS now, so it no longer needs its own reveal state.
- The /teams/ pilot script (a module script with `src/lib/pilot-prefill.mjs`): fills the form from an agent's prefill link, clears the values from the address, then loads Turnstile. Turnstile reads the whole address, so it loads from this script and never from a static tag.
- `src/scripts/teams-console.js` (a module script, in its own tag beside the pilot script): the /teams/ console's filter, person chips, memory picking, seat map and project count. The only words it writes are the chip captions ("taught it", "recalled") and the label a mouse hover shows on a square (its person, or "another developer", and its project), and the four views switch with CSS alone. `src/scripts/teams-pick.js` holds its pick rules (no DOM), so one test covers them. The pictures are drawn at build time (`src/lib/teams-art.ts`); script only places the teacher line, from their chip to the chosen square, and one line per recaller (example data, two for each picked memory), from that square back to their chip, all on one lane above the wall. It also runs the console's motion, ported from the picked mockup because a still console read as a picture, not a product: the wall lands square by square, a random square lights as if recalled, packets run the route, fan and wire lines, and the proof strip and install squares draw once in view. Each loop runs only while its part is on screen and the tab is visible, and none starts under reduced motion.
- `src/scripts/teams-views.js` (a module script): the /teams/ console's People and Audit log picks, Tom's removal, their filters, the 1 to 4 and "/" keys and seat map clicks, so those views answer like the picked mockup; a file of its own because `teams-console.js` holds the wall.
- `CardCabinet.astro` (an inline SVG with a small inline script, about 52 KB gzipped with its page): the card-cabinet figure beside the /how-it-works/ intro. It tours the days by itself, pauses while the reader drags it or uses the arrow keys, and holds still under reduced motion. The generator script was removed; edit the component by hand.
- `DecayCurve.tsx`: the one Preact island, on /how-it-works/ (it renders once; CSS draws it).
- `CopyButton.astro` (about 0.6 KB, only on a page that has a copy button): copies the command and says so in the button and to a screen reader.
- `src/scripts/scroll-edge.js` (about 0.6 KB, on every page that uses `layouts/Page.astro`): fades the right edge of a `[data-scroll-x]` box while more sits off screen, and gives the box a tab stop while it scrolls and holds no link, so a keyboard can scroll it.
- The home page's inline script also lets a visitor move the "works with" row: CSS cannot turn a drifting transform into a scroll place, so the script does that when a mouse, pen, finger, focus, key or scroll takes the row, and hands the place back to the drift after 3 s of rest. Under reduced motion the row stays a still wrapped list.

## Identity

Developer tool, receipts-led. The site argues with numbers and publishes its own
bad results, each linked to its source file. The home page runs: the hero, 01 a Recall
demo on a sample store, 02 repeat mistakes per 100 chances with its caveat, 03 a film that
follows one memory, 04 what hippo does, 05 zero model calls to store a memory, 06 one
memory with three readers, 07 memory you own, the dashboard, questions, install.

## Hierarchy grammar

Display h2, muted body. No eyebrow above a heading, no tagline, no helper text and no secondary label: if a screen needs one to make sense, fix the layout (owner rule, 2026-11-09). Hierarchy comes from size and text tone, not weight: Newsreader at 400, Geist at 400 and 500. One primary action per view: the filled nav Install button. A page with its own primary action (/teams: the pilot) turns the nav button to an outline. Under the hero sit the agents hippo works with, as one sentence, and three proof cells, each linked to the file that holds its numbers. The losses sit under the public-test table.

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

AA 4.5:1 for all prose (`mute` is the floor), 3:1 for non-text glyphs.
Skip link, landmarks (labeled when repeated), one h1 per page, no skipped
heading levels, scope attrs on all comparison tables, the wordmark links home,
visible focus (mint outline), full
prefers-reduced-motion handling, 44px touch targets. `scroll-padding-top` on
html keeps focus and anchor targets clear of the sticky header (WCAG 2.4.11), so
sections carry no `scroll-mt`. The home page's bar is taller, so its sections use
`scroll-margin-top` (`parts-bar.css`), and on a phone `scroll-padding-bottom` keeps a focused control
clear of the dock. A scroll container that overflows and holds no
link joins the tab order (scroll-edge.js), so a keyboard can scroll it. Print and
"Save as PDF" use dark ink on white with no nav, copy buttons or link groups
(the `@media print` block in lagoon-page.css).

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
- Token names say what the token is for (`--line2` for a control border, `--soft` for body text).
- `npm run build` fails on a word glued to a link, a duplicate id, a DESIGN.md colour the
  code does not use, or visible text that differs from `text-snapshot/`.
