#!/usr/bin/env python3
"""Unit and security tests for mods-local/nvim-editor/run/editor-run (spec section 6)."""

from __future__ import annotations

import json
import os
import pty
import signal
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

TESTS_DIR = Path(__file__).resolve().parent
FIXTURES_DIR = TESTS_DIR / "fixtures"
RUNNER = TESTS_DIR.parent / "run" / "editor-run"


def _pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    status_path = Path(f"/proc/{pid}/status")
    if status_path.exists():
        try:
            for line in status_path.read_text(encoding="utf-8", errors="replace").splitlines():
                if line.startswith("State:"):
                    return not line.split(":", 1)[1].strip().startswith(("Z", "X"))
        except OSError:
            return False
    return True


def _write_fake_harness(path: Path, body: str) -> Path:
    shebang = f"#!{sys.executable}\n"
    path.write_text(shebang + body, encoding="utf-8")
    path.chmod(0o755)
    return path


def _mk_private_dir(path: Path) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    path.chmod(0o700)
    return path


def _load_runner_module():
    import importlib.machinery
    import importlib.util

    loader = importlib.machinery.SourceFileLoader("editor_run_mod", str(RUNNER))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    assert spec is not None
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def _write_private(path: Path, text: str) -> Path:
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.fchmod(fd, 0o600)
        os.write(fd, text.encode("utf-8"))
    finally:
        os.close(fd)
    return path


class EditorRunTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="editor-run-test-")).resolve()
        self.cwd = self.tmp / "repo"
        self.cwd.mkdir()
        self.run_dir = _mk_private_dir(self.tmp / "packets" / ".runs" / "r1")

    def tearDown(self) -> None:
        import shutil

        shutil.rmtree(self.tmp, ignore_errors=True)

    def _setup_run(self, req: dict, prompt: str = "Hello", run_dir: Path | None = None) -> Path:
        target = _mk_private_dir(run_dir or self.run_dir)
        _write_private(target / "request.json", json.dumps(req))
        _write_private(target / "prompt.txt", prompt)
        return target

    def _run(
        self,
        args: list[str],
        *,
        env: dict[str, str] | None = None,
        stdin_bytes: bytes | None = None,
        timeout: float = 15.0,
        use_python: bool = False,
    ) -> subprocess.CompletedProcess[str]:
        cmd = [sys.executable, str(RUNNER), *args] if use_python else [str(RUNNER), *args]
        return subprocess.run(
            cmd,
            env=env,
            input=stdin_bytes.decode("utf-8") if stdin_bytes is not None else None,
            capture_output=True,
            text=True,
            timeout=timeout,
        )

    def _read_state(self, run_dir: Path | None = None) -> dict:
        target = (run_dir or self.run_dir) / "state.json"
        return json.loads(target.read_text(encoding="utf-8"))

    # --- Check 1: Recorded streams of claude, pi, and agy ---

    def test_recorded_streams_exact_tokens_and_cli_flags(self) -> None:
        cases = [
            ("claude", "claude-sonnet-5-5", "medium", "claude_stream.jsonl", 1450, "Read", "Final claude answer."),
            ("pi", "openai-codex-2/gpt-6.3-astra", "high", "pi_stream.jsonl", 2590, "read", "Final pi answer."),
            ("agy", "gemini-4-hydrogen-low", "low", "agy_stream.jsonl", 3650, "view_file", "Final agy answer."),
        ]
        for harness, model, thinking, fixture, expected_tokens, expected_tool, expected_text in cases:
            with self.subTest(harness=harness):
                rdir = _mk_private_dir(self.tmp / f"run-{harness}")
                capture_argv = self.tmp / f"argv-{harness}.json"
                fixture_path = FIXTURES_DIR / fixture
                fake = _write_fake_harness(
                    self.tmp / f"fake-{harness}",
                    f"""
import json, sys
from pathlib import Path
_ = sys.stdin.read()
Path({str(capture_argv)!r}).write_text(json.dumps(sys.argv[1:]), encoding="utf-8")
sys.stdout.write(Path({str(fixture_path)!r}).read_text(encoding="utf-8"))
sys.stdout.flush()
""",
                )
                req = {
                    "harness": harness,
                    "mode": "medium",
                    "model": model,
                    "thinking": thinking,
                    "web": True,
                    "cwd": str(self.cwd),
                    "token_cap": 50000,
                    "timeout_sec": 30,
                }
                self._setup_run(req, "Check README", run_dir=rdir)

                proc = self._run(["--run-dir", str(rdir), "--test-harness-bin", str(fake)])
                self.assertEqual(proc.returncode, 0, proc.stderr)

                st = self._read_state(rdir)
                self.assertEqual(st["v"], 1)
                self.assertEqual(st["state"], "done")
                self.assertEqual(st["tokens"], expected_tokens)
                self.assertEqual(st["token_cap"], 50000)
                self.assertEqual(st["last_tool"], expected_tool)
                self.assertIsNone(st["error"])
                self.assertEqual(st["harness"], harness)
                self.assertEqual(st["model"], model)
                self.assertEqual(Path(st["result_path"]).read_text(encoding="utf-8"), expected_text)

                # Verify permissions: run_dir 0700, files 0600.
                self.assertEqual(stat.S_IMODE(os.lstat(rdir).st_mode), 0o700)
                for fname in ("state.json", "result.txt", "events.jsonl"):
                    self.assertEqual(stat.S_IMODE(os.lstat(rdir / fname).st_mode), 0o600)

                # Verify CLI flags per harness.
                argv = json.loads(capture_argv.read_text(encoding="utf-8"))
                if harness == "claude":
                    self.assertIn("-p", argv)
                    self.assertIn("--verbose", argv)
                    self.assertIn("stream-json", argv)
                    self.assertIn("--strict-mcp-config", argv)
                    self.assertIn("--no-session-persistence", argv)
                    self.assertIn("--permission-prompts", argv)
                    self.assertIn("--tools=Read,Grep,Glob,WebSearch,WebFetch", argv)
                    self.assertIn("--effort", argv)
                elif harness == "pi":
                    self.assertIn("--mode", argv)
                    self.assertIn("json", argv)
                    self.assertIn("--no-mcp", argv)
                    self.assertIn("--no-session", argv)
                    self.assertIn("read,grep,find,ls", argv)
                    self.assertIn("--thinking", argv)
                elif harness == "agy":
                    self.assertIn("--output-format", argv)
                    self.assertIn("--input-format", argv)
                    self.assertIn("stream-json", argv)
                    self.assertIn("--disable-slash-commands", argv)

    def test_claude_chat_mode_never_enables_web_tools(self) -> None:
        capture_argv = self.tmp / "argv-chat.json"
        fixture_path = FIXTURES_DIR / "claude_stream.jsonl"
        fake = _write_fake_harness(
            self.tmp / "fake-claude-chat",
            f"""
import json, sys
from pathlib import Path
_ = sys.stdin.read()
Path({str(capture_argv)!r}).write_text(json.dumps(sys.argv[1:]), encoding="utf-8")
sys.stdout.write(Path({str(fixture_path)!r}).read_text(encoding="utf-8"))
""",
        )
        self._setup_run({
            "harness": "claude",
            "mode": "chat",
            "model": "claude-sonnet-5-5",
            "thinking": "medium",
            "web": True,
            "cwd": str(self.cwd),
            "token_cap": 75000,
        })
        proc = self._run([str(self.run_dir / "request.json"), "--test-harness-bin", str(fake)])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        argv = json.loads(capture_argv.read_text(encoding="utf-8"))
        self.assertIn("--tools=Read,Grep,Glob", argv)
        self.assertNotIn("--tools=Read,Grep,Glob,WebSearch,WebFetch", argv)

    # --- Check 2: Stream exceeding token_cap kills entire process group & preserves partial text ---

    def test_cap_exceeded_kills_process_group_and_keeps_partial_text(self) -> None:
        pids_file = self.tmp / "cap-pids.json"
        fake = _write_fake_harness(
            self.tmp / "fake-cap",
            f"""
import json, os, subprocess, sys, time
from pathlib import Path
_ = sys.stdin.read()
sleeper = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
Path({str(pids_file)!r}).write_text(json.dumps({{"parent": os.getpid(), "child": sleeper.pid}}), encoding="utf-8")
# Step 1: partial text within cap
print(json.dumps({{"type":"assistant","message":{{"id":"m1","content":[{{"type":"text","text":"Partial text before cap."}}],"usage":{{"input_tokens":100,"cache_creation_input_tokens":0,"cache_read_input_tokens":5000,"output_tokens":50}}}}}}), flush=True)
# Step 2: passes cap (150 + 500 = 650 > 500)
print(json.dumps({{"type":"assistant","message":{{"id":"m2","content":[{{"type":"tool_use","id":"t1","name":"Grep"}}],"usage":{{"input_tokens":400,"cache_creation_input_tokens":50,"cache_read_input_tokens":9000,"output_tokens":50}}}}}}), flush=True)
time.sleep(60)
""",
        )
        self._setup_run({
            "harness": "claude",
            "mode": "small",
            "model": "claude-sonnet-5-5",
            "thinking": "medium",
            "cwd": str(self.cwd),
            "token_cap": 500,
            "timeout_sec": 30,
        })
        proc = self._run(["--run-dir", str(self.run_dir), "--test-harness-bin", str(fake)])
        self.assertEqual(proc.returncode, 0, proc.stderr)

        st = self._read_state()
        self.assertEqual(st["state"], "capped")
        self.assertEqual(st["tokens"], 650)
        self.assertEqual(st["token_cap"], 500)
        self.assertEqual(st["last_tool"], "Grep")
        self.assertEqual((self.run_dir / "result.txt").read_text(encoding="utf-8"), "Partial text before cap.")

        pids = json.loads(pids_file.read_text(encoding="utf-8"))
        self.assertFalse(_pid_alive(pids["parent"]), "fake harness leader survived cap")
        self.assertFalse(_pid_alive(pids["child"]), "descendant sleep process survived cap")

    # --- Check 3: Stop via stop file and via SIGTERM kills process group within 3 seconds ---

    def _assert_stop_mechanism(self, trigger_kind: str) -> None:
        rdir = _mk_private_dir(self.tmp / f"run-stop-{trigger_kind}")
        pids_file = self.tmp / f"stop-pids-{trigger_kind}.json"
        # Fake harness ignores SIGTERM AND spawns a descendant sleep 60, proving SIGKILL escalation!
        fake = _write_fake_harness(
            self.tmp / f"fake-stop-{trigger_kind}",
            f"""
import json, os, signal, subprocess, sys, time
from pathlib import Path
signal.signal(signal.SIGTERM, signal.SIG_IGN)
_ = sys.stdin.read()
sleeper = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
Path({str(pids_file)!r}).write_text(json.dumps({{"parent": os.getpid(), "child": sleeper.pid}}), encoding="utf-8")
# Stay completely quiet on stdout to verify non-blocking polling stops stalled children.
time.sleep(60)
""",
        )
        self._setup_run(
            {
                "harness": "pi",
                "mode": "small",
                "model": "openai-codex-2/gpt-6.3-astra",
                "thinking": "medium",
                "cwd": str(self.cwd),
                "token_cap": 50000,
                "timeout_sec": 60,
            },
            "Wait forever",
            run_dir=rdir,
        )

        runner_proc = subprocess.Popen(
            [str(RUNNER), "--run-dir", str(rdir), "--test-harness-bin", str(fake)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            wait_deadline = time.monotonic() + 5.0
            while not pids_file.exists() and time.monotonic() < wait_deadline:
                time.sleep(0.03)
            self.assertTrue(pids_file.exists(), "fake harness did not start in time")
            pids = json.loads(pids_file.read_text(encoding="utf-8"))
            self.assertTrue(_pid_alive(pids["child"]))

            t0 = time.monotonic()
            if trigger_kind == "file":
                _write_private(rdir / "stop", "stop\n")
            else:
                runner_proc.send_signal(signal.SIGTERM)

            rc = runner_proc.wait(timeout=3.0)
            elapsed = time.monotonic() - t0
            self.assertEqual(rc, 0)
            self.assertLess(elapsed, 3.0)
        finally:
            if runner_proc.poll() is None:
                runner_proc.kill()
                runner_proc.wait()
            if runner_proc.stdout is not None:
                runner_proc.stdout.close()
            if runner_proc.stderr is not None:
                runner_proc.stderr.close()

        st = self._read_state(rdir)
        self.assertEqual(st["state"], "stopped")
        self.assertFalse(_pid_alive(pids["parent"]), "fake harness survived stop")
        self.assertFalse(_pid_alive(pids["child"]), "descendant sleep survived stop")

    def test_stop_file_kills_process_group_within_3s(self) -> None:
        self._assert_stop_mechanism("file")

    def test_sigterm_kills_process_group_within_3s(self) -> None:
        self._assert_stop_mechanism("sigterm")

    # --- Check 4: Hazardous prompt arrives byte-for-byte unchanged and executes nothing ---

    def test_hazardous_prompt_arrives_unchanged_for_all_harnesses(self) -> None:
        tricky_prompt = (
            "--dangerously-skip-permissions -p --model evil\n"
            "Single 'quotes' and \"double quotes\" and \\backslashes\\\n"
            "$(touch pwned1) `touch pwned2` ; touch pwned3 | touch pwned4\n"
            "$HOME ${PATH} @/etc/passwd\n"
            "Unicode: café — 日本語\n"
        )
        for harness, model in (
            ("claude", "claude-sonnet-5-5"),
            ("pi", "openai-codex-2/gpt-6.3-astra"),
            ("agy", "gemini-4-neon-medium"),
        ):
            with self.subTest(harness=harness):
                rdir = _mk_private_dir(self.tmp / f"run-prompt-{harness}")
                received_path = self.tmp / f"received-{harness}.txt"
                fake = _write_fake_harness(
                    self.tmp / f"fake-echo-{harness}",
                    f"""
import json, sys
from pathlib import Path
data = sys.stdin.read()
Path({str(received_path)!r}).write_text(data, encoding="utf-8")
if {harness!r} == "claude":
    print(json.dumps({{"type":"result","subtype":"success","result":"OK","usage":{{"input_tokens":10,"output_tokens":2}}}}))
elif {harness!r} == "pi":
    print(json.dumps({{"type":"message_end","message":{{"role":"assistant","content":[{{"type":"text","text":"OK"}}],"usage":{{"input":10,"output":2}}}}}}))
    print(json.dumps({{"type":"agent_end","messages":[]}}))
else:
    print(json.dumps({{"event":"result","result":{{"status":"SUCCESS","response":"OK","usage":{{"input_tokens":10,"output_tokens":2}}}}}}))
""",
                )
                self._setup_run(
                    {
                        "harness": harness,
                        "mode": "chat",
                        "model": model,
                        "thinking": "medium",
                        "cwd": str(self.cwd),
                        "token_cap": 10000,
                    },
                    tricky_prompt,
                    run_dir=rdir,
                )
                proc = self._run(["--run-dir", str(rdir), "--test-harness-bin", str(fake)])
                self.assertEqual(proc.returncode, 0, proc.stderr)
                raw_received = received_path.read_text(encoding="utf-8")
                if harness == "agy":
                    msg = json.loads(raw_received.strip())
                    self.assertEqual(msg["event"], "user")
                    self.assertEqual(msg["message"]["content"], tricky_prompt)
                else:
                    self.assertEqual(raw_received, tricky_prompt)
                for pwn in ("pwned1", "pwned2", "pwned3", "pwned4"):
                    self.assertFalse((self.cwd / pwn).exists())

    # --- Check 5: Missing harness binary & claude account launcher fallback ---

    def test_missing_harness_binary_writes_failed_state_without_traceback(self) -> None:
        empty_bin = self.tmp / "empty-bin"
        empty_bin.mkdir()
        iso_env = {"PATH": str(empty_bin), "HOME": str(self.tmp)}
        for harness, model, launcher in (
            ("claude", "claude-sonnet-5-5", "claude2"),
            ("pi", "openai-codex-2/gpt-6.3-astra", "pi"),
            ("agy", "gemini-4-neon-medium", "agy"),
        ):
            with self.subTest(harness=harness):
                rdir = _mk_private_dir(self.tmp / f"run-missing-{harness}")
                self._setup_run(
                    {
                        "harness": harness,
                        "mode": "small",
                        "model": model,
                        "thinking": "medium",
                        "launcher": launcher,
                        "cwd": str(self.cwd),
                        "token_cap": 10000,
                    },
                    "hi",
                    run_dir=rdir,
                )
                proc = self._run(["--run-dir", str(rdir)], env=iso_env, use_python=True)
                self.assertEqual(proc.returncode, 1)
                self.assertNotIn("Traceback", proc.stderr)
                st = self._read_state(rdir)
                self.assertEqual(st["state"], "failed")
                self.assertIn(launcher, st["error"])

    def test_claude_launcher_prefers_account_binary_and_falls_back_to_claude(self) -> None:
        bin_dir = self.tmp / "fake-path-bin"
        bin_dir.mkdir()
        called_file = self.tmp / "which-claude.txt"
        body = f"""
import json, os, sys
from pathlib import Path
_ = sys.stdin.read()
Path({str(called_file)!r}).write_text(os.path.basename(sys.argv[0]), encoding="utf-8")
print(json.dumps({{"type":"result","subtype":"success","result":"OK","usage":{{"input_tokens":5,"output_tokens":1}}}}))
"""
        _write_fake_harness(bin_dir / "claude", body)
        _write_fake_harness(bin_dir / "claude2", body)
        # Strictly private PATH containing ONLY bin_dir so host launchers (e.g. ~/.local/bin/claude2)
        # can never be reached.
        env = {"PATH": str(bin_dir), "HOME": str(self.tmp)}

        req = {
            "harness": "claude",
            "mode": "small",
            "model": "claude-sonnet-5-5",
            "thinking": "medium",
            "account": "2",
            "launcher": "claude2",
            "cwd": str(self.cwd),
            "token_cap": 10000,
        }

        # With fake claude2 present, account "2" runs claude2.
        rdir1 = self._setup_run(req, "Hello", run_dir=self.tmp / "run-launcher-1")
        proc = self._run(["--run-dir", str(rdir1)], env=env, use_python=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(called_file.read_text(encoding="utf-8"), "claude2")

        # When fake claude2 is absent, falls back cleanly to fake claude (never host PATH).
        (bin_dir / "claude2").unlink()
        rdir2 = self._setup_run(req, "Hello", run_dir=self.tmp / "run-launcher-2")
        proc2 = self._run(["--run-dir", str(rdir2)], env=env, use_python=True)
        self.assertEqual(proc2.returncode, 0, proc2.stderr)
        self.assertEqual(called_file.read_text(encoding="utf-8"), "claude")

    # --- Security & negative tests ---

    def test_timeout_kills_process_group_and_marks_failed(self) -> None:
        pids_file = self.tmp / "to-pids.json"
        fake = _write_fake_harness(
            self.tmp / "fake-timeout",
            f"""
import json, os, subprocess, sys, time
from pathlib import Path
_ = sys.stdin.read()
sleeper = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
Path({str(pids_file)!r}).write_text(json.dumps({{"parent": os.getpid(), "child": sleeper.pid}}), encoding="utf-8")
print(json.dumps({{"type":"assistant","message":{{"id":"m1","content":[{{"type":"text","text":"Partial before timeout"}}],"usage":{{"input_tokens":10,"output_tokens":5}}}}}}), flush=True)
time.sleep(60)
""",
        )
        self._setup_run({
            "harness": "claude",
            "mode": "small",
            "model": "claude-sonnet-5-5",
            "thinking": "low",
            "cwd": str(self.cwd),
            "token_cap": 10000,
            "timeout_sec": 1,
        })
        proc = self._run(["--run-dir", str(self.run_dir), "--test-harness-bin", str(fake)])
        self.assertEqual(proc.returncode, 1)
        st = self._read_state()
        self.assertEqual(st["state"], "failed")
        self.assertIn("Timed out", st["error"])
        self.assertEqual((self.run_dir / "result.txt").read_text(encoding="utf-8"), "Partial before timeout")
        pids = json.loads(pids_file.read_text(encoding="utf-8"))
        self.assertFalse(_pid_alive(pids["parent"]))
        self.assertFalse(_pid_alive(pids["child"]))

    def test_symlinks_refused_fail_closed(self) -> None:
        victim = self.tmp / "victim.txt"
        victim.write_text("ORIGINAL", encoding="utf-8")

        # 1. Symlink run_dir refused.
        real_dir = _mk_private_dir(self.tmp / "real-run")
        link_dir = self.tmp / "link-run"
        link_dir.symlink_to(real_dir)
        proc = self._run(["--run-dir", str(link_dir)])
        self.assertEqual(proc.returncode, 2)
        self.assertIn("symlink", proc.stderr.lower())

        # 2. Symlink state.json refused without touching victim and without traceback.
        rdir = self._setup_run(
            {
                "harness": "claude",
                "mode": "small",
                "model": "claude-sonnet-5-5",
                "cwd": str(self.cwd),
                "token_cap": 1000,
            },
            "hi",
            run_dir=self.tmp / "run-sym-state",
        )
        (rdir / "state.json").symlink_to(victim)
        proc2 = self._run(["--run-dir", str(rdir)])
        self.assertEqual(proc2.returncode, 1)
        self.assertNotIn("Traceback", proc2.stderr)
        self.assertEqual(victim.read_text(encoding="utf-8"), "ORIGINAL")

        # 3. Symlink request.json, prompt.txt, events.jsonl, result.txt, stop all refused.
        for fname in ("request.json", "prompt.txt", "events.jsonl", "result.txt", "stop"):
            with self.subTest(symlink_file=fname):
                sdir = _mk_private_dir(self.tmp / f"run-sym-{fname}")
                if fname != "request.json":
                    _write_private(
                        sdir / "request.json",
                        json.dumps({
                            "harness": "claude",
                            "mode": "small",
                            "model": "claude-sonnet-5-5",
                            "cwd": str(self.cwd),
                            "token_cap": 1000,
                        }),
                    )
                if fname != "prompt.txt":
                    _write_private(sdir / "prompt.txt", "hi")
                (sdir / fname).symlink_to(victim)
                res = self._run(["--run-dir", str(sdir)])
                self.assertEqual(res.returncode, 1)
                self.assertNotIn("Traceback", res.stderr)
                self.assertEqual(victim.read_text(encoding="utf-8"), "ORIGINAL")
                st = self._read_state(sdir)
                self.assertEqual(st["state"], "failed")
                self.assertIn("symlink", st["error"].lower())

        # 4. Symlink cwd refused.
        link_cwd = self.tmp / "link-cwd"
        link_cwd.symlink_to(self.cwd)
        cdir = self._setup_run(
            {
                "harness": "claude",
                "mode": "small",
                "model": "claude-sonnet-5-5",
                "cwd": str(link_cwd),
                "token_cap": 1000,
            },
            "hi",
            run_dir=self.tmp / "run-sym-cwd",
        )
        res_cwd = self._run(["--run-dir", str(cdir)])
        self.assertEqual(res_cwd.returncode, 1)
        self.assertEqual(self._read_state(cdir)["state"], "failed")
        self.assertIn("symlink", self._read_state(cdir)["error"].lower())

    def test_invalid_request_fields_rejected_fail_closed(self) -> None:
        base_req = {
            "harness": "claude",
            "mode": "small",
            "model": "claude-sonnet-5-5",
            "thinking": "medium",
            "cwd": str(self.cwd),
            "token_cap": 1000,
        }
        bad_variants = [
            {"harness": "bash"},
            {"launcher": "/bin/sh"},
            {"launcher": "../claude"},
            {"launcher": "claude;id"},
            {"harness": "pi", "launcher": "claude1"},
            {"model": "--evil-flag"},
            {"model": "foo;bar"},
            {"thinking": "extreme"},
            {"mode": "shell"},
            {"token_cap": True},
            {"token_cap": 0},
            {"token_cap": -5},
            {"timeout_sec": 0},
            {"timeout_sec": 301},
            {"mode": "chat", "timeout_sec": 86400},
            {"mode": "medium", "timeout_sec": 2401},
            {"mode": "large", "timeout_sec": 2401},
            {"web": "yes"},
            {"result_path": str(self.tmp / "outside.txt")},
            {"result_path": "../escape.txt"},
            {"result_path": "state.json"},
        ]
        for idx, patch in enumerate(bad_variants):
            with self.subTest(case=idx, patch=patch):
                rdir = _mk_private_dir(self.tmp / f"run-bad-{idx}")
                req = {**base_req, **patch}
                self._setup_run(req, "hi", run_dir=rdir)
                proc = self._run(["--run-dir", str(rdir)])
                self.assertEqual(proc.returncode, 1)
                self.assertNotIn("Traceback", proc.stderr)
                st = self._read_state(rdir)
                self.assertEqual(st["state"], "failed")
                self.assertTrue(st["error"])

    def test_agy_chat_mode_extracts_only_answer_text(self) -> None:
        fixture_path = FIXTURES_DIR / "agy_stream.jsonl"
        fake = _write_fake_harness(
            self.tmp / "fake-agy-chat",
            f"""
import sys
from pathlib import Path
_ = sys.stdin.read()
sys.stdout.write(Path({str(fixture_path)!r}).read_text(encoding="utf-8"))
""",
        )
        self._setup_run({
            "harness": "agy",
            "mode": "chat",
            "model": "gemini-4-hydrogen-low",
            "thinking": "low",
            "cwd": str(self.cwd),
            "token_cap": 75000,
        })
        proc = self._run(["--run-dir", str(self.run_dir), "--test-harness-bin", str(fake)])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        out = (self.run_dir / "result.txt").read_text(encoding="utf-8")
        self.assertEqual(out, "Final agy answer.")
        self.assertNotIn("tool output ignored", out)

    def test_prompt_stdin_writes_0600_and_leaves_no_temp_files(self) -> None:
        received_path = self.tmp / "stdin-received.txt"
        fake = _write_fake_harness(
            self.tmp / "fake-stdin-mode",
            f"""
import json, sys
from pathlib import Path
Path({str(received_path)!r}).write_text(sys.stdin.read(), encoding="utf-8")
print(json.dumps({{"type":"result","subtype":"success","result":"Stdin OK","usage":{{"input_tokens":8,"output_tokens":2}}}}))
""",
        )
        _write_private(
            self.run_dir / "request.json",
            json.dumps({
                "harness": "claude",
                "mode": "chat",
                "model": "claude-sonnet-5-5",
                "thinking": "medium",
                "cwd": str(self.cwd),
                "token_cap": 10000,
            }),
        )
        prompt_text = "From stdin: $(touch never) 'quotes'\nline 2"
        proc = self._run(
            ["--run-dir", str(self.run_dir), "--prompt-stdin", "--test-harness-bin", str(fake)],
            stdin_bytes=prompt_text.encode("utf-8"),
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(received_path.read_text(encoding="utf-8"), prompt_text)
        self.assertEqual((self.run_dir / "prompt.txt").read_text(encoding="utf-8"), prompt_text)
        self.assertEqual(stat.S_IMODE(os.lstat(self.run_dir / "prompt.txt").st_mode), 0o600)
        self.assertEqual((self.run_dir / "result.txt").read_text(encoding="utf-8"), "Stdin OK")
        # Ensure atomic writes left zero temporary files behind in run_dir.
        leftovers = [p.name for p in self.run_dir.iterdir() if ".tmp." in p.name]
        self.assertEqual(leftovers, [])

    # --- Hardening regression tests (Review 1 findings 2, 3, 4, 5, 8, 9) ---

    def test_surviving_same_group_helper_killed_after_leader_exit_done_and_nonzero(self) -> None:
        # Normal and nonzero exits call ensure_pg_cleaned(grace_sec=STOP_GRACE_SEC) (1.2s),
        # so keep the helper sleep well above STOP_GRACE_SEC to exercise SIGKILL escalation.
        helper_sleep_sec = float(_load_runner_module().STOP_GRACE_SEC) + 1.8
        for case, exit_code, ignore_term in (
            ("done", 0, False),
            ("nonzero", 2, False),
            ("done-sigkill", 0, True),
        ):
            with self.subTest(case=case):
                rdir = _mk_private_dir(self.tmp / f"run-helper-{case}")
                late_file = rdir / "late"
                helper_pid_file = self.tmp / f"helper-pid-{case}.txt"
                helper_pid_tmp = self.tmp / f"helper-pid-{case}.tmp"
                sig_code = "import signal; signal.signal(signal.SIGTERM, signal.SIG_IGN); " if ignore_term else ""
                helper_code = (
                    f"{sig_code}import os, pathlib, time; "
                    f"p = pathlib.Path({str(helper_pid_tmp)!r}); "
                    f"p.write_text(str(os.getpid()), encoding='utf-8'); "
                    f"os.replace(p, {str(helper_pid_file)!r}); "
                    f"time.sleep({helper_sleep_sec!r}); pathlib.Path({str(late_file)!r}).write_text('late')"
                )
                emit_line = (
                    'print(json.dumps({"type":"result","subtype":"success","result":"answer","usage":{"input_tokens":10}}), flush=True)'
                    if exit_code == 0
                    else "sys.exit(2)"
                )
                fake = _write_fake_harness(
                    self.tmp / f"fake-helper-{case}",
                    f"""
import json, subprocess, sys, time
from pathlib import Path
_ = sys.stdin.read()
helper = subprocess.Popen(
    [sys.executable, "-c", {helper_code!r}],
    stdin=subprocess.DEVNULL,
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
)
pid_file = Path({str(helper_pid_file)!r})
deadline = time.monotonic() + 5.0
while not pid_file.exists():
    if helper.poll() is not None:
        sys.exit(99)
    if time.monotonic() >= deadline:
        sys.exit(98)
    time.sleep(0.01)
print(json.dumps({{"type":"assistant","message":{{"id":"a1","usage":{{"input_tokens":10}},"content":[{{"type":"text","text":"partial"}}]}}}}) , flush=True)
{emit_line}
""",
                )
                self._setup_run(
                    {
                        "harness": "claude",
                        "mode": "chat",
                        "model": "claude-sonnet-5-5",
                        "cwd": str(self.cwd),
                        "token_cap": 100,
                        "timeout_sec": 15,
                    },
                    "hi",
                    run_dir=rdir,
                )
                proc = self._run(["--run-dir", str(rdir), "--test-harness-bin", str(fake)], timeout=8.0)
                self.assertEqual(proc.returncode, 0 if exit_code == 0 else 1)
                st = self._read_state(rdir)
                self.assertEqual(st["state"], "done" if exit_code == 0 else "failed")
                helper_pid = int(helper_pid_file.read_text(encoding="utf-8").strip())
                self.assertFalse(_pid_alive(helper_pid), f"helper survived {case}")
                self.assertFalse(late_file.exists(), f"helper wrote late file after {case}")

    def test_truncated_or_missing_completion_stream_fails_and_preserves_partial_text(self) -> None:
        cases = [
            (
                "claude-truncated",
                "claude",
                'print(json.dumps({"type":"assistant","message":{"id":"a","usage":{"input_tokens":10},"content":[{"type":"text","text":"partial claude"}]}}))\n'
                'print(\'{"type":"res\')',
                "partial claude",
                "truncated",
            ),
            (
                "claude-subtype-error",
                "claude",
                'print(json.dumps({"type":"assistant","message":{"id":"a","usage":{"input_tokens":10},"content":[{"type":"text","text":"partial sub"}]}}))\n'
                'print(json.dumps({"type":"result","subtype":"error_max_turns","is_error":False,"result":"Max turns reached","usage":{"input_tokens":10}}))',
                "partial sub",
                "max turns",
            ),
            (
                "claude-is-error-preserves-partial",
                "claude",
                'print(json.dumps({"type":"assistant","message":{"id":"a","usage":{"input_tokens":10},"content":[{"type":"text","text":"partial err"}]}}))\n'
                'print(json.dumps({"type":"result","subtype":"success","is_error":True,"result":"Tool failed","usage":{"input_tokens":10}}))',
                "partial err",
                "tool failed",
            ),
            (
                "claude-diagnostic-only",
                "claude",
                'print("Diagnostic line without completion event")',
                "",
                "completion",
            ),
            (
                "claude-trailing-truncated",
                "claude",
                'print(json.dumps({"type":"result","subtype":"success","result":"good","usage":{"input_tokens":5}}))\n'
                'print(\'{"type":"broken\')',
                "good",
                "truncated",
            ),
            (
                "claude-malformed-before-completion",
                "claude",
                'print(json.dumps({"type":"assistant","message":{"id":"a","usage":{"input_tokens":10},"content":[{"type":"text","text":"partial before bad"}]}}))\n'
                'print(\'{"type":"assistant",\')\n'
                'print(json.dumps({"type":"result","subtype":"success","result":"later overwrite","usage":{"input_tokens":20}}))',
                "partial before bad",
                "malformed",
            ),
            (
                "pi-no-agent-end",
                "pi",
                'print(json.dumps({"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"partial pi"}],"usage":{"input":10,"output":2}}}))',
                "partial pi",
                "completion",
            ),
            (
                "pi-error-empty-content-preserves-deltas",
                "pi",
                'print(json.dumps({"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"partial"}}))\n'
                'print(json.dumps({"type":"message_end","message":{"role":"assistant","content":[],"stopReason":"error","errorMessage":"failed"}}))\n'
                'print(json.dumps({"type":"agent_end","messages":[]}))',
                "partial",
                "failed",
            ),
            (
                "pi-aborted-empty-content-preserves-deltas",
                "pi",
                'print(json.dumps({"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"partial abort"}}))\n'
                'print(json.dumps({"type":"message_end","message":{"role":"assistant","content":[],"stopReason":"aborted"}}))\n'
                'print(json.dumps({"type":"agent_end","messages":[]}))',
                "partial abort",
                "aborted",
            ),
            (
                "pi-malformed-before-agent-end",
                "pi",
                'print(json.dumps({"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"partial pi bad"}}))\n'
                'print(\'{"type":"message_end",\')\n'
                'print(json.dumps({"type":"agent_end","messages":[]}))',
                "partial pi bad",
                "malformed",
            ),
            (
                "pi-broken-first-line-before-agent-end",
                "pi",
                'print(\'{"type":"message_end",\')\n'
                'print(json.dumps({"type":"agent_end","messages":[]}))',
                "",
                "malformed",
            ),
            (
                "agy-no-result",
                "agy",
                'print(json.dumps({"event":"step_update","step_update":{"step_index":1,"step_type":"agent_response","text_delta":"partial agy","usage":{"input_tokens":10,"output_tokens":2}}}))',
                "partial agy",
                "completion",
            ),
            (
                "agy-non-success-status",
                "agy",
                'print(json.dumps({"event":"step_update","step_update":{"step_index":1,"step_type":"agent_response","text_delta":"partial agy2"}}))\n'
                'print(json.dumps({"event":"result","result":{"status":"FAILED","usage":{"input_tokens":10,"output_tokens":2}}}))',
                "partial agy2",
                "failed",
            ),
            (
                "agy-failed-response-preserves-partial",
                "agy",
                'print(json.dumps({"event":"step_update","step_update":{"step_index":1,"step_type":"agent_response","text_delta":"partial agy resp"}}))\n'
                'print(json.dumps({"event":"result","result":{"status":"FAILED","response":"Quota exceeded","usage":{"input_tokens":10,"output_tokens":2}}}))',
                "partial agy resp",
                "quota exceeded",
            ),
            (
                "agy-error-with-response-preserves-partial",
                "agy",
                'print(json.dumps({"event":"step_update","step_update":{"step_index":1,"step_type":"agent_response","text_delta":"partial agy err"}}))\n'
                'print(json.dumps({"event":"result","result":{"status":"SUCCESS","error":"Backend refused","response":"Error body","usage":{"input_tokens":10,"output_tokens":2}}}))',
                "partial agy err",
                "backend refused",
            ),
            (
                "agy-malformed-before-result",
                "agy",
                'print(json.dumps({"event":"step_update","step_update":{"step_index":1,"step_type":"agent_response","text_delta":"partial agy bad"}}))\n'
                'print(\'{"event":"step_update",\')\n'
                'print(json.dumps({"event":"result","result":{"status":"SUCCESS","response":"later agy","usage":{"input_tokens":10,"output_tokens":2}}}))',
                "partial agy bad",
                "malformed",
            ),
        ]
        for name, harness, body_code, expected_text, expected_err_sub in cases:
            with self.subTest(case=name):
                rdir = _mk_private_dir(self.tmp / f"run-trunc-{name}")
                fake = _write_fake_harness(
                    self.tmp / f"fake-trunc-{name}",
                    f"import json, sys\n_ = sys.stdin.read()\n{body_code}\n",
                )
                self._setup_run(
                    {
                        "harness": harness,
                        "mode": "chat",
                        "model": "demo-model",
                        "cwd": str(self.cwd),
                        "token_cap": 1000,
                        "timeout_sec": 30,
                    },
                    "hi",
                    run_dir=rdir,
                )
                proc = self._run(["--run-dir", str(rdir), "--test-harness-bin", str(fake)])
                self.assertEqual(proc.returncode, 1)
                st = self._read_state(rdir)
                self.assertEqual(st["state"], "failed")
                self.assertIn(expected_err_sub, (st["error"] or "").lower())
                self.assertEqual((rdir / "result.txt").read_text(encoding="utf-8"), expected_text)

    def test_stream_overflow_bounds_and_incremental_tracker(self) -> None:
        # 1. Oversized stdout line without newline kills process group and preserves prior partial text.
        pids_file = self.tmp / "overflow-line-pids.json"
        fake_line = _write_fake_harness(
            self.tmp / "fake-overflow-line",
            f"""
import json, os, subprocess, sys, time
from pathlib import Path
_ = sys.stdin.read()
sleeper = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
Path({str(pids_file)!r}).write_text(json.dumps({{"child": sleeper.pid}}), encoding="utf-8")
print(json.dumps({{"type":"assistant","message":{{"id":"m1","usage":{{"input_tokens":5}},"content":[{{"type":"text","text":"safe partial"}}]}}}}) , flush=True)
sys.stdout.write("A" * (2 * 1024 * 1024 + 128))
sys.stdout.flush()
time.sleep(60)
""",
        )
        rdir_line = self._setup_run(
            {
                "harness": "claude",
                "mode": "chat",
                "model": "claude-sonnet-5-5",
                "cwd": str(self.cwd),
                "token_cap": 10000,
                "timeout_sec": 30,
            },
            "hi",
            run_dir=self.tmp / "run-overflow-line",
        )
        proc_line = self._run(["--run-dir", str(rdir_line), "--test-harness-bin", str(fake_line)])
        self.assertEqual(proc_line.returncode, 1)
        st_line = self._read_state(rdir_line)
        self.assertEqual(st_line["state"], "failed")
        self.assertIn("maximum length", st_line["error"].lower())
        self.assertEqual((rdir_line / "result.txt").read_text(encoding="utf-8"), "safe partial")
        self.assertFalse(_pid_alive(json.loads(pids_file.read_text(encoding="utf-8"))["child"]))

        # 2. Exceeding MAX_TRACKED_IDS (10,000) fails cleanly.
        fake_ids = _write_fake_harness(
            self.tmp / "fake-overflow-ids",
            """
import json, sys
_ = sys.stdin.read()
for i in range(10005):
    sys.stdout.write(f'{{"type":"assistant","message":{{"id":"m{i}","usage":{{"input_tokens":1}},"content":[]}}}}\\n')
sys.stdout.flush()
""",
        )
        rdir_ids = self._setup_run(
            {
                "harness": "claude",
                "mode": "chat",
                "model": "claude-sonnet-5-5",
                "cwd": str(self.cwd),
                "token_cap": 100000,
                "timeout_sec": 30,
            },
            "hi",
            run_dir=self.tmp / "run-overflow-ids",
        )
        proc_ids = self._run(["--run-dir", str(rdir_ids), "--test-harness-bin", str(fake_ids)])
        self.assertEqual(proc_ids.returncode, 1)
        st_ids = self._read_state(rdir_ids)
        self.assertEqual(st_ids["state"], "failed")
        self.assertIn("tracked message ids", st_ids["error"].lower())

        # 3. Exceeding retained assistant text limit (2 MiB) fails cleanly and preserves valid prior partial text.
        fake_text = _write_fake_harness(
            self.tmp / "fake-overflow-text",
            """
import json, sys
_ = sys.stdin.read()
chunk = "x" * (600 * 1024)
for i in range(5):
    print(json.dumps({"type":"assistant","message":{"id":f"m{i}","usage":{"input_tokens":1},"content":[{"type":"text","text":chunk}]}}), flush=True)
""",
        )
        rdir_text = self._setup_run(
            {
                "harness": "claude",
                "mode": "chat",
                "model": "claude-sonnet-5-5",
                "cwd": str(self.cwd),
                "token_cap": 100000,
                "timeout_sec": 30,
            },
            "hi",
            run_dir=self.tmp / "run-overflow-text",
        )
        proc_text = self._run(["--run-dir", str(rdir_text), "--test-harness-bin", str(fake_text)])
        self.assertEqual(proc_text.returncode, 1)
        st_text = self._read_state(rdir_text)
        self.assertEqual(st_text["state"], "failed")
        self.assertIn("retained assistant text", st_text["error"].lower())
        self.assertEqual(len((rdir_text / "result.txt").read_bytes()), 600 * 1024)

        # 4. Exceeding MAX_EVENTS_BYTES (16 MiB) stops writing events.jsonl and fails cleanly.
        fake_ev = _write_fake_harness(
            self.tmp / "fake-overflow-events",
            """
import json, sys
_ = sys.stdin.read()
line = json.dumps({"type": "system", "pad": "d" * (1024 * 1024)}) + "\\n"
for _ in range(18):
    sys.stdout.write(line)
sys.stdout.flush()
""",
        )
        rdir_ev = self._setup_run(
            {
                "harness": "claude",
                "mode": "chat",
                "model": "claude-sonnet-5-5",
                "cwd": str(self.cwd),
                "token_cap": 100000,
                "timeout_sec": 30,
            },
            "hi",
            run_dir=self.tmp / "run-overflow-events",
        )
        proc_ev = self._run(["--run-dir", str(rdir_ev), "--test-harness-bin", str(fake_ev)])
        self.assertEqual(proc_ev.returncode, 1)
        st_ev = self._read_state(rdir_ev)
        self.assertEqual(st_ev["state"], "failed")
        self.assertIn("events.jsonl", st_ev["error"].lower())
        self.assertLessEqual((rdir_ev / "events.jsonl").stat().st_size, 16 * 1024 * 1024)

        # 5. Direct StreamTracker verification of O(1) incremental totals and bounds across all harnesses.
        mod = _load_runner_module()

        ct = mod.StreamTracker("claude", max_result_bytes=16, max_tracked_ids=3)
        ct.feed_line(json.dumps({"type": "assistant", "message": {"id": "a", "usage": {"input_tokens": 10, "output_tokens": 5}, "content": [{"type": "text", "text": "hello"}]}}))
        ct.feed_line(json.dumps({"type": "assistant", "message": {"id": "a", "usage": {"input_tokens": 10, "output_tokens": 12}, "content": []}}))
        ct.feed_line(json.dumps({"type": "assistant", "message": {"id": "b", "usage": {"input_tokens": 20, "cache_creation_input_tokens": 5, "output_tokens": 3}, "content": []}}))
        self.assertEqual(ct.tokens, 50)
        self.assertEqual(ct._claude_stream_total, 50)

        at = mod.StreamTracker("agy", max_result_bytes=16, max_tracked_ids=2)
        at.feed_line(json.dumps({"event": "step_update", "step_update": {"step_index": 0, "usage": {"input_tokens": 100, "output_tokens": 10}}}))
        at.feed_line(json.dumps({"event": "step_update", "step_update": {"step_index": 0, "usage": {"input_tokens": 100, "output_tokens": 25}}}))
        at.feed_line(json.dumps({"event": "step_update", "step_update": {"step_index": 1, "usage": {"input_tokens": 50, "output_tokens": 5}}}))
        self.assertEqual(at.tokens, 180)
        self.assertEqual(at._agy_stream_total, 180)
        with self.assertRaises(mod.StreamLimitError):
            at.feed_line(json.dumps({"event": "step_update", "step_update": {"step_index": 2, "usage": {"input_tokens": 1, "output_tokens": 1}}}))

    def test_stalled_prompt_stdin_honors_stop_sigterm_timeout_and_size_limit(self) -> None:
        fake = _write_fake_harness(
            self.tmp / "fake-stdin-never-reached",
            'import sys; sys.exit(99)\n',
        )

        # 1. Stop file & SIGTERM interrupt stalled --prompt-stdin within 3 seconds.
        for trigger in ("file", "sigterm"):
            with self.subTest(trigger=trigger):
                rdir = _mk_private_dir(self.tmp / f"run-stdin-stop-{trigger}")
                _write_private(
                    rdir / "request.json",
                    json.dumps({
                        "harness": "claude",
                        "mode": "chat",
                        "model": "claude-sonnet-5-5",
                        "cwd": str(self.cwd),
                        "token_cap": 1000,
                        "timeout_sec": 30,
                    }),
                )
                proc = subprocess.Popen(
                    [str(RUNNER), "--run-dir", str(rdir), "--prompt-stdin", "--test-harness-bin", str(fake)],
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                )
                try:
                    assert proc.stdin is not None
                    proc.stdin.write(b"partial prompt without EOF")
                    proc.stdin.flush()
                    wait_deadline = time.monotonic() + 5.0
                    running_seen = False
                    while time.monotonic() < wait_deadline:
                        if proc.poll() is not None:
                            break
                        state_file = rdir / "state.json"
                        if state_file.exists():
                            try:
                                if json.loads(state_file.read_text(encoding="utf-8")).get("state") == "running":
                                    running_seen = True
                                    break
                            except (OSError, json.JSONDecodeError):
                                pass
                        time.sleep(0.02)
                    self.assertTrue(running_seen, "runner did not publish running state during stdin read")
                    t0 = time.monotonic()
                    if trigger == "file":
                        _write_private(rdir / "stop", "stop\n")
                    else:
                        proc.send_signal(signal.SIGTERM)
                    rc = proc.wait(timeout=3.0)
                    self.assertEqual(rc, 0)
                    self.assertLess(time.monotonic() - t0, 3.0)
                finally:
                    if proc.poll() is None:
                        proc.kill()
                        proc.wait()
                    for s in (proc.stdin, proc.stdout, proc.stderr):
                        if s is not None:
                            s.close()
                st = self._read_state(rdir)
                self.assertEqual(st["state"], "stopped")

        # 2. Timeout interrupts stalled --prompt-stdin.
        rdir_to = _mk_private_dir(self.tmp / "run-stdin-timeout")
        _write_private(
            rdir_to / "request.json",
            json.dumps({
                "harness": "claude",
                "mode": "chat",
                "model": "claude-sonnet-5-5",
                "cwd": str(self.cwd),
                "token_cap": 1000,
                "timeout_sec": 1,
            }),
        )
        proc_to = subprocess.Popen(
            [str(RUNNER), "--run-dir", str(rdir_to), "--prompt-stdin", "--test-harness-bin", str(fake)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        try:
            rc_to = proc_to.wait(timeout=4.0)
            self.assertEqual(rc_to, 1)
        finally:
            if proc_to.poll() is None:
                proc_to.kill()
                proc_to.wait()
            for s in (proc_to.stdin, proc_to.stdout, proc_to.stderr):
                if s is not None:
                    s.close()
        st_to = self._read_state(rdir_to)
        self.assertEqual(st_to["state"], "failed")
        self.assertIn("timed out", st_to["error"].lower())

        # 3. Oversized --prompt-stdin (> 4 MiB) fails cleanly without unbounded read.
        rdir_big = _mk_private_dir(self.tmp / "run-stdin-big")
        _write_private(
            rdir_big / "request.json",
            json.dumps({
                "harness": "claude",
                "mode": "chat",
                "model": "claude-sonnet-5-5",
                "cwd": str(self.cwd),
                "token_cap": 1000,
                "timeout_sec": 10,
            }),
        )
        proc_big = subprocess.run(
            [str(RUNNER), "--run-dir", str(rdir_big), "--prompt-stdin", "--test-harness-bin", str(fake)],
            input=b"p" * (4 * 1024 * 1024 + 4096),
            capture_output=True,
            timeout=10.0,
        )
        self.assertEqual(proc_big.returncode, 1)
        st_big = self._read_state(rdir_big)
        self.assertEqual(st_big["state"], "failed")
        self.assertIn("maximum size", st_big["error"].lower())

    def test_mode_timeout_maximums_enforced(self) -> None:
        fake = _write_fake_harness(
            self.tmp / "fake-timeout-cap",
            'import json, sys\n_ = sys.stdin.read()\nprint(json.dumps({"type":"result","subtype":"success","result":"OK","usage":{"input_tokens":5}}))\n',
        )
        for mode, ok_limit, over_limit in (
            ("chat", 300, 301),
            ("small", 300, 301),
            ("medium", 2400, 2401),
            ("large", 2400, 2401),
        ):
            with self.subTest(mode=mode, ok_limit=ok_limit):
                rdir_ok = self._setup_run(
                    {
                        "harness": "claude",
                        "mode": mode,
                        "model": "claude-sonnet-5-5",
                        "cwd": str(self.cwd),
                        "token_cap": 1000,
                        "timeout_sec": ok_limit,
                    },
                    "hi",
                    run_dir=self.tmp / f"run-to-ok-{mode}",
                )
                p_ok = self._run(["--run-dir", str(rdir_ok), "--test-harness-bin", str(fake)])
                self.assertEqual(p_ok.returncode, 0, p_ok.stderr)
                self.assertEqual(self._read_state(rdir_ok)["state"], "done")

                rdir_bad = self._setup_run(
                    {
                        "harness": "claude",
                        "mode": mode,
                        "model": "claude-sonnet-5-5",
                        "cwd": str(self.cwd),
                        "token_cap": 1000,
                        "timeout_sec": over_limit,
                    },
                    "hi",
                    run_dir=self.tmp / f"run-to-bad-{mode}",
                )
                p_bad = self._run(["--run-dir", str(rdir_bad), "--test-harness-bin", str(fake)])
                self.assertEqual(p_bad.returncode, 1)
                st_bad = self._read_state(rdir_bad)
                self.assertEqual(st_bad["state"], "failed")
                self.assertIn(str(ok_limit), st_bad["error"])

    def test_strict_permissions_fresh_events_nofollow_ancestors_and_verified_cwd(self) -> None:
        # 1. Existing non-private run_dir (0755) is refused fail-closed before state.json.
        open_dir = self.tmp / "run-open-0755"
        open_dir.mkdir(mode=0o755)
        open_dir.chmod(0o755)
        _write_private(
            open_dir / "request.json",
            json.dumps({
                "harness": "claude",
                "mode": "chat",
                "model": "claude-sonnet-5-5",
                "cwd": str(self.cwd),
                "token_cap": 1000,
            }),
        )
        _write_private(open_dir / "prompt.txt", "hi")
        p_open = self._run(["--run-dir", str(open_dir)])
        self.assertEqual(p_open.returncode, 2)
        self.assertIn("private", p_open.stderr.lower())
        self.assertFalse((open_dir / "state.json").exists())

        # 2. Existing non-private input files (request.json, prompt.txt, stop) refused fail-closed.
        for bad_file in ("request.json", "prompt.txt", "stop"):
            with self.subTest(non_private_file=bad_file):
                rdir = self._setup_run(
                    {
                        "harness": "claude",
                        "mode": "chat",
                        "model": "claude-sonnet-5-5",
                        "cwd": str(self.cwd),
                        "token_cap": 1000,
                    },
                    "hi",
                    run_dir=self.tmp / f"run-perm-{bad_file}",
                )
                target = rdir / bad_file
                if not target.exists():
                    _write_private(target, "stop\n")
                target.chmod(0o644)
                res = self._run(["--run-dir", str(rdir)])
                self.assertEqual(res.returncode, 1)
                st = self._read_state(rdir)
                self.assertEqual(st["state"], "failed")
                self.assertIn("private", st["error"].lower())

        # 3. Hard-linked input file refused fail-closed.
        hl_dir = self._setup_run(
            {
                "harness": "claude",
                "mode": "chat",
                "model": "claude-sonnet-5-5",
                "cwd": str(self.cwd),
                "token_cap": 1000,
            },
            "hi",
            run_dir=self.tmp / "run-hardlink",
        )
        os.link(hl_dir / "prompt.txt", self.tmp / "prompt-hardlink.txt")
        res_hl = self._run(["--run-dir", str(hl_dir)])
        self.assertEqual(res_hl.returncode, 1)
        st_hl = self._read_state(hl_dir)
        self.assertEqual(st_hl["state"], "failed")
        self.assertIn("hard-linked", st_hl["error"].lower())

        # 4. Existing events.jsonl refused without truncating it.
        ev_dir = self._setup_run(
            {
                "harness": "claude",
                "mode": "chat",
                "model": "claude-sonnet-5-5",
                "cwd": str(self.cwd),
                "token_cap": 1000,
            },
            "hi",
            run_dir=self.tmp / "run-existing-events",
        )
        _write_private(ev_dir / "events.jsonl", "PRESERVED\n")
        res_ev = self._run(["--run-dir", str(ev_dir)])
        self.assertEqual(res_ev.returncode, 1)
        st_ev = self._read_state(ev_dir)
        self.assertEqual(st_ev["state"], "failed")
        self.assertIn("events.jsonl", st_ev["error"].lower())
        self.assertEqual((ev_dir / "events.jsonl").read_text(encoding="utf-8"), "PRESERVED\n")

        # 5. Symlinked intermediate parent component of run_dir refused fail-closed.
        real_parent = _mk_private_dir(self.tmp / "real-parent")
        _mk_private_dir(real_parent / "child-run")
        link_parent = self.tmp / "link-parent"
        link_parent.symlink_to(real_parent)
        res_rp = self._run(["--run-dir", str(link_parent / "child-run")])
        self.assertEqual(res_rp.returncode, 2)
        self.assertIn("symlink", res_rp.stderr.lower())

        # 6. Symlinked intermediate parent component of cwd refused fail-closed.
        real_cwd_parent = self.tmp / "real-cwd-parent"
        real_cwd_sub = real_cwd_parent / "sub"
        real_cwd_sub.mkdir(parents=True)
        link_cwd_parent = self.tmp / "link-cwd-parent"
        link_cwd_parent.symlink_to(real_cwd_parent)
        cwd_dir = self._setup_run(
            {
                "harness": "claude",
                "mode": "chat",
                "model": "claude-sonnet-5-5",
                "cwd": str(link_cwd_parent / "sub"),
                "token_cap": 1000,
            },
            "hi",
            run_dir=self.tmp / "run-sym-cwd-parent",
        )
        res_cp = self._run(["--run-dir", str(cwd_dir)])
        self.assertEqual(res_cp.returncode, 1)
        st_cp = self._read_state(cwd_dir)
        self.assertEqual(st_cp["state"], "failed")
        self.assertIn("symlink", st_cp["error"].lower())

        # 7. Verified cwd_fd launches child in exact cwd without leaking extra directory FD.
        cwd_report = self.tmp / "cwd-report.json"
        fake_cwd = _write_fake_harness(
            self.tmp / "fake-cwd-check",
            f"""
import json, os, sys
from pathlib import Path
_ = sys.stdin.read()
open_fds = sorted(int(x) for x in os.listdir("/proc/self/fd") if x.isdigit()) if os.path.isdir("/proc/self/fd") else []
Path({str(cwd_report)!r}).write_text(json.dumps({{"cwd": os.getcwd(), "fds": open_fds}}), encoding="utf-8")
print(json.dumps({{"type":"result","subtype":"success","result":"OK","usage":{{"input_tokens":5}}}}))
""",
        )
        vdir = self._setup_run(
            {
                "harness": "claude",
                "mode": "chat",
                "model": "claude-sonnet-5-5",
                "cwd": str(self.cwd),
                "token_cap": 1000,
            },
            "hi",
            run_dir=self.tmp / "run-cwd-fd",
        )
        res_v = self._run(["--run-dir", str(vdir), "--test-harness-bin", str(fake_cwd)])
        self.assertEqual(res_v.returncode, 0, res_v.stderr)
        report = json.loads(cwd_report.read_text(encoding="utf-8"))
        self.assertEqual(report["cwd"], str(self.cwd))
        # Only stdin/stdout/stderr (0,1,2) plus the transient dirfd used by os.listdir('/proc/self/fd').
        self.assertLessEqual(len(report["fds"]), 4)

    def test_ordinary_diagnostic_lines_still_ignored_before_completion(self) -> None:
        fake = _write_fake_harness(
            self.tmp / "fake-diag-ok",
            """
import json, sys
_ = sys.stdin.read()
print("WARN: transient diagnostic notice", flush=True)
print("   ", flush=True)
print(json.dumps({"type":"result","subtype":"success","result":"clean answer","usage":{"input_tokens":5,"output_tokens":2}}), flush=True)
""",
        )
        rdir = self._setup_run(
            {
                "harness": "claude",
                "mode": "chat",
                "model": "claude-sonnet-5-5",
                "cwd": str(self.cwd),
                "token_cap": 1000,
                "timeout_sec": 30,
            },
            "hi",
            run_dir=self.tmp / "run-diag-ok",
        )
        proc = self._run(["--run-dir", str(rdir), "--test-harness-bin", str(fake)])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        st = self._read_state(rdir)
        self.assertEqual(st["state"], "done")
        self.assertEqual((rdir / "result.txt").read_text(encoding="utf-8"), "clean answer")

    def test_malformed_json_cleans_process_group_immediately(self) -> None:
        pids_file = self.tmp / "malformed-pids.json"
        fake = _write_fake_harness(
            self.tmp / "fake-malformed-pg",
            f"""
import json, os, subprocess, sys, time
from pathlib import Path
_ = sys.stdin.read()
sleeper = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
Path({str(pids_file)!r}).write_text(json.dumps({{"parent": os.getpid(), "child": sleeper.pid}}), encoding="utf-8")
print(json.dumps({{"type":"assistant","message":{{"id":"m1","usage":{{"input_tokens":5}},"content":[{{"type":"text","text":"kept partial"}}]}}}}) , flush=True)
print('{{"type":"broken', flush=True)
time.sleep(60)
""",
        )
        rdir = self._setup_run(
            {
                "harness": "claude",
                "mode": "chat",
                "model": "claude-sonnet-5-5",
                "cwd": str(self.cwd),
                "token_cap": 1000,
                "timeout_sec": 30,
            },
            "hi",
            run_dir=self.tmp / "run-malformed-pg",
        )
        proc = self._run(["--run-dir", str(rdir), "--test-harness-bin", str(fake)], timeout=5.0)
        self.assertEqual(proc.returncode, 1)
        st = self._read_state(rdir)
        self.assertEqual(st["state"], "failed")
        self.assertIn("malformed", (st["error"] or "").lower())
        self.assertEqual((rdir / "result.txt").read_text(encoding="utf-8"), "kept partial")
        pids = json.loads(pids_file.read_text(encoding="utf-8"))
        self.assertFalse(_pid_alive(pids["parent"]))
        self.assertFalse(_pid_alive(pids["child"]))

    def test_fifo_at_stop_request_or_prompt_refused_without_blocking(self) -> None:
        # 1. Pre-existing mode 0600 FIFO at stop, request.json, and prompt.txt refuses immediately.
        for fname in ("stop", "request.json", "prompt.txt"):
            with self.subTest(fifo_file=fname):
                fdir = _mk_private_dir(self.tmp / f"run-fifo-{fname}")
                if fname != "request.json":
                    _write_private(
                        fdir / "request.json",
                        json.dumps({
                            "harness": "claude",
                            "mode": "chat",
                            "model": "claude-sonnet-5-5",
                            "cwd": str(self.cwd),
                            "token_cap": 1000,
                            "timeout_sec": 15,
                        }),
                    )
                if fname != "prompt.txt":
                    _write_private(fdir / "prompt.txt", "hi")
                os.mkfifo(fdir / fname, 0o600)
                os.chmod(fdir / fname, 0o600)
                t0 = time.monotonic()
                res = self._run(["--run-dir", str(fdir)], timeout=3.0)
                self.assertLess(time.monotonic() - t0, 2.5)
                self.assertEqual(res.returncode, 1)
                self.assertNotIn("Traceback", res.stderr)
                st = self._read_state(fdir)
                self.assertEqual(st["state"], "failed")
                self.assertIn("non-regular", (st["error"] or "").lower())

        # 2. FIFO created at stop while a harness is running fails immediately without blocking and kills group.
        pids_file = self.tmp / "fifo-live-pids.json"
        fake = _write_fake_harness(
            self.tmp / "fake-fifo-live",
            f"""
import json, os, subprocess, sys, time
from pathlib import Path
_ = sys.stdin.read()
sleeper = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
Path({str(pids_file)!r}).write_text(json.dumps({{"parent": os.getpid(), "child": sleeper.pid}}), encoding="utf-8")
time.sleep(60)
""",
        )
        live_dir = self._setup_run(
            {
                "harness": "claude",
                "mode": "chat",
                "model": "claude-sonnet-5-5",
                "cwd": str(self.cwd),
                "token_cap": 1000,
                "timeout_sec": 30,
            },
            "hi",
            run_dir=self.tmp / "run-fifo-live",
        )
        proc = subprocess.Popen(
            [str(RUNNER), "--run-dir", str(live_dir), "--test-harness-bin", str(fake)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            wait_deadline = time.monotonic() + 5.0
            while not pids_file.exists() and time.monotonic() < wait_deadline:
                time.sleep(0.02)
            self.assertTrue(pids_file.exists(), "fake harness did not start")
            t0 = time.monotonic()
            os.mkfifo(live_dir / "stop", 0o600)
            os.chmod(live_dir / "stop", 0o600)
            rc = proc.wait(timeout=3.0)
            self.assertLess(time.monotonic() - t0, 3.0)
            self.assertEqual(rc, 1)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            for s in (proc.stdout, proc.stderr):
                if s is not None:
                    s.close()
        st_live = self._read_state(live_dir)
        self.assertEqual(st_live["state"], "failed")
        self.assertIn("non-regular", (st_live["error"] or "").lower())
        pids = json.loads(pids_file.read_text(encoding="utf-8"))
        self.assertFalse(_pid_alive(pids["parent"]))
        self.assertFalse(_pid_alive(pids["child"]))

    def test_kill_process_group_without_procfs_never_reaps_leader_before_final_sigkill(self) -> None:
        from unittest import mock

        mod = _load_runner_module()

        for esrch_after_sigkill in (True, False):
            with self.subTest(esrch_after_sigkill=esrch_after_sigkill):
                events: list[tuple] = []
                killed_with_sigkill = False

                class FakeProc:
                    pid = 42424
                    returncode = None

                    def poll(self):
                        events.append(("poll",))
                        raise AssertionError("proc.poll() must never be called during kill_process_group")

                    def wait(self, timeout=None):
                        events.append(("wait", timeout))
                        self.returncode = 0
                        return 0

                    def kill(self):
                        events.append(("kill",))

                def fake_killpg(pgid, sig):
                    nonlocal killed_with_sigkill
                    events.append(("killpg", pgid, sig))
                    if sig == signal.SIGKILL:
                        killed_with_sigkill = True
                        return
                    if sig == 0 and esrch_after_sigkill and killed_with_sigkill:
                        raise ProcessLookupError(3, "No such process")

                orig_isdir = os.path.isdir

                def no_proc_isdir(path):
                    if path == "/proc":
                        return False
                    return orig_isdir(path)

                fake_clock = [0.0]

                def fake_monotonic():
                    return fake_clock[0]

                def fake_sleep(sec):
                    fake_clock[0] += sec

                fake_proc = FakeProc()
                with (
                    mock.patch.object(mod.os, "killpg", side_effect=fake_killpg),
                    mock.patch.object(mod.os.path, "isdir", side_effect=no_proc_isdir),
                    mock.patch.object(mod.time, "monotonic", side_effect=fake_monotonic),
                    mock.patch.object(mod.time, "sleep", side_effect=fake_sleep),
                ):
                    mod.kill_process_group(fake_proc, grace_sec=0.03, kill_wait_sec=0.03)

                sigterm_idx = events.index(("killpg", 42424, signal.SIGTERM))
                sigkill_idx = events.index(("killpg", 42424, signal.SIGKILL))
                wait_indices = [i for i, ev in enumerate(events) if ev[0] == "wait"]
                self.assertEqual(len(wait_indices), 1)
                wait_idx = wait_indices[0]
                self.assertLess(sigterm_idx, sigkill_idx)
                self.assertLess(sigkill_idx, wait_idx)
                # No killpg calls may occur after proc.wait() reaps the leader.
                post_wait_killpg = [ev for ev in events[wait_idx + 1 :] if ev[0] == "killpg"]
                self.assertEqual(post_wait_killpg, [])
                self.assertEqual(fake_proc.returncode, 0)

        # Also verify _leader_exited_no_reap never calls proc.poll() when waitid, /proc, and kqueue are unavailable.
        class NoPollProc:
            pid = 42425
            returncode = None

            def poll(self):
                raise AssertionError("_leader_exited_no_reap must not call proc.poll()")

        orig_isdir = os.path.isdir
        with (
            mock.patch.object(mod.os, "waitid", None, create=True),
            mock.patch.object(mod.os.path, "isdir", side_effect=lambda p: False if p == "/proc" else orig_isdir(p)),
            mock.patch.object(mod.select, "kqueue", None, create=True),
            mock.patch.object(mod.os, "kill", return_value=None),
        ):
            self.assertIsNone(mod._leader_exited_no_reap(NoPollProc()))

        with (
            mock.patch.object(mod.os, "waitid", None, create=True),
            mock.patch.object(mod.os.path, "isdir", side_effect=lambda p: False if p == "/proc" else orig_isdir(p)),
            mock.patch.object(mod.select, "kqueue", None, create=True),
            mock.patch.object(mod.os, "kill", side_effect=ProcessLookupError(3, "No such process")),
        ):
            self.assertTrue(mod._leader_exited_no_reap(NoPollProc()))

    def test_live_partial_result_flush_and_pane_mode(self) -> None:
        """Streaming writes partial result.txt live for ROLE/tail detection and --pane prints sanitized progress."""
        script = _write_fake_harness(
            self.tmp / "fake_stream_role",
            """import json, sys, time
_ = sys.stdin.read()
ev1 = {"type": "assistant", "message": {"id": "m1", "usage": {"input_tokens": 100, "output_tokens": 20}, "content": [{"type": "text", "text": "ROLE: scout\\nInvestigating...\\n"}]}}
sys.stdout.write(json.dumps(ev1) + "\\n")
sys.stdout.flush()
time.sleep(0.35)
ev2 = {"type": "result", "subtype": "success", "is_error": False, "usage": {"input_tokens": 120, "output_tokens": 40}, "result": "ROLE: scout\\nFinal text\\n"}
sys.stdout.write(json.dumps(ev2) + "\\n")
sys.stdout.flush()
""",
        )
        self._setup_run(
            {
                "harness": "claude",
                "mode": "medium",
                "model": "claude-sonnet-5-5",
                "thinking": "medium",
                "web": True,
                "cwd": str(self.cwd),
                "token_cap": 150000,
                "timeout_sec": 30,
            },
            "Investigate fold",
        )
        proc = subprocess.Popen(
            [sys.executable, str(RUNNER), "--run-dir", str(self.run_dir), "--pane", "--test-harness-bin", str(script)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        seen_live_role = False
        deadline = time.monotonic() + 3.0
        try:
            while time.monotonic() < deadline and proc.poll() is None:
                res_file = self.run_dir / "result.txt"
                if res_file.exists():
                    txt = res_file.read_text(encoding="utf-8")
                    if "ROLE: scout" in txt and "Investigating" in txt:
                        seen_live_role = True
                        break
                time.sleep(0.03)
            out, err = proc.communicate(timeout=5)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=2)
        self.assertEqual(proc.returncode, 0, err)
        self.assertTrue(seen_live_role, "expected partial result.txt with ROLE: scout before completion")
        self.assertIn("[enhance] medium", out)
        self.assertIn("[done]", out)
        self.assertEqual((self.run_dir / "result.txt").read_text(encoding="utf-8"), "ROLE: scout\nFinal text\n")

    def test_pty_sighup_kills_process_group_and_skips_pane_hold(self) -> None:
        """Closing a running --pane PTY sends SIGHUP: runner cleans the harness process group and exits cleanly with no hold."""
        pids_file = self.tmp / "pty-sighup-pids.json"
        fake = _write_fake_harness(
            self.tmp / "fake_pty_sighup",
            f"""import json, os, signal, subprocess, sys, time
from pathlib import Path
signal.signal(signal.SIGTERM, signal.SIG_IGN)
_ = sys.stdin.read()
sleeper = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
Path({str(pids_file)!r}).write_text(json.dumps({{"parent": os.getpid(), "child": sleeper.pid}}), encoding="utf-8")
time.sleep(60)
""",
        )
        self._setup_run(
            {
                "harness": "pi",
                "mode": "medium",
                "model": "openai-codex-2/gpt-6.3-astra",
                "thinking": "medium",
                "cwd": str(self.cwd),
                "token_cap": 50000,
                "timeout_sec": 60,
            },
            "Hang until terminal closes",
        )
        runner_pid, master_fd = pty.fork()
        if runner_pid == 0:
            os.execv(
                str(RUNNER),
                [str(RUNNER), "--pane", "--run-dir", str(self.run_dir), "--test-harness-bin", str(fake)],
            )

        master_closed = False
        pids: dict[str, int] | None = None
        wait_status: int | None = None
        try:
            start_deadline = time.monotonic() + 5.0
            while time.monotonic() < start_deadline:
                if pids_file.exists() and pids_file.stat().st_size > 0:
                    try:
                        pids = json.loads(pids_file.read_text(encoding="utf-8"))
                        break
                    except json.JSONDecodeError:
                        pass
                time.sleep(0.02)
            self.assertIsNotNone(pids, "fake harness did not start in time")
            assert pids is not None
            self.assertTrue(_pid_alive(pids["parent"]))
            self.assertTrue(_pid_alive(pids["child"]))

            t0 = time.monotonic()
            os.close(master_fd)
            master_closed = True

            exit_deadline = t0 + 3.0
            while time.monotonic() < exit_deadline:
                wpid, st = os.waitpid(runner_pid, os.WNOHANG)
                if wpid == runner_pid:
                    wait_status = st
                    break
                time.sleep(0.02)
            elapsed = time.monotonic() - t0
            self.assertIsNotNone(wait_status, "runner did not exit within 3s after PTY hangup")
            assert wait_status is not None
            self.assertTrue(os.WIFEXITED(wait_status), f"expected clean exit after SIGHUP, got wait status {wait_status}")
            self.assertEqual(os.WEXITSTATUS(wait_status), 0)
            self.assertLess(elapsed, 3.0)

            st_doc = self._read_state()
            self.assertEqual(st_doc["state"], "stopped")
            self.assertFalse(_pid_alive(pids["parent"]), "fake harness leader survived PTY hangup")
            self.assertFalse(_pid_alive(pids["child"]), "descendant process survived PTY hangup")
        finally:
            if not master_closed:
                try:
                    os.close(master_fd)
                except OSError:
                    pass
            if wait_status is None:
                try:
                    os.kill(runner_pid, signal.SIGKILL)
                    os.waitpid(runner_pid, 0)
                except OSError:
                    pass
            if pids is not None:
                for p in (pids["parent"], pids["child"]):
                    if _pid_alive(p):
                        try:
                            os.kill(p, signal.SIGKILL)
                        except OSError:
                            pass


if __name__ == "__main__":
    unittest.main()
