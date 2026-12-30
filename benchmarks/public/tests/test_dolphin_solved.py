"""Tokens and dollars per solved test from saved DolphinBench runs."""
from __future__ import annotations

import gzip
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
        put(runs, arm, persona, "001", [attempt(100, 50, 0.1), attempt(200, 0, 0.2)], ok)
        put(runs, arm, persona, "002", [attempt(300, 400, 0.3)], False)


def output(capsys: pytest.CaptureFixture) -> str:
    dolphin_stats.solved()
    return capsys.readouterr().out


def test_failed_tests_and_earlier_attempts_count_per_solved_test(runs: Path, capsys: pytest.CaptureFixture) -> None:
    fill(runs, "hippo")
    out = output(capsys)
    assert "t-hippo: 3/6 solved, 525 tokens per test (every attempt), 1,050 tokens per solved test" in out
    assert "$0.600 API-equivalent per solved test" in out


def test_cache_reads_leave_only_the_second_figure(runs: Path, capsys: pytest.CaptureFixture) -> None:
    fill(runs, "hippo")
    assert "1,050 tokens per solved test, 600 without cache reads" in output(capsys)


def test_arms_that_differ_give_hippo_over_bm25_per_solved_test(runs: Path, capsys: pytest.CaptureFixture) -> None:
    fill(runs, "hippo")
    for persona, tokens in zip(dolphin_hippo.PERSONAS, (100, 500, 1500)):
        put(runs, "bm25", persona, "001", [attempt(tokens, 0, 1.0)], True)
        put(runs, "bm25", persona, "002", [attempt(300, 0, 0.2)], persona == "morgan")
    # hippo 3150 tokens and $1.8 over 3 solved; bm25 3000 tokens and $3.6 over 4 solved.
    # 72 draws hold no solved hippo test; a 90% interval would give tokens [0.58, 5.13].
    assert ("t hippo/bm25: tokens per solved test 1.40 [0.50, 7.22] (72 of 4000 draws had no ratio), "
            "dollars per solved test 0.67 [0.35, 2.70] (72 of 4000 draws had no ratio)") in output(capsys)


def test_arms_with_different_test_ids_get_no_ratio(runs: Path, capsys: pytest.CaptureFixture) -> None:
    fill(runs, "hippo")
    fill(runs, "bm25")
    for kind in ("tests", "grades"):
        folder = runs / "t-bm25-alex" / kind / "alex"
        (folder / "002.json").rename(folder / "003.json")
    assert "t hippo/bm25: skipped, the arms hold different test ids" in output(capsys)


def test_no_bm25_cost_still_gives_the_token_ratio(runs: Path, capsys: pytest.CaptureFixture) -> None:
    fill(runs, "hippo")
    for persona in dolphin_hippo.PERSONAS:
        put(runs, "bm25", persona, "001", [attempt(1000, 0, 0.0)], True)
        put(runs, "bm25", persona, "002", [attempt(0, 0, 0.0)], False)
    assert ("t hippo/bm25: tokens per solved test 1.05 [0.49, 3.85] (72 of 4000 draws had no ratio), "
            "dollars per solved test no ratio (no cost recorded for bm25)") in output(capsys)


def test_a_run_with_nothing_solved_says_none_solved(runs: Path, capsys: pytest.CaptureFixture) -> None:
    fill(runs, "hippo", ok=False)
    fill(runs, "bm25")
    out = output(capsys)
    assert "t-hippo: 0/6 solved, 525 tokens per test (every attempt), none solved" in out
    assert "tokens per solved test no ratio (none solved in an arm)" in out


def test_an_incomplete_run_is_skipped_with_the_reason(runs: Path, capsys: pytest.CaptureFixture) -> None:
    fill(runs, "hippo")
    (runs / "t-hippo-alex" / "grades" / "alex" / "002.json").unlink()
    out = output(capsys)
    assert "t-hippo: skipped" in out and "alex 2 tests, 1 grades" in out
    assert "solved," not in out


def test_equal_but_too_few_tests_and_grades_are_skipped(runs: Path, capsys: pytest.CaptureFixture) -> None:
    fill(runs, "hippo")
    for kind in ("tests", "grades"):
        (runs / "t-hippo-alex" / kind / "alex" / "002.json").unlink()
    out = output(capsys)
    assert "t-hippo: skipped" in out and "alex 1 tests, 1 grades" in out
    assert "solved," not in out


def test_an_arm_never_started_is_named_not_counted(runs: Path, capsys: pytest.CaptureFixture) -> None:
    fill(runs, "hippo")
    out = output(capsys)
    assert "t hippo/bm25: no bm25 run" in out
    assert "t-bm25" not in out


@pytest.mark.parametrize("count, words", [(1, "1 attempt"), (2, "2 attempts")])
def test_attempts_with_no_usage_are_counted(runs: Path, capsys: pytest.CaptureFixture, count: int, words: str) -> None:
    fill(runs, "hippo")
    blank = {"model_usage": {}, "total_cost_usd": 0.0}
    put(runs, "hippo", "morgan", "002", [blank] * count, False)
    assert f", {words} with no recorded usage\n" in output(capsys)


def test_a_paused_run_gets_no_figures(runs: Path, capsys: pytest.CaptureFixture) -> None:
    fill(runs, "hippo")
    fill(runs, "bm25")
    (runs / "t-bm25-riley" / "paused.json").write_text(json.dumps({"reason": "too many closed"}))
    assert output(capsys) == "t: skipped, paused: too many closed\n"


@pytest.mark.parametrize("store", ["other", "none"])
def test_a_control_run_names_its_store_and_gets_no_ratio(runs: Path, capsys: pytest.CaptureFixture, store: str) -> None:
    fill(runs, "hippo")
    fill(runs, "bm25")
    (runs / "t-hippo-morgan" / "run.json").write_text(json.dumps({"configuration": {"store": store}}))
    out = output(capsys)
    assert f"t-hippo (control: {store}): 3/6 solved" in out and f"t-bm25 (control: {store}): " in out
    assert "hippo/bm25" not in out


@pytest.mark.parametrize("store", ["other", "none"])
def test_a_skipped_control_run_still_names_its_store(runs: Path, capsys: pytest.CaptureFixture, store: str) -> None:
    put(runs, "hippo", "morgan", "001", [attempt(100, 0, 0.1)], True)
    (runs / "t-hippo-morgan" / "run.json").write_text(json.dumps({"configuration": {"store": store}}))
    lines = output(capsys).splitlines()
    (runs / "t-hippo-morgan" / "paused.json").write_text(json.dumps({"reason": "too many closed"}))
    lines += output(capsys).splitlines()
    assert len(lines) == 3 and all(f" (control: {store})" in line for line in lines), lines


@pytest.mark.parametrize("ok, figure", [(True, "300"), (False, "none solved")])
def test_evidence_tokens_per_solved(tmp_path: Path, capsys: pytest.CaptureFixture, monkeypatch: pytest.MonkeyPatch,
                                    ok: bool, figure: str) -> None:
    monkeypatch.setattr(dolphin_stats, "BENCH", tmp_path)
    (tmp_path / "evidence").mkdir()
    rows = [{"token_usage": {"input_tokens": 100, "output_tokens": 50}, "passed": passed, "grade": {"details": []},
             "agent_cost_usd": 0.1, "agent_cost_basis": "x"} for passed in (ok, False)]
    for persona in dolphin_stats.PERSONAS:
        with gzip.open(tmp_path / "evidence" / f"{persona}-claude-mem0-results.json.gz", "wt") as out:
            json.dump({"test_results": rows}, out)
    dolphin_stats.evidence()
    assert f"tokens/solved={figure} " in capsys.readouterr().out


def test_no_runs_folder_is_reported(runs: Path, capsys: pytest.CaptureFixture, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dolphin_hippo, "RUNS", runs / "absent")
    assert "no recorded runs in" in output(capsys)
