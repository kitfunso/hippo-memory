"""Whose notes a benchmark run is served under each store setting."""
from __future__ import annotations

import contextlib
import io
import json
import os
import shlex
import sqlite3
import subprocess
import sys
from pathlib import Path
from types import ModuleType, SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "dolphinbench"))

import dolphin_hippo  # noqa: E402
import dolphin_memory  # noqa: E402
from served_user import NOBODY, served_user  # noqa: E402

PEOPLE = ("morgan", "alex", "riley")
LAUNCHER = Path(dolphin_hippo.__file__).with_name("run-dolphin.sh")


@pytest.mark.parametrize("asking, store, served", [("morgan", "own", "morgan"), ("alex", "other", "morgan"),
                                                   ("morgan", "other", "riley"), ("riley", "other", "alex"),
                                                   ("morgan", "none", NOBODY)])
def test_each_store_setting_serves_its_person(asking: str, store: str, served: str) -> None:
    assert served_user(PEOPLE, asking, store) == served


@pytest.mark.parametrize("count", [2, 3, 10])
def test_other_is_never_the_asking_person(count: int) -> None:
    people = [f"user-{n}" for n in range(count)]
    served = [served_user(people, asking, "other") for asking in people]
    assert all(asking != other for asking, other in zip(people, served)) and set(served) == set(people)


@pytest.mark.parametrize("users, asking, store", [(PEOPLE, "morgan", "swapped"), (PEOPLE, "dana", "own"),
                                                  (("morgan",), "morgan", "other"),
                                                  ((*PEOPLE, NOBODY), "morgan", "none")])
def test_a_run_that_cannot_be_served_stops(users: tuple[str, ...], asking: str, store: str) -> None:
    with pytest.raises(ValueError):
        served_user(users, asking, store)


def test_a_run_without_notes_refuses_a_leftover_folder(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dolphin_hippo, "STORES", tmp_path)
    dolphin_hippo.notes_ready("morgan", "none")
    dolphin_hippo.store_path(dolphin_hippo.user_id(NOBODY)).parent.mkdir(parents=True)
    with pytest.raises(SystemExit, match="to have no store"):
        dolphin_hippo.notes_ready("morgan", "none")


@pytest.mark.skipif(os.name == "nt", reason="the launcher runs in WSL")
@pytest.mark.parametrize("argument, start", [([], "--label dry"), (["own"], "--label dry"),
                                             (["other"], "--label dry-b --store other"),
                                             (["none"], "--label dry-c --store none")])
def test_the_launcher_passes_the_store_on(argument: list[str], start: str, tmp_path: Path) -> None:
    python = tmp_path / ".venv-dolphin-wsl" / "bin" / "python"
    python.parent.mkdir(parents=True)
    python.write_text('#!/bin/sh\nshift\necho "$@"\n')
    python.chmod(0o755)
    env = {"PATH": os.environ["PATH"], "DOLPHIN_BENCH_HOME": str(tmp_path), "DOLPHIN_WIN_HOME": str(tmp_path)}
    out = subprocess.run(["bash", str(LAUNCHER), "dry", *argument], env=env, capture_output=True, text=True, check=True)
    assert out.stdout.strip() == f"run {start} --persona morgan --tests 2 --judge stub --agent fake"


def stub_arm(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """What arm_stage needs from outside this checkout: the benchmark harness, the server, the agent and the pins."""
    def save_json(path: Path, value: dict) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(value))

    release = {"morgan": {"tests": []}}
    modules = {"harness": {}, "harness.durable_json": {"save_json": save_json},
               "harness.submission": {"read_release": lambda _: release},
               "harness.runner": {"Runner": lambda *_, **__: SimpleNamespace(), "digest": lambda _: "d",
                                  "run_lock": lambda _: contextlib.nullcontext()}}
    for name, members in modules.items():
        module = ModuleType(name)
        module.__dict__.update(members)
        monkeypatch.setitem(sys.modules, name, module)
    for name, value in (("hippo_server", lambda *_: contextlib.nullcontext()), ("evaluate", lambda *_: None),
                        ("hippo_identity", dict), ("code_hashes", dict), ("source_state", lambda _: {}),
                        ("RUNS", tmp_path / "runs"), ("STORES", tmp_path / "stores")):
        monkeypatch.setattr(dolphin_hippo, name, value)
    for persona in ("morgan", "riley"):
        path = dolphin_hippo.store_path(dolphin_hippo.user_id(persona))
        path.parent.mkdir(parents=True)
        with contextlib.closing(sqlite3.connect(path)) as db, db:
            db.execute("CREATE TABLE memories (id INTEGER PRIMARY KEY)")
        ingest = dolphin_hippo.RUNS / f"ingest-{persona}"
        save_json(ingest / "checkpoints" / f"{persona}.json", dolphin_hippo.store_digest(persona))
        save_json(ingest / "run.json", {})


@pytest.mark.parametrize("argument, store", [([], "own"), (["--store", "other"], "other"), (["--store", "none"], "none")])
def test_a_run_starts_both_arms_with_its_store(argument: list[str], store: str, tmp_path: Path,
                                              monkeypatch: pytest.MonkeyPatch) -> None:
    started = []

    class Process:
        def __init__(self, command: list[str], **_: object) -> None:
            started.append(command[2:])

        def wait(self, timeout: int | None = None) -> int:
            return 0

        def terminate(self) -> None:
            pass

    for name in filter(dolphin_hippo.OVERRIDES.fullmatch, tuple(os.environ)):
        monkeypatch.delenv(name)
    for name in ("port_free", "wait_port", "use_judge"):
        monkeypatch.setattr(dolphin_hippo, name, lambda *_: None)
    checked = []
    monkeypatch.setattr(dolphin_hippo, "check", lambda *args: checked.append(args) or {"gate": "", "gate_pass": True})
    monkeypatch.setattr(dolphin_hippo, "LOGS", tmp_path)
    monkeypatch.setattr(dolphin_hippo.subprocess, "Popen", Process)
    monkeypatch.setattr(sys, "argv", ["dolphin", "run", "--label", "t", "--agent", "fake", "--judge", "stub", *argument])
    assert dolphin_hippo.main() == 0
    arms = started[1:]
    assert [arm[:3] for arm in arms] == [["arm", "--arm", arm] for arm in dolphin_hippo.ARMS]
    assert all((arm[arm.index("--store") + 1] if "--store" in arm else "own") == store for arm in arms)
    assert all(("--store" in arm) == (store != "own") for arm in arms)
    assert checked == [("t", "morgan", 20, store)]
    stub_arm(monkeypatch, tmp_path)
    for command in arms:
        monkeypatch.setattr(sys, "argv", ["dolphin", *command])
        assert dolphin_hippo.main() == 0
        record = json.loads((dolphin_hippo.RUNS / f"t-{command[2]}-morgan" / "run.json").read_text())["configuration"]
        assert record.get("store") == (None if store == "own" else store)
    if store == "none":
        dolphin_hippo.store_path(dolphin_hippo.user_id(NOBODY)).parent.mkdir(parents=True)
        monkeypatch.setattr(sys, "argv", ["dolphin", *arms[0], "--label", "refused"])
        with pytest.raises(SystemExit, match="to have no store"):
            dolphin_hippo.main()
        assert not (dolphin_hippo.RUNS / "refused-hippo-morgan").exists()


def test_the_hook_file_names_the_served_person(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dolphin_memory, "search", lambda *_: [{"memory": "m"}])
    monkeypatch.setattr(sys, "stdin", io.StringIO('{"prompt": "hi"}'))
    hook_out = tmp_path / "hook.json"
    assert dolphin_memory.hook(SimpleNamespace(url="", user="dolphin-riley", limit=1, out=str(hook_out))) == 0
    result = SimpleNamespace(ok=True, error=None, session_id=None, model=None, status_code=None, tool_calls=[],
                             rate_limit_reset_at=None, retry_after_seconds=None)
    events = [{"type": "result", "is_error": False}]
    attempt, _ = dolphin_hippo.summarize(result, events, hook_out, {"contexts": [], "effort": []})
    assert attempt["hook_user"] == "dolphin-riley"


@pytest.mark.parametrize("arm", dolphin_hippo.ARMS)
@pytest.mark.parametrize("store, served", [("own", "morgan"), ("other", "riley"), ("none", NOBODY)])
def test_the_hook_and_the_search_tool_ask_for_the_same_person(store: str, served: str, arm: str, tmp_path: Path,
                                                             monkeypatch: pytest.MonkeyPatch) -> None:
    asked = []

    def run_claude(message: str, *, mcp_config_path: Path, settings: dict, **_: object) -> None:
        tool = json.loads(mcp_config_path.read_text())["mcpServers"]["memory"]["args"]
        hook = shlex.split(settings["hooks"]["UserPromptSubmit"][0]["hooks"][0]["command"])
        asked.extend(args[args.index("--user") + 1] for args in (hook, tool))

    driver = ModuleType("harness.claude_driver")
    driver.run_claude = run_claude
    monkeypatch.setitem(sys.modules, "harness", ModuleType("harness"))
    monkeypatch.setitem(sys.modules, "harness.claude_driver", driver)
    monkeypatch.setattr(dolphin_hippo, "WORK", tmp_path)
    monkeypatch.setattr(dolphin_hippo, "session_facts", lambda config_dir: {})
    adapter = dolphin_hippo.HippoAdapter(arm, "fake", tmp_path / "run", "", "stub", store)
    for item in ("001", "002"):
        request = SimpleNamespace(persona="morgan", interaction_id=item, apps={}, message="", narrative_time="")
        adapter._claude(request, tmp_path / "hook.json")
    assert asked == [dolphin_hippo.user_id(served)] * 4
