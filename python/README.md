# hippo-memory-sdk (Python SDK)

One memory for every agent you'll ever use. Hippo writes what you teach a coding agent into a store in your repo, and your other agents read that same store.

This package is a thin HTTP client for the same store your coding agents read. Run `hippo serve` from the npm package alongside, then use this SDK to talk to it from Python. The memories stay in SQLite on your machine, and storing one makes no model call. More at [hippo-memory.com](https://hippo-memory.com).

## Install

```bash
pip install hippo-memory-sdk
```

The Python import name is `hippo_memory` (the distribution name `hippo-memory-sdk` only matters at install time; `pip install hippo-memory-sdk` was chosen because PyPI's similarity check blocked the bare `hippo-memory` name due to an existing `hippomem` project).

Requires Python 3.10+. Runtime deps: `httpx>=0.27`, `pydantic>=2.0`.

## Server setup

You also need the `hippo-memory` npm package running locally:

```bash
npm install -g hippo-memory
hippo init       # creates a .hippo directory
hippo serve      # binds 127.0.0.1:6789 by default
```

`hippo serve` takes no request without an API key, from this machine too. With no `api_key`, the client sends `HIPPO_API_KEY`, else, for a server on `127.0.0.1`, `::1` or `localhost`, the member key `hippo serve` wrote to `server.key`: in the `.hippo` folder nearest the working folder, else in the global store (`HIPPO_HOME`). This is the rule the hippo CLI follows. To act as another key, mint one (see Authentication).

The Python SDK talks to this loopback server. Requires a `hippo-memory@>=1.12.4` server.

## Quickstart

```python
import asyncio
from hippo_memory import Hippo

async def main():
    async with Hippo(base_url="http://127.0.0.1:6789") as client:
        # Persist a memory
        mem = await client.remember(content="bug fix lesson", tags=["error"])
        print(mem.id)

        # Search the store
        results = await client.recall(q="bug fix", limit=5)
        for r in results.results:
            print(r.id, r.score, r.content)

        # Assemble a context bundle (for prompt injection)
        ctx = await client.get_context(budget=1500)
        for item in ctx.entries:
            print(item.entry.content)

        # After your agent uses recalled memories, mark them good/bad
        await client.outcome(good=True)  # uses last-recall path

asyncio.run(main())
```

See `examples/` for 3 runnable scripts: basic remember+recall, context injection, outcome feedback.

## Authentication

The server refuses a request with no key (401), from this machine too. Mint an API key via the CLI:

```bash
hippo auth create --label my-key                # a member key
hippo auth create --label my-admin --role admin # for sleep, forget, archive and key changes
# Each prints its plaintext key ONCE: store it
```

The key stops after 90 days. `--ttl-days <n>` sets another lifetime, and `--no-expiry` makes a key that does not expire.

Then pass it to the client:

```python
async with Hippo(api_key="hk_...") as client:
    # All operations now scoped to the key's tenant
    ...
```

## API surface

Give an argument with `=` by its name, such as `archive(id, reason="wrong")`. You can leave out one with `?`.

| Method | HTTP | Notes |
|---|---|---|
| `health()` | `GET /health` | `ok`; from a server on the same machine also version + pid |
| `remember(content, ...)` | `POST /v1/memories` | returns slim envelope (id + kind + tenant_id) |
| `recall(q, ...)` | `GET /v1/memories` | search; scored results + token usage; a row carries no tags (`get_context` entries do) |
| `drill(id, ...)` | `GET /v1/recall/drill/:id` | drill into a memory's children (DAG) |
| `forget(id)` | `DELETE /v1/memories/:id` | hard-delete; the `server.key` can delete a memory with no writer on record; another member key can delete only what its owner wrote |
| `archive(id, reason=)` | `POST /v1/memories/:id/archive` | delete a raw memory for good; its metadata and your reason stay; same key rule as `forget` |
| `supersede(id, content)` | `POST /v1/memories/:id/supersede` | store `content` as the new version of a memory |
| `promote(id)` | `POST /v1/memories/:id/promote` | local -> global; on a shared server in place (`global_id == source_id`); the SDK sends no project, so a member key gets 400 "a shared store needs the caller's project", a host admin key works |
| `outcome(good, ids?)` | `POST /v1/outcome` | apply outcome; last-recall path if no ids |
| `get_context(...)` | `GET /v1/context` | assemble context bundle for prompt injection |
| `sleep(dry_run=?, no_share=?)` | `POST /v1/sleep` | consolidation (loopback-only, admin key) |
| `assemble(session_id)` | `GET /v1/sessions/:id/assemble` | Phase 2 context-engine assembly |
| `auth_create(label=?, role=?, ttl_days=?, no_expiry=?)` | `POST /v1/auth/keys` | mint a key (plaintext returned ONCE); admin key |
| `auth_list(active=?)` | `GET /v1/auth/keys` | list keys for caller's tenant |
| `auth_revoke(key_id)` | `DELETE /v1/auth/keys/:keyId` | revoke a key |
| `audit(op=?, since=?, limit=?)` | `GET /v1/audit` | read audit events: a member or viewer reads the rows it wrote in its tenant, with no `id` in them; an admin reads the tenant |

A date without a time, in `audit(since=)` or `policies_asof()`, is a UTC day. For your own day, send a full timestamp with its offset, such as `2026-12-25T00:00:00+09:00`.

The client also has methods for predictions, decisions, incidents, processes, policies, skills and project briefs. [`client.py`](https://github.com/kitfunso/hippo-memory/blob/master/python/src/hippo_memory/client.py) lists them all.

Most methods return a Pydantic v2 model. `auth_list()` and `audit()` return a list of them, and `export_skills()` returns text. Failed HTTP responses raise `HippoError` with `status_code` and parsed `body`.

## What's new in v0.2.0

- **Sync client (`HippoSync`).** A line-for-line mirror of `Hippo` using `httpx.Client`. Use when your code already runs synchronously (CLI scripts, notebooks, `threading.Thread` callbacks) and you don't want to manage an event loop. Wire-compatible: same routes, same models, same errors.
- **`ContextEntry.projected()` helper.** Projects the full `MemoryEntry` surface to the CLI's narrower json shape (`id`, `score`, `strength`, `tags`, `confidence`, `content`, `lead_in` when there is one, `global`). Use when piping SDK results into LLM context or CLI-shaped downstream consumers.
- **`auth_create(role=)` parameter.** Matches hippo-memory v1.12.3 server: pass `role="admin"` or `role="member"`. Member keys are 403-blocked from admin-gated routes (e.g. `/v1/sleep`). Both `AuthCreated.role` and `AuthKey.role` populated by v1.12.3+ servers.

## Limitations

- **`/v1/sleep` is loopback-only + admin-gated on the server side.** The route refuses non-loopback connections (v1.11.4) and member-role Bearer tokens (v1.12.0 sub-1). This SDK is intended for use against a co-located `hippo serve` with an admin key.
- **`/v1/sleep` operates host-wide (cross-tenant).** Matches the CLI's `hippo sleep` semantic.
- **`recall` and `get_context` each replace the last-recall list.** `outcome` with no ids marks the memories of the latest call. If you batch recalls, pass `ids` to `outcome`.
- **Server connector webhook routes (`/v1/connectors/{slack,github}/events`)** are not wrapped in the SDK: they face servers, not clients.
- **`lead_in` needs a hippo-memory 3.13.0 server.** `remember(..., lead_in=...)` sends `leadIn`. A server older than 3.13.0 stores the memory without the lead-in and returns no error.

## Versioning

PyPI: `hippo-memory-sdk`. npm: `hippo-memory@>=1.12.4` (the server). The two version lines move independently. The SDK does not check the server's version; `health().version` names the version of a server on the same machine.

## Source

Lives in `python/` of the [kitfunso/hippo-memory](https://github.com/kitfunso/hippo-memory) monorepo. Its changes are in the root [CHANGELOG.md](https://github.com/kitfunso/hippo-memory/blob/master/CHANGELOG.md).

## License

MIT.
