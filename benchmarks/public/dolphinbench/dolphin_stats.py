"""Numbers for dolphinbench-feasibility.md from the clone and the public evidence; `solved` reads saved runs, in WSL.
Usage: C:/Users/<user>/AppData/Local/Programs/Python/Python312/python.exe dolphin_stats.py [history|tests|results|evidence|solved]"""
import gzip
import json
import random
import statistics as st
import sys
from collections import Counter
from pathlib import Path

from dolphin_home import BENCH, ROOT  # the clone and evidence stay outside this checkout

PERSONAS = ("morgan", "alex", "riley")


def history() -> None:
    import tiktoken
    import yaml
    enc = tiktoken.get_encoding("o200k_base")
    for p in PERSONAS:
        sessions = yaml.safe_load((ROOT / f"registry/personas/{p}/life_sim.yaml").read_text(encoding="utf-8"))["sessions"]
        messages = [m for s in sessions for m in s["messages"]]
        toks = [len(enc.encode(m)) for m in messages]
        dates = sorted(s["narrative_date"] for s in sessions)
        print(f"history {p}: sessions={len(sessions)} messages={len(messages)} o200k_tokens={sum(toks)} "
              f"median={st.median(toks)} max={max(toks)} dates={dates[0]}..{dates[-1]}")


def tests() -> None:
    sys.path.insert(0, str(ROOT))
    from harness.dataset import load_test
    for p in PERSONAS:
        versions, llm_checks, judge_calls, anchors = Counter(), [], [], []
        for path in sorted((ROOT / "tests" / p).glob("[0-9][0-9][0-9].yaml")):
            test = load_test(path)
            anchors.append(str(test["narrative_anchor_date"]))
            cfg = test["grade"]["config"]
            semantic = cfg.get("semantic_judge_version", 1)
            versions[f"check_v{cfg.get('check_version', 1)}/judge_v{semantic}"] += 1
            llm = [a for a in cfg.get("assertions", []) if a["type"] == "field_llm_judge"]
            llm_checks.append(len(llm))
            judge_calls.append(len({a.get("action_id") for a in llm}) if semantic == 2 else len(llm))
        print(f"tests {p}: n={len(llm_checks)} versions={dict(versions)} llm_checks/test={st.mean(llm_checks):.2f} "
              f"max_judge_calls/test={st.mean(judge_calls):.2f} anchors={min(anchors)}..{max(anchors)}")


def results() -> None:
    base = ROOT / "results"
    for run in sorted(d for d in base.glob("*/*/*") if d.is_dir()):
        parts, passed, hours = [], 0, 0.0
        for p in PERSONAS:
            rows = json.loads((run / p / "tests.json").read_text(encoding="utf-8"))["tests"]
            n = sum(bool(r.get("passed")) for r in rows)
            h = sum(r["latency_seconds"] for r in rows if isinstance(r.get("latency_seconds"), (int, float))) / 3600
            parts.append(f"{p}={n}/{len(rows)} {h:.1f}h")
            passed, hours = passed + n, hours + h
        print(f"{run.relative_to(base).as_posix()}: pass={passed} latency_sum={hours:.1f}h | " + " ".join(parts))


def evidence() -> None:
    keys = ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens")
    for p in PERSONAS:
        rows = json.load(gzip.open(BENCH / "evidence" / f"{p}-claude-mem0-results.json.gz"))["test_results"]
        inp = [sum(r["token_usage"].get(k, 0) for k in keys) for r in rows]
        out = [r["token_usage"].get("output_tokens", 0) for r in rows]
        calls = [r.get("session_tool_calls") or [] for r in rows]
        cached = sum(r["token_usage"].get("cache_read_input_tokens", 0) for r in rows) / sum(inp)
        judge = sum(len(d.get("judge_messages") or []) // 3 for r in rows for d in r["grade"]["details"])
        solved_n = sum(bool(r["passed"]) for r in rows)
        per_solved = f"{(sum(inp) + sum(out)) / solved_n:.0f}" if solved_n else "none solved"
        print(f"evidence {p}: n={len(rows)} input_side mean={st.mean(inp):.0f} total={sum(inp)} cache_read={cached:.0%} "
              f"output mean={st.mean(out):.0f} total={sum(out)} tokens/solved={per_solved} tool_calls/test={st.mean(map(len, calls)):.1f} "
              f"mem0_calls/test={st.mean(sum('mem0' in c['tool'] for c in cs) for cs in calls):.2f} "
              f"judge_calls={judge} agent_usd={sum(r['agent_cost_usd'] for r in rows):.2f} "
              f"basis={rows[0]['agent_cost_basis']!r}")


def _ratios(label: str, hippo: dict, bm25: dict) -> str:
    """hippo / bm25 per solved test with a 95% interval, resampling the same test ids in both arms."""
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from evidence_recall import tails

    ids, rng, parts = sorted(hippo), random.Random(1), []
    picks = [rng.choices(ids, k=len(ids)) for _ in range(4000)]
    for name, key in (("tokens", "tokens"), ("dollars", "usd")):
        def ratio(sample: list) -> float | None:
            top, bottom = ([sum(arm[i][key] for i in sample), sum(arm[i]["solved"] for i in sample)]
                           for arm in (hippo, bm25))
            return (top[0] / top[1]) / (bottom[0] / bottom[1]) if top[1] and bottom[1] and bottom[0] else None

        point = ratio(ids)
        if point is None:
            both = all(any(r["solved"] for r in arm.values()) for arm in (hippo, bm25))
            why = "no cost recorded for bm25" if both else "none solved in an arm"
            parts.append(f"{name} per solved test no ratio ({why})")
            continue
        # A draw with no solved test in an arm, or with no bm25 total, has no ratio and is left out.
        draws = sorted(r for r in map(ratio, picks) if r is not None)
        lo, hi = tails(0.95, len(draws))
        dropped = len(picks) - len(draws)
        note = f" ({dropped} of {len(picks)} draws had no ratio)" if dropped else ""
        parts.append(f"{name} per solved test {point:.2f} [{draws[lo]:.2f}, {draws[hi]:.2f}]{note}")
    return f"{label} hippo/bm25: " + ", ".join(parts)


def _read_arm(label: str, arm: str) -> tuple[dict, list[str]]:
    """One row per test, plus the personas that are not complete."""
    from dolphin_hippo import FULL_TESTS, PERSONAS, RUNS, model_tokens, passed

    rows, short = {}, []
    for p in PERSONAS:
        run = RUNS / f"{label}-{arm}-{p}"
        tests = {f.stem: f for f in (run / "tests" / p).glob("*.json")}
        grades = {f.stem: f for f in (run / "grades" / p).glob("*.json")}
        if len(tests) != FULL_TESTS or tests.keys() != grades.keys():
            short.append(f"{p} {len(tests)} tests, {len(grades)} grades")
            continue
        for item, path in tests.items():
            attempts = json.loads(path.read_text())["attempts"]
            rows[p, item] = {
                "solved": passed(json.loads(grades[item].read_text())),
                "tokens": sum(model_tokens(attempts).values()),
                "cached": sum(int(use.get("cacheReadInputTokens") or 0)
                              for a in attempts for use in a["model_usage"].values()),
                "usd": sum(a["total_cost_usd"] for a in attempts),
                "unrecorded": sum(not a["model_usage"] for a in attempts)}
    return rows, short


def solved() -> None:
    """Tokens and dollars per solved test from saved runs: every attempt of every test, over the solved ones."""
    from dolphin_hippo import ARMS, FULL_TESTS, PERSONAS, RUNS, control_store, paused_reason

    labels = sorted({d.name.removesuffix(f"-{arm}-{p}") for arm in ARMS for p in PERSONAS
                     for d in RUNS.glob(f"*-{arm}-{p}")})
    if not labels:
        print(f"no recorded runs in {RUNS}")
    for label in labels:
        control = control_store(label)
        tag = f" (control: {control})" if control else ""
        if reason := paused_reason(label):
            print(f"{label}{tag}: skipped, paused: {reason}")
            continue
        done = {}
        for arm in ARMS:
            if not any((RUNS / f"{label}-{arm}-{p}").is_dir() for p in PERSONAS):
                print(f"{label}{tag} hippo/bm25: no {arm} run")
                continue
            rows, short = _read_arm(label, arm)
            if short:
                print(f"{label}-{arm}{tag}: skipped, needs {FULL_TESTS} tests and grades per persona ({'; '.join(short)})")
                continue
            done[arm] = rows
            total = {key: sum(r[key] for r in rows.values()) for key in next(iter(rows.values()))}
            n, blank = total["solved"], total["unrecorded"]
            per_solved = (f"{total['tokens'] / n:,.0f} tokens per solved test, "
                          f"{(total['tokens'] - total['cached']) / n:,.0f} without cache reads, "
                          f"${total['usd'] / n:.3f} API-equivalent per solved test") if n else "none solved"
            note = f", {blank} attempt{'s' * (blank > 1)} with no recorded usage" if blank else ""
            print(f"{label}-{arm}{tag}: {n}/{len(rows)} solved, "
                  f"{total['tokens'] / len(rows):,.0f} tokens per test (every attempt), "
                  f"{per_solved}{note}")
        if len(done) == len(ARMS) and not control:
            if done["hippo"].keys() == done["bm25"].keys():
                print(_ratios(label, done["hippo"], done["bm25"]))
            else:
                print(f"{label} hippo/bm25: skipped, the arms hold different test ids")


if __name__ == "__main__":
    for step in sys.argv[1:] or ("history", "tests", "results", "evidence", "solved"):
        globals()[step]()
