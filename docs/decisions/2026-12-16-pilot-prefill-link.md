# An agent prepares the team pilot sign-up as a prefilled link

Date: 2026-12-16
Status: accepted
Links: `website/public/llms.txt` ("Team pilot"); `website/src/pages/teams.astro` (form `#pilot`)

## Context

Agents that read hippo-memory.com can find the free 90-day team pilot, but a person must accept the pilot terms. Two fresh agents tried the sign-up on 16 Dec. Both stopped on pages that still called the team edition "planned" and sent pilot requests to a GitHub issue, and neither found the steps after sign-up.

## Decision

An agent builds a link to `/teams/#email=<work email>&company=<company>&seats=<1 to 50>` and gives it to its person. The values travel in the fragment, so no server log or analytics beacon sees them. The page fills the three fields from the link with `.value` writes after the same checks the form applies, then clears the values from the address at once and puts `#pilot` back when the page has loaded. The person reads the page, ticks the terms and presses Send my pilot key. `llms.txt` documents the link and the steps after sign-up, and every page names this one route.

## Alternatives considered

- A sign-up endpoint that an agent calls directly: it removes the person's acceptance of the terms, and an endpoint that sends mail on an agent's request needs its own abuse controls.
- An agent that fills the form in a browser: it needs a browser tool, and the Turnstile check stops it.
- No change: agents keep finding the "planned" pages first.

## Consequences

- The person does two things: tick the terms and press Send my pilot key.
- The sign-up route, the Turnstile check and the key email stay as they are.
- A bad email or company in the link leaves its field empty, and a bad seat count leaves the default 20; the form asks the person to check them.

## Reconsider when

- The pilot terms allow an agent to accept them for a person.
- A paid plan needs checkout from an agent.
