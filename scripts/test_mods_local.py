"""Tests of scripts/mods-local, on a copy of the tool beside a small checkout, with a temporary
app home, HOME, TMPDIR and Claude Code config folder. Also tests scripts/heavy-job and the
ratchet of fixed-time waits of scripts/test-mods.

Run: PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s scripts -p test_mods_local.py
"""
import fcntl
import json
import os
import select
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

TOOL = Path(__file__).resolve().parent / "mods-local"
DEFAULT_KEYS = "keys.macos.json" if sys.platform == "darwin" else "keys.json"
SECONDARY = "cmd" if sys.platform == "darwin" else "ctrl"
CHAT_KEY = f"{SECONDARY}-shift-m"
PERMISSION_HOOK_TIMEOUT_S = 630
# Runs the tool with a stand-in for a full disk: the first write of the record after the file
# WATCHED (in a target of the install) changed in the home fails.
RECORD_FAILS = """
import errno, os, runpy, sys
tool, watched = sys.argv[1], sys.argv[2]
first, real, fired = open(watched, "rb").read(), os.replace, []
def changed():
    try:
        with open(watched, "rb") as handle:
            return handle.read() != first
    except OSError:
        return False
def replace(src, dst, *args, **kwargs):
    if os.path.basename(os.fspath(dst)) == ".local-mods-installed.json" and not fired and changed():
        fired.append(True)
        raise OSError(errno.ENOSPC, "No space left on device (a stand-in of the test)")
    return real(src, dst, *args, **kwargs)
os.replace = replace
sys.argv = [tool] + sys.argv[3:]
runpy.run_path(tool, run_name="__main__")
"""
# Runs the tool while its new version of the file WATCHED cannot go in (the first link or rename
# onto that path): "save" makes a program save that file in the moment before, "refuse" makes the
# disk refuse the new file (a stand-in of the test).
PLACEMENT_FAILS = """
import errno, os, runpy, sys
tool, watched, how = sys.argv[1], sys.argv[2], sys.argv[3]
real_link, real_rename, fired = os.link, os.rename, []
def new_version(src, dst):
    if os.fspath(dst) != watched or fired:
        return
    fired.append(True)
    if how == "refuse":
        raise OSError(errno.ENOSPC, "No space left on device (a stand-in of the test)")
    with open(watched + ".save", "wb") as handle:
        handle.write(b'{\\n  "zoom": 1.0\\n}\\n')
    os.replace(watched + ".save", watched)
def link(src, dst, *args, **kwargs):
    new_version(src, dst)
    return real_link(src, dst, *args, **kwargs)
def rename(src, dst, *args, **kwargs):
    new_version(src, dst)
    return real_rename(src, dst, *args, **kwargs)
os.link, os.rename = link, rename
sys.argv = [tool] + sys.argv[4:]
runpy.run_path(tool, run_name="__main__")
"""
TEMPLATE = {"id": "root", "type": "row", "theme": "tokyo-pill", "gap": 8, "children": [
    {"id": "spaces", "type": "block", "content": {"mod": "spaces-status", "props": {"helper": "h"}}}]}


def personal_layout(with_role_set):
    children = [{"id": "spaces", "type": "block", "content": {"mod": "spaces-status"}}]
    if with_role_set:
        children.append({"id": "rs-block", "type": "block", "content": {"mod": "role-set", "props": {"helper": "my-helper"}},
                         "size": {"px": 0}, "hidden": True})
    return json.dumps({"id": "root", "type": "row", "theme": "tokyo-pill", "gap": 8, "children": children}, indent=2) + "\n"


def rail_layout():
    """A pill layout whose right rail (the node right) holds one block, as in layouts-local/."""
    rail = {"id": "right-panels", "type": "column", "gap": 8, "children": [
        {"id": "walkr", "type": "block", "content": {"mod": "walkr"}, "size": {"weight": 1}, "min": 42}]}
    return json.dumps({"id": "root", "type": "row", "theme": "tokyo-pill", "gap": 8, "children": [
        {"id": "spaces", "type": "block", "content": {"mod": "spaces-status"}},
        {"id": "right", "type": "stack", "active": "right-panels", "children": [rail]}]}, indent=2) + "\n"


def panel_blocks(path):
    """(mod, inside the node right, hidden) of each block of a panel mod in a layout file."""
    def walk(node, in_rail):
        in_rail = in_rail or node.get("id") == "right"
        content = node.get("content") if isinstance(node.get("content"), dict) else {}
        if node.get("type") == "block" and content.get("mod") in ("todo-panel", "timeline-panel"):
            yield content["mod"], in_rail, node.get("hidden") is True
        for child in node.get("children", []) + node.get("floating", []):
            yield from walk(child, in_rail)
    return sorted(walk(json.loads(path.read_text(encoding="utf-8")), False))


def tree(root, times=False):
    """Each entry below root, without following a link: its type and content (and times)."""
    out = {}
    for dirpath, dirnames, filenames in os.walk(root):
        for name in dirnames + filenames:
            path = Path(dirpath) / name
            info = os.lstat(path)
            rel = path.relative_to(root).as_posix()
            if stat.S_ISLNK(info.st_mode):
                out[rel] = ("link", os.readlink(path))
            elif stat.S_ISDIR(info.st_mode):
                out[rel] = ("dir", info.st_mtime_ns if times else None)
            else:
                out[rel] = ("file", path.read_bytes(), stat.S_IMODE(info.st_mode), info.st_mtime_ns if times else None)
    if times:
        out["."] = os.lstat(root).st_mtime_ns
    return out


class ModsLocal(unittest.TestCase):
    def setUp(self):
        self.scratch = Path(tempfile.mkdtemp(prefix="mods-local-test-"))
        self.addCleanup(shutil.rmtree, self.scratch, ignore_errors=True)
        self.repo = self.scratch / "repo"
        (self.repo / "scripts").mkdir(parents=True)
        shutil.copy2(TOOL, self.repo / "scripts/mods-local")
        self.src("mods-local/_lib/shared.js", "export const shared = 1;\n")
        self.src("mods-local/a/main.js", 'import { shared } from "../_lib/shared.js";\nexport default shared;\n')
        self.src("mods-local/a/mod.json", "{}\n")
        self.src("mods-local/a/test/a.test.js", "// not installed\n")
        self.src("mods-local/a/.gitignore", "gpui-kit.d.ts\n")
        self.src("mods-local/chat-pane/main.js", "export default {};\n")
        self.src("mods-local/chat-pane/mod.json", "{}\n")
        self.src("mods-local/chat-pane/claude-session.py", "import sys\nsys.exit(0)\n")
        self.src("mods-local/chat-pane/permission-request.py", "import sys\nsys.exit(0)\n")
        self.src("mods-local/spaces-status/main.js", "export default {};\n")
        self.src("mods-local/spaces-status/mod.json", "{}\n")
        self.src("mods-local/UPSTREAM-BASES.json", "{}\n")
        self.src("themes-local/t.json", '{"name": "t"}\n')
        self.src("layouts-local/tenant-pill.json", json.dumps(TEMPLATE, indent=2) + "\n")
        # The ' in the name checks the quoting of the hook command.
        self.home = self.scratch / "app home's"
        self.home.mkdir()
        self.config = self.scratch / "claude-config"
        self.config.mkdir()
        self.env = {k: v for k, v in os.environ.items() if k not in ("HERDR_APP_HOME", "XDG_CONFIG_HOME", "CLAUDE_CONFIG_DIR")}
        for name in ("user-home", "tmp"):
            (self.scratch / name).mkdir()
        self.env.update(HOME=str(self.scratch / "user-home"), TMPDIR=str(self.scratch / "tmp"),
                        PYTHONDONTWRITEBYTECODE="1", GIT_CEILING_DIRECTORIES=str(self.scratch))

    def src(self, rel, text):
        self.write(self.repo / rel, text)

    def write(self, path, text):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def tool(self, *args, home=True):
        command = [sys.executable, str(self.repo / "scripts/mods-local"), *args]
        if home:
            command += ["--home", str(self.home)]
        return subprocess.run(command, capture_output=True, text=True, env=self.env, timeout=120)

    def ok(self, *args):
        result = self.tool(*args)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return result

    def home_state(self):
        state = tree(self.home)
        return {k: v for k, v in state.items() if not k.startswith(".local-mods-backups")}

    def outside_home(self):
        """The scratch folder without the app home: what a command must not change."""
        name = self.home.name
        return {k: v for k, v in tree(self.scratch, times=True).items() if k != name and not k.startswith(name + "/")}

    def panels(self):
        for name in ("todo-panel", "timeline-panel"):
            self.src(f"mods-local/{name}/main.js", f"// a stand-in of {name}\nexport default {{}};\n")
            self.src(f"mods-local/{name}/mod.json", "{}\n")

    def editor_mod(self):
        self.src("mods-local/nvim-editor/main.js", "export default {};\n")
        self.src("mods-local/nvim-editor/mod.json", "{}\n")
        self.src("mods-local/nvim-editor/nvim/init.lua", "-- init\n")
        self.src("mods-local/nvim-editor/nvim/lua/tenant_editor/init.lua", "return {}\n")
        self.src("mods-local/nvim-editor/nvim/lazy-lock.json", '{"lazy.nvim": {"commit": "abc"}}\n')
        self.src("mods-local/nvim-editor/test/mod.test.js", "// not installed\n")
        self.src("mods-local/nvim-editor/nvim/test/lua.test.lua", "-- not installed\n")
        self.src("mods-local/nvim-editor/nvim/lua/tenant_editor/rpc.test.lua", "-- not installed\n")

    def fork_defaults(self):
        """A small defaults-local/ in the checkout: two settings, the start layout and three bindings."""
        self.src("defaults-local/settings.json", json.dumps({"ui_font": "F", "theme": "t"}, indent=2) + "\n")
        self.src("defaults-local/shared.json", json.dumps({"layout": "tenant-pill"}, indent=2) + "\n")
        self.src(f"defaults-local/{DEFAULT_KEYS}", json.dumps({
            "global": {"ctrl-shift-d": "pane.split:right", "alt-x": "tab.new"},
            "terminal": {"ctrl-shift-a": "terminal.select_all"}}, indent=2) + "\n")

    def test_install_never_replaces_a_value_that_the_user_chose(self):
        self.fork_defaults()
        mine = {"settings.json": '{\r\n  "zoom": 1.5,\r\n  "theme": "mine",\r\n  "ui_font": "Mine"\r\n}\r\n',
                "shared.json": '{"layout": "main", "other": 1}\n',
                "keys.json": json.dumps({"global": {"ctrl-shift-d": "tab.close", "alt-x": "space.new"},
                                         "terminal": {"ctrl-shift-a": "terminal"}}, indent=2) + "\n"}
        for name, text in mine.items():
            (self.home / name).write_bytes(text.encode("utf-8"))
        self.ok("install")
        for name, text in mine.items():
            self.assertEqual((self.home / name).read_bytes(), text.encode("utf-8"), name)

    def test_a_default_that_the_user_removed_does_not_come_back(self):
        self.fork_defaults()
        shipped = json.dumps({"global": {"ctrl-shift-p": "app.palette"}}, indent=2) + "\n"
        self.src(f"defaults/{DEFAULT_KEYS}", shipped)  # the keys.json that the app ships: no person chose it
        self.write(self.home / "settings.json", '{\n  "zoom": 1.0\n}\n')  # the app makes it at its first start
        self.ok("install")
        settings, shared, keys = (self.home / name for name in ("settings.json", "shared.json", "keys.json"))
        written = json.loads(settings.read_text(encoding="utf-8"))
        self.assertIn("theme", written)
        self.assertEqual(keys.read_bytes(), (self.repo / "defaults-local" / DEFAULT_KEYS).read_bytes())
        self.write(settings, json.dumps({k: v for k, v in written.items() if k != "theme"}) + "\n")
        self.write(shared, "{}\n")
        # The shipped file again: only the one-time mark keeps the fork keys from coming back.
        self.write(keys, shipped)
        removed = {path: path.read_bytes() for path in (settings, shared, keys)}
        self.ok("install")
        self.assertEqual({path: path.read_bytes() for path in (settings, shared, keys)}, removed)

    def test_install_upgrades_unmarked_app_keys_only_for_this_platform(self):
        self.ok("install")  # an earlier install with no fork keys and no marks for keys.json
        root = TOOL.parent.parent
        for folder in ("defaults", "defaults-local"):
            (self.repo / folder).mkdir()
            for source in (root / folder).glob("keys*.json"):
                shutil.copyfile(source, self.repo / folder / source.name)
        shipped = self.repo / "src/keys/shipped"
        shutil.copytree(root / "src/keys/shipped", shipped)
        keys = self.home / "keys.json"
        fork = (self.repo / "defaults-local" / DEFAULT_KEYS).read_bytes()
        current = self.repo / "defaults" / DEFAULT_KEYS
        for original in [current, *sorted(shipped.glob("*.json"))]:
            with self.subTest(original.name):
                before = original.read_bytes()
                keys.write_bytes(before)
                self.ok("install")
                self.assertEqual(keys.read_bytes(), fork if original.name.endswith(DEFAULT_KEYS) else before)
                self.ok("rollback")
                self.assertEqual(keys.read_bytes(), before)

    def test_a_failed_placement_never_deletes_the_file_that_the_user_had(self):
        self.fork_defaults()
        settings = self.home / "settings.json"
        mine = b'{\n  "zoom": 1.5,\n  "mine": true\n}\n'
        saved = b'{\n  "zoom": 1.0\n}\n'
        runner = self.scratch / "placement-fails.py"
        runner.write_text(PLACEMENT_FAILS, encoding="utf-8")
        for case in ("a program saves the file", "the disk refuses the new file"):
            with self.subTest(case):
                for leftover in self.home.glob("settings.json*"):
                    leftover.unlink()
                settings.write_bytes(mine)
                command = [sys.executable, str(runner), str(self.repo / "scripts/mods-local"), str(settings),
                           "save" if case.startswith("a program") else "refuse", "install", "--home", str(self.home)]
                result = subprocess.run(command, capture_output=True, text=True, env=self.env, timeout=120)
                self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                files = [path.read_bytes() for path in self.home.iterdir() if path.is_file()]
                self.assertIn(mine, files, result.stdout)
                if case.startswith("a program"):
                    self.assertEqual(settings.read_bytes(), saved, result.stdout)
                else:
                    self.assertEqual(settings.read_bytes(), mine, result.stdout)

    def test_a_second_rollback_leaves_a_value_that_the_user_saved_after_a_partial_rollback(self):
        self.fork_defaults()
        settings, shared = self.home / "settings.json", self.home / "shared.json"
        self.write(settings, '{\n  "zoom": 1.0\n}\n')
        self.ok("install")
        self.ok("claude-hook", "--config", str(self.config), "--apply")
        # In a copy of the home, rollback leaves the Claude Code settings outside it: a partial rollback.
        self.home = self.scratch / "a copy of the home"
        shutil.copytree(self.scratch / "app home's", self.home, symlinks=True)
        settings, shared = self.home / "settings.json", self.home / "shared.json"
        self.assertNotEqual(self.tool("rollback").returncode, 0)
        self.write(shared, json.dumps({"layout": "tenant-pill"}) + "\n")
        self.write(settings, json.dumps({"zoom": 1.2, "ui_font": "F", "theme": "t"}) + "\n")
        files = lambda: {path.name: path.read_bytes() if path.exists() else None for path in (settings, shared)}
        saves = files()
        self.assertNotEqual(self.tool("rollback").returncode, 0)
        self.assertEqual(files(), saves)

    def test_a_panel_flag_installs_its_panel_and_without_the_flag_the_panel_is_skipped(self):
        self.panels()
        self.ok("install")
        self.assertTrue((self.home / "mods/a/main.js").is_file())
        for name in ("todo-panel", "timeline-panel"):
            self.assertFalse(os.path.lexists(self.home / "mods" / name), name)
        self.ok("install", "--with-todo-panel")
        self.assertEqual((self.home / "mods/todo-panel/main.js").read_bytes(),
                         (self.repo / "mods-local/todo-panel/main.js").read_bytes())
        self.assertFalse(os.path.lexists(self.home / "mods/timeline-panel"))

    def test_layout_plan_adds_one_hidden_block_of_each_installed_panel_and_rollback_restores_the_layout(self):
        self.panels()
        layout, twin = self.home / "layouts/personal.json", self.home / "layouts/personal-hairline.json"
        self.write(layout, rail_layout())
        before, outside = self.home_state(), self.outside_home()
        self.ok("install", "--with-todo-panel")
        self.ok("layout-plan", "personal", "--apply")
        # The twin is a new file, made from the new layout: it gets the same block.
        for path in (layout, twin):
            self.assertEqual(panel_blocks(path), [("todo-panel", True, True)], path.name)
        self.ok("layout-plan", "personal", "--apply")
        for path in (layout, twin):
            self.assertEqual(panel_blocks(path), [("todo-panel", True, True)], f"second run: {path.name}")
        # A panel installed later: its block goes into the layout and into the twin that exists now.
        self.ok("install", "--with-todo-panel", "--with-timeline-panel")
        self.ok("layout-plan", "personal", "--apply")
        for path in (layout, twin):
            self.assertEqual(panel_blocks(path), [("timeline-panel", True, True), ("todo-panel", True, True)], path.name)
        self.ok("rollback")
        self.assertEqual(self.home_state(), before)
        self.assertEqual(self.outside_home(), outside)

    def test_plans_without_apply_write_nothing(self):
        self.ok("install")  # a home with a record, for rollback --dry-run
        self.src("mods-local/a/main.js", "export default 2;\n")  # the checkout moves on
        self.write(self.home / "mods/role-set/main.js", "old\n")
        self.write(self.home / "layouts/personal.json", personal_layout(with_role_set=True))
        self.write(self.config / "settings.json", '{\n  "model": "x"\n}\n')
        before = tree(self.scratch, times=True)
        for args, codes in ((("install", "--dry-run"), {0}), (("diff",), {1}), (("layout-plan", "personal"), {0}),
                            (("claude-hook", "--config", str(self.config)), {0}), (("rollback", "--dry-run"), {0})):
            result = self.tool(*args)
            self.assertIn(result.returncode, codes, f"{args}: {result.stdout}{result.stderr}")
            self.assertEqual(tree(self.scratch, times=True), before, f"{args} wrote something")

    def test_install_keeps_a_personal_layout_and_a_second_install_changes_nothing(self):
        mine = '{"id": "root", "type": "column", "children": []}\n'
        self.write(self.home / "layouts/tenant-pill.json", mine)
        self.ok("install")
        self.assertEqual((self.home / "layouts/tenant-pill.json").read_text(encoding="utf-8"), mine)
        self.assertTrue((self.home / "mods/a/main.js").is_file())
        first = self.home_state()
        self.ok("install")
        self.assertEqual(self.home_state(), first)

    def test_diff_names_a_stale_role_set_block(self):
        self.ok("install")
        layout = self.home / "layouts/personal.json"
        self.write(layout, personal_layout(with_role_set=False).replace('"spaces-status"', '"spaces-status", "props": {"helper": "h"}'))
        result = self.tool("diff")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.write(layout, personal_layout(with_role_set=True))
        result = self.tool("diff")
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("layouts/personal.json", result.stdout)
        self.assertIn("rs-block", result.stdout)

    def test_rollback_restores_the_home_and_refuses_after_an_edit(self):
        self.write(self.home / "mods/role-set/main.js", "the retired mod\n")
        self.write(self.home / "mods/a/main.js", "an older a\n")
        self.write(self.home / "mods/a/stale.js", "a file that the checkout no longer has\n")
        self.write(self.home / "themes/t.json", '{"name": "older t"}\n')
        self.write(self.home / "layouts/personal.json", personal_layout(with_role_set=True))
        before = self.home_state()
        self.ok("install")
        self.assertFalse(os.path.lexists(self.home / "mods/role-set"))
        self.assertFalse(os.path.lexists(self.home / "mods/a/stale.js"))
        installed = self.home / "mods/a/main.js"
        text = installed.read_text(encoding="utf-8")
        installed.write_text(text + "// an edit after the install\n", encoding="utf-8")
        edited = tree(self.home)
        result = self.tool("rollback")
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(tree(self.home), edited)
        installed.write_text(text, encoding="utf-8")
        self.ok("rollback")
        self.assertEqual(self.home_state(), before)

    def test_install_replaces_a_linked_mod_folder_and_writes_nothing_through_the_link(self):
        outside = self.scratch / "outside/a"
        self.write(outside / "main.js", "a mod folder outside the home\n")
        (self.home / "mods").mkdir()
        (self.home / "mods/a").symlink_to(outside, target_is_directory=True)
        out_before = tree(self.scratch / "outside", times=True)
        self.ok("install")
        self.assertEqual(tree(self.scratch / "outside", times=True), out_before)
        target = self.home / "mods/a"
        self.assertFalse(target.is_symlink())
        self.assertEqual((target / "main.js").read_bytes(), (self.repo / "mods-local/a/main.js").read_bytes())
        self.ok("rollback")
        self.assertEqual(os.readlink(target), str(outside))
        self.assertEqual(tree(self.scratch / "outside", times=True), out_before)

    def test_claude_hook_keeps_the_other_settings_and_adds_the_hook_once(self):
        self.ok("install")
        settings = self.config / "settings.json"
        other = {"model": "x", "env": {"A": "b"}, "permissions": {"allow": ["Bash(ls)"]},
                 "hooks": {"PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": "echo hi"}]}],
                           "PermissionRequest": [{"hooks": [{"type": "command", "command": "echo foreign-perm"}]}],
                           "SessionStart": [{"hooks": [{"type": "command", "command": "other"}]}]}}
        self.write(settings, json.dumps(other, indent=2) + "\n")
        os.chmod(settings, 0o700)
        first = settings.read_bytes()
        self.ok("claude-hook", "--config", str(self.config), "--apply")
        self.assertEqual(stat.S_IMODE(settings.stat().st_mode), 0o700)
        data = json.loads(settings.read_text(encoding="utf-8"))
        for key in ("model", "env", "permissions"):
            self.assertEqual(data[key], other[key])
        # The text of the + menu (chat-pane startup.js claudeHookSettings): the same text runs once.
        hook = str(self.home / "mods/chat-pane/claude-session.py")
        command = "python3 -I '" + hook.replace("'", "'\\''") + "'"
        for event in ("SessionStart", "SessionEnd"):
            commands = [h["command"] for group in data["hooks"][event] for h in group["hooks"]]
            self.assertEqual(commands.count(command), 1, event)
        self.assertIn(other["hooks"]["SessionStart"][0], data["hooks"]["SessionStart"])
        pre_matches = [g for g in data["hooks"]["PreToolUse"]
                       if g.get("matcher") == "AskUserQuestion"
                       and any(h.get("command") == command for h in g.get("hooks", []))]
        self.assertEqual(len(pre_matches), 1)
        self.assertIn(other["hooks"]["PreToolUse"][0], data["hooks"]["PreToolUse"])
        perm_hook = str(self.home / "mods/chat-pane/permission-request.py")
        perm_command = "python3 -I '" + perm_hook.replace("'", "'\\''") + "'"
        perm_matches = [h for g in data["hooks"]["PermissionRequest"]
                        if "matcher" not in g for h in g.get("hooks", []) if h.get("command") == perm_command]
        self.assertEqual(len(perm_matches), 1)
        self.assertEqual(perm_matches[0].get("timeout"), PERMISSION_HOOK_TIMEOUT_S)
        self.assertIn(other["hooks"]["PermissionRequest"][0], data["hooks"]["PermissionRequest"])
        written = settings.read_bytes()
        self.ok("claude-hook", "--config", str(self.config), "--apply")
        self.assertEqual(settings.read_bytes(), written)
        # The owner narrows the mode after the hook went in: rollback gives the bytes back, no bit.
        os.chmod(settings, 0o600)
        self.ok("rollback")
        self.assertEqual(settings.read_bytes(), first)
        self.assertEqual(stat.S_IMODE(settings.stat().st_mode), 0o600)

    def test_claude_hook_adds_only_ask_user_question_and_keeps_foreign_pretooluse(self):
        self.ok("install")
        settings = self.config / "settings.json"
        hook = str(self.home / "mods/chat-pane/claude-session.py")
        command = "python3 -I '" + hook.replace("'", "'\\''") + "'"
        foreign = {"matcher": "Write|Edit|MultiEdit|NotebookEdit|Bash",
                   "hooks": [{"type": "command", "command": "echo guard", "timeout": 10}]}
        existing = {
            "model": "x",
            "hooks": {
                "SessionStart": [{"hooks": [{"type": "command", "command": command}]},
                                 {"matcher": "*", "hooks": [{"type": "command", "command": "other"}]}],
                "SessionEnd": [{"hooks": [{"type": "command", "command": command}]}],
                "PreToolUse": [foreign],
            },
        }
        self.write(settings, json.dumps(existing, indent=2) + "\n")
        before = settings.read_bytes()
        self.ok("claude-hook", "--config", str(self.config), "--apply")
        data = json.loads(settings.read_text(encoding="utf-8"))
        self.assertEqual(data["hooks"]["SessionStart"], existing["hooks"]["SessionStart"])
        self.assertEqual(data["hooks"]["SessionEnd"], existing["hooks"]["SessionEnd"])
        pre = data["hooks"]["PreToolUse"]
        ours = [g for g in pre if g.get("matcher") == "AskUserQuestion"
                and any(h.get("command") == command for h in g.get("hooks", []))]
        self.assertEqual(len(ours), 1)
        self.assertIn(foreign, pre)
        written = settings.read_bytes()
        self.ok("claude-hook", "--config", str(self.config), "--apply")
        self.assertEqual(settings.read_bytes(), written)
        self.ok("rollback")
        self.assertEqual(settings.read_bytes(), before)

    def test_install_updates_the_question_hook_without_editing_claude_settings(self):
        self.ok("install")
        self.ok("claude-hook", "--config", str(self.config), "--apply")
        settings = self.config / "settings.json"
        before = settings.read_bytes()
        revised = "# new question handler\n"
        self.src("mods-local/chat-pane/permission-request.py", revised)
        self.ok("install")
        self.assertEqual(settings.read_bytes(), before)
        self.assertEqual((self.home / "mods/chat-pane/permission-request.py").read_text(), revised)

    def test_claude_hook_updates_only_permission_timeout(self):
        self.ok("install")
        settings = self.config / "settings.json"
        hook = str(self.home / "mods/chat-pane/claude-session.py")
        cmd = "python3 -I '" + hook.replace("'", "'\\''") + "'"
        perm = str(self.home / "mods/chat-pane/permission-request.py")
        perm_cmd = "python3 -I '" + perm.replace("'", "'\\''") + "'"
        foreign = {"hooks": [{"type": "command", "command": "echo foreign", "timeout": 30}]}
        for old_hook in (
            {"type": "command", "command": perm_cmd},
            {"type": "command", "command": perm_cmd, "timeout": 150},
            {"type": "command", "command": perm_cmd, "timeout": 60},
        ):
            with self.subTest(old_hook=old_hook):
                doc = {"model": "x", "hooks": {
                    "SessionStart": [{"hooks": [{"type": "command", "command": cmd}]}],
                    "SessionEnd": [{"hooks": [{"type": "command", "command": cmd}]}],
                    "PreToolUse": [{"matcher": "AskUserQuestion", "hooks": [{"type": "command", "command": cmd}]}],
                    "PermissionRequest": [{"hooks": [old_hook]}, foreign],
                }}
                self.write(settings, json.dumps(doc, indent=2) + "\n")
                self.ok("claude-hook", "--config", str(self.config), "--apply")
                after = json.loads(settings.read_text(encoding="utf-8"))
                expected = {**doc, "hooks": {
                    **doc["hooks"],
                    "PermissionRequest": [{"hooks": [{"type": "command", "command": perm_cmd, "timeout": PERMISSION_HOOK_TIMEOUT_S}]}, foreign],
                }}
                self.assertEqual(after, expected)

    def test_rollback_in_a_copy_of_the_home_leaves_the_settings_of_the_first_home(self):
        self.ok("install")
        self.ok("claude-hook", "--config", str(self.config), "--apply")
        settings = self.config / "settings.json"
        written = settings.read_bytes()
        clone = self.scratch / "a copy of the home"
        shutil.copytree(self.home, clone, symlinks=True)
        result = self.tool("rollback", "--home", str(clone), home=False)
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertFalse(os.path.lexists(clone / "mods/a"), result.stdout)
        self.assertTrue(settings.is_file(), result.stdout)
        self.assertEqual(settings.read_bytes(), written)

    def test_a_record_that_names_a_path_outside_the_managed_folders_is_refused(self):
        record = self.home / ".local-mods-installed.json"
        victim = self.scratch / "an empty folder of the owner"
        outside = self.scratch / "outside"
        for damage in ("created", "target"):
            with self.subTest(damage):
                if not record.exists():
                    self.ok("install")
                    good = json.loads(record.read_text(encoding="utf-8"))
                data = json.loads(json.dumps(good))
                victim.mkdir(exist_ok=True)
                shutil.copytree(self.home / "mods/a", outside / "a", dirs_exist_ok=True)
                if damage == "created":
                    data["created"] = data.get("created", []) + [os.path.relpath(victim, self.home)]
                else:
                    data["targets"][os.path.relpath(outside / "a", self.home)] = data["targets"].pop("mods/a")
                record.write_text(json.dumps(data), encoding="utf-8")
                home_before, outside_before = tree(self.home), tree(outside, times=True)
                result = self.tool("rollback")
                self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertTrue(victim.is_dir())
                self.assertEqual(tree(outside, times=True), outside_before)
                self.assertEqual(tree(self.home), home_before)

    def test_an_install_whose_record_cannot_be_written_can_be_rolled_back(self):
        self.write(self.home / "mods/a/main.js", "an older a\n")
        self.write(self.home / "themes/t.json", '{"name": "older t"}\n')
        (self.home / ".local-mods-backups").mkdir()
        before = self.home_state()
        if os.geteuid() != 0:
            with self.subTest("the home root is read-only: the record cannot be written at all"):
                os.chmod(self.home, 0o500)
                try:
                    result = self.tool("install")
                finally:
                    os.chmod(self.home, 0o700)
                self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                self.ok("rollback")
                self.assertEqual(self.home_state(), before)
        with self.subTest("the record write after mods/a changed fails (a stand-in for a full disk)"):
            runner = self.scratch / "record-fails.py"
            runner.write_text(RECORD_FAILS, encoding="utf-8")
            command = [sys.executable, str(runner), str(self.repo / "scripts/mods-local"), str(self.home / "mods/a/main.js"),
                       "install", "--home", str(self.home)]
            result = subprocess.run(command, capture_output=True, text=True, env=self.env, timeout=120)
            self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
            self.ok("rollback")
            self.assertEqual(self.home_state(), before)

    def test_a_target_that_changes_after_the_plan_is_not_overwritten(self):
        self.write(self.home / "mods/a/main.js", "an older a\n")
        (self.home / "themes").mkdir()
        edit = "the owner edits a after the plan\n"
        theme = '{"name": "a theme that the owner made after the plan"}\n'
        # A stand-in for herdr-app check: it passes, and the home changes while it runs.
        stand_in = self.scratch / "check-stand-in"
        stand_in.write_text("#!/bin/sh\n"
                            f"printf '%s' {shlex.quote(edit)} > {shlex.quote(str(self.home / 'mods/a/main.js'))}\n"
                            f"printf '%s' {shlex.quote(theme)} > {shlex.quote(str(self.home / 'themes/t.json'))}\n"
                            'echo "check passed: $2"\n', encoding="utf-8")
        stand_in.chmod(0o755)
        result = self.tool("install", "--bin", str(stand_in))
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual((self.home / "mods/a/main.js").read_text(encoding="utf-8"), edit, result.stdout)
        self.assertEqual((self.home / "themes/t.json").read_text(encoding="utf-8"), theme, result.stdout)

    def test_install_with_the_chat_bridge_never_replaces_a_file_that_it_did_not_write_at_the_launcher_path(self):
        self.src("mods-local/chat-pane/bridge/main.mjs", "// a stand-in of the bridge\n")
        launcher = self.scratch / "user-home/.local/bin/herdr-chat-bridge"
        other = self.scratch / "another app home"
        other.mkdir()
        for case in ("a file of the user", "the launcher of another app home"):
            with self.subTest(case):
                if case == "a file of the user":
                    self.write(launcher, "#!/bin/sh\necho mine\n")
                else:
                    launcher.unlink()
                    result = self.tool("install", "--with-chat-bridge", "--home", str(other), home=False)
                    self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                there, home = launcher.read_bytes(), self.home_state()
                result = self.tool("install", "--with-chat-bridge")
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertEqual(launcher.read_bytes(), there)
                self.assertEqual(self.home_state(), home)

    def test_rollback_removes_only_the_launcher_that_the_install_wrote(self):
        self.src("mods-local/chat-pane/bridge/main.mjs", "// a stand-in of the bridge\n")
        launcher = self.scratch / "user-home/.local/bin/herdr-chat-bridge"
        self.ok("install", "--with-chat-bridge")
        self.assertTrue(os.access(launcher, os.X_OK))
        self.assertEqual(stat.S_IMODE(launcher.stat().st_mode), 0o700)
        self.ok("rollback")
        self.assertFalse(os.path.lexists(launcher))
        # A file that took the place of the launcher after the install stays.
        self.ok("install", "--with-chat-bridge")
        launcher.unlink()
        self.write(launcher, "#!/bin/sh\necho mine\n")
        self.ok("rollback")
        self.assertEqual(launcher.read_text(encoding="utf-8"), "#!/bin/sh\necho mine\n")

    def test_rollback_keeps_a_copy_with_the_same_bytes_at_the_launcher_path(self):
        self.src("mods-local/chat-pane/bridge/main.mjs", "// a stand-in of the bridge\n")
        launcher = self.scratch / "user-home/.local/bin/herdr-chat-bridge"
        self.ok("install", "--with-chat-bridge")
        first = launcher.with_name("the launcher, moved away")
        launcher.rename(first)
        shutil.copy2(first, launcher)
        self.ok("rollback")
        self.assertEqual(launcher.read_bytes(), first.read_bytes())

    def test_install_with_the_chat_bridge_writes_nothing_through_a_link_out_of_the_user_home(self):
        self.src("mods-local/chat-pane/bridge/main.mjs", "// a stand-in of the bridge\n")
        outside = self.scratch / "outside the user home"
        outside.mkdir()
        (self.scratch / "user-home/.local").mkdir()
        (self.scratch / "user-home/.local/bin").symlink_to(outside)
        result = self.tool("install", "--with-chat-bridge")
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertEqual(list(outside.iterdir()), [])

    def test_install_with_the_chat_bridge_writes_no_launcher_into_the_app_home(self):
        self.src("mods-local/chat-pane/bridge/main.mjs", "// a stand-in of the bridge\n")
        home = self.scratch / "user-home/app"
        home.mkdir()
        (self.scratch / "user-home/.local").mkdir()
        (self.scratch / "user-home/.local/bin").symlink_to(home / "mods/chat-pane")
        result = self.tool("install", "--with-chat-bridge", "--home", str(home), home=False)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertFalse(os.path.lexists(home / "mods/chat-pane/herdr-chat-bridge"))

    def test_install_adds_chat_mode_key_only_when_free_and_never_changes_existing_bindings(self):
        self.src("mods-local/flat-tabs/main.js", "export default {};\n")
        self.src("mods-local/flat-tabs/mod.json", "{}\n")
        self.src(f"defaults-local/{DEFAULT_KEYS}", json.dumps({
            "global": {CHAT_KEY: "flat-tabs.toggle-chat", "alt-x": "tab.new"}}))
        keys_path = self.home / "keys.json"

        # Case 1: both key and command are free -> adds global binding, preserves existing ones, rolls back cleanly.
        base = {"global": {"ctrl-shift-p": "app.palette"}, "terminal": {"ctrl-shift-c": "terminal.copy"}}
        self.write(keys_path, json.dumps(base, indent=2) + "\n")
        before = keys_path.read_bytes()
        self.ok("install")
        after = json.loads(keys_path.read_text(encoding="utf-8"))
        self.assertEqual(after, {**base, "global": {**base["global"], CHAT_KEY: "flat-tabs.toggle-chat"}})
        installed = keys_path.read_bytes()
        self.ok("install")
        self.assertEqual(keys_path.read_bytes(), installed)
        self.ok("rollback")
        self.assertEqual(keys_path.read_bytes(), before)

        # Case 2: key already bound (in global, in terminal, or with reordered modifiers) -> untouched.
        for label, doc in (
            ("global conflict", {"global": {CHAT_KEY: "pane.zoom"}, "terminal": {}}),
            ("terminal conflict", {"global": {}, "terminal": {CHAT_KEY: "terminal"}}),
            ("reordered modifiers", {"global": {f"shift-{SECONDARY}-m": "tab.new"}, "terminal": {}}),
            ("chord prefix", {"global": {"secondary-shift-m x": "tab.close"}}),
            ("command already bound", {"global": {"alt-m": "flat-tabs.toggle-chat"}, "terminal": {}}),
        ):
            with self.subTest(label):
                raw = json.dumps(doc, indent=2) + "\n"
                self.write(keys_path, raw)
                self.ok("install")
                self.assertEqual(keys_path.read_text(encoding="utf-8"), raw, label)
                self.ok("rollback")
                self.assertEqual(keys_path.read_text(encoding="utf-8"), raw, label)

    def test_install_copies_nvim_editor_with_nvim_files_without_tests_and_writes_nothing_outside_home(self):
        self.editor_mod()
        before_home, outside = self.home_state(), self.outside_home()
        dry = self.ok("install", "--dry-run")
        self.assertEqual(self.home_state(), before_home)
        self.assertEqual(self.outside_home(), outside)
        for rel in ("nvim/init.lua", "nvim/lua/tenant_editor/init.lua", "nvim/lazy-lock.json", "main.js"):
            self.assertIn(rel, dry.stdout)
        for skipped in ("mod.test.js", "lua.test.lua", "rpc.test.lua"):
            self.assertNotIn(skipped, dry.stdout)

        self.ok("install")
        self.assertEqual(self.outside_home(), outside)
        for rel in ("main.js", "mod.json", "nvim/init.lua", "nvim/lua/tenant_editor/init.lua", "nvim/lazy-lock.json"):
            self.assertEqual(
                (self.home / "mods/nvim-editor" / rel).read_bytes(),
                (self.repo / "mods-local/nvim-editor" / rel).read_bytes(),
                rel,
            )
        for skipped in ("test/mod.test.js", "nvim/test/lua.test.lua", "nvim/lua/tenant_editor/rpc.test.lua"):
            self.assertFalse(os.path.lexists(self.home / "mods/nvim-editor" / skipped), skipped)

        self.ok("rollback")
        self.assertEqual(self.home_state(), before_home)
        self.assertEqual(self.outside_home(), outside)

    def assert_editor_column_contract(self, editor_col, *, expected_active="editor-empty"):
        def child(parent, name):
            return next(node for node in parent["children"] if node["id"] == name)

        def check_role(node, role):
            self.assertEqual(node["content"], {"mod": "nvim-editor", "props": {"role": role}})

        self.assertEqual(editor_col["type"], "column")
        self.assertEqual([c["id"] for c in editor_col["children"]], ["editor-tabs", "editor-body", "editor-status"])
        check_role(child(editor_col, "editor-tabs"), "tabs")
        check_role(child(editor_col, "editor-status"), "status")
        body = child(editor_col, "editor-body")
        self.assertEqual(body["type"], "column")
        self.assertEqual([c["id"] for c in body["children"]], ["editor-terms", "editor-shell"])
        terms = child(body, "editor-terms")
        self.assertEqual(terms["type"], "stack")
        self.assertEqual(terms["active"], expected_active)
        self.assertEqual(terms["size"], {"weight": 0.8})
        check_role(child(terms, "editor-empty"), "empty")
        previews = [c for c in terms["children"] if c["id"] == "editor-preview"]
        self.assertEqual(len(previews), 1)
        self.assertEqual(previews[0]["type"], "block")
        check_role(previews[0], "preview")
        shell = child(body, "editor-shell")
        self.assertEqual(shell["type"], "stack")
        self.assertEqual(shell["size"], {"weight": 0.2})
        self.assertEqual(shell["active"], "editor-shells-empty")
        self.assertEqual(shell["header"]["height"], 24)
        self.assertEqual(shell["header"]["position"], "top")
        check_role(shell["header"], "shell")
        check_role(shell["children"][0], "shell-empty")
        return body, terms, previews[0], shell

    def test_layout_plan_adds_preview_and_shell_to_an_existing_editor_without_rewriting_the_layout(self):
        self.editor_mod()
        self.ok("install")
        layout = self.home / "layouts/personal.json"
        original = b"""{
  "id": "root", "type": "row", "theme": "obsidian-hairline",
  "floating": [{"id": "editor-sync", "content": {"mod": "nvim-editor", "props": {"role": "sync"}}}],
  "children": [
    {"id": "editor", "type": "column", "size": {"px": 517}, "children": [
      {"id": "editor-tabs", "type": "block", "content": {"mod": "nvim-editor", "props": {"role": "tabs"}}},
      {"id": "editor-terms", "type": "stack", "active": "editor-term-abc", "children": [
        {"id": "editor-empty", "type": "block", "content": {"mod": "nvim-editor", "props": {"role": "empty"}}},
        {"id": "editor-term-abc", "type": "block", "content": {"terminal": "t7"}}
      ]},
      {"id": "editor-status", "type": "block", "content": {"mod": "nvim-editor", "props": {"role": "status"}}}
    ]},
    {"id": "editor-side", "type": "block", "content": {"mod": "nvim-editor", "props": {"role": "side"}}}
  ]
}
"""
        layout.write_bytes(original)
        self.ok("layout-plan", "personal", "--apply")
        upgraded = layout.read_bytes()

        doc = json.loads(upgraded)
        editor_col = doc["children"][0]
        _, stack, preview_block, _ = self.assert_editor_column_contract(editor_col, expected_active="editor-term-abc")
        # Stripping only the newly added preview/size/body/shell yields the exact original JSON.
        stack["children"].remove(preview_block)
        del stack["size"]
        editor_col["children"][1] = stack
        self.assertEqual(doc, json.loads(original))

        # Idempotent: a second apply changes nothing.
        before = tree(self.home, times=True)
        self.ok("layout-plan", "personal", "--apply")
        self.assertEqual(tree(self.home, times=True), before)

        layout.write_bytes(upgraded.replace(b'"preview"', b'"empty"'))
        before = tree(self.home, times=True)
        refusal = self.tool("layout-plan", "personal", "--apply")
        self.assertNotEqual(refusal.returncode, 0, refusal.stdout + refusal.stderr)
        self.assertEqual(tree(self.home, times=True), before)

    def test_layout_plan_refuses_editor_upgrade_exceeding_host_depth_limit(self):
        self.editor_mod()
        self.ok("install")
        # Mirrors the old Hairline layout depth (15 before upgrade) with a custom nested prop on
        # editor-empty so wrapping editor-terms in editor-body would reach depth 17 (> QuickJS 16).
        base = {
            "id": "root",
            "type": "row",
            "theme": "obsidian-hairline",
            "floating": [{"id": "editor-sync", "content": {"mod": "nvim-editor", "props": {"role": "sync"}}}],
            "children": [
                {"id": "work", "type": "column", "children": [
                    {"id": "work-body", "type": "row", "children": [
                        {"id": "work-main", "type": "column", "children": [
                            {"id": "main", "type": "block", "content": {"tab": "active"}},
                        ]},
                        {"id": "editor", "type": "column", "hidden": True, "size": {"px": 517}, "children": [
                            {"id": "editor-tabs", "type": "block", "content": {"mod": "nvim-editor", "props": {"role": "tabs"}}},
                            {"id": "editor-terms", "type": "stack", "active": "editor-empty", "children": [
                                {"id": "editor-empty", "type": "block", "content": {
                                    "mod": "nvim-editor", "props": {"role": "empty", "custom": {"value": 1}},
                                }},
                            ]},
                            {"id": "editor-status", "type": "block", "content": {"mod": "nvim-editor", "props": {"role": "status"}}},
                        ]},
                        {"id": "right", "type": "stack", "active": "right-panels", "children": [
                            {"id": "right-panels", "type": "column", "children": [
                                {"id": "editor-side", "type": "block", "hidden": True,
                                 "content": {"mod": "nvim-editor", "props": {"role": "side"}}},
                            ]},
                        ]},
                    ]},
                ]},
            ],
        }
        for label, theme in (("hairline", "obsidian-hairline"), ("pill", "tokyo-pill")):
            with self.subTest(label):
                doc = json.loads(json.dumps(base))
                doc["theme"] = theme
                layout = self.home / f"layouts/deep-{label}.json"
                twin = self.home / f"layouts/deep-{label}-hairline.json"
                original = (json.dumps(doc, indent=2) + "\n").encode("utf-8")
                layout.write_bytes(original)
                before = tree(self.home, times=True)

                dry = self.tool("layout-plan", f"deep-{label}")
                self.assertNotEqual(dry.returncode, 0, dry.stdout + dry.stderr)
                self.assertEqual(layout.read_bytes(), original)
                self.assertEqual(tree(self.home, times=True), before)

                applied = self.tool("layout-plan", f"deep-{label}", "--apply")
                self.assertNotEqual(applied.returncode, 0, applied.stdout + applied.stderr)
                self.assertEqual(layout.read_bytes(), original)
                self.assertFalse(os.path.lexists(twin))
                self.assertEqual(tree(self.home, times=True), before)

    def test_layout_plan_leaves_a_layout_without_editor_column_place_unchanged(self):
        self.editor_mod()
        self.ok("install")
        cases = (
            ("minimal", {
                "id": "root",
                "type": "row",
                "theme": "obsidian-hairline",
                "children": [
                    {"id": "main", "type": "block", "content": {"tab": "active"}},
                ],
            }),
            ("right-in-column", {
                "id": "root",
                "type": "column",
                "theme": "obsidian-hairline",
                "children": [
                    {"id": "main", "type": "block", "content": {"tab": "active"}},
                    {"id": "right", "type": "column", "children": [
                        {"id": "walkr", "type": "block", "content": {"mod": "walkr"}},
                    ]},
                ],
            }),
        )
        for label, doc in cases:
            with self.subTest(label):
                layout = self.home / f"layouts/{label}.json"
                original = (json.dumps(doc, indent=2) + "\n").encode("utf-8")
                layout.write_bytes(original)
                before = tree(self.home, times=True)
                self.ok("layout-plan", label, "--apply")
                self.assertEqual(layout.read_bytes(), original)
                self.assertEqual(tree(self.home, times=True), before)

    def test_layout_plan_adds_only_editor_static_nodes_and_refuses_conflicting_ids(self):
        self.editor_mod()
        self.ok("install")
        personal_doc = {
            "id": "root",
            "type": "row",
            "theme": "tokyo-pill",
            "gap": 8,
            "floating": [{"id": "my-float", "content": {"mod": "a"}, "edge": "left", "align": "center"}],
            "children": [
                {"id": "sidebar", "type": "column", "size": {"px": 295}, "children": [
                    {"id": "spaces", "type": "block", "content": {"mod": "spaces-status", "props": {"helper": "my-helper"}}},
                ]},
                {"id": "work", "type": "column", "children": [
                    {"id": "work-body", "type": "row", "gap": 8, "children": [
                        {"id": "work-main", "type": "column", "min": 410, "children": [
                            {"id": "main", "type": "block", "content": {"tab": "active"}},
                        ]},
                        {"id": "right", "type": "stack", "active": "right-panels", "size": {"px": 370}, "children": [
                            {"id": "right-panels", "type": "column", "gap": 8, "children": [
                                {"id": "walkr", "type": "block", "content": {"mod": "walkr"}, "size": {"px": 150}, "min": 42},
                            ]},
                        ]},
                    ]},
                ]},
            ],
        }
        layout, twin = self.home / "layouts/personal.json", self.home / "layouts/personal-hairline.json"
        self.write(layout, json.dumps(personal_doc, indent=2) + "\n")
        before_bytes, outside = layout.read_bytes(), self.outside_home()

        self.ok("layout-plan", "personal", "--apply")
        self.assertEqual(self.outside_home(), outside)
        after = json.loads(layout.read_text(encoding="utf-8"))

        def child(parent, name, group="children"):
            return next(node for node in parent[group] if node["id"] == name)

        def work_body(doc):
            return child(child(doc, "work"), "work-body")

        def panels(doc):
            return child(child(work_body(doc), "right"), "right-panels")

        def check_role(node, role):
            self.assertEqual(node["content"], {"mod": "nvim-editor", "props": {"role": role}})

        sync_node = child(after, "editor-sync", "floating")
        check_role(sync_node, "sync")
        row = work_body(after)
        self.assertEqual([c["id"] for c in row["children"]], ["work-main", "editor", "right"])
        editor_col = child(row, "editor")
        self.assertTrue(editor_col["hidden"])
        self.assert_editor_column_contract(editor_col, expected_active="editor-empty")
        side_node = child(panels(after), "editor-side")
        self.assertTrue(side_node["hidden"])
        check_role(side_node, "side")

        # Removing only the added static editor nodes yields the exact original personal layout.
        after["floating"].remove(sync_node)
        panels(after)["children"].remove(side_node)
        row["children"].remove(editor_col)
        self.assertEqual(after, personal_doc)

        # Twin received the static editor nodes too, and a second apply is a no-op.
        twin_doc = json.loads(twin.read_text(encoding="utf-8"))
        check_role(child(twin_doc, "editor-sync", "floating"), "sync")
        self.assertEqual([c["id"] for c in work_body(twin_doc)["children"]], ["work-main", "editor", "right"])
        applied_layout, applied_twin = layout.read_bytes(), twin.read_bytes()
        self.ok("layout-plan", "personal", "--apply")
        self.assertEqual(layout.read_bytes(), applied_layout)
        self.assertEqual(twin.read_bytes(), applied_twin)

        # Rollback restores the original personal layout and removes the twin.
        self.ok("rollback")
        self.assertEqual(layout.read_bytes(), before_bytes)
        self.assertFalse(os.path.lexists(twin))

        # Reinstall nvim-editor, then test refusal when any editor id exists with other content.
        self.ok("install")
        conflicts = (
            ("editor-sync float wrong mod", lambda d: d["floating"].append({"id": "editor-sync", "content": {"mod": "a"}})),
            ("editor-sync non-float", lambda d: d["children"].append({"id": "editor-sync", "type": "block", "content": {"mod": "nvim-editor", "props": {"role": "sync"}}})),
            ("editor wrong type", lambda d: work_body(d)["children"].append({"id": "editor", "type": "block", "content": {"mod": "a"}})),
            ("editor-body wrong type", lambda d: work_body(d)["children"].append({"id": "editor-body", "type": "block", "content": {"mod": "a"}})),
            ("editor-tabs wrong mod", lambda d: work_body(d)["children"].append({"id": "editor-tabs", "type": "block", "content": {"mod": "a"}})),
            ("editor-terms wrong type", lambda d: work_body(d)["children"].append({"id": "editor-terms", "type": "block", "content": {"tab": "active"}})),
            ("editor-empty wrong mod", lambda d: work_body(d)["children"].append({"id": "editor-empty", "type": "block", "content": {"mod": "a"}})),
            ("editor-preview wrong mod", lambda d: work_body(d)["children"].append({"id": "editor-preview", "type": "block", "content": {"mod": "a"}})),
            ("editor-shell wrong type", lambda d: work_body(d)["children"].append({"id": "editor-shell", "type": "block", "content": {"mod": "a"}})),
            ("editor-shell-bar wrong mod", lambda d: work_body(d)["children"].append({"id": "editor-shell-bar", "type": "block", "content": {"mod": "a"}})),
            ("editor-shells wrong type", lambda d: work_body(d)["children"].append({"id": "editor-shells", "type": "block", "content": {"mod": "a"}})),
            ("editor-shells-empty wrong mod", lambda d: work_body(d)["children"].append({"id": "editor-shells-empty", "type": "block", "content": {"mod": "a"}})),
            ("editor-status wrong mod", lambda d: work_body(d)["children"].append({"id": "editor-status", "type": "block", "content": {"mod": "a"}})),
            ("editor-side wrong mod", lambda d: panels(d)["children"].append({"id": "editor-side", "type": "block", "content": {"mod": "a"}})),
        )
        for label, mutate in conflicts:
            with self.subTest(label):
                bad_doc = json.loads(json.dumps(personal_doc))
                mutate(bad_doc)
                conflict = self.home / "layouts/conflict.json"
                conflict_twin = self.home / "layouts/conflict-hairline.json"
                raw = json.dumps(bad_doc, indent=2) + "\n"
                self.write(conflict, raw)
                result = self.tool("layout-plan", "conflict", "--apply")
                self.assertNotEqual(result.returncode, 0, f"{label}: {result.stdout}{result.stderr}")
                self.assertEqual(conflict.read_text(encoding="utf-8"), raw, label)
                self.assertFalse(os.path.lexists(conflict_twin), label)

    def test_defaults_local_shared_sets_changes_only_workspace_panels_without_overwriting_user(self):
        real_shared = json.loads((TOOL.parent.parent / "defaults-local/shared.json").read_text(encoding="utf-8"))
        self.assertEqual(real_shared.get("workspace.panels"), ["changes"])
        self.src("defaults-local/shared.json", json.dumps(real_shared, indent=2) + "\n")
        self.ok("install")
        installed = json.loads((self.home / "shared.json").read_text(encoding="utf-8"))
        self.assertEqual(installed.get("workspace.panels"), ["changes"])
        self.ok("rollback")
        self.assertFalse(os.path.lexists(self.home / "shared.json"))
        # Existing user workspace.panels is preserved untouched.
        self.write(self.home / "settings.json", '{\n  "zoom": 1.0\n}\n')
        self.write(self.home / "shared.json", '{"workspace.panels": ["files", "changes"]}\n')
        self.ok("install")
        kept = json.loads((self.home / "shared.json").read_text(encoding="utf-8"))
        self.assertEqual(kept.get("workspace.panels"), ["files", "changes"])


class HeavyJob(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.home = Path(scratch.name)
        self.env = dict(os.environ, HOME=scratch.name)
        # Use the real lock in a private HOME, independent of the load on the test host.
        self.runner = [sys.executable, "-c",
                       "import os, runpy, sys; os.getloadavg = lambda: (0, 0, 0); "
                       "runpy.run_path(sys.argv.pop(1), run_name='__main__')",
                       str(TOOL.with_name("heavy-job"))]

    def test_second_job_waits_for_the_lock(self):
        lock = self.home / ".cache/heavy-jobs/heavy.lock"
        lock.parent.mkdir(parents=True)
        marker = self.home / "ran"
        with lock.open("a") as first:
            fcntl.flock(first, fcntl.LOCK_EX)
            with subprocess.Popen([*self.runner, "touch", marker], env=self.env, stderr=subprocess.PIPE) as second:
                try:
                    # Wait for contention or exit, not an arbitrary process startup delay.
                    self.assertTrue(select.select([second.stderr], [], [], 10)[0])
                    self.assertFalse(marker.exists())
                    fcntl.flock(first, fcntl.LOCK_UN)
                    self.assertEqual(second.wait(timeout=10), 0)
                    self.assertTrue(marker.exists())
                finally:
                    if second.poll() is None:
                        second.kill()

    def test_interrupt_waits_for_helper_cleanup(self):
        # As in test-mods, the driver must get the interrupt and finish a
        # helper in another session. A line on stdin lets the helper exit.
        driver = """
import signal, subprocess
signal.signal(signal.SIGINT, lambda *_: print('interrupted', flush=True))
subprocess.run(['sh', '-c', 'echo ready; read line'], start_new_session=True, check=True)
"""
        lock = self.home / ".cache/heavy-jobs/heavy.lock"
        with subprocess.Popen([*self.runner, sys.executable, "-c", driver], env=self.env,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE) as job:
            try:
                self.assertTrue(select.select([job.stdout], [], [], 10)[0])
                self.assertEqual(job.stdout.readline(), b"ready\n")
                job.send_signal(signal.SIGINT)
                self.assertTrue(select.select([job.stdout], [], [], 10)[0])
                self.assertEqual(job.stdout.readline(), b"interrupted\n")
                with lock.open("a") as contender:
                    with self.assertRaises(BlockingIOError):
                        fcntl.flock(contender, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    self.assertTrue(lock.with_suffix(".holder").exists())
                    job.stdin.write(b"\n")
                    job.stdin.flush()
                    self.assertEqual(job.wait(timeout=10), 0)
                    fcntl.flock(contender, fcntl.LOCK_EX | fcntl.LOCK_NB)
            finally:
                job.stdin.close()
                if job.poll() is None:
                    job.kill()

    @unittest.skipUnless(sys.platform == "linux", "only Linux adopts orphaned helpers (PR_SET_CHILD_SUBREAPER)")
    def test_interrupt_stops_helper_left_by_dead_driver(self):
        # As test-mods did on SIGTERM: the driver dies and leaves a helper in
        # another session. The helper prints its PID and would never end.
        driver = """
import subprocess
subprocess.run(['sh', '-c', 'echo $$; exec sleep infinity'], start_new_session=True)
"""
        lock = self.home / ".cache/heavy-jobs/heavy.lock"
        helper = None
        with subprocess.Popen([*self.runner, sys.executable, "-c", driver], env=self.env,
                              stdout=subprocess.PIPE) as job:
            try:
                self.assertTrue(select.select([job.stdout], [], [], 10)[0])
                helper = int(job.stdout.readline())
                job.send_signal(signal.SIGTERM)
                self.assertEqual(job.wait(timeout=30), 128 + signal.SIGTERM)
                with self.assertRaises(ProcessLookupError):
                    os.kill(helper, 0)
                with lock.open("a") as contender:
                    fcntl.flock(contender, fcntl.LOCK_EX | fcntl.LOCK_NB)
            finally:
                if job.poll() is None:
                    job.kill()
                # When the test fails, the helper must not stay on the host.
                if helper is not None:
                    try:
                        os.kill(helper, signal.SIGKILL)
                    except ProcessLookupError:
                        pass

    def test_command_exit_status_passes_through(self):
        result = subprocess.run([*self.runner, sys.executable, "-c", "import sys; sys.exit(37)"],
                                env=self.env, timeout=10)
        self.assertEqual(result.returncode, 37)


def wait_line(n, marker=""):
    """A line of a test file with one fixed-time wait, in a function that no test calls."""
    return f"function wait{n}() {{ return new Promise((resolve) => setTimeout(resolve, 5)); }}{marker}\n"


@unittest.skipIf(shutil.which("node") is None, "no node on PATH")
class TestWaits(unittest.TestCase):
    """The ratchet of fixed-time waits of scripts/test-mods --unit, on a copy of the tool beside a
    small mods-local/ tree."""

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.repo = Path(scratch.name)
        (self.repo / "scripts").mkdir()
        shutil.copy2(TOOL.with_name("test-mods"), self.repo / "scripts/test-mods")
        (self.repo / "mods-local/m/test").mkdir(parents=True)
        (self.repo / "mods-local/TEST-WAITS.json").write_text('{"m/test/a.test.js": 1}\n', encoding="utf-8")

    def unit(self, status, *lines):
        """Runs --unit on a test file with these lines and checks its exit status."""
        test = 'import test from "node:test";\ntest("passes", () => {});\n' + "".join(lines)
        (self.repo / "mods-local/m/test/a.test.js").write_text(test, encoding="utf-8")
        result = subprocess.run([sys.executable, str(self.repo / "scripts/test-mods"), "--unit"],
                                capture_output=True, text=True, timeout=120)
        self.assertEqual(result.returncode, status, result.stdout + result.stderr)

    def test_a_count_above_the_baseline_fails_the_run(self):
        self.unit(0, wait_line(1))
        self.unit(1, wait_line(1), wait_line(2))

    def test_a_marked_wait_does_not_count(self):
        self.unit(0, wait_line(1), wait_line(2, " // fixed-wait: a reviewed stand-in"))
        # A marker with no reason is no marker.
        self.unit(1, wait_line(1), wait_line(2, " // fixed-wait:"))


if __name__ == "__main__":
    unittest.main()
