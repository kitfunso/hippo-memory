"""The prompt hook over 1,000 made-up notes and 40 lessons, for 120 made-up prompts. First run: the store, the hook with the switch off, and each question of the switch. With answers.jsonl: the hook gets each answer."""
import json, os, re, shutil, subprocess, sys, threading, time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
HERE, BUILD, OUT, W = Path(__file__).resolve().parent, sys.argv[1], Path("/tmp/out"), Path("/tmp/w")
TODAY = datetime(2026, 12, 20, 10, tzinfo=timezone.utc)
iso = lambda d: d.strftime("%Y-%m-%dT%H:%M:%S.000Z")
ago = lambda days, mins=0: iso(TODAY - timedelta(days=days, hours=1) + timedelta(minutes=mins))
LESSONS, PROMPTS = (json.loads((HERE / n).read_text()) for n in ("e-lessons.json", "e-prompts.json"))
lines = lambda f: [json.loads(x) for x in f.read_text().splitlines()]
save = lambda n, rows: (OUT / n).write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows))

def hippo(*args, now=iso(TODAY), stdin="", extra={}):
    env = {"PATH": os.environ["PATH"], "TZ": "UTC", "LANG": "C.UTF-8", "HOME": str(W / "home"), "HIPPO_HOME": str(W / "home/.hippo"), "HIPPO_SKIP_SCHEDULE": "1", "HIPPO_MODEL_CACHE": os.environ["HIPPO_MODEL_CACHE"], "HIPPO_FAKE_NOW": now, **extra}
    r = subprocess.run(["node", f"{BUILD}/bin/hippo.js", *args], cwd=W / "work", env=env, input=stdin, capture_output=True, text=True, timeout=300)
    if r.returncode: raise RuntimeError(f"hippo {args[0]} {r.returncode}: {r.stderr[-400:]}")
    return r.stdout
def config(**blocks):
    f = W / "work/.hippo/config.json"; have = json.loads(f.read_text()) if f.exists() else {}
    f.write_text(json.dumps({**have, **blocks}))
def pool(items, n, fn):
    with ThreadPoolExecutor(n) as p: return list(p.map(fn, items))
def full(l):
    w = l["when"]; return f"{l['lesson']} Applies when: {w['tool']}{', any version' if w['version'] == 'any' else ' ' + w['version']}, {w['task']}."
def hook(p, extra={}):
    body = {"session_id": "hook-" + p["id"], "transcript_path": "/tmp/none.jsonl", "cwd": str(W / "work"), "hook_event_name": "UserPromptSubmit", "prompt": p["prompt"]}
    t = time.monotonic(); out = hippo("context", "--pinned-only", "--include-recent", "5", "--format", "additional-context", stdin=json.dumps(body), extra={"HIPPO_READ_ONLY": "1", **extra})
    return (json.loads(out)["hookSpecificOutput"]["additionalContext"] if out.strip() else ""), round(1000 * (time.monotonic() - t))

known, seen = {}, []
class Desk(BaseHTTPRequestHandler):
    def do_POST(self):
        q = json.loads(self.rfile.read(int(self.headers["Content-Length"])))["messages"][0]["content"]; seen.append(q); a = known.get(q)
        data = json.dumps({"choices": [{"message": {"role": "assistant", "content": a}}]} if a else {"error": "asked later"}).encode()
        self.send_response(200 if a else 404); self.send_header("Content-Type", "application/json"); self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)
    def log_message(self, *_): pass
srv = ThreadingHTTPServer(("127.0.0.1", 0), Desk); threading.Thread(target=srv.serve_forever, daemon=True).start()
DESK = {"HIPPO_LLM_BASE_URL": f"http://127.0.0.1:{srv.server_port}/v1", "HIPPO_LLM_MODEL": "desk"}

if not (HERE / "answers.jsonl").exists():
    (W / "work").mkdir(parents=True); (W / "home").mkdir(); subprocess.run(["git", "init", "-q"], cwd=W / "work", check=True)
    hippo("init", "--no-hooks", "--no-schedule", "--no-learn", now=ago(125)); config(extraction={"enabled": False})
    rows = lines(HERE / "filler.jsonl")
    pool([(rows[(i * 389) % 1000]["text"], ago(120 - i * 118 // 1000, i % 9)) for i in range(1000)], 4, lambda j: hippo("remember", j[0], now=j[1]))
    pool(list(enumerate(LESSONS)), 4, lambda x: hippo("remember", full(x[1]), now=ago(1 + x[0], 40)))
    hippo("embed"); print(hippo("embed", "--status").strip())
    config(smallModel={"checkRecall": False}); off = []
    for p in PROMPTS: text, ms = hook(p); off.append({"id": p["id"], "text": text, "ms": ms})
    save("today.jsonl", off); config(smallModel={"checkRecall": True}); rows = []
    for p in PROMPTS:
        seen.clear(); text, ms = hook(p, DESK); rows.append({"id": p["id"], "question": seen[0] if seen else None, "late": text, "ms": ms})
    save("questions.jsonl", rows); print("questions", sum(bool(r["question"]) for r in rows), "hook ms, switch off:", sorted(r["ms"] for r in off)[::20])
    shutil.make_archive("/tmp/out/store", "gztar", W)
else:
    W.mkdir(); shutil.unpack_archive("/tmp/prev/out-0/store.tar.gz", W)
    qs = {r["id"]: r["question"] for r in lines(Path("/tmp/prev/out-0/questions.jsonl"))}
    ans = {r["id"]: r["answer"] for r in lines(HERE / "answers.jsonl")}; rows = []
    for p in PROMPTS:
        q = qs[p["id"]]; known.clear(); known.update({q: ans[p["id"]]} if q else {})
        for tries in range(1, 11):  # a slow start leaves out the search by meaning, and then the question is another one
            seen.clear(); text, ms = hook(p, DESK); same = seen[:1] == ([q] if q else [])
            if same: break
        rows.append({"id": p["id"], "text": text, "tries": tries, "same": same})
    save("checked.jsonl", rows); print("same question:", sum(r["same"] for r in rows), "of", len(rows), "tries:", sum(r["tries"] for r in rows))
