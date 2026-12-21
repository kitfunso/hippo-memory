### Added

- **`hippo ask create` and `hippo ask list` put a question to Keith on the board.** An agent files a question of one kind: `choice` (1 or 2 labels and the agent's pick), `text` (a reply in words) or `gpu` (a yes-line that Keith types in the window). The question holds 200 characters at most, the context 160 on one line, each label 40 and the window name 40, and control and bidi override characters are removed. `--global` files it on the global board. An ask never creates, claims or blocks a card; `--card <id>` only links an existing one. No `hippo` command and no MCP tool answers an ask.
- **`POST /api/asks/:id/answer` is the one way an ask is answered.** The body is `{"option": "<label>"}` or `{"text": "<words>"}`, never both. The first answer wins and answers 200 with the ask; a second one, from another phone or a retry, gets 409 with the stored ask. A `gpu` ask answers 403, a label the ask never offered or a body of the wrong shape 400, and an unknown ask or one of another tenant 404. The answer and its `card_ask_answer` audit row are one write, and the row names the actor and the form, never the text. The answer is signed with the tailnet login, or `dashboard` for a ticket.
- **Schema v68 adds the `agent_asks` table.** It is additive and `min_compatible_binary` does not move. The store keeps asks apart from the card tables, so card statuses, runs and `GET /api/cards` read as before.
- **Store-kit: a new optional group, `asks`.** `Asks` has `create`, `listOpen` and `answer`; a store without it refuses `hippo ask` and does not start a dashboard. No existing type changes. `listOpen` returns the asks that are open, or answered and not yet read by a waiter, oldest first.

### Known limits

- Nothing shows or reads an ask yet: the Board lane, the waiting command and the Stop check come in later changes. An ask stays open until it is answered.
