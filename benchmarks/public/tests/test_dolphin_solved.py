"""Tokens and dollars per solved test from saved DolphinBench runs."""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "dolphinbench"))

import dolphin_hippo  # noqa: E402
import dolphin_stats  # noqa: E402


def attempt(new: int, cached: int, usd: float) -> dict:
    return {"model_usage": {"m": {"inputTokens": new, "cacheReadInputTokens": cached}}, "total_cost_usd": usd}


def put(runs: Path, arm: str, persona: str, item: str, attempts: list[dict], ok: bool) -> None:
    for kind, data in (("tests", {"attempts": attempts}), ("grades", {"checks": [{"passed": ok}]})):
        path = runs / f"t-{arm}-{persona}" / kind / persona / f"{item}.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(data))


@pytest.fixture
def runs(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setattr(dolphin_hippo, "RUNS", tmp_path)
    monkeypatch.setattr(dolphin_hippo, "FULL_TESTS", 2)
    return tmp_path


def fill(runs: Path, arm: str, ok: bool = True) -> None:
    """Per persona: one test passed on its second attempt, one test failed."""
    for persona in dolphin_hippo.PERSONAS:
        put(runs, arm, persona, "001", [attempt(100, 0, 0.1), attempt(200, 0, 0.2)], ok)
        put(runs, arm, persona, "002", [attempt(300, 400, 0.3)], False)


def output(capsys: pytest.CaptureFixture) -> str:
    dolphin_stats.solved()
    return capsys.readouterr().out


def test_failed_tests_and_earlier_attempts_count_per_solved_test(runs: Path, capsys: pytest.CaptureFixture) -> None:
    fill(runs, "hippo")
    out = output(capsys)
    assert "t-hippo: 3/6 solved, 450 tokens per test, 1,000 tokens per solved test" in out
    assert "$0.600 per solved test" in out


def test_cache_reads_leave_only_the_second_figure(runs: Path, capsys: pytest.CaptureFixture) -> None:
    fill(runs, "hippo")
    assert "1,000 tokens per solved test, 600 without cache reads" in output(capsys)


def test_both_arms_give_a_paired_ratio(runs: Path, capsys: pytest.CaptureFixture) -> None:
    fill(runs, "hippo")
    fill(runs, "bm25")
    assert ("t hippo/bm25: tokens per solved test 1.00 [1.00, 1.00], "
            "dollars per solved test 1.00 [1.00, 1.00]") in output(capsys)


def test_a_run_with_nothing_solved_says_none_solved(runs: Path, capsys: pytest.CaptureFixture) -> None:
    fill(runs, "hippo", ok=False)
    fill(runs, "bm25")
    out = output(capsys)
    assert "t-hippo: 0/6 solved, 450 tokens per test, none solved" in out
    assert "t hippo/bm25: no ratio" in out


def test_an_incomplete_run_is_skipped_with_the_reason(runs: Path, capsys: pytest.CaptureFixture) -> None:
    fill(runs, "hippo")
    (runs / "t-hippo-alex" / "grades" / "alex" / "002.json").unlink()
    out = output(capsys)
    assert "t-hippo: skipped" in out and "alex 2 tests, 1 grades" in out
    assert "solved," not in out


def test_no_runs_folder_is_reported(runs: Path, capsys: pytest.CaptureFixture, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dolphin_hippo, "RUNS", runs / "absent")
    assert "no recorded runs in" in output(capsys)
