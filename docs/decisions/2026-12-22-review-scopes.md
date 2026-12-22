# Review scopes: a member may work the queue of a restricted scope

Date: 2026-12-22
Status: accepted
Links: `docs/decisions/2026-11-30-key-grants-hook.md`; `src/api/auth/quarantine.ts`; `src/base/scope/recall-scope.ts` (`mayReview`, `reviewerReaches`)

## Context

An add-on can grant a member a read of a restricted scope, but no review of the rows held in it. Only an admin key works the review queue.

## Decision

- `Actor`, `ScopeActor` and `ResolvedBearer` gain an optional `reviewScopes`. MCP gets no copy, since it has no queue tool.
- `KeyGrants` may answer a list, or `{ scopes, reviewScopes? }`. Each list has the same caps, and a bad one is a 503.
- A resolver's `reviewScopes` follows the rules of `scopes`. A stored grant of a key never goes into it.
- `mayReview` admits an admin, or a member with a non-empty `reviewScopes`. `reviewerReaches` needs the read too, and never an open scope or a personal one.
- List, approve, reject and edit take a route level `reviewer`. Merge stays `admin`.
- A held client write names its writer as owner, so another person can be asked to approve it.
- A reason starting `sleep-merge: ` reads as `merge`, one starting `promotion: ` as `promotion`. A reviewer decides only `instruction` and `junk`.
- On a shared store, a list that shows held text of a restricted scope counts as a private read, for an admin too.
- A reviewer passes the project write gate, and cannot approve or edit their own flagged note, or one with no writer.
- The team-admin advice in `roleFromGroups` now says to map such a group to editor.

## The writer of a held note

After an approval the writer can forget, replace, archive, pin or promote the note, and remove it as the loser of a conflict, because the row names them. `hippo recall --why` on the host and the markdown copy show the writer's id; recall over HTTP and MCP does not. A note that is not held names no writer, as before.

## Rejected

- The audit log as the source of the writer: it has no filter for one memory, it names a key and not a person, and `hippo audit prune` removes the rows.
- A column on the review record: a migration.
- A new role value: older stores and add-ons read an unknown role as viewer.
- A grant on the quarantine scope: it feeds held text into default recall, see `2026-11-30-default-recall-grants.md:31`.
- Merge for a reviewer: a merge replaces a live note.

## Consequences

A hook that answers a plain list works as before.
