"""Real-server integration tests for HippoSync (v0.2.0).

Mirrors the test surface of test_client.py but in sync mode. Shares the
`hippo_server` fixture (function-scoped, fresh HIPPO_HOME + subprocess per
test). If the subprocess fails to come up, tests are SKIPPED not FAILED.
"""

from __future__ import annotations

from hippo_memory import HippoSync, HippoError, AuthCreated, AuthKey


def test_sync_health_reports_version(hippo_server: str):
    with HippoSync(base_url=hippo_server) as client:
        info = client.health()
        assert info.ok is True
        assert tuple(int(p) for p in info.version.split(".")[:3]) >= (1, 11, 4)
        assert info.pid > 0


def test_sync_remember_recall_roundtrip(hippo_server: str, hippo_member_key: str):
    with HippoSync(base_url=hippo_server, api_key=hippo_member_key) as client:
        mem = client.remember(content="sync integration alpha token sentinel")
        assert mem.id.startswith("mem_")

        results = client.recall(q="sentinel")
        # RecallResult.results is the field name (matches server wire shape)
        assert len(results.results) >= 1
        contents = [r.content for r in results.results]
        assert any("sentinel" in (c or "") for c in contents)


def test_sync_get_context_returns_entries(hippo_server: str, hippo_member_key: str):
    with HippoSync(base_url=hippo_server, api_key=hippo_member_key) as client:
        client.remember(content="sync context entry one")
        client.remember(content="sync context entry two")
        ctx = client.get_context(budget=2000)
        assert ctx.tokens > 0
        assert len(ctx.entries) >= 1


def test_sync_outcome_last_recall(hippo_server: str, hippo_member_key: str):
    with HippoSync(base_url=hippo_server, api_key=hippo_member_key) as client:
        client.remember(content="sync outcome candidate")
        # Prime last_retrieval_ids via get_context (recall doesn't populate it).
        client.get_context(q="outcome candidate", budget=1000)
        result = client.outcome(good=True)
        # ids-omitted path returns {applied, ids}; applied is 0 if nothing
        # matched the get_context query, non-zero otherwise.
        assert result.applied >= 0


def test_sync_auth_create_defaults_to_an_expiring_member_key(hippo_server: str, hippo_admin_key: str):
    with HippoSync(base_url=hippo_server, api_key=hippo_admin_key) as client:
        default = client.auth_create(label="sync-default-key")
        assert default.role == "member"
        assert default.expires_at is not None
        week = client.auth_create(label="sync-week-key", ttl_days=7)
        assert week.expires_at is not None and week.expires_at < default.expires_at
        forever = client.auth_create(label="sync-forever-key", role="admin", no_expiry=True)
        assert (forever.role, forever.expires_at) == ("admin", None)


def test_sync_auth_list_follows_next_cursor_across_pages(hippo_server: str, hippo_admin_key: str):
    with HippoSync(base_url=hippo_server, api_key=hippo_admin_key) as client:
        for i in range(3):
            client.auth_create(label=f"paging-key-{i}", role="member")
        whole = client.auth_list()
        paged = client.auth_list(page_size=2)
        assert len(whole) >= 3
        assert [k.key_id for k in paged] == [k.key_id for k in whole]


def test_sync_error_on_unknown_route_raises_HippoError(hippo_server: str):
    with HippoSync(base_url=hippo_server) as client:
        try:
            client._request("GET", "/v1/this-route-does-not-exist")
        except HippoError as e:
            assert e.status_code in (404, 405)
            return
        assert False, "expected HippoError"
