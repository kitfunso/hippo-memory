# A key ends with the signed-in person who made it

Date: 2026-12-31
Status: accepted
Links: `docs/decisions/2026-10-03-auth-resolver-seam.md`; `docs/decisions/2026-11-30-key-grants-hook.md`; `src/surface/server/key-maker.ts`; `src/surface/server/auth.ts` (`resolveApiKey`); `src/base/scope/api-key.ts` (`keyMaker`, `keyOwner`)

## Context

An API key never reaches the `authResolver`, so a key outlived the person who made it. In a test on made-up people, all 8 read ways still showed a shared note 60 seconds after the person left the company login. A revoked key, an expired key and a lost group grant showed it in 0 of 8.

## Decision

- `ServeOptions.keyMakerActive({ tenantId, maker }, signal)` tells if the maker is still in the company login. `resolveApiKey` asks it for each key a signed-in person made: `false` is a 401 that says why.
- Core keeps each answer for one minute from the start of the ask, for each person and tenant. So a removal works within 60 seconds and the login gets at most one ask a minute for each person.
- A failure is a 503 and is kept for that minute too. The limit on asks holds while the login is down. The host can retry inside its function.
- `owner_subject` holds `api_key:made-by:<key id>:<subject>` for a key a signed-in admin made. The key id makes each text its own. No sign-in can hold a subject that starts with `api_key:`. No column is added.
- A key with no signed-in maker stays, and `hippo auth list` shows the maker or `-`. This is the safe default and not a measured choice.
- The 401 charges no failed-auth budget: colleagues behind the same address share that budget, and the key itself is real.

## Alternatives considered

- The plain subject in `owner_subject`. That column names the person a key acts as, so a key made for a colleague would read the personal notes of the admin who made it.
- A new column for the maker. It needs a schema step.
- Raise the oldest binary that may open the store. That would lock out each older server for a risk that exists only while two versions share one store.
- Ask the `authResolver`. It knows tokens, not people.
- Ask again at once after a failure. A login that is down would then get one ask for each request.
- A warning at boot when `authResolver` is set without `keyMakerActive`. Hosts that revoke keys themselves would see it for no reason; the README says what to do.

## Consequences

- The minute is kept in each server process, for the 10,000 people it saw last. Two servers ask twice.
- An open MCP stream learns of a removal at its next heartbeat, so it can stay open for up to a minute more. It carries only pings: each read is a request with its own check.
- One failed ask stops the keys of that person for up to a minute.
- Keys that people minted for themselves before this version already carry their maker, so they come under the check as soon as a host sets the option. Keys made over `POST /v1/auth/keys` before it do not.
- An older binary on the same store reads the new form as a plain owner. Each key is its own person there, so nobody shares anything, and a personal note saved through it is hidden on a newer binary. Before a move back to an older version, revoke those keys.
- The server checks a role only when the key is made. A person who loses a role but stays in the login keeps their keys.

## Reconsider when

- Hosts need a removal to work faster than 60 seconds, or need keys to follow a role change.
