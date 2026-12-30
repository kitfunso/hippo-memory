"""Type two messages into an agent, kill it mid-reply, and see what is on disk."""
import fcntl, json, os, pty, re, shutil, signal, sqlite3, struct, subprocess, sys, tempfile, termios, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

M1 = 'We decided to use port 4417 for the preview server'
M2 = 'always run the linter before a commit'
REPLY = 'Noted. I will carry on with the work.'
NEVER = 'this text was never typed by anyone 8812'
BINS = [os.path.expanduser(p) for p in ('~/h/node_modules/.bin', '~/a/node_modules/.bin', '~/hv/bin')]
PATH = ':'.join(BINS) + ':' + os.environ['PATH']


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.0'

    def log_message(self, *a):
        pass

    def send(self, data, kind='application/json'):
        self.send_response(200)
        self.send_header('content-type', kind)
        self.send_header('content-length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self.send(json.dumps({'object': 'list', 'data': [{'id': 'test-model', 'object': 'model'}]}).encode())

    def do_HEAD(self):
        self.send(b'')

    def sse(self, events, named):
        out = ''
        for e in events:
            if named:
                out += 'event: %s\n' % e['type']
            out += 'data: %s\n\n' % json.dumps(e)
        if not named:
            out += 'data: [DONE]\n\n'
        self.send(out.encode(), 'text/event-stream')

    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get('content-length') or 0)).decode('utf-8', 'replace')
        box = self.server.box
        path = self.path.split('?')[0]
        box.paths.append(path)
        try:
            body = json.loads(raw)
        except ValueError:
            return self.send(b'{}')
        if 'count_tokens' in path:
            return self.send(b'{"input_tokens":100}')
        if M2 in raw:
            box.got2.set()
            box.release.wait(600)
            return
        time.sleep(float(os.environ.get('DELAY', '0')))
        model, stream = body.get('model'), body.get('stream')
        if path.endswith('/messages'):
            msg = {'id': 'msg_1', 'type': 'message', 'role': 'assistant', 'model': model,
                   'content': [{'type': 'text', 'text': REPLY}], 'stop_reason': 'end_turn', 'stop_sequence': None,
                   'usage': {'input_tokens': 100, 'output_tokens': 10}}
            if not stream:
                self.send(json.dumps(msg).encode())
            else:
                self.sse([{'type': 'message_start', 'message': dict(msg, content=[], stop_reason=None)},
                          {'type': 'content_block_start', 'index': 0, 'content_block': {'type': 'text', 'text': ''}},
                          {'type': 'content_block_delta', 'index': 0, 'delta': {'type': 'text_delta', 'text': REPLY}},
                          {'type': 'content_block_stop', 'index': 0},
                          {'type': 'message_delta', 'delta': {'stop_reason': 'end_turn', 'stop_sequence': None},
                           'usage': {'output_tokens': 10}},
                          {'type': 'message_stop'}], True)
        elif path.endswith('/chat/completions'):
            usage = {'prompt_tokens': 100, 'completion_tokens': 10, 'total_tokens': 110}
            base = {'id': 'c1', 'created': int(time.time()), 'model': model}
            if not stream:
                self.send(json.dumps(dict(base, object='chat.completion', usage=usage, choices=[
                    {'index': 0, 'message': {'role': 'assistant', 'content': REPLY}, 'finish_reason': 'stop'}])).encode())
            else:
                base['object'] = 'chat.completion.chunk'
                self.sse([dict(base, choices=[{'index': 0, 'delta': {'role': 'assistant', 'content': REPLY},
                                               'finish_reason': None}]),
                          dict(base, choices=[{'index': 0, 'delta': {}, 'finish_reason': 'stop'}]),
                          dict(base, choices=[], usage=usage)], False)
        elif path.endswith('/responses'):
            part = {'type': 'output_text', 'text': REPLY, 'annotations': []}
            item = {'type': 'message', 'id': 'm1', 'role': 'assistant', 'status': 'completed', 'content': [part]}
            done = {'id': 'r1', 'object': 'response', 'created_at': int(time.time()), 'model': model,
                    'status': 'completed', 'output': [item],
                    'usage': {'input_tokens': 100, 'input_tokens_details': {'cached_tokens': 0}, 'output_tokens': 10,
                              'output_tokens_details': {'reasoning_tokens': 0}, 'total_tokens': 110}}
            if not stream:
                return self.send(json.dumps(done).encode())
            at = {'item_id': 'm1', 'output_index': 0, 'content_index': 0}
            events = [{'type': 'response.created', 'response': dict(done, status='in_progress', output=[])},
                      {'type': 'response.output_item.added', 'output_index': 0,
                       'item': dict(item, status='in_progress', content=[])},
                      dict(at, type='response.content_part.added', part=dict(part, text='')),
                      dict(at, type='response.output_text.delta', delta=REPLY),
                      dict(at, type='response.output_text.done', text=REPLY),
                      dict(at, type='response.content_part.done', part=part),
                      {'type': 'response.output_item.done', 'output_index': 0, 'item': item},
                      {'type': 'response.completed', 'response': done}]
            self.sse([dict(e, sequence_number=i) for i, e in enumerate(events)], True)
        else:
            self.send(b'{}')
            return
        if M1 in raw:
            box.got1.set()


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w') as f:
        f.write(text)


class Box:
    def __init__(self):
        self.dir = os.path.realpath(tempfile.mkdtemp(prefix='t-'))
        self.home, self.proj = self.dir + '/home', self.dir + '/proj'
        for d in (self.home, self.proj, self.dir + '/tmp'):
            os.makedirs(d)
        self.got1, self.got2, self.release, self.paths = threading.Event(), threading.Event(), threading.Event(), []
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.server.daemon_threads = True
        self.server.box = self
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = 'http://127.0.0.1:%d' % self.server.server_port
        self.env = {'PATH': PATH, 'HOME': self.home, 'TMPDIR': self.dir + '/tmp', 'TERM': 'xterm-256color',
                    'LANG': 'C.UTF-8'}
        subprocess.run(['git', 'init', '-q'], cwd=self.proj, check=True)

    def procs(self):
        hits = []
        for pid in filter(str.isdigit, os.listdir('/proc')):
            try:
                with open('/proc/%s/environ' % pid, 'rb') as f:
                    if ('HOME=' + self.home).encode() + b'\0' in f.read():
                        hits.append(int(pid))
            except OSError:
                pass
        return hits

    def kill(self, p):
        names = []
        for pid in self.procs():
            try:
                names.append(open('/proc/%d/comm' % pid).read().strip())
            except OSError:
                pass
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        for _ in range(5):
            for pid in self.procs():
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            time.sleep(0.3)
        p.wait()
        print('  kill -9 sent to:', names, 'left alive:', len(self.procs()))


# Each setup returns (env, tui command, headless command for turn 1, headless command for turn 2).
def claude(b):
    write(b.home + '/.claude.json', json.dumps({
        'hasCompletedOnboarding': True, 'theme': 'dark',
        'customApiKeyResponses': {'approved': ['not-a-key'], 'rejected': []},
        'projects': {b.proj: {'hasTrustDialogAccepted': True, 'hasCompletedProjectOnboarding': True}}}))
    env = {'ANTHROPIC_BASE_URL': b.url, 'ANTHROPIC_API_KEY': 'not-a-key', 'DISABLE_AUTOUPDATER': '1',
           'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC': '1'}
    m = ['--model', 'claude-sonnet-4-5']
    return env, ['claude'] + m, ['claude', '-p', M1] + m, ['claude', '-p', '--continue', M2] + m


def codex(b):
    write(b.home + '/.codex/config.toml',
          'model = "test-model"\nmodel_provider = "fake"\ncheck_for_update_on_startup = false\n\n'
          '[model_providers.fake]\nname = "fake"\nbase_url = "%s/v1"\nenv_key = "FAKE_KEY"\nwire_api = "responses"\n\n'
          '[projects."%s"]\ntrust_level = "trusted"\n' % (b.url, b.proj))
    return ({'FAKE_KEY': 'not-a-key'}, ['codex'], ['codex', 'exec', M1], ['codex', 'exec', 'resume', '--last', M2])


def copilot(b):
    write(b.home + '/.copilot/config.json', json.dumps({'trusted_folders': [b.proj], 'trustedFolders': [b.proj]}))
    env = {'COPILOT_OFFLINE': 'true', 'COPILOT_PROVIDER_BASE_URL': b.url + '/v1', 'COPILOT_PROVIDER_TYPE': 'openai',
           'COPILOT_PROVIDER_API_KEY': 'not-a-key', 'COPILOT_MODEL': 'test-model', 'COPILOT_AUTO_UPDATE': 'false'}
    return (env, ['copilot'], ['copilot', '-p', M1, '--allow-all-tools'],
            ['copilot', '--continue', '-p', M2, '--allow-all-tools'])


def pi(b):
    write(b.home + '/.pi/agent/models.json', json.dumps({'providers': {'fake': {
        'baseUrl': b.url + '/v1', 'api': 'openai-completions', 'apiKey': 'not-a-key',
        'models': [{'id': 'test-model'}]}}}))
    write(b.home + '/.pi/agent/settings.json', json.dumps({'defaultProvider': 'fake', 'defaultModel': 'test-model'}))
    return ({'PI_SKIP_VERSION_CHECK': '1'}, ['pi'], ['pi', '-p', M1], ['pi', '-p', '-c', M2])


def opencode(b):
    write(b.home + '/.config/opencode/opencode.json', json.dumps({
        '$schema': 'https://opencode.ai/config.json', 'model': 'fake/test-model', 'autoupdate': False,
        'provider': {'fake': {'npm': '@ai-sdk/openai-compatible', 'name': 'fake',
                              'options': {'baseURL': b.url + '/v1', 'apiKey': 'not-a-key'},
                              'models': {'test-model': {'name': 'test-model'}}}}}))
    return ({'OPENCODE_DISABLE_AUTOUPDATE': '1'}, ['opencode'], ['opencode', 'run', M1], ['opencode', 'run', '-c', M2])


def openclaw(b):
    write(b.home + '/.openclaw/openclaw.json', json.dumps({
        'gateway': {'mode': 'local'},
        'agents': {'defaults': {'model': {'primary': 'fake/test-model'}, 'workspace': b.proj, 'skipBootstrap': True}},
        'models': {'providers': {'fake': {'baseUrl': b.url + '/v1', 'apiKey': 'not-a-key', 'api': 'openai-completions',
                                          'models': [{'id': 'test-model', 'name': 'test-model'}]}}}}))
    run = ['openclaw', 'agent', '--local', '--session-id', 'check-session-1', '--message']
    return ({}, ['openclaw', 'tui', '--local'], run + [M1], run + [M2])


def hermes(b):
    write(b.home + '/.hermes/config.yaml',
          'model:\n  provider: custom\n  default: test-model\n  base_url: %s/v1\n  api_key: not-a-key\n'
          '  context_length: 128000\n' % b.url)
    write(b.home + '/.hermes/.env', 'OPENAI_API_KEY=not-a-key\n')
    return ({}, ['hermes'], ['hermes', 'chat', '-q', M1], ['hermes', 'chat', '--continue', '-q', M2])


AGENTS = {f.__name__: f for f in (claude, codex, copilot, pi, opencode, openclaw, hermes)}


def plain(data):
    t = re.sub(r'\x1b\[[0-9;?<>=]*[a-zA-Z~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[>=()78][0-9A-Za-z]?', ' ',
               data.decode('utf-8', 'replace'))
    return re.sub(r'\s+', ' ', t)


class Screen:
    def __init__(self, box, cmd, env):
        self.out, self.last = b'', time.time()
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 50, 160, 0, 0))
        self.fd = master
        self.p = subprocess.Popen(cmd, cwd=box.proj, env=env, stdin=slave, stdout=slave, stderr=slave,
                                  start_new_session=True,
                                  preexec_fn=lambda: fcntl.ioctl(0, termios.TIOCSCTTY, 0))
        os.close(slave)
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        while True:
            try:
                data = os.read(self.fd, 4096)
            except OSError:
                return
            if not data:
                return
            # answer the terminal questions a TUI asks at start
            for ask, answer in ((b'\x1b[6n', b'\x1b[1;1R'), (b'\x1b[c', b'\x1b[?1;2c')):
                if ask in data:
                    os.write(self.fd, answer)
            self.out += data
            self.last = time.time()

    def quiet(self, secs=4, limit=60):
        end = time.time() + limit
        time.sleep(2)
        while time.time() < end and (not self.out or time.time() - self.last < secs):
            time.sleep(0.2)

    def type(self, text):
        os.write(self.fd, text.encode())
        time.sleep(1.5)
        os.write(self.fd, b'\r')


def tui_try(box, cmd, env):
    s = Screen(box, cmd, env)
    s.quiet(5, 60)
    s.type(M1)
    ok = box.got1.wait(60)
    if ok:
        s.quiet()
        s.type(M2)
        ok = box.got2.wait(60)
        time.sleep(2)
    if not ok:
        print('  screen:', plain(s.out)[-1500:])
    print('  process alive before kill:', s.p.poll() is None)
    box.kill(s.p)
    return ok


def headless_try(box, first, second, env):
    r = subprocess.Popen(first, cwd=box.proj, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                         stderr=subprocess.STDOUT, start_new_session=True)
    try:
        out = r.communicate(timeout=120)[0]
    except subprocess.TimeoutExpired:
        box.kill(r)
        out = r.communicate()[0]
    print('  turn 1 exit', r.returncode, 'reply asked:', box.got1.is_set(), plain(out)[-900:])
    if not box.got1.is_set():
        return False
    log = open(box.dir + '/turn2.out', 'wb')
    p = subprocess.Popen(second, cwd=box.proj, env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                         start_new_session=True)
    ok = box.got2.wait(90)
    time.sleep(2)
    if not ok:
        print('  turn 2 output:', plain(open(box.dir + '/turn2.out', 'rb').read())[-900:])
    print('  process alive before kill:', p.poll() is None)
    box.kill(p)
    os.remove(box.dir + '/turn2.out')
    return ok


def sqlite_hits(path):
    d = tempfile.mkdtemp()
    for ext in ('', '-wal', '-shm'):
        if os.path.exists(path + ext):
            shutil.copy(path + ext, d + '/db' + ext)
    found = {}
    db = sqlite3.connect(d + '/db')
    db.text_factory = lambda x: x.decode('utf-8', 'replace')
    for (t,) in db.execute("select name from sqlite_master where type='table'").fetchall():
        try:
            for row in db.execute('select * from "%s"' % t):
                s = ' '.join(x.decode('utf-8', 'replace') if isinstance(x, bytes) else str(x) for x in row)
                for n, m in ((1, M1), (2, M2)):
                    if m in s:
                        found.setdefault(t, set()).add(n)
        except sqlite3.Error:
            pass
    db.close()
    shutil.rmtree(d)
    return found


def search(box):
    hits, total = [], 0
    for root, _, files in os.walk(box.dir):
        for name in files:
            path = os.path.join(root, name)
            if os.path.islink(path) or not os.path.isfile(path) or os.path.getsize(path) > 3e8:
                continue
            total += 1
            data = open(path, 'rb').read()
            assert NEVER.encode() not in data
            is_db = data[:16] == b'SQLite format 3\x00'
            seen = {n for n, m in ((1, M1), (2, M2)) if m.encode() in data}
            rows = sqlite_hits(path) if is_db else {}
            if is_db:
                seen = set().union(seen, *rows.values()) if rows else seen
            if not seen:
                continue
            rel = path[len(box.dir) + 1:]
            kind = 'sqlite' if is_db else 'sqlite-wal' if name.endswith('-wal') else 'other'
            if kind == 'other':
                try:
                    for line in data.decode().splitlines():
                        if line.strip():
                            json.loads(line)
                    kind = 'jsonl' if name.endswith('.jsonl') else 'json lines'
                except ValueError:
                    try:
                        json.loads(data)
                        kind = 'json'
                    except ValueError:
                        kind = 'text/binary'
            print('  HIT %s | %s | message1=%s message2=%s%s' % (
                rel, kind, 1 in seen, 2 in seen,
                ' | tables ' + str({k: sorted(v) for k, v in rows.items()}) if rows else ''))
            hits.append((path, rel, kind))
            if kind.startswith('json'):
                for line in data.decode('utf-8', 'replace').splitlines():
                    if M1 in line or M2 in line:
                        print('     line:', line[:500])
    print('  files searched:', total, '| files with a hit:', len(hits), '| control text never typed: 0 hits')
    return hits


def reader(path, label, scripted=False):
    d = tempfile.mkdtemp(prefix='r-')
    env = {'PATH': PATH, 'HOME': d, 'HIPPO_HOME': d + '/.hippo', 'HIPPO_SKIP_EMBEDDER_INSTALL': '1',
           'HIPPO_SKIP_AUTO_INTEGRATIONS': '1'}
    if scripted:
        env['HIPPO_CAPTURE_SCRIPTED'] = '1'
    os.makedirs(d + '/p')

    def sh(*c):
        p = subprocess.run(c, cwd=d + '/p', env=env, capture_output=True, text=True, errors='replace', timeout=120)
        return (p.stdout + p.stderr).strip()

    sh('git', 'init', '-q')
    sh('hippo', 'init', '--no-hooks', '--no-schedule', '--no-learn', '--no-embeddings')
    out = sh('hippo', 'capture', '--last-session', '--transcript', path)
    print('  READER %s scripted=%s: %s' % (label, scripted, out[:700]))
    rows = []
    for f in (d + '/p/.hippo/hippo.db', d + '/.hippo/hippo.db'):
        if os.path.exists(f):
            db = sqlite3.connect(f)
            rows += db.execute('select kind, content from memories').fetchall()
            db.close()
    for k, c in rows:
        print('     saved: kind=%s | %s' % (k, c[:300].replace('\n', ' / ')))
    print('     rows saved: %d, message1 in them=%s, message2 in them=%s' % (
        len(rows), any(M1 in c for _, c in rows), any(M2 in c for _, c in rows)))


def controls():
    print('=== reader controls')
    d = tempfile.mkdtemp()
    write(d + '/good.jsonl', ''.join(json.dumps({'role': 'user', 'content': m}) + '\n' for m in (M1, M2)))
    write(d + '/bad.jsonl', 'not a chat file\n')
    reader(d + '/good.jsonl', 'hand-made file, must save')
    reader(d + '/bad.jsonl', 'junk file, must save nothing')


def run(name):
    for mode in ('tui', 'headless'):
        print('=== %s | try: %s' % (name, mode))
        box = Box()
        try:
            extra, tui, first, second = AGENTS[name](box)
            env = dict(box.env, **extra)
            ok = tui_try(box, tui, env) if mode == 'tui' else headless_try(box, first, second, env)
            print('  server saw message1=%s message2=%s | request paths %s' % (
                box.got1.is_set(), box.got2.is_set(), sorted(set(box.paths))))
            hits = search(box)
            for path, rel, kind in hits[:8]:
                reader(path, rel)
                if mode == 'headless' and kind.startswith('json'):
                    reader(path, rel, True)
        except Exception as e:
            import traceback
            traceback.print_exc(file=sys.stdout)
            ok = False
        finally:
            box.release.set()
            box.server.shutdown()
        print('=== %s | %s result: %s' % (name, mode, 'both messages reached the server' if ok else 'FAILED'))
        if ok:
            return


