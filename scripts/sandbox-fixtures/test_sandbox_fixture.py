#!/usr/bin/env python3
"""Smoke probe of the sandbox fixture, with no display: a fake weston, a fake herdr-core, and
HERDR_APP_BIN=/bin/true as the window.

    python3 -I scripts/sandbox-fixtures/test_sandbox_fixture.py

It proves that a given binary skips `cargo build`, that the fixture's services answer on ports
from the system and its layouts name no other port, that a layout with a live port or a networked
block without its mock address is refused, that a name with a path in it is refused, that the
default network fails closed (no app starts), and that `scripts/sandbox down` leaves nothing,
writes nothing to HOME and sends no stop once the sandbox is gone.
"""
import base64, json, os, secrets, shutil, socket, subprocess, sys, tempfile, time, unittest, urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
SANDBOX = HERE.parent / "sandbox"
LIVE_PORTS = {18765, 18766, 6790}
sys.path.insert(0, str(HERE))
sys.dont_write_bytecode = True
import mock_services  # noqa: E402


def program(path, body):
    path.write_text("#!/bin/sh\n" + body)
    path.chmod(0o755)


def more(conn):
    """The next bytes of the socket: an early end of the stream fails, a silent one times out."""
    data = conn.recv(65536)
    if not data:
        raise AssertionError("the mock closed the stream early")
    return data


def first_frame(port):
    """The first text frame of the WebSocket at ws://127.0.0.1:<port>/a2ui."""
    with socket.create_connection(("127.0.0.1", port), timeout=5) as conn:
        key = base64.b64encode(secrets.token_bytes(16)).decode()
        conn.sendall((f"GET /a2ui HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                      f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        data = b""
        while b"\r\n\r\n" not in data:
            data += more(conn)
        head, data = data.split(b"\r\n\r\n", 1)
        assert head.startswith(b"HTTP/1.1 101"), head
        while len(data) < 2:
            data += more(conn)
        size, at = data[1] & 0x7F, 2
        if size == 126:
            while len(data) < 4:
                data += more(conn)
            size, at = int.from_bytes(data[2:4], "big"), 4
        while len(data) < at + size:
            data += more(conn)
        return json.loads(data[at:at + size])


class SandboxFixture(unittest.TestCase):
    def setUp(self):
        self.name = "probe-" + secrets.token_hex(4)
        self.root = Path(f"/var/tmp/herdr-app-{self.name}")
        # Each `down` of the probe runs only on a root that the probe made itself.
        self.assertFalse(os.path.lexists(self.root), f"{self.root} exists before the probe")
        self.tmp = Path(tempfile.mkdtemp(prefix="sandbox-probe-"))
        fake = self.tmp / "fake"
        fake.mkdir()
        program(fake / "cargo", f'echo "$*" >>{self.tmp}/cargo.calls\nexit 1\n')
        # A shell named weston, so its process passes the sandbox's check of its own display.
        program(fake / "weston", 'for a; do case $a in --log=*) log=${a#--log=} ;; esac; done\n'
                'echo "xserver listening on display :99" >"$log"\n'
                'trap \'kill $c 2>/dev/null; exit 0\' TERM\nwhile :; do sleep 1 & c=$!; wait $c; done\n')
        program(fake / "herdr-core", f'[ "$1" = --version ] && {{ echo "hc 0.0.0-probe"; exit 0; }}\necho "$*" >>{self.tmp}/hc.calls\n')
        # A step that runs a plain `hc` before the core is linked finds this one, not an installed one.
        program(fake / "hc", f'echo "$*" >>{self.tmp}/fallback-hc.calls\nexit 1\n')
        program(fake / "app", f'echo "$*" >>{self.tmp}/app.calls\n')
        (self.tmp / "home").mkdir()
        self.env = {"PATH": f"{fake}:{os.environ['PATH']}", "HOME": str(self.tmp / "home"), "HERDR_APP_SANDBOX": self.name,
                    "HERDR_APP_BIN": str(fake / "app"), "HERDR_CORE_BIN": str(fake / "herdr-core"),
                    "HERDR_APP_SANDBOX_FIXTURE": "pill", "HERDR_APP_SANDBOX_NET": "host",
                    "HC_SOCKET": "/nonexistent/caller-core.sock", "CLAUDE_CONFIG_DIR": "/nonexistent/caller-claude"}

    def tearDown(self):
        try:
            if self.root.exists():
                down = self.sandbox("down")
                self.assertEqual(down.returncode, 0, down.stdout + down.stderr)
        finally:
            shutil.rmtree(self.tmp, ignore_errors=True)

    def sandbox(self, *args):
        return subprocess.run([str(SANDBOX), *args], env=self.env, capture_output=True, text=True, timeout=60)

    def test_prebuilt_fixture_skips_cargo_and_reaches_only_its_mock_ports(self):
        # A name with a path in it, or an empty one, is refused. `log` deletes and signals nothing,
        # so a regression here cannot reach the root of another name (`down` would).
        for bad in ("../" + self.name, self.name + "/x", ""):
            refused = subprocess.run([str(SANDBOX), "log"], env={**self.env, "HERDR_APP_SANDBOX": bad},
                                     capture_output=True, text=True, timeout=60)
            self.assertEqual(refused.returncode, 2, f"{bad!r}: {refused.stdout}{refused.stderr}")

        up = self.sandbox("up")
        self.assertEqual(up.returncode, 0, up.stdout + up.stderr)
        self.assertFalse((self.tmp / "cargo.calls").exists(), "HERDR_APP_BIN is set, but cargo ran")

        ports = json.loads((self.root / "ports.json").read_text())
        mock = {ports["rail"], ports["artifacts"]}
        self.assertEqual(len(mock), 2)
        self.assertFalse(mock & LIVE_PORTS, ports)
        for path in (self.root / "home/layouts").glob("fixture-*.json"):
            for match in mock_services.ADDRESS.finditer(path.read_text()):
                self.assertIn(int(match.group(2)), mock, f"{path.name}: {match.group(0)}")
        self.assertEqual(first_frame(ports["rail"])["createSurface"]["surfaceId"], "owner-tasks")
        loopback = urllib.request.build_opener(urllib.request.ProxyHandler({}))  # no proxy of the caller
        with loopback.open(f"http://127.0.0.1:{ports['artifacts']}/api/state", timeout=5) as reply:
            self.assertEqual(json.loads(reply.read())["count"], len(mock_services.PAGES))

        # The caller's core socket does not reach `hc`: it runs the linked core.
        hc = self.sandbox("hc", "list")
        self.assertEqual(hc.returncode, 0, hc.stderr)
        self.assertIn("list", (self.tmp / "hc.calls").read_text())

        # A layout that names a live port, or a networked block with no address (its default is a
        # live port), is refused, and nothing is written.
        for body in ('{"content": {"props": {"address": "ws://127.0.0.1:18766/a2ui"}}}',
                     '{"children": [{"content": {"mod": "owner-rail", "props": {"block": "owner-rail"}}}]}',
                     '{"content": {"mod": "owner-rail"}}'):
            bad = Path(tempfile.mkdtemp(dir=self.tmp))
            (bad / "layout-live.json").write_text(body)
            with self.assertRaises(ValueError, msg=body):
                mock_services.render_layouts(bad, bad / "out", ports)
            self.assertFalse((bad / "out").exists())

        mock_pid = ports["pid"]
        down = self.sandbox("down")
        self.assertEqual(down.returncode, 0, down.stdout + down.stderr)
        self.assertFalse(self.root.exists())
        for _ in range(30):
            if not Path(f"/proc/{mock_pid}").exists():
                break
            time.sleep(0.1)
        self.assertFalse(Path(f"/proc/{mock_pid}").exists(), "the mock services still run")
        self.assertEqual(list((self.tmp / "home").iterdir()), [], "the sandbox wrote to HOME")

        # Once it is gone, `down` sends no stop to any core.
        calls = (self.tmp / "hc.calls").read_text()
        again = self.sandbox("down")
        self.assertEqual(again.returncode, 0, again.stdout + again.stderr)
        self.assertEqual((self.tmp / "hc.calls").read_text(), calls)
        self.assertFalse((self.tmp / "fallback-hc.calls").exists(), "a plain hc ran")

    def test_private_network_fails_closed_before_the_app(self):
        # The default network of a fixture, where no namespace can be made: `up` fails, no app runs.
        program(self.tmp / "fake" / "unshare", f'echo "$*" >>{self.tmp}/unshare.calls\n'
                'echo "probe: user namespaces refused" >&2\nexit 1\n')
        del self.env["HERDR_APP_SANDBOX_NET"]
        up = self.sandbox("up")
        self.assertNotEqual(up.returncode, 0, up.stdout + up.stderr)
        # It failed at the network, not at an earlier step.
        self.assertTrue((self.tmp / "unshare.calls").exists(), "up failed before it tried the network: " + up.stderr)
        self.assertIn("network", up.stderr)
        self.assertFalse((self.tmp / "app.calls").exists(), "the app ran without its own network")
        self.assertFalse((self.root / "ports.json").exists(), "the mock services started")

    def test_pass_through_needs_the_host_network_and_plain_names(self):
        # HERDR_APP_SANDBOX_PASS without HERDR_APP_SANDBOX_NET=host in the same command, with an
        # item that is not a plain name (a pattern too: it is never matched against the files of the
        # folder, here one named PROBE_KEY), or with a name that the fixture sets itself (LANG), is
        # refused before anything starts; no value is shown.
        secret = "probe-" + secrets.token_hex(8)
        env = {**self.env, "PROBE_KEY": secret, "HERDR_APP_SANDBOX_PASS": "PROBE_KEY", "LANG": "C.UTF-8"}
        del env["HERDR_APP_SANDBOX_NET"]
        here = self.tmp / "folder"
        here.mkdir()
        (here / "PROBE_KEY").write_text("")
        for extra in ({}, {"HERDR_APP_SANDBOX_NET": "none"},
                      {"HERDR_APP_SANDBOX_NET": "host", "HERDR_APP_SANDBOX_PASS": f"PROBE_KEY={secret}"},
                      {"HERDR_APP_SANDBOX_NET": "host", "HERDR_APP_SANDBOX_PASS": "PROBE_K*"},
                      {"HERDR_APP_SANDBOX_NET": "host", "HERDR_APP_SANDBOX_PASS": "PROBE_KEY LANG"}):
            up = subprocess.run([str(SANDBOX), "up"], env={**env, **extra}, cwd=here, capture_output=True, text=True, timeout=60)
            self.assertEqual(up.returncode, 2, f"{extra}: {up.stdout}{up.stderr}")
            self.assertNotIn(secret, up.stdout + up.stderr)
            self.assertFalse(self.root.exists(), f"{extra}: up made its root")
            self.assertFalse((self.tmp / "app.calls").exists(), f"{extra}: the app ran")

    def test_passed_name_is_the_only_variable_of_the_caller_that_the_window_gets(self):
        # The window gets the fixture's own variables and the one passed name: no other variable
        # of the caller and no exported bash function, each with an inert marker value.
        marker = "inert-" + secrets.token_hex(6)
        program(self.tmp / "fake" / "app", f'[ $# -eq 0 ] && tr "\\0" "\\n" </proc/$$/environ >{self.tmp}/env.part && mv {self.tmp}/env.part {self.tmp}/app.env\n'
                f'echo "$*" >>{self.tmp}/app.calls\n')
        env = {**self.env, "PROBE_KEY": f"pass-{marker}", "OTHER_PROBE": f"other-{marker}",
               "BASH_FUNC_probe_fn%%": f"() {{ echo fn-{marker}; }}", "HERDR_APP_SANDBOX_PASS": "PROBE_KEY"}
        up = subprocess.run([str(SANDBOX), "up"], env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(up.returncode, 0, up.stdout + up.stderr)
        for _ in range(50):
            if (self.tmp / "app.env").exists():
                break
            time.sleep(0.1)
        lines = (self.tmp / "app.env").read_text().splitlines()
        self.assertIn(f"PROBE_KEY=pass-{marker}", lines)
        self.assertEqual([line for line in lines if marker in line], [f"PROBE_KEY=pass-{marker}"])
        self.assertFalse([line for line in lines if line.startswith("BASH_FUNC_")])
        own = {"PATH", "HC_SOCKET", "HERDR_CORE_DIRS", "HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
               "XDG_STATE_HOME", "XDG_RUNTIME_DIR", "TMPDIR", "HC_SESSION", "HERDR_APP_HOME", "HERDR_APP_NO_SOUND",
               "HERDR_TELEMETRY", "DO_NOT_TRACK", "WAYLAND_DISPLAY",
               # The caller's, or bash's own, that the fixture keeps (fork_kept).
               "USER", "LOGNAME", "SHELL", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "TERM", "TZ", "DISPLAY"}
        self.assertLessEqual({line.split("=", 1)[0] for line in lines}, own | {"PROBE_KEY"})


if __name__ == "__main__":
    unittest.main()
