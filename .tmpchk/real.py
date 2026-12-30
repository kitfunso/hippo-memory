"""Real agents on their normal screen, stand-in model: say a decision, get the reply, wait, kill -9. Is the decision in the store?"""
import os, sqlite3, subprocess, sys, time
import kit

WAIT = 6
TRIES = int(os.environ.get('TRIES', '3'))
FLAGS = {'codex': ['--dangerously-bypass-hook-trust']}
HOOK = {'claude': 'claude-code', 'codex': 'codex', 'copilot': 'copilot'}


def notes(box):
    found = []
    for d in (box.proj, box.home):
        f = d + '/.hippo/hippo.db'
        if os.path.exists(f):
            db = sqlite3.connect(f, timeout=30)
            found += [(k, c[:80]) for k, c in db.execute('SELECT kind, content FROM memories') if '4417' in c]
            db.close()
    return found


def look(box, t0):
    import json
    print('  paths', box.paths[-6:])
    for base, _, files in os.walk(box.home):
        for f in files:
            full = os.path.join(base, f)
            if f == 'events.jsonl':
                for l in open(full, errors='replace'):
                    try:
                        e = json.loads(l)
                    except ValueError:
                        continue
                    print('   ev', str(e.get('timestamp'))[11:23], e.get('type'), json.dumps(e.get('data'))[:110])
            elif '/.hippo/' in full or '/hooks/' in full:
                print('   file', full[len(box.home):], os.path.getsize(full), round(os.path.getmtime(full) - t0, 1))
            if f.endswith('.log') and '/.hippo/' in full or '/logs/' in full:
                for l in open(full, errors='replace').read().splitlines()[-400:]:
                    if 'hook' in l.lower() or 'hippo' in l.lower():
                        print('   log', l[:230])
    print('   killed at', time.strftime('%H:%M:%S', time.gmtime()))


def one(name, turns):
    box = kit.Box()
    extra, tui, _, _ = kit.AGENTS[name](box)
    env = dict(box.env, HIPPO_HOME=box.home + '/.hippo', **extra)
    for cmd in ('hippo init --no-hooks --no-schedule --no-learn --no-embeddings', 'hippo hook install ' + HOOK[name]):
        p = subprocess.run(['sh', '-c', cmd], cwd=box.proj, env=env, capture_output=True, text=True, timeout=120)
        if p.returncode:
            print('  setup failed:', cmd, p.stdout[-300:], p.stderr[-300:])
    t0 = time.time()
    s = kit.Screen(box, tui + FLAGS.get(name, []), env)
    s.quiet(5, 60)
    s.type(kit.M1)
    ok = box.got1.wait(60)
    box.release.set()
    s.quiet(3, 40)
    if ok and turns == 2:
        s.type(kit.M2)
        ok = box.got2.wait(60)
        s.quiet(3, 40)
    time.sleep(WAIT)
    alive = s.p.poll() is None
    if not ok:
        print('  screen:', kit.plain(s.out)[-900:])
    box.kill(s.p)
    hit = notes(box)
    if os.environ.get('LOOK') or ok and alive and not any(k != 'raw' for k, _ in hit):
        print('  MISS %s: rows %s' % (name, hit))
        look(box, t0)
    box.server.shutdown()
    return ok, alive, hit


for name in sys.argv[1:]:
    for turns in map(int, os.environ.get('TURNS', '1,2').split(',')):
        rows = []
        for _ in range(TRIES):
            try:
                rows.append(one(name, turns))
            except Exception as e:
                print('  ERROR', name, repr(e)[:300])
        good = [r for r in rows if r[0] and r[1]]
        kept = [r for r in good if any(k != 'raw' for k, _ in r[2])]
        print('RESULT %s, killed %d s after reply %d: chats that ran %d of %d, decision kept in %d | %s' % (
            name, WAIT, turns, len(good), TRIES, len(kept), rows[-1][2] if rows else ''), flush=True)
