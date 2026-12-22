# Key grants hook: scopes for an owned member key, asked on each request

Date: 2026-11-30
Status: accepted
Links: `docs/decisions/2026-12-22-review-scopes.md` (a hook may also name review scopes); `docs/decisions/2026-11-21-project-write-gate.md`; `src/surface/server/key-grants.ts`; `src/surface/server/auth.ts` (`keyScopes`); `src/base/scope/recall-scope.ts` (`assertGrantableScope`)

## Context

Every check of a restricted scope reads `Actor.scopes`, and for an API key only `resolveApiKey` sets it, from the grant rows of that one key. A caller an `authResolver` answered already carries scopes. So an add-on that wants to grant a scope by a rule of its own has no seam for an API key. It would have to write one grant row per key and keep those rows true.

## Decision

D2. `ServeOptions.keyGrants(call, signal)` is asked inside `resolveApiKey`.
- The call is `{ tenantId, keyId, owner }`, where `owner` is the key's owner subject. The answer joins the key's stored grants for that request, and nothing is kept.
- It is asked for a member key that has an owner. It is never asked for an admin key (admin reads all), a key with no owner, the local key, or a caller an `authResolver` answered.
- It runs on every request and every stream heartbeat, like the key row. Like `authResolver`, it should be cache-backed.
- Rejected: an `Actor` field that an add-on fills. API keys never reach the resolver, so the add-on has no place to fill it.
- Rejected: group tables in core. What a group is belongs to the add-on, and core only asks.
- Rejected: asking the hook for resolver callers too. One caller would then have two sources of scopes.

D3. A hook failure is a 503, `key grants unavailable`.
- This covers a throw, a rejection, a miss of the deadline (`keyGrantsTimeoutMs`, default 5000 ms), an answer that is not an array, more than 1024 entries, an entry that is not a string, and an entry over `MAX_ID_LEN`. The count and length bounds match the ones `sanitiseResolved` applies to resolver scopes. A non-string entry is refused here, where `sanitiseResolved` drops it: a hook that answers a non-string is broken, and a 503 says so.
- An answer is read inside a guard, since a hostile object can throw when core reads it.
- Rejected: fail open, as `keyQuota` does. A quota guards load. Grants guard access, and a silent miss returns wrong recall results. A 503 also reads as `unavailable`, not `revoked`, on a stream heartbeat.

D7. `assertGrantableScope(scope, op)` is exported from `hippo-memory/server`.
- `changeGrant` uses it, so `POST /v1/auth/keys/:id/grants` and an add-on that grants scopes refuse the same scopes with the same text. A scope over `MAX_ID_LEN` (256 characters), a personal scope and a padded scope are refused on grant only, and a scope that is not restricted on both.
- `hippo auth grant` refuses a scope over 256 characters too, as the route already did. A longer grant already stored still reads and can still be ungranted.
- Rejected: copy the rule into the add-on. The two copies would drift.

D8. One deadline helper, `deadlineMsOr(set, fallback)` in `src/base/util/deadline.ts`.
- The fallback expression for a hook deadline sat in `resolveBearer` and in the project write gate. The new hook would be the third copy, so all three call the helper.

The audit log gains two ops, `team_grant` and `team_ungrant`. `audit_log.op` is plain text, so there is no schema change. Core never writes them. An add-on that records its own grant changes uses them.

## Consequences

- A grant the hook gives is never stored, so `hippo auth list` shows only a key's own stored grants.
- The hook adds one call per member-key request with an owner, before the per-caller charge. A hook that is slow or down slows or stops those requests, which is the cost of failing closed.
- A request already past auth keeps its scopes. A change applies on the next request.

## Reconsider when

- A hook cost shows up in the request path. A short cache in core would need a bound on how long a removed grant can still apply.
