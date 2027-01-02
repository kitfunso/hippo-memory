"""Line 7, LongMemEval: is the right session in the first ten. lme.py (RANK_LME_DATA=<file> takes a local data file)"""
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

from lib import HERE, WORK, check_stderr, copy, env, pkg, sql, write

URL = "https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_oracle.json"
EXPECTED_T = 413
SCRIPTS = ("ingest_direct.py", "evaluate_retrieval.py", "retrieve_inprocess.mjs")


def main() -> None:
    root = WORK / "part-lme"
    box = root / "box"
    for d in ("home", "global"):
        (box / d).mkdir(parents=True)
    local = os.environ.get("RANK_LME_DATA")
    data = Path(local).resolve() if local else root / "oracle.json"
    if not local:
        subprocess.run(["curl", "-sSfL", "--retry", "3", "-o", str(data), URL], check=True)
    bench = Path(os.environ["RANK_REPO"]) / "benchmarks/longmemeval"
    for arm in ("T", "N"):
        target = pkg(arm) / "benchmarks/longmemeval"
        target.mkdir(parents=True, exist_ok=True)
        for name in SCRIPTS:
            if (target / name).resolve() != (bench / name).resolve():
                shutil.copy(bench / name, target / name)
    wrapper = root / "hippo"
    wrapper.write_text(f'#!/bin/sh\nexec node "{pkg("T")}/bin/hippo.js" "$@"\n', encoding="utf-8")
    wrapper.chmod(0o755)
    store = root / "store"
    e = env(box)
    subprocess.run([sys.executable, str(bench / "ingest_direct.py"), "--data", str(data), "--hippo", str(wrapper),
                    "--store-dir", str(store)], env=e, check=True)
    subprocess.run([str(wrapper), "embed"], cwd=store, env=e, check=True)
    db = store / ".hippo/hippo.db"
    rows = sql(db, "select count(*) from memories")[0][0]
    with_vec = sql(db, "select count(*) from memories where id in (select memory_id from memory_vectors)")[0][0]
    print(f"store lme: {rows} rows, {with_vec} with a vector", flush=True)
    if rows != with_vec:
        raise SystemExit("STOP: a session has no vector")

    sys.path.insert(0, str(bench))
    from evaluate_retrieval import check_session_hit, load_dataset, load_retrieval_results

    truth = load_dataset(data)
    got = {}
    for arm in ("T", "N"):
        run = root / "run"
        copy(store, run)
        out, mark = root / f"{arm}.jsonl", root / "mark"
        r = subprocess.run(["node", "--import", str(HERE / "guard.mjs"), str(pkg(arm) / "benchmarks/longmemeval/retrieve_inprocess.mjs"),
                            "--data", str(data), "--store-dir", str(run), "--output", str(out)], cwd=run,
                           env={**e, "RANK_GUARD_FILE": str(mark)}, capture_output=True, text=True, timeout=1100)
        if r.returncode != 0:
            raise SystemExit(f"STOP lme {arm}: {r.stderr[-1500:]}")
        check_stderr(r.stderr, f"lme {arm}")
        if mark.read_text(encoding="utf-8") != "model":
            raise SystemExit(f"STOP lme {arm}: retrieval ran without the model")
        got[arm] = load_retrieval_results(out)
        failed = [row["question_id"] for row in got[arm] if "error" in row]
        if failed or len(got[arm]) != len(truth):
            raise SystemExit(f"STOP lme {arm}: {len(got[arm])} of {len(truth)} questions, {len(failed)} failed {failed[:3]}")

    def side(row: dict, ids: list[str]) -> dict:
        top = row["retrieved_memories"][:10]
        return {"top5": [m["content"][:160] for m in top[:5]], "hit": check_session_hit(top, ids, 10)}

    rows = []
    for t, n in zip(got["T"], got["N"]):
        ids = truth[t["question_id"]].get("answer_session_ids", [])
        rows.append({"id": t["question_id"], "kind": "L", "q": t["question"], "right": ids, "T": side(t, ids), "N": side(n, ids)})
    real = not local
    write("lme", {"part": "lme", "real": real, "asked": len(rows), "expected_T": EXPECTED_T if real else None, "rows": rows})
    print(f"lme: T {sum(r['T']['hit'] for r in rows)}, N {sum(r['N']['hit'] for r in rows)} of {len(rows)}", flush=True)


if __name__ == "__main__":
    main()
