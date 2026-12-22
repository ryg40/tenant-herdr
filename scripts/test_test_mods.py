"""Tests of scripts/test-mods, on a copy of the tool beside a small mods-local/ tree, and of the
upgrade guard scripts/check-upstream-forks.mjs that its --unit runs.

Run: PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s scripts -p test_test_mods.py
"""
import contextlib
import hashlib
import io
import json
import runpy
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

TOOL = Path(__file__).resolve().parent / "test-mods"
GUARD = TOOL.parent / "check-upstream-forks.mjs"
REPO = TOOL.parent.parent
PASSING = 'import test from "node:test";\ntest("passes", () => {});\n'
FAILING = 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("fails", () => assert.equal(1, 2));\n'
# Logs the name of the folder that it checks, writes into it as herdr-app check does, and then
# prints the completion line of herdr-app check.
FAKE_CHECK = ('#!/bin/sh\n[ "$1" = check ] || exit 2\nbasename "$2" >> "{log}"\n: > "$2/gpui-kit.d.ts"\n'
              ': > "$2/jsconfig.json"\necho "check passed: $2"\n')


def snapshot(root):
    return {str(p.relative_to(root)): p.read_bytes() if p.is_file() else None for p in sorted(root.rglob("*"))}


class TestMods(unittest.TestCase):
    def setUp(self):
        self.scratch = Path(tempfile.mkdtemp(prefix="test-mods-test-"))
        self.addCleanup(shutil.rmtree, self.scratch, ignore_errors=True)
        self.repo = self.scratch / "repo"
        (self.repo / "scripts").mkdir(parents=True)
        shutil.copy2(TOOL, self.repo / "scripts/test-mods")

    def write(self, rel, text):
        path = self.repo / "mods-local" / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def tool(self, *args):
        return subprocess.run([sys.executable, str(self.repo / "scripts/test-mods"), *args],
                              capture_output=True, text=True, timeout=120)

    @unittest.skipIf(shutil.which("node") is None, "no node on PATH")
    def test_unit_fails_on_a_failing_test_in_an_imported_file(self):
        # more.test.js is imported by another test file, as in walkr.
        self.write("m/test/main.test.js", 'import "./more.test.js";\n' + PASSING)
        self.write("m/test/more.test.js", PASSING)
        result = self.tool("--unit")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.write("m/test/more.test.js", FAILING)
        result = self.tool("--unit")
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)

    @unittest.skipIf(shutil.which("node") is None, "no node on PATH")
    def test_stalled_folder_fails_and_the_next_folder_runs(self):
        marker = self.scratch / "ran"
        self.write("first/stall.test.js", PASSING + "setTimeout(() => {}, 8000); // fixed-wait: a stall for the timeout test\n")
        self.write("next/run.test.js", PASSING + 'import fs from "node:fs";\n'
                   + f'fs.writeFileSync({json.dumps(str(marker))}, "ok");\n')
        unit = runpy.run_path(str(self.repo / "scripts/test-mods"))["unit"]
        with contextlib.redirect_stdout(io.StringIO()) as output:
            passed = unit(self.scratch, timeout=2)
        self.assertFalse(passed, output.getvalue())
        self.assertTrue(marker.is_file(), output.getvalue())

    def test_check_leaves_the_mods_tree_unchanged(self):
        self.write("one/main.js", "export default {};\n")
        self.write("one/mod.json", "{}\n")
        self.write("_lib/shared.js", "export const a = 1;\n")
        log = self.scratch / "checked.txt"
        fake = self.scratch / "herdr-app"
        fake.write_text(FAKE_CHECK.format(log=log), encoding="utf-8")
        fake.chmod(0o755)
        before = snapshot(self.repo)
        result = self.tool("--check", "--bin", str(fake))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(log.read_text(encoding="utf-8").split(), ["one"])
        self.assertEqual(snapshot(self.repo), before)

    @unittest.skipIf(shutil.which("node") is None, "no node on PATH")
    def test_upstream_guard_fails_when_a_shipped_base_file_changes(self):
        def guard(root):
            return subprocess.run(["node", str(GUARD), "--root", str(root)], capture_output=True, text=True, timeout=60)

        result = guard(REPO)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        # A small tree of the test's own: one shipped mod, one local copy of it, and their record.
        tree = self.scratch / "tree"
        base = tree / "defaults/mods/base/main.js"
        base.parent.mkdir(parents=True)
        base.write_bytes(b"export default {};\n")
        commit = "0123456789abcdef0123456789abcdef01234567"
        (tree / "mods-local/copy").mkdir(parents=True)
        (tree / "mods-local/copy/mod.json").write_text(
            json.dumps({"cloned_from": {"name": "base", "version": "0.0.0", "commit": commit}}), encoding="utf-8")
        record = {"copy": {"shipped": "base", "commit": commit,
                           "files": {"main.js": hashlib.sha256(base.read_bytes()).hexdigest()}}}
        (tree / "mods-local/UPSTREAM-BASES.json").write_text(json.dumps(record), encoding="utf-8")
        result = guard(tree)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        data = bytearray(base.read_bytes())
        data[0] ^= 1
        base.write_bytes(bytes(data))
        result = guard(tree)
        # Exit 1 is the contract "a shipped file differs"; exit 2 is "the guard cannot run".
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main()
