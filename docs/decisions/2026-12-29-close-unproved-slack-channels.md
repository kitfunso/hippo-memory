# A Slack channel with no proof that it is public closes at the update

Date: 2026-12-29
Status: accepted
Links: `src/db/migrations/v72.ts`; `src/db/scope-move.ts`; `src/surface/connectors/slack/backfill.ts`; README "Slack ingestion"

## Context

Versions 2.0.0 to 3.20.0 saved each imported Slack channel as public, private channels and direct messages too. Later versions ask Slack for the type, but the old rows stayed readable by every person of the tenant.

## Constraints and evidence

- After an update from 3.20.0, a reader with no right to them could still read 75 of 75 private messages.
- The store has no field that says how a channel's type was found. Two traces do: the key of a live event, and the time that a newer import kept.
- A store cannot ask Slack: the token is there only during an import.

## Decision

The update closes each channel that has no proof, with every row made from its messages. No row is deleted. The next import asks Slack and opens the messages of a public channel, or closes the channel when Slack says private. `hippo doctor` names the closed channels until Slack has answered.

## Alternatives considered

- Ask the person to run a repair command. The messages stay open until they do.
- Hide the rows in each reader. Each new reader would need the same rule.
- Close only ids that start with D or G. New private channels start with C, as public ones do.

## Consequences

- Public messages imported by an old version are hidden until one new import.
- Versions 3.21 to 3.38 asked Slack for the type and kept no proof of it, so a public channel that they imported closes too.
- Limit: a note that a person wrote by hand with a scope `slack:public:<name>` closes too, unless the store shows that the channel is public. An import opens it only when `<name>` is the id of a real channel.
- Limit: a note file of an old private import that comes from Git after the update keeps its public scope. Update the store that wrote the files, and commit them again, before others clone them.
- Joined notes, facts and summaries of a closed channel do not open again. Sleep makes new ones.
- Copies in the home store stay open, as they name no channel.

## Reconsider when

- A stored row records how its channel type was found.
