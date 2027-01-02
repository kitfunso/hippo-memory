"""What live (T) and this build (N) list for one set of questions, and the numbers behind it, for a simulation at home.
rank_dump.py L|N     40 stores: one chat that taught the lesson, 20 notes, 2,000 other notes, all with vectors, as in Z1-c
rank_dump.py A|B     the 3,000-note stores of PR 1732 with its open questions"""
import json
import random
import re
import subprocess
import sys
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np

import lib
import noise
from stores import build

ARMS = {"live": "T", "new": "N"}
ALL = ("--limit", "5000", "--budget", "90000000", "--why")


def norm(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", s.lower().replace("\\n", " ")).strip()


def holds(correction: str, text: str) -> bool:
    """The count of Z1-c: at least 3 of 10 of the 5-word runs of the correction stand in the text."""
    words = norm(correction).split()
    runs = [" ".join(words[i:i + 5]) for i in range(max(1, len(words) - 4))]
    return sum(r in norm(text) for r in runs) / len(runs) >= .3


def chat(box: Path, texts: list[str]) -> None:
    """One finished chat of a person, saved by the command that the SessionEnd hook runs."""
    sid, lines = str(uuid.uuid4()), []
    for n, text in enumerate(texts):
        base = {"sessionId": sid, "cwd": str(box / "proj"), "timestamp": f"2027-01-02T08:{n:02d}:00.000Z", "entrypoint": "cli", "isSidechain": False}
        lines.append({**base, "type": "user", "uuid": str(uuid.uuid4()), "message": {"role": "user", "content": text}})
        lines.append({**base, "type": "assistant", "uuid": str(uuid.uuid4()), "message": {"role": "assistant", "content": [{"type": "text", "text": "Done."}]}})
    path = box / "home/.claude/projects/proj" / f"{sid}.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(x) + "\n" for x in lines), encoding="utf-8")
    payload = {"session_id": sid, "transcript_path": str(path), "cwd": str(box / "proj"), "hook_event_name": "SessionEnd", "reason": "other"}
    lib.hippo("T", box, "session-end", stdin=json.dumps(payload))
    db = box / "proj/.hippo/hippo.db"
    for _ in range(240):  # the worker is detached
        if any(holds(texts[-1], t) for t, in lib.sql(db, "select content from memories")):
            time.sleep(2)
            return
        time.sleep(.5)
    raise SystemExit(f"STOP {box.name}: the chat was not saved")


def lesson_store(lesson: dict, correction: str) -> Path:
    lid = lesson["id"]
    box = lib.WORK / "lessons" / lid
    lib.new_box(box)
    chat(box, [lesson["teach"], correction])
    other = json.dumps(noise.notes(20, lid) + noise.notes(2000, f"big-{lid}"))
    subprocess.run(["node", str(lib.HERE / "bulk_notes.mjs"), str(box / "proj")], input=other, cwd=box / "proj", env=lib.env(box),
                   check=True, capture_output=True, text=True, timeout=900)
    lib.hippo("T", box, "embed")
    rows, with_vec = lib.vectors(box / "proj/.hippo/hippo.db")
    if rows != with_vec or rows < 2000:
        raise SystemExit(f"STOP {lid}: {rows} notes, {with_vec} with a vector")
    return box


def ask(arm: str, box: Path, now: str, question: str, *flags: str) -> list[dict]:
    out = json.loads(lib.hippo(ARMS[arm], box, "recall", "--json", *flags, "--", question, e=lib.reading(box, now)))
    return out.get("results") or out.get("memories") or []


def notes_of(db: Path) -> tuple[list[str], dict, np.ndarray]:
    rows = lib.sql(db, "select m.id, m.content, m.tags_json, v.vector from memories m join memory_vectors v on v.memory_id = m.id order by m.id")
    return [r[0] for r in rows], {r[0]: (r[1], r[2]) for r in rows}, np.stack([np.frombuffer(r[3], "<f4") for r in rows])


def question_dump(box: Path, now: str, q: str, ids: list[str], vecs: np.ndarray, arrays: dict, key: str) -> dict:
    """The two whole lists, the short list a person gets, and how near the best notes are to each other."""
    at, top, got = {i: n for n, i in enumerate(ids)}, {}, {}
    for arm in ARMS:
        rows = ask(arm, box, now, q, *ALL)
        cos, words, score = (np.zeros(len(ids), "f4") for _ in range(3))
        for r in rows:
            n = at[r["id"]]
            cos[n], words[n], score[n] = r["cosine"], r["bm25"], r["score"]
        arrays[f"{key}.{arm}.order"] = np.array([at[r["id"]] for r in rows], "u2")
        arrays[f"{key}.{arm}.score"] = score.astype("f4")
        if arm == "new":
            arrays[f"{key}.cos"], arrays[f"{key}.bm25"] = cos.astype("f4"), words.astype("f4")
        top[arm] = np.argsort(-score)[:150]
        got[arm] = [r["id"] for r in ask(arm, box, now, q, "--limit", "15")]
    near = np.unique(np.concatenate([*top.values(), np.argsort(-arrays[f"{key}.bm25"])[:100], np.argsort(-arrays[f"{key}.cos"])[:100]]))
    unit = vecs[near] / np.linalg.norm(vecs[near], axis=1, keepdims=True)
    arrays[f"{key}.near"], arrays[f"{key}.sims"] = near.astype("u2"), (unit @ unit.T).astype("f2")
    return got


def place(ids: list[str], texts: dict, right) -> int:
    return next((n for n, i in enumerate(ids, 1) if right(texts[i][0])), 0)


def lessons(part: str) -> None:
    data = json.loads((lib.HERE / f"lessons-{part}.json").read_text(encoding="utf-8"))
    arrays, out = {}, {}

    def one(lesson: dict) -> None:
        lid, correction = lesson["id"], data["corrections"][lesson["id"]]
        box = lesson_store(lesson, correction)
        ids, texts, vecs = notes_of(box / "proj/.hippo/hippo.db")
        got = question_dump(box, lib.later(), lesson["later"][0], ids, vecs, arrays, lid)
        out[lid] = {"q": lesson["later"][0], "correction": correction, "ids": ids, "texts": [texts[i] for i in ids], "got": got,
                    "place": {a: place(g, texts, lambda t: holds(correction, t)) for a, g in got.items()}}

    with ThreadPoolExecutor(lib.WORKERS) as pool:
        list(pool.map(one, data["lessons"]))
    save(part, arrays, out)
    five = {a: {k for k, v in out.items() if 1 <= v["place"][a] <= 5} for a in ARMS}
    print(f"RANK lessons {part}: {len(out)}, in the first five: live {len(five['live'])}, this build {len(five['new'])}, "
          f"lost {len(five['live'] - five['new'])}, won {len(five['new'] - five['live'])}", flush=True)


def reworded(part: str) -> None:
    cases = lib.load_cases(str(lib.HERE / "cases.jsonl"))
    box, now, arrays, out = build(part, cases), lib.later(), {}, {}
    ids, texts, vecs = notes_of(box / "proj/.hippo/hippo.db")
    asked = [c for c in cases if c["kind"] in "RX"]

    def one(c: dict) -> None:
        got = question_dump(box, now, c["q"], ids, vecs, arrays, c["id"])
        out[c["id"]] = {"q": c["q"], "kind": c["kind"], "note": c["note"], "got": got,
                        "place": {a: place(g, texts, lambda t: lib.flat(t) == lib.flat(c["note"])) for a, g in got.items()}}

    with ThreadPoolExecutor(lib.WORKERS) as pool:
        list(pool.map(one, asked))
    save(part, arrays, {"ids": ids, "texts": [texts[i] for i in ids], "asked": out})
    for kind in "RX":
        mine = [v["place"] for v in out.values() if v["kind"] == kind]
        print(f"RANK {part} kind {kind}: {len(mine)}, in the first five: " +
              ", ".join(f"{a} {sum(1 <= p[a] <= 5 for p in mine)}" for a in ARMS), flush=True)


def save(part: str, arrays: dict, data: dict) -> None:
    lib.OUT.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(lib.OUT / f"rank-{part}.npz", **arrays)
    (lib.OUT / f"rank-{part}.json").write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")


if __name__ == "__main__":
    random.seed(1)
    (lessons if sys.argv[1] in "LN" else reworded)(sys.argv[1])
