// node --test mods-local/_lib/test/agy-reader.test.js
// The agy reader: chat_read.py --agent agy finds no session without an agy process of the terminal,
// and transcript.js parses a transcript_full.jsonl log of agy 1.5.20 (fixtures/, cut from a
// throwaway session; the hook text is replaced).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { parseTranscript } from "../transcript.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const READER_PATH = path.join(TEST_DIR, "..", "chat_read.py");
const FIXTURE = path.join(TEST_DIR, "fixtures", "agy-transcript_full.jsonl");
const CONV = "bd2f5e3c-97cb-4473-8da2-ebdf64b04012";

function runReader(program, args, home) {
  const out = execFileSync("python3", ["-I", ...program, "--agent", "agy", ...args], {
    encoding: "utf-8",
    cwd: home,
    env: { ...process.env, HOME: home },
  });
  return JSON.parse(out.trim());
}

// An agy home with one conversation of the folder: its transcript, its database, its lock and a log
// line that names it.
function agyHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-reader-"));
  const agy = path.join(home, ".gemini", "antigravity-cli");
  const logs = path.join(agy, "brain", CONV, ".system_generated", "logs");
  fs.mkdirSync(logs, { recursive: true });
  fs.copyFileSync(FIXTURE, path.join(logs, "transcript_full.jsonl"));
  for (const [dir, name] of [["conversations", `${CONV}.db`], ["presence", `${CONV}.lock`], ["log", "cli-1.log"]]) {
    fs.mkdirSync(path.join(agy, dir), { recursive: true });
    fs.writeFileSync(path.join(agy, dir, name), dir === "log"
      ? `I1129 05:15:40.059450    1512 conversation_manager.go:1282] Streaming conversation ${CONV}\n`
      : "");
  }
  return { home, lock: path.join(agy, "presence", `${CONV}.lock`), transcript: path.join(logs, "transcript_full.jsonl") };
}

// A `sleep` that holds `file` open as its fd 3, with `name` as argv[0]: "agy" passes for the agy CLI.
async function holder(file, name) {
  const child = spawn("bash", ["-c", 'exec 3<"$1"; exec -a "$2" sleep 30', "holder", file, name], { stdio: "ignore" });
  // Only Linux can signal readiness through /proc. Elsewhere the reader must refuse any PID.
  if (process.platform !== "linux") return child;
  for (let i = 0; i < 100; i += 1) {
    try {
      if (fs.readFileSync(`/proc/${child.pid}/cmdline`, "utf-8").startsWith(`${name}\0`)) break;
    } catch {
      // Not started yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return child;
}

test("agy: with no agy process of the terminal the reader gives no session, never another conversation of the folder", async (t) => {
  const { home, lock, transcript } = agyHome();
  const notAgy = await holder(lock, "sleep");
  const agy = await holder(lock, "agy");
  t.after(() => {
    notAgy.kill();
    agy.kill();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const file = [READER_PATH];
  const terminal = ["--shell-pid", String(process.pid), "--cwd", home];
  const none = (out) => {
    assert.equal(out.ok, true);
    assert.equal(out.path, null);
    assert.deepEqual(out.lines, []);
  };

  // The foreground is no agy process, though it holds the lock of the folder's conversation.
  none(runReader(file, ["--pid", String(notAgy.pid), ...terminal], home));
  // No foreground process, and a process that ended.
  none(runReader(file, terminal, home));
  const gone = spawn("true");
  await once(gone, "exit");
  none(runReader(file, ["--pid", String(gone.pid), ...terminal], home));
  // An agy process of another terminal: it does not descend from this terminal's process.
  none(runReader(file, ["--pid", String(agy.pid), "--shell-pid", String(notAgy.pid)], home));
  // Another system than Linux, as the program text that goes to another machine.
  const elsewhere = runReader(
    ["-c", `import sys\nsys.platform = "darwin"\n${fs.readFileSync(READER_PATH, "utf-8")}`],
    ["--pid", String(agy.pid), ...terminal],
    home,
  );
  none(elsewhere);
  assert.equal(elsewhere.reason, "agy_unsupported_system");

  // The control: the same home gives the session to an agy process of this terminal.
  if (process.platform === "linux") {
    assert.equal(runReader(file, ["--pid", String(agy.pid), ...terminal], home).path, transcript);
  }
});

test("agy: a recorded transcript_full.jsonl parses into its prompts, tool calls with their results, and replies", () => {
  const snap = parseTranscript(fs.readFileSync(FIXTURE, "utf-8").split("\n"));
  assert.equal(snap.stats.parseErrors, 0);
  assert.equal(snap.format, "agy");
  assert.equal(snap.model, "gemini-3.8-flash-low");

  // The hook rows (SYSTEM_MESSAGE) are no prompts; a prompt is the text of <USER_REQUEST> only.
  assert.deepEqual(snap.turns.map((t) => [t.user, t.hcFrom, t.reply]), [
    ["Run the shell command: printf 'GAMMA\\n' > note.txt. Then use your file tool to create the file note2.txt with the text DELTA. Then reply with exactly the word GAMMA.", null, "GAMMA"],
    [null, "t9 tester", "THETA"],
  ]);

  // Each GENERIC row is the result of the call before it.
  const tools = snap.turns[0].items.filter((item) => item.kind === "tool");
  assert.deepEqual(tools.map((item) => [item.tool, item.header, item.status, item.output]), [
    ["run_command", "$ printf 'GAMMA\\n' > note.txt", "ok", "Command exited with code 0.\n\nNo output from the command."],
    ["write_file", "write_file /tmp/agy-fixture/proj/note2.txt", "ok", "Created file."],
  ]);

  // The tokens of the four PLANNER_RESPONSE rows.
  assert.equal(snap.usage.output, 47 + 41 + 1 + 2);
  assert.equal(snap.usage.cacheRead, 30424 + 30559);
});
