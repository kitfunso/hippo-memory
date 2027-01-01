# Hippo dashboard design system

## Identity

A calm instrument for reading memory health. Light surfaces, one blue accent, one orange for risk, IBM Plex type. The mockup `designs/dashboard-revamp-20261003/B-ledger-2d.html` is the visual spec; `ui/src/tokens.css` and `ui/src/views/Health/health.css` are its port.

## Words

Health view (never "Ledger"), Global, Unassigned, at-risk memory, origin project, Board, card, Lessons view, lesson.

### Memory drawer words

- "Came from", the row after "Created". An answer with no source has no such row.
- A chat: "A chat ({kind}), saved on {day}." then "Its file is on the computer that runs this hub." or "Hippo did not find its file in the folders of Claude Code, Codex or Copilot CLI.", or neither when that is not known; the chat id below in small mono type. {day} is the day the memory was saved, never said to be the day of the chat. A store that serves many people says only "A chat ({kind})".
- Kinds: "a typed message", "session summary", "session digest", "a captured note", "a saved tool error", "a note saved on purpose", "a copy from another store", "a copy from a project's own store", "merge of related memories", "learned from git history", "a command that failed under hippo watch", "promoted automatically", "a decision", "an incident", "a process", "a policy", "a skill", "a project summary", "a note about a customer", "a prediction", "an imported note", "a memory file", "an agent's memory file", "a note", or the stored word.
- Made from memories: "{n} other memories (merge of related memories)", "1 other memory (merge of related memories)", "Other memories (merge of related memories)" with no count when one cannot be opened, or "Another memory (a fact taken from it)". One button "View {id}" for each memory that can be opened.
- Imports: "{agent}'s memory file {file}", "{agent}'s memory file", "An agent's memory file", "Imported from {name}".
- Other sources: an address as text, never a link and never a "session:" one; "A summary that hippo wrote from other memories"; "Saved on purpose, by a person or an agent"; "A message that a person typed"; "Shared from the project {project}"; "Shared from another store"; "Copied from a project's own store" (never the folder); "Learned from git history"; "A command that failed under hippo watch"; "Promoted automatically"; "Session digest"; "Session summary"; "A saved decision", "A saved incident", "A saved process", "A saved policy", "A saved skill", "A saved project summary", "A saved note about a customer", "A saved prediction"; a word with no words of its own as it is stored.
- Not noted: "A saved tool error. Hippo did not note which chat.", "A note captured from a chat. Hippo did not note which chat.", "A merge of related memories. Hippo did not note which memories.", "Hippo did not note where this came from".

### Lessons words

- Tab `lessons` (aria "Lessons"), h1 "Lessons", select label "Window" with "Last 7 days" and "Last 30 days", button Refresh ("Refreshing…" while it loads).
- Chips: "Rules you stated", "Failed commands", "Saved on purpose", "From teammates", "Found automatically". Row tags: "Rule you stated", "Failed command", "Saved on purpose", "From a teammate", "Found automatically".
- Summary, counts only and never a rate: "{n} failed commands learned in this window. {linked} have a failure record. {back} came back in a later session." With none back: "None came back in a later session." With no failed commands: no summary line.
- Meta: "{date} · {project} · recalled {n} times", "recalled 1 time" or "not recalled yet". A failed command adds "came back {t} times in {s} later sessions" (orange, only when it came back), "came back 0 times" or "no failure record". An automatic row adds its source in words. The view never says "stopped".
- Help above the list: "Pin a lesson to approve it." plus the drawer's pin help, then "Forget deletes a lesson after 6 seconds. Its text cannot be brought back. A failed command that fails again teaches its lesson again."
- States: "Loading lessons…" (status), "Could not load lessons: {message}" with Retry (alert, old rows stay), "Refresh failed: {message}" (alert), "No lessons in the last {days} days." with "Show the last 30 days" at 7 days, "No lessons of these kinds in the last {days} days.", "No memories yet. Lessons show up here as your agents work.", "Showing the first 500 of {total}. Pick fewer kinds or a shorter window to see the rest."

### Review words

- Tab `review` (aria "Review queue"), h1 "Review queue".
- A row: the kind (`junk` in orange), the reason in plain words ("reads as an instruction ({name})", "written by an outside author ({name})"), "source changed", the lead-in, the whole text, then scope ("no scope" when none), date and id. A promotion says "from project {X}, scope {Y}, to {Z}, asked by {A}" ("company" for no scope) in place of the reason.
- Buttons: Approve (primary), Reject, Edit, Merge. Edit opens a box labelled "Text" with Send. Merge opens it as "Text that replaces both memories" and adds "Id of the live memory".
- Status: "Approved {id}.", "Rejected {id}.", "Approved {id} with your text.", "Merged {id} into {into}." and, when the merge drops one, "Dropped lead-in of {into}: {text}". An edit or merge adds "Warning: {text}" for each warning. The status sits under the h1, outside the scrolling list, and scrolls past a quarter of the screen.
- States: "Loading the queue…", "Could not load the queue: {message}" with Retry, "Nothing waits for review.", "This text belongs to one person." (no buttons), "Load more".

### Board words

- Toolbar: h1 "Board", "{n} cards" ("1 card"), button Refresh ("Refreshing…" while it loads). A failed refresh with cards on screen: "Refresh failed: {message}" (alert).
- Statuses: Backlog, Ready, Running, Blocked, Review, Done, Shelved. Each has a glyph whose shape tells it apart: dashed ring, ring, half fill, three-quarter fill, alert disc (orange), check disc, slashed ring. Blue marks live work (Running, Review); orange marks Blocked and an expired lease.
- Tile: title, runtime chip, "Lease until {time}" or "Lease expired" (orange) on a running card, message count, last activity (newest of update, heartbeat and message).
- States: "Loading cards…" (status, static skeleton), "Could not load cards" with the message, "Check that hippo dashboard is still running, then try again." and "Try again"; "No cards yet", "Cards are units of agent work. Create one from a terminal; add --global on a dashboard started with --global:" with `hippo card create --title "Fix a bug"`.
- Card panel: the card id with "Copy card id" ("Card id copied", or "Could not copy"), "Close card" (hint "Close (Esc)" on desktop), the title as h2 (two lines at most, the full title as its tooltip), one status pill, runtime chip, lease, "Updated {when}". Details only when set: Repo, Budget, Heartbeat, Waits on, Unblocks; Contract; Runs ("Run {n}", "started {when}", "ended {when}", outcome, or "open"); Latest handoff ("Session {id}, {when}"). Then "Messages {n}"; with none: "No messages yet", "Write to the agent on this card below." Load failure: "Could not load this card" with "Try again"; reload failure: "Could not refresh this card: {message}".
- Needs you lane: h2 "Needs you" with the number of asks that still wait on Keith (orange pill) and, with two or more asks, "Oldest first". An ask shows a window chip (the window name stands for the agent and its project) with a blue dot when its waiter checked in under 90 s ago or an orange dot when not ("{window} is offline. A tap saves your answer for its next start." in orange), "waiting under 1 min", "waiting {n} min", "waiting {n} h" or "waiting {n} d" (the full time is its title), the question, an optional one-line context and one or two option buttons; the agent's pick is the filled one with the tag "Agent's pick". A tap marks its option "Sending…", then "Sent" with the status "Answer saved. {window} reads it in a few seconds." ("{window} is offline and reads it on its next start." when offline), and locks the other option. A failed send tags the option "Not sent" and shows "Could not send. Check the connection, then tap Retry." with "Retry". An ask that another phone answered first shows its stored answer; one that is gone shows "Already answered or closed. It leaves the lane on the next refresh." A choice ask has a third, quiet button on its own row, "Tell it something else", which opens or closes a message box under the buttons; a free-text ask shows that box at once. Its placeholder is "Write what {window} must do", with "Send", a 1000 character limit and, on desktop, the composer hint. A typed answer adds "Answered: {text}" above the saved status. A GPU ask shows its yes-line, "Type this line in the {window} window." and "Copy", and takes no tap and no box. A failed lane read: "Could not load asks: {message}" with "Try again", old asks stay. On desktop three asks show and "+{n} more" opens the rest ("Show fewer" closes them).
- Composer: placeholder "Write to the agent on this card", "Send" ("Sending…"), "Could not send: {message}" with "Retry", sr-only "Message sent", desktop hint "Enter sends. Shift+Enter adds a line." A text over 1000 characters stays whole, locks Send and says "{n} characters too long. The limit is 1000."
- Times: "just now", "{n} min ago", "Today 23:10", "20 Dec 23:10", "20 Dec 2025 23:10" in another year; lease and run clocks drop "Today". Every time and every day (Lessons, Review, the memory drawer) is in the reader's time zone. The full time ("Sun 20 Dec 2026, 23:10:13") is the hover title, the screen-reader text, and shows for 3 s after a long press on touch.

## Tokens

All tokens live in `ui/src/tokens.css` at `:root`. A test (T10) fails when any custom property used under `ui/src` has no definition.

| Token | Value | Use |
| --- | --- | --- |
| `--bg` | `#f3f5f8` | page background |
| `--surface` | `#fff` | cards, header, panels |
| `--line` | `#e1e5eb` | hairlines, card borders |
| `--line-2` | `#cbd2db` | stronger borders, frames |
| `--text` | `#111827` | primary text |
| `--text-2` | `#3f4856` | secondary text |
| `--text-3` | `#5b6574` | labels, hints (4.5:1 on `--bg`) |
| `--accent` | `#2f6fed` | focus, selection, primary action |
| `--accent-ink` | `#1f55c9` | accent text on light fills |
| `--accent-weak` | `#eaf1fe` | selected row, chip fill |
| `--risk` | `#b5451b` | at-risk text and errors |
| `--risk-weak` | `#fff1e8` | at-risk fill |
| `--sans` | IBM Plex Sans | body and UI |
| `--mono` | IBM Plex Mono | ids, numbers, code |

### Old to new

The dark "brain observatory" tokens are gone. Nothing aliases them.

| Old | New |
| --- | --- |
| `--glass-bg`, `--glass-bg-strong`, `--map-bg` | `--surface` |
| `--glass-border`, `--border` | `--line` (frames: `--line-2`) |
| `--dim`, `--text-faint`, `--ink-faint` (as text) | `--text-3` |
| `--ink-faint` (as fill) | `--bg` |
| `--text` | `--text` (value changed) |
| `--accent` | `--accent` (violet to blue) |
| `--accent-focus` | `--accent-weak` |
| `--red` | `--risk` |
| `--font-serif`, `--font-body` | `--sans` |
| `--font-mono` | `--mono` |

## Type

Fonts are bundled from `@fontsource/ibm-plex-sans` and `@fontsource/ibm-plex-mono` (latin 400, 500, 600) and imported in `main.tsx`; the page makes no request to a font host. Numbers use tabular figures. The smallest text is 12px.

## Colour in the treemap

Cells are the strength bands of a project: pinned, strong, fading, at risk. The wire carries counts per band, not each memory's strength, so a band has a fixed tint. Colours and names are in `views/Health/canvas/riskColor.ts`. At-risk share uses a sequential ramp, never red against green, and the legend names every step.

## Layout

- Header 64px: crumbs, search, range, view switch, Updated label, Refresh. Phone width (`max-width: 760px`) wraps it into two rows; from 761px to 1023px the search and the range take a second row.
- Health overview: KPI strip, then a map card (Map or Table) with a rail beside it. Below 1240px the rail narrows to 232px; at phone width it drops under the map.
- Board: a 61px toolbar, then one column per status, each 168 to 360px wide; an empty column folds to a 44px dashed rail. At phone width it is one list grouped by status in the order Blocked, Review, Running, Ready, Backlog, Done, Shelved, with pinned group headers and no empty groups.
- Needs you lane: nothing when no ask is open. On desktop it is one row above the columns (a grid of 280px asks that wraps once "+{n} more" opens the rest, 60% of the board's height at most, then it scrolls); on a phone it is the first block of the list and lists every ask. It uses PHONE_QUERY through the board's own `phone` flag and writes no media query; its columns follow its width.
- Card panel: a 440px side panel over the board and the lane, from the toolbar to the bottom, on desktop; on phones a modal bottom sheet 92% of the screen tall over a scrim; with the keyboard up it fills the room above the keyboard, the title drops to one line and the composer to three, and the whole sheet scrolls with the composer stuck to its bottom, so Send stays above the keyboard however tall the header, an error row or the draft is. Header (id, Close, title of two lines at most, meta) stays put, so a long title never pushes the composer off the sheet; details and the thread scroll; the composer stays at the bottom (with the keyboard up the header scrolls with the sheet). The thread runs oldest first and opens at the newest message; consecutive messages from one author within 5 minutes join under one avatar. While the reader is at the bottom, the thread stays there when the keyboard, an error row or the composer changes its height.
- Composer: one box with Send inside, growing from one line to five, then scrolling.
- Lessons: the h1, then a toolbar (Window select and Refresh), kind chips that wrap at every width, the summary, two help lines and a list of rows. Each row has an origin tag, the text head as a link to the Health drawer (3 lines at most), a meta line, and Pin and Forget. The view scrolls inside `main`. Show more raises the read limit by 50 up to 500. On phones the buttons sit under the text and share the row.
- Review: the h1, then a status line and one list of rows. Text is never clamped. On phones the four buttons share the row. The view scrolls inside `main`.
- `main` holds one view at a time. Its first child is the `h1` (screen-reader only on the overview).

## Interaction

- Hash routes: `#/`, `#/p/<key>`, `#/p/<key>/m/<id>`, `#/board`, `#/lessons`, `#/review`. Lessons keeps its window and kinds in the hash: `#/lessons?days=30&o=rule,mistake`; the defaults (7 days, every kind but "Found automatically") leave the query out.
- One Refresh per view, none on the Board header. It rebuilds the snapshot once; other panels follow the new `snapshotId`. Lessons has its own Refresh in its toolbar, not in the header.
- The lane reads `GET /api/asks` with every Refresh and 15 s after each read ends while the tab is visible; a reply older than the newest request is dropped. One tap posts the option and needs no confirm; Send posts the typed words. Once an answer is sending or saved, the options and "Tell it something else" lock and the box closes. A failed send keeps the typed words, and closing the box or a lane reload keeps them too. The first answer wins; the lane then reads again. An ask leaves the lane when its waiter has read the answer or it is closed. When the ask that holds focus leaves, focus moves to the first button left in the lane, else to the h1.
- Board tiles show only what the card list says. The list and the open card reload on Refresh and every 60 to 90 s while the tab is visible, so a renewed lease never reads "Lease expired"; the list also reloads when a card opens and when any send succeeds, even after the panel closed; a reply older than the newest request is dropped.
- The tab refetches the overview, or the Lessons page, when it becomes visible and the data is over 30 s old.
- Review reads the queue on open and after each decision, with no poll. A button locks with `aria-disabled` while its request runs. When a row leaves, focus moves to the next row, else to the h1. A failed decision keeps the row and the typed text; a 409 also reads the list again. On "source changed" only Reject works.
- Lessons keeps its rows on screen while a new window, kind set or limit loads, marks them busy and shows "Loading lessons…". After Pin or Forget a row keeps its new state until the reloaded page reaches the action's snapshot. Focus: after a reload that removes the focused row it moves to the next row's link, else the previous one, else the h1; after Show more it moves to the first new row's link; after Back from the drawer it moves to the opened row's link, else the h1.
- Search waits 200 ms, aborts the previous request and shows "Searching" until the answer for the typed query arrives.
- Treemap touch: `touch-action: pan-y`, pinch to zoom, taps ignored for 350 ms after a pinch, first tap shows a closable tip, second tap opens.
- Reduced motion turns every tween and transition off.

## Accessibility

- The treemap has a keyboard twin: the Table toggle shows the same numbers in a grid with `aria-rowcount` and `aria-rowindex`.
- Every state has text: loading (`role="status"`), error (`role="alert"` with Retry), empty store.
- Focus ring is a 2px `--accent` outline.
- Touch targets are 44px on phones.
- Needs you: each ask is an article named by its question, its options a group with that name; the options are buttons that stay focusable after a tap (`aria-disabled`, never `disabled`), and the status line under them is a live region. The message box is a form named "Reply to {window}". Opening it from "Tell it something else" (`aria-expanded`) puts the focus in it; sending from it moves the focus to that button, or to the ask itself for a free-text ask. A failed send is an alert; Retry moves focus to the kept option first, else to the button or the ask.
- Lessons: the kind chips sit in a group named "Lesson kinds", each `aria-pressed`; the last pressed chip is `aria-disabled` with the hint "At least one kind stays on". While Forget waits, Pin and Forget are `aria-disabled`, Forget reads "Forgetting" and keeps focus. Loading rows are `aria-busy`.
