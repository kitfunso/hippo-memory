from __future__ import annotations

import json
import sys
import threading
import time

import pytest

import hippo
from hippo_cases import (recall_reply, same_path)


def test_outcome_marks_every_id_of_the_last_recall_in_one_call(fake, start, env):
    fake.answer("recall", out=recall_reply("mem_a", "mem_b"))
    fake.answer("outcome", out="Applied positive outcome to 2 memories\n")
    provider = start()
    provider.handle_tool_call("hippo_recall", {"query": "deploy"})
    assert json.loads(provider.handle_tool_call("hippo_outcome", {"good": True})) == {
        "result": "Applied positive outcome to 2 memories"}
    [call] = fake.calls("outcome")
    assert call["args"] == ["--good", "--id", "mem_a", "--id", "mem_b", "--global"]
    assert call["stdinKind"] == "devnull" and same_path(call["cwd"], env.home)
    assert "error" in json.loads(provider.handle_tool_call("hippo_outcome", {"good": False}))
    assert "error" in json.loads(provider.handle_tool_call("hippo_outcome", {"good": "yes"}))
    assert len(fake.calls("outcome")) == 1


def test_recall_passes_the_untrusted_field_through(fake, start):
    rows = [{"id": "mem_a", "content": "a", "untrusted": "connector"}, {"id": "mem_b", "content": "b"}]
    fake.answer("recall", out=json.dumps({"results": rows, "total": 2}))
    reply = json.loads(start().handle_tool_call("hippo_recall", {"query": "deploy"}))
    assert reply["results"] == rows


def test_a_note_keeps_its_line_ends_where_text_files_get_crlf(fake, monkeypatch):
    real = hippo.tempfile.TemporaryFile
    monkeypatch.setattr(
        hippo.tempfile, "TemporaryFile",
        lambda mode, newline=None, **kwargs: real(mode, newline="\r\n" if newline is None else newline, **kwargs))
    hippo.run_hippo("remember", ["--stdin"], stdin="one\ntwo")
    [call] = fake.calls("remember")
    assert call["stdin"] == "one\ntwo"


HOLDER_JS = r"""
const held = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 12000)'],
  { stdio: ['ignore', 'inherit', 'inherit'], detached: true });
require('fs').writeFileSync(process.env.HOLDER_PID, String(held.pid));
setTimeout(() => {}, 30000);
"""


def test_a_timed_out_call_returns_while_a_grandchild_holds_its_output_and_stdin_is_never_read(
        tmp_path, monkeypatch, started):
    script, pid_file = tmp_path / "holder.js", tmp_path / "holder.pid"
    script.write_text(HOLDER_JS, encoding="utf-8")
    monkeypatch.setenv("HIPPO_BIN", str(script))
    monkeypatch.setenv("HOLDER_PID", str(pid_file))
    monkeypatch.setitem(hippo.TIMEOUTS, "recall", 3)
    threads = set(threading.enumerate())
    began = time.monotonic()
    assert hippo.run_hippo("recall", [], text="x", stdin="x" * 4_000_000) is None
    assert time.monotonic() - began < 3 + hippo.KILL_GRACE_S + 5
    assert pid_file.exists()
    [entry] = started
    assert entry.proc.returncode is not None
    assert all(pipe is None or pipe.closed for pipe in (entry.proc.stdin, entry.proc.stdout, entry.proc.stderr))
    assert set(threading.enumerate()) <= threads


@pytest.mark.parametrize("name", ["hippo.cmd.", "hippo.cmd. .", "HIPPO.CMD", "hippo.bat", "hippo.com",
                                  "hippo.cmd::$DATA", "hippo.cmd:x.exe", "hippo.cmd:.exe", "hippo",
                                  "hippo.js.", "HIPPO.JS. .", "HIPPO.EXE."])
def test_windows_refuses_disallowed_launchers(name, tmp_path, monkeypatch, started):
    monkeypatch.setenv("HIPPO_BIN", str(tmp_path / name))
    monkeypatch.setattr(sys, "platform", "win32")
    with pytest.raises(ValueError):
        hippo.launcher()
    assert hippo.run_hippo("recall", [], text="x") is None
    assert not hippo.HippoProvider().is_available()
    assert started == []


@pytest.mark.parametrize(("found", "available"), [("C:\\bin\\hippo.cmd.", False), ("C:\\bin\\HIPPO.CMD", False),
                                                  ("C:\\bin\\hippo.exe", True)])
def test_windows_judges_a_path_hit_like_a_set_bin(found, available, tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(hippo.shutil, "which", lambda name: found)
    assert hippo.HippoProvider().is_available() is available


def test_a_js_bin_runs_under_node(tmp_path, monkeypatch):
    script = tmp_path / "hippo.js"
    script.write_text("", encoding="utf-8")
    monkeypatch.setenv("HIPPO_BIN", str(script))
    assert hippo.launcher() == ["node", str(script.resolve())]
    hippo.LAUNCHER_FILE.write_text(json.dumps({"node": sys.executable, "script": str(script)}), encoding="utf-8")
    assert hippo.launcher() == [sys.executable, str(script.resolve())]
    exe = tmp_path / "hippo.exe"
    exe.write_text("", encoding="utf-8")
    monkeypatch.setenv("HIPPO_BIN", str(exe))
    assert hippo.launcher() == [str(exe.resolve())]


def test_relative_hippo_bin_resolves_before_running_from_home(tmp_path, monkeypatch):
    sub = tmp_path / "rel"
    sub.mkdir()
    script = sub / "hippo.js"
    script.write_text("console.log(JSON.stringify({results: []}));\n", encoding="utf-8")
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("HIPPO_BIN", "./rel/hippo.js")
    assert hippo.HippoProvider().is_available()
    assert hippo.launcher()[-1] == str(script.resolve())
    res = hippo.run_hippo("recall", [], text="hi")
    assert res is not None and res.code == 0


def test_is_available_reads_paths_and_starts_no_process(fake, tmp_path, monkeypatch, started):
    assert hippo.HippoProvider().is_available()
    monkeypatch.setenv("HIPPO_BIN", str(tmp_path / "missing" / "hippo.js"))
    assert not hippo.HippoProvider().is_available()
    monkeypatch.delenv("HIPPO_BIN")
    monkeypatch.setenv("PATH", str(tmp_path / "empty"))
    assert not hippo.HippoProvider().is_available()
    assert started == []


