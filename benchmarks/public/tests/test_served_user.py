"""Whose notes a benchmark run is served under each store setting."""
from __future__ import annotations

import json
import shlex
import sys
from pathlib import Path
from types import ModuleType, SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "dolphinbench"))

import dolphin_hippo  # noqa: E402
from served_user import NOBODY, served_user  # noqa: E402

PEOPLE = ("morgan", "alex", "riley")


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


@pytest.mark.parametrize("store, served", [("own", "morgan"), ("other", "riley"), ("none", NOBODY)])
def test_the_hook_and_the_search_tool_ask_for_the_same_person(store: str, served: str, tmp_path: Path,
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
    adapter = dolphin_hippo.HippoAdapter("hippo", "fake", tmp_path / "run", "", "stub", store)
    request = SimpleNamespace(persona="morgan", interaction_id="001", apps={}, message="", narrative_time="")
    adapter._claude(request, tmp_path / "hook.json")
    assert asked == [dolphin_hippo.user_id(served)] * 2
