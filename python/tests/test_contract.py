"""The SDK against the real server: each reply must fill the fields that the SDK documents."""

from __future__ import annotations

import inspect
from collections import defaultdict
from typing import Any

import pytest

from hippo_memory import Hippo, HippoSync

pytestmark = [pytest.mark.asyncio, pytest.mark.parametrize("sdk", [Hippo, HippoSync])]


async def settle(reply: Any) -> Any:
    """The reply of either client."""
    return await reply if inspect.isawaitable(reply) else reply


@pytest.fixture
def no_rate_limit(monkeypatch: pytest.MonkeyPatch) -> None:
    """Named before hippo_server, which gives its environment to the server."""
    monkeypatch.setenv("HIPPO_V1_RPS", "0")
    monkeypatch.setenv("HIPPO_CALLER_RPS", "0")


async def test_supersede_stores_the_new_text_and_names_both_ids(
    sdk: Any, hippo_server: str, hippo_admin_key: str
):
    client = sdk(base_url=hippo_server, api_key=hippo_admin_key)
    old = await settle(client.remember("deploys go out on Friday"))
    result = await settle(client.supersede(old.id, "deploys go out on Tuesday"))
    assert (result.ok, result.old_id) == (True, old.id)
    found = await settle(client.recall("deploys go out"))
    assert [(r.id, r.content) for r in found.results] == [(result.new_id, "deploys go out on Tuesday")]
    await settle(client.close())


async def test_archive_and_auth_revoke_return_what_they_did(sdk: Any, hippo_server: str, hippo_admin_key: str):
    client = sdk(base_url=hippo_server, api_key=hippo_admin_key)
    raw = await settle(client.remember("a raw line of the transcript", kind="raw"))
    archived = await settle(client.archive(raw.id, reason="sent by mistake"))
    assert (archived.ok, archived.id, archived.reason) == (True, raw.id, "sent by mistake")
    assert archived.archived_at is not None

    key = await settle(client.auth_create(label="leaked"))
    revoked = await settle(client.auth_revoke(key.key_id))
    assert (revoked.ok, revoked.key_id) == (True, key.key_id)
    assert revoked.revoked_at is not None
    await settle(client.close())


async def test_audit_events_carry_their_time(sdk: Any, hippo_server: str, hippo_admin_key: str):
    client = sdk(base_url=hippo_server, api_key=hippo_admin_key)
    await settle(client.remember("a note that the audit log records"))
    events = await settle(client.audit(op="remember"))
    assert [e.created_at is not None and e.created_at.startswith("20") for e in events] == [True]
    await settle(client.close())


async def test_a_list_returns_every_page_unless_the_caller_names_a_limit(
    sdk: Any, no_rate_limit: None, hippo_server: str, hippo_admin_key: str
):
    client = sdk(base_url=hippo_server, api_key=hippo_admin_key)
    for i in range(101):
        await settle(client.decide(f"decision number {i}"))
    assert len({d.id for d in await settle(client.list_decisions())}) == 101
    assert len(await settle(client.list_decisions(limit=5))) == 5
    await settle(client.close())


async def test_every_list_method_follows_the_cursor(sdk: Any):
    client = sdk(base_url="http://127.0.0.1:1", api_key="unused")
    asked: dict[str, int] = defaultdict(int)

    def two_pages(method: str, path: str, params: dict[str, Any]) -> dict[str, Any]:
        asked[path] += 1
        page: dict[str, Any] = defaultdict(list)
        if "cursor" not in params:
            page["next_cursor"] = "second"
        return page

    async def two_pages_async(method: str, path: str, params: dict[str, Any]) -> dict[str, Any]:
        return two_pages(method, path, params)

    client._request = two_pages if sdk is HippoSync else two_pages_async
    for name in [name for name in dir(client) if name.startswith("list_")]:
        assert await settle(getattr(client, name)()) == []
    assert list(asked.values()) == [2] * 8
    await settle(client.close())


async def test_health_reads_the_short_reply_a_server_sends_to_another_machine(sdk: Any, hippo_server: str):
    client = sdk(base_url=hippo_server)
    # The server takes a caller behind a proxy for one on another machine.
    client._client.headers["X-Forwarded-For"] = "10.0.0.5"
    info = await settle(client.health())
    assert (info.ok, info.version, info.pid) == (True, None, None)
    await settle(client.close())
