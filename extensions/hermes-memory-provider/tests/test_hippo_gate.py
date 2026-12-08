from __future__ import annotations

import json
import logging
import threading
from types import SimpleNamespace

import pytest
from agent.memory_manager import MemoryManager

import hippo
from hippo_cases import hook_reply, recall_reply, session, transcript_lines, write_config

ALL = dict.fromkeys(hippo.OPS, True)
NONE = dict.fromkeys(hippo.OPS, False)
TOOLS = set(hippo.TOOL_OPS)


def only(*ops: str) -> dict[str, bool]:
    return {op: op in ops for op in hippo.OPS}


def names(schemas: list[dict]) -> set[str]:
    return {schema["name"] for schema in schemas}


def manager_on(env, platform: str) -> MemoryManager:
    manager = MemoryManager()
    manager.add_provider(hippo.HippoProvider())
    manager.initialize_all("s1", platform=platform, hermes_home=str(env.hermes_home))
    return manager


def test_the_real_manager_shows_no_hippo_tool_in_a_gateway_chat(fake, env, started):
    manager = manager_on(env, "telegram")
    assert not names(manager.get_all_tool_schemas()) & TOOLS
    refused = json.loads(manager.handle_tool_call("hippo_recall", {"query": "staging"}))
    assert refused == {"error": "hippo is off for telegram/primary"}
    assert manager.prefetch_all("how do I deploy") == ""
    manager.on_session_end(session("a gateway turn"))
    manager.shutdown_all()
    assert started == []


GATE_CASES = [
    ("cli", None, [], {}, ALL),
    ("tui", None, [], {"HERMES_SESSION_SOURCE": "tui"}, ALL),
    ("desktop", None, [], {"HERMES_SESSION_SOURCE": "desktop"}, NONE),
    ("cli", None, [], {"HERMES_SINGLE_QUERY_SESSION": "1"}, ALL),
    ("cli", "subagent", [], {}, only("recall")),
    ("cli", "flush", [], {}, NONE),
    ("cli", "curator", [], {}, only("recall")),
    ("cron", "cron", [], {}, NONE),
    ("cron", "cron", ["cron"], {}, only("prefetch", "recall")),
    ("subagent", "subagent", [], {}, NONE),
    ("subagent", "subagent", ["subagent"], {}, only("recall")),
    ("telegram", None, [], {}, NONE),
    ("telegram", None, ["Telegram"], {}, ALL),
    ("cli", None, [], {"HERMES_SESSION_SOURCE": "kanban"}, NONE),
    ("cli", None, [], {"HERMES_SESSION_SOURCE": "tool"}, NONE),
    ("cli", None, ["kanban"], {"HERMES_SESSION_SOURCE": "kanban"}, ALL),
]


@pytest.mark.parametrize(("policy_source", "platform", "opt_in", "expected"), [
    ("tool", "cli", [], NONE),
    ("tool", "cli", ["tool"], ALL),
    ("acp", "cli", [], NONE),
    ("gui", "desktop", [], NONE),
    ("gui", "desktop", ["desktop"], ALL),
    ("oneshot", "cli", [], NONE),
])
def test_gateway_session_policy_gates_global_memory(policy_source, platform, opt_in, expected, env, start, started):
    from gateway import session_policy

    write_config(env.hermes_home, f"memory:\n  hippo:\n    platforms: {json.dumps(opt_in)}\n")
    policy = session_policy.LocalSessionPolicy(
        source=policy_source,
        platform=platform,
        cwd=str(env.home),
        model=None,
        toolsets=(),
        config_json="{}",
        request_json=json.dumps({"source": policy_source}),
        terminal_json="{}",
    )
    token = session_policy._ACTIVE_POLICY.set(policy)
    try:
        provider = start(platform=platform)
        assert {op: provider.allowed(op) for op in hippo.OPS} == expected
        shown = {hippo.TOOL_OPS[name] for name in names(provider.get_tool_schemas())}
        assert shown == {op for op in ("recall", "remember", "outcome") if expected[op]}
        if expected == NONE:
            assert provider.prefetch("deploy") == ""
            provider.on_session_end(session("gateway tool turn"))
            provider.shutdown()
            assert started == []
    finally:
        session_policy._ACTIVE_POLICY.reset(token)


def test_isolated_plugin_host_fails_closed_without_session_policy(env, start, started, monkeypatch, caplog):
    from hermes_cli import plugin_events

    monkeypatch.setattr(plugin_events, "_session_event_forwarder", lambda *a: True)
    with caplog.at_level(logging.WARNING):
        provider = start(platform="cli")
    assert {op: provider.allowed(op) for op in hippo.OPS} == NONE
    assert not names(provider.get_tool_schemas()) & TOOLS
    assert provider.prefetch("deploy") == ""
    provider.on_session_end(session("hosted tool turn"))
    provider.shutdown()
    assert started == []
    assert any("plugins.isolation: host" in r.getMessage() for r in caplog.records)


def test_isolated_plugin_host_obeys_active_policy_when_bound(env, start, monkeypatch):
    from gateway import session_policy
    from hermes_cli import plugin_events

    monkeypatch.setattr(plugin_events, "_session_event_forwarder", lambda *a: True)
    policy = session_policy.LocalSessionPolicy(
        source="cli",
        platform="cli",
        cwd=str(env.home),
        model=None,
        toolsets=(),
        config_json="{}",
        request_json=json.dumps({"source": "cli"}),
        terminal_json="{}",
        client_env_json="{}",
    )
    token = session_policy._ACTIVE_POLICY.set(policy)
    try:
        provider = start(platform="cli")
        assert {op: provider.allowed(op) for op in hippo.OPS} == ALL
    finally:
        session_policy._ACTIVE_POLICY.reset(token)


def test_remote_and_unproven_desktop_require_opt_in_while_local_owner_is_allowed(env, start, monkeypatch):
    from gateway import session_policy
    from hermes_cli.process_identity import serving_local_desktop

    monkeypatch.setenv("HERMES_SESSION_SOURCE", "desktop")
    unproven = start(platform="desktop")
    assert {op: unproven.allowed(op) for op in hippo.OPS} == NONE

    with serving_local_desktop(True):
        local_ctx = start(platform="desktop")
        assert {op: local_ctx.allowed(op) for op in hippo.OPS} == ALL

    monkeypatch.delenv("HERMES_SESSION_SOURCE")

    def make_policy(config_json: str = "{}") -> session_policy.LocalSessionPolicy:
        return session_policy.LocalSessionPolicy(
            source="gui",
            platform="desktop",
            cwd=str(env.home),
            model=None,
            toolsets=(),
            config_json=config_json,
            request_json="{}",
            terminal_json="{}",
        )

    token = session_policy._ACTIVE_POLICY.set(make_policy())
    try:
        remote = start(platform="desktop")
        assert {op: remote.allowed(op) for op in hippo.OPS} == NONE
        write_config(env.hermes_home, "memory:\n  hippo:\n    platforms: [desktop]\n")
        assert {op: remote.allowed(op) for op in hippo.OPS} == ALL
    finally:
        session_policy._ACTIVE_POLICY.reset(token)

    write_config(env.hermes_home, "memory:\n  hippo:\n    platforms: []\n")
    token = session_policy._ACTIVE_POLICY.set(make_policy(json.dumps({"desktop_local": True})))
    try:
        owner_policy = start(platform="desktop")
        assert {op: owner_policy.allowed(op) for op in hippo.OPS} == ALL
    finally:
        session_policy._ACTIVE_POLICY.reset(token)

    token = session_policy._ACTIVE_POLICY.set(make_policy())
    try:
        with serving_local_desktop(True):
            owner_ctx = start(platform="desktop")
            assert {op: owner_ctx.allowed(op) for op in hippo.OPS} == ALL
    finally:
        session_policy._ACTIVE_POLICY.reset(token)
