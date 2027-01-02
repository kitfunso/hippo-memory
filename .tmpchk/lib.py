"""Arms, stores, one recall or prompt-hook run, and the parsing of what a person sees."""
import json
import os
import random
import re
import shutil
import sqlite3
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

WORK = Path(os.environ.get("RANK_WORK", "/tmp/rank-work"))
OUT = Path(os.environ.get("RANK_OUT", "out"))
TOTAL = 3000
WORKERS = int(os.environ.get("RANK_WORKERS", "4"))
HOOK_WORKERS = int(os.environ.get("RANK_HOOK_WORKERS", "2"))
T_PKG = WORK / "T/node_modules/hippo-memory"
MODEL = WORK / "model"
HERE = Path(__file__).resolve().parent


def pkg(arm: str) -> Path:
    if arm == "T":
        return T_PKG
    return Path(os.environ.get(f"RANK_PKG_{arm}") or os.environ["RANK_PKG_N"])


def flat(text: str) -> str:
    return " ".join(text.split())


def load_cases(path: str) -> list[dict]:
    cases = [json.loads(line) for line in Path(path).read_text(encoding="utf-8").splitlines() if line.strip()]
    ids = [c["id"] for c in cases]
    if len(set(ids)) != len(ids):
        raise SystemExit("STOP: two cases share an id")
    for c in cases:
        if c["kind"] not in "RXVZ" or len(c["kind"]) != 1 or not c["q"].strip():
            raise SystemExit(f"STOP: case {c['id']} has a kind or a question this test does not know")
        if (c["kind"] == "Z") != (not c.get("note")):
            raise SystemExit(f"STOP: case {c['id']}: only a Z case has no note")
    return cases


def case_notes(cases: list[dict]) -> list[str]:
    """Each note once, in one line, so that the stored text equals it."""
    seen, out = set(), []
    for c in cases:
        if c.get("note") and flat(c["note"]) not in seen:
            seen.add(flat(c["note"]))
            out.append(flat(c["note"]))
    return out


# ---------- filler ----------

A = "The,Our,That,This,Each,The old,The new,Every".split(",")
B = ("invoice export,release script,login page,metrics job,search index,mail queue,admin panel,nightly backup,webhook handler,PDF renderer,rate limiter,"
     "feature flag file,schema loader,cache warmer,signup flow,report scheduler,image pipeline,audit writer,sync daemon,config loader,payment sandbox,"
     "support inbox,analytics snippet,sitemap builder,health check,crash reporter,consent form,pricing table,onboarding email,queue dashboard").split(",")
C = ("is owned by the platform group,lives in the tools repository,needs a review from two people,was rewritten last spring,logs to the shared collector,"
     "runs on the small staging box,has its own runbook page,is slow on Monday mornings,should not be edited by hand,reads its settings from the env file,"
     "gets deployed after the daily standup,has no tests yet,fails quietly when the disk is full,is documented in the onboarding guide,"
     "uses the older client library,is paused during the freeze,sends alerts to the ops channel,is generated from a template").split(",")
D = ",, since March, according to the last retro, for now, on the beta tier, in the Europe region, for mobile clients, after the migration, during peak hours".split(",")

# fixed versions, so that store B holds the same lines in each run
PACKAGES = ["eslint@6.8.0", "axios@1.13.2", "knex@3.1.0", "tailwindcss@3.4.17", "date-fns@4.1.0", "moment@2.30.1"]


def made_up_lines() -> list[str]:
    pool = [f"{a} {b} {c}{d}." for a in A for b in B for c in C for d in D]
    return random.Random(5).sample(pool, len(pool))


def clean_line(line: str) -> str:
    text = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", line.lstrip()[2:])
    # a bracket with two capitalised words is taken for an author's name
    text = re.sub(r"\((?:[^()]*@[^()]*|#\d+|[0-9a-f]{7,40}|[A-Z][\w.'-]+ [A-Z][^()]*)\)?|(?:[Tt]hanks|by) @[\w-]+|@[\w-]+|\b[0-9a-f]{7,40}\b:?|\*\*|`|https?://\S+|<[^>]*>", "", text)
    return flat(text).strip(" ,;:()")


def changelog_lines() -> list[str]:
    import tarfile
    cache = WORK / "changelogs"
    cache.mkdir(parents=True, exist_ok=True)
    out, seen = [], set()
    for spec in PACKAGES:
        name = spec.replace("@", "-") + ".tgz"
        if not (cache / name).exists():
            subprocess.run(["npm", "pack", "--silent", "--ignore-scripts", spec], cwd=cache, check=True, capture_output=True)
        with tarfile.open(cache / name) as tar:
            member = next(m for m in tar.getmembers() if m.name.lower() == "package/changelog.md")
            body = tar.extractfile(member).read().decode("utf-8", "replace")
        for line in body.splitlines():
            if line.lstrip().startswith(("- ", "* ")):
                text = clean_line(line)
                if 40 <= len(text) <= 300 and text.lower() not in seen:
                    seen.add(text.lower())
                    out.append(text)
    if len(out) < TOTAL:
        raise SystemExit(f"STOP: only {len(out)} changelog lines")
    return random.Random(5).sample(out, len(out))


# ---------- processes ----------

def env(box: Path, **extra: str) -> dict[str, str]:
    base = {"PATH": os.environ["PATH"], "HOME": str(box / "home"), "HIPPO_HOME": str(box / "global"),
            "HIPPO_SKIP_AUTO_INTEGRATIONS": "1", "HIPPO_SKIP_SCHEDULE": "1", "HIPPO_MODEL_CACHE": str(MODEL),
            "HIPPO_QUERY_EMBED_TIMEOUT_MS": "60000"}
    return {**base, **extra}


def reading(box: Path, now: str) -> dict[str, str]:
    """A read that changes nothing in the store, at the same clock for both arms; debug, to see a skipped model."""
    return env(box, HIPPO_READ_ONLY="1", HIPPO_FAKE_NOW=now, HIPPO_LOG="debug")


def later() -> str:
    return (datetime.now(timezone.utc) + timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def check_stderr(err: str, what: str) -> None:
    found = re.search(r"fell back to BM25|BM25 only|did not load|meaning skipped|reranker unavailable", err)
    if found:
        raise SystemExit(f"STOP {what}: the search model failed: {err[max(0, found.start() - 200):found.start() + 600]}")


def hippo(arm: str, box: Path, *args: str, e: dict | None = None, stdin: str | None = None, cwd: str = "proj",
          node: tuple[str, ...] = ()) -> str:
    r = subprocess.run(["node", *node, str(pkg(arm) / "bin/hippo.js"), *args], cwd=box / cwd, env=e or env(box),
                       input=stdin if stdin is not None else "", capture_output=True, text=True, timeout=1200)
    if r.returncode != 0:
        raise SystemExit(f"STOP {arm} {args[:3]}: exit {r.returncode}\n{r.stdout[-800:]}\n{r.stderr[-1200:]}")
    check_stderr(r.stderr, f"{arm} {args[:3]}")
    return r.stdout


def sql(db: Path, query: str, args: tuple = ()) -> list:
    con = sqlite3.connect(db)
    try:
        out = con.execute(query, args).fetchall()
        con.commit()
    finally:
        con.close()
    return out


def stored(box: Path) -> dict[str, str]:
    """id to text, over the project store and the global one."""
    out = {}
    for db in (box / "proj/.hippo/hippo.db", box / "global/hippo.db"):
        if db.exists():
            out.update(dict(sql(db, "select id, content from memories")))
    return out


# ---------- stores ----------

def aside(path: Path) -> None:
    """Out of the way under a new name beside its folder; nothing is thrown away."""
    if path.exists():
        kept = WORK / "aside"
        kept.mkdir(parents=True, exist_ok=True)
        path.rename(kept / f"{len(list(kept.iterdir())):03d}-{path.name}")


def new_box(box: Path) -> None:
    aside(box)
    for d in ("proj", "home", "global"):
        (box / d).mkdir(parents=True)
    subprocess.run(["git", "init", "-q"], cwd=box / "proj", env=env(box), check=True)
    hippo("T", box, "init", "--no-hooks", "--no-schedule", "--no-learn")


def _import(box: Path, name: str, texts: list[str], extra: tuple[str, ...]) -> None:
    path = box / f"{name}.md"
    path.write_text("".join(f"- {t}\n" for t in texts), encoding="utf-8")
    hippo("T", box, "import", "--markdown", str(path), *extra)


def add_case_notes(box: Path, db: Path, notes: list[str], extra: tuple[str, ...]) -> None:
    """Import, then `remember` for the notes the importer left out; each must be stored once, as written."""
    if not notes:
        return
    _import(box, "cases", notes, extra)
    have = {flat(r[0]) for r in sql(db, "select content from memories")}
    short = [n for n in notes if n not in have]
    print(f"case notes the import left out, added with remember: {len(short)}", flush=True)
    for n in short:
        hippo("T", box, "remember", "--force", *extra, "--", n)
    texts = [flat(r[0]) for r in sql(db, "select content from memories")]
    wrong = [n for n in notes if texts.count(n) != 1]
    if wrong:
        raise SystemExit(f"STOP: {len(wrong)} case notes are not stored exactly once, first: {wrong[0]!r}")


def fill(box: Path, db: Path, filler: list[str], total: int) -> None:
    rest = iter(filler)
    taken: list[str] = []
    for round_ in range(12):
        need = total - sql(db, "select count(*) from memories")[0][0]
        if need <= 0:
            break
        batch = [t for _, t in zip(range(need), rest)]
        taken += batch
        _import(box, f"fill{round_}", batch, ())
    rows = sql(db, "select count(*) from memories")[0][0]
    if rows != total:
        raise SystemExit(f"STOP: the store holds {rows} rows, not {total}")


def vectors(db: Path) -> tuple[int, int]:
    """(rows of the store, rows with a vector)"""
    rows = sql(db, "select count(*) from memories")[0][0]
    with_vec = sql(db, "select count(*) from memories where id in (select memory_id from memory_vectors)")[0][0]
    return rows, with_vec


def build_full(box: Path, cases: list[dict], filler: list[str]) -> None:
    """Stores A and B: every case note and filler up to TOTAL, all with vectors."""
    new_box(box)
    db = box / "proj/.hippo/hippo.db"
    add_case_notes(box, db, case_notes(cases), ())
    fill(box, db, filler, TOTAL)
    hippo("T", box, "embed")
    rows, with_vec = vectors(db)
    print(f"store {box.name}: {rows} rows, {with_vec} with a vector", flush=True)
    if with_vec != rows:
        raise SystemExit("STOP: a row has no vector")


def build_global_unembedded(box: Path, cases: list[dict]) -> None:
    """Store G: TOTAL filler notes with vectors in the project, the case notes in a global store never embedded."""
    new_box(box)
    db, gdb = box / "proj/.hippo/hippo.db", box / "global/hippo.db"
    fill(box, db, made_up_lines(), TOTAL)
    hippo("T", box, "embed")
    config = box / "global/config.json"
    before = config.read_text(encoding="utf-8") if config.exists() else None
    config.write_text(json.dumps({**json.loads(before or "{}"), "embeddings": {"enabled": False}}), encoding="utf-8")
    add_case_notes(box, gdb, case_notes(cases), ("--global",))
    if before is None:
        aside(config)
    else:
        config.write_text(before, encoding="utf-8")
    rows, with_vec = vectors(db)
    grows, gvec = vectors(gdb)
    index = sql(gdb, "select key from meta where key = 'embedding_model'")
    print(f"store {box.name}: project {rows} rows, {with_vec} with a vector; global {grows} rows, {gvec} with a vector", flush=True)
    if with_vec != rows or gvec != 0 or index:
        raise SystemExit("STOP: store G is not as marks.md says")


def build_half(box: Path, full: Path, cases: list[dict]) -> None:
    """Store H: store A, with no vector for any V note and for enough filler to make half of the store."""
    copy(full, box)
    db = box / "proj/.hippo/hippo.db"
    rows = sql(db, "select id, content from memories order by content")
    v_notes = {flat(c["note"]) for c in cases if c["kind"] == "V"}
    all_notes = set(case_notes(cases))
    bare = [i for i, t in rows if flat(t) in v_notes]
    filler = [i for i, t in rows if flat(t) not in all_notes]
    bare += random.Random(5).sample(filler, len(rows) // 2 - len(bare))
    for mem in bare:
        sql(db, "delete from memory_vectors where memory_id = ?", (mem,))
    total, with_vec = vectors(db)
    print(f"store {box.name}: {total} rows, {with_vec} with a vector, V notes without one: {len(v_notes)}", flush=True)
    if total - with_vec != total // 2:
        raise SystemExit("STOP: store H does not hold half of its rows without a vector")


def copy(src: Path, dst: Path) -> None:
    aside(dst)
    shutil.copytree(src, dst, symlinks=True)


# ---------- what a person sees ----------

HEADER = re.compile(r"^Found (\d+) memor", re.M)
ROW = re.compile(r"^--- ([A-Za-z]+_[0-9a-f]+) \[", re.M)


def parse_recall(out: str, texts: dict[str, str]) -> list[str]:
    head = HEADER.search(out)
    ids = ROW.findall(out)
    if head is None:
        if ids or not out.startswith("No memories"):
            raise SystemExit(f"STOP: a recall reply this test cannot read: {out[:300]!r}")
        return []
    if int(head[1]) != len(ids) or any(i not in texts for i in ids):
        raise SystemExit(f"STOP: the reply says {head[1]} notes, {len(ids)} rows were read: {out[:300]!r}")
    return [texts[i] for i in ids]


def parse_hook(out: str) -> tuple[int, int]:
    """(notes, characters) that the prompt hook adds: its bullet lines, checked against its own counts."""
    if not out.strip():
        return 0, 0
    text = json.loads(out)["hookSpecificOutput"]["additionalContext"]
    bullets = sum(line.startswith("- ") for line in text.splitlines())
    said = [int(n) for n in re.findall(r"^## .*\((\d+) entr", text, re.M)]
    if not said or sum(said) != bullets:
        raise SystemExit(f"STOP: hook reply with {bullets} bullet lines and counts {said}: {text[:600]!r}")
    return bullets, len(text)


def guarded(arm: str, box: Path, mark: Path, e: dict, args: list[str], stdin: str | None = None) -> tuple[str, bool]:
    """One run of the arm's own bin, and whether it loaded the model's native library."""
    out = hippo(arm, box, *args, e={**e, "RANK_GUARD_FILE": str(mark)}, stdin=stdin, node=("--import", str(HERE / "guard.mjs")))
    return out, mark.read_text(encoding="utf-8") == "model"


def recall_call(box: Path, case: dict) -> tuple[list[str], str | None]:
    return ["recall", "--", case["q"]], None


def hook_call(box: Path, case: dict) -> tuple[list[str], str | None]:
    payload = {"prompt": case["q"], "session_id": f"rank-{case['id']}", "hook_event_name": "UserPromptSubmit",
               "cwd": str(box / "proj")}
    args = ["context", "--pinned-only", "--include-recent", "5", "--format", "additional-context"]
    return args, json.dumps(payload)


def wordless(arm: str, cases: list[dict], module: str, name: str) -> set[str]:
    """Cases for whose question the arm's own term function finds nothing, so that no model is needed."""
    code = ("import fs from 'node:fs'; import { pathToFileURL } from 'node:url';"
            "const [mod, name, file] = process.argv.slice(1);"
            "const fn = (await import(pathToFileURL(mod).href))[name];"
            "const cases = JSON.parse(fs.readFileSync(file, 'utf8'));"
            "console.log(JSON.stringify(cases.filter((c) => [...fn(c.q)].length === 0).map((c) => c.id)));")
    listed = WORK / f"terms-{arm}.json"
    listed.parent.mkdir(parents=True, exist_ok=True)
    listed.write_text(json.dumps(cases), encoding="utf-8")
    r = subprocess.run(["node", "--input-type=module", "-e", code, "--", str(pkg(arm) / module), name, str(listed)],
                       capture_output=True, text=True)
    if r.returncode != 0:
        raise SystemExit(f"STOP {arm}: cannot read the term function {name}: {r.stderr[-800:]}")
    return set(json.loads(r.stdout))


def phase(arm: str, box: Path, cases: list[dict], now: str, call, workers: int, spared: set[str]) -> list[str]:
    """Every case once through `call`; a call that did not use the model is run again, the last times alone."""
    marks = box.parent / "marks"
    marks.mkdir(parents=True, exist_ok=True)

    def once(case: dict) -> str | None:
        args, stdin = call(box, case)
        out, used = guarded(arm, box, marks / f"{arm}-{case['id']}", reading(box, now), args, stdin)
        return out if used or case["id"] in spared else None

    with ThreadPoolExecutor(workers) as pool:
        outs = list(pool.map(once, cases))
    again = [i for i, out in enumerate(outs) if out is None]
    if again:
        print(f"{arm}: {len(again)} of {len(cases)} calls did not use the model, running them again", flush=True)
    for i in again:
        for _ in range(8):
            outs[i] = once(cases[i])
            if outs[i] is not None:
                break
        if outs[i] is None:
            raise SystemExit(f"STOP {arm}: case {cases[i]['id']} ran without the model each time (machine too slow, or no model)")
    return outs


def answers(arm: str, run: Path, cases: list[dict], now: str) -> list[dict]:
    texts = stored(run)
    plain = phase(arm, run, cases, now, recall_call, WORKERS, wordless(arm, cases, "dist/base/util/tokenize.js", "queryTokenize"))
    hooks = phase(arm, run, cases, now, hook_call, HOOK_WORKERS,
                  wordless(arm, cases, "dist/base/rank/prompt-recall.js", "promptSearchTerms"))
    rows = []
    for case, recall, hook in zip(cases, plain, hooks):
        shown = parse_recall(recall, texts)
        top = shown[:5]
        note = flat(case.get("note") or "")
        place = next((i + 1 for i, t in enumerate(top) if flat(t) == note), None) if note else None
        notes, chars = parse_hook(hook)
        rows.append({"top5": top, "place": place, "shown": len(shown), "shown_chars": len(recall), "hook": notes,
                     "hook_chars": chars, "shown_all": shown, "hook_text": hook})
    return rows


def control(arm: str, pristine: Path, cases: list[dict], now: str, rows: list[dict], needed: tuple[str, ...]) -> None:
    """Without the store's vectors, a recall must answer some question otherwise, and the hook too where `needed` says so.
    Where no case note has a vector, the hook can answer the same, and only the per-call guard speaks for it."""
    run = pristine.parent / "bare"
    copy(pristine, run)
    for db in (run / "proj/.hippo/hippo.db", run / "global/hippo.db"):
        if db.exists():
            sql(db, "delete from memory_vectors")
    texts = stored(run)
    differs = {"recall": 0, "hook": 0}
    step = max(1, len(cases) // 20)
    for i in range(0, len(cases), step):
        for name, call in (("recall", recall_call), ("hook", hook_call)):
            args, stdin = call(run, cases[i])
            out = hippo(arm, run, *args, e=reading(run, now), stdin=stdin)
            was = rows[i]["shown_all"] if name == "recall" else rows[i]["hook_text"]
            differs[name] += (parse_recall(out, texts) if name == "recall" else out) != was
    print(f"{arm} without vectors: {differs['recall']} recalls and {differs['hook']} hook replies differ", flush=True)
    if not all(differs[name] for name in needed):
        raise SystemExit(f"STOP {arm}: the answers are the same without vectors, so the vectors were not in use: {differs}")


def ask_arm(arm: str, pristine: Path, cases: list[dict], now: str, part: str) -> list[dict]:
    """A fresh copy at one path for every arm, so that the folder's path weighs the same."""
    run = pristine.parent / "run"
    copy(pristine, run)
    rows = answers(arm, run, cases, now)
    control(arm, pristine, cases, now, rows, ("recall", "hook") if part in ("A", "B") else ("recall",))
    for row in rows:
        del row["hook_text"]
    return rows


def write(name: str, data: dict) -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / f"{name}.json").write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")


def fail_usage(msg: str) -> None:
    print(msg, file=sys.stderr)
    raise SystemExit(2)
