// node --test mods-local/nvim-editor/test/enhance.test.js
// End-to-end integration tests for Enhance Small & Medium (`enhance.js` + `run-files.js` + real `editor-run`
// + fake harnesses + mocked `hc`), app-restart recovery, `sync.js` active-local-space & controller-swap
// resilience, and GPUI view + overlay tests (hairline & pill, depth <= 16).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { registerHooks } from "node:module";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { editorTabId } from "../../_lib/editor/enhance.js";
import { parseModelsOutput } from "../../_lib/editor/model-choice.js";
import { spaceKey as computeSpaceKey } from "../../_lib/editor/paths.js";
import { storePathOf } from "../../_lib/editor/scratch.js";
import { createSnippet } from "../../_lib/editor/snippets.js";
import {
  PART_LABEL,
  RUN_LABEL,
  SPACE_LABEL,
  createEnhanceController,
  largePaneRunArgs,
  mediumPaneRunArgs,
  prefetchTickets,
} from "../enhance.js";
import {
  CHAT_HELPER_ACTIONS,
  RUN_HELPER_ACTIONS,
  createPrivateRunDir,
  discoverPrivateRunParts,
  hasPrivateStopFile,
  inspectPrivatePartArtifacts,
  writePrivatePacketFile,
  writePrivatePlanFile,
  writePrivateRunFiles,
  writePrivateRunPartFiles,
} from "../run-files.js";
import { createDraftRegistry } from "../snippet-drafts.js";
import { createSnippetStore } from "../snippet-store.js";
import { trackChildren } from "./children.js";

const EDITOR_RUN = fileURLToPath(new URL("../run/editor-run", import.meta.url));

function readFileWithMode(filePath) {
  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    return {
      mode: fstatSync(fd).mode & 0o777,
      content: readFileSync(fd, "utf8"),
    };
  } finally {
    closeSync(fd);
  }
}

function makeExec(overrides = null) {
  return (cmd, args = [], opts = {}) => {
    if (typeof overrides === "function") {
      const handled = overrides(cmd, args, opts);
      if (handled !== undefined) return Promise.resolve(handled);
    }
    return new Promise((resolve, reject) => {
      execFile(
        cmd,
        args,
        {
          cwd: opts?.cwd,
          timeout: opts?.timeout ?? 30_000,
          maxBuffer: 8 * 1024 * 1024,
          encoding: "utf8",
        },
        (error, stdout, stderr) => {
          if (error) {
            if (typeof error.code === "number") {
              resolve({ code: error.code, stdout: stdout ?? "", stderr: stderr ?? "" });
            } else {
              reject(error);
            }
            return;
          }
          resolve({ code: 0, stdout: stdout ?? "", stderr: stderr ?? "" });
        },
      );
    });
  };
}

function makeFileHost() {
  const readTextFile = async (path) => {
    try {
      const buf = readFileSync(path);
      if (buf.length > 1024 * 1024) throw new Error("file exceeds 1 MiB");
      return buf.toString("utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      throw err;
    }
  };
  const writeTextFile = async (path, text, expected) => {
    let cur = null;
    try {
      cur = readFileSync(path, "utf8");
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    if (expected === null) {
      if (cur !== null) throw new Error("file exists");
    } else if (cur !== expected) {
      throw new Error("file changed outside");
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, "utf8");
    return null;
  };
  return { readTextFile, writeTextFile };
}

function makeFakeModels() {
  return parseModelsOutput({
    code: 0,
    stderr: "",
    stdout: JSON.stringify({
      version: 1,
      ok: true,
      providers: {},
      table: {
        version: 1,
        status: "ok",
        error: null,
        active: { claude: "1", codex: "2" },
        rows: [
          {
            label: "table/claude/sonnet5.6",
            name: "sonnet5.6",
            harness: "claude",
            family: "claude",
            levels: ["low", "medium", "high"],
            needs_level: false,
            account: "1",
            accounts: ["1"],
            model: "claude-sonnet-5-6",
            problem: null,
          },
          {
            label: "table/pi/astra",
            name: "astra",
            harness: "pi",
            family: "codex",
            levels: ["low", "medium", "high"],
            needs_level: false,
            account: "2",
            accounts: ["1", "2"],
            model: "openai-codex-2/gpt-6.3-astra",
            problem: null,
          },
          {
            label: "table/agy/neon",
            name: "neon",
            harness: "agy",
            family: "antigravity",
            levels: ["low", "medium", "high"],
            needs_level: true,
            account: "antigravity",
            accounts: ["antigravity"],
            model: "gemini-4-neon-<level>",
            problem: null,
          },
        ],
        left_out: [],
        labels: {},
      },
    }),
  });
}

function writeExecutable(dir, name, content) {
  const full = join(dir, name);
  writeFileSync(full, content, "utf8");
  chmodSync(full, 0o755);
  return full;
}

function makeFakeEnhanceHarness(dir, name = "fake-enhance-harness") {
  return writeExecutable(
    dir,
    name,
    `#!/usr/bin/env python3
import json, os, re, subprocess, sys, time

prompt = sys.stdin.read()

def extract_tag(prefix):
    m_b = re.search(rf"<<<{prefix}_BEGIN_([A-Za-z0-9_-]+)>>>", prompt)
    m_e = re.search(rf"<<<{prefix}_END_([A-Za-z0-9_-]+)>>>", prompt)
    return (m_b.group(0), m_e.group(0)) if (m_b and m_e) else (None, None)

s_begin, s_end = extract_tag("ENHANCE_SNIPPET")
p_begin, p_end = extract_tag("ENHANCE_PACKET")
pkt_match = re.search(r"^Packet path:\\s*(.+)$", prompt, re.M)
pkt_path = pkt_match.group(1).strip() if pkt_match else ""

mode = os.environ.get("FAKE_ENHANCE_MODE", "small")
delay = float(os.environ.get("FAKE_ENHANCE_DELAY", "0"))
pid_file = os.environ.get("FAKE_ENHANCE_PID_FILE", "")
role_val = os.environ.get("FAKE_ENHANCE_ROLE", "scout")

if pid_file:
    # Spawn a grandchild sleeper in the same process group to prove killpg cleans the entire tree.
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    with open(pid_file, "w", encoding="utf-8") as fh:
        fh.write(f"{os.getpid()}\\n{child.pid}\\n")

if mode == "cap":
    ev = {
        "type": "assistant",
        "message": {
            "id": "m_cap",
            "usage": {"input_tokens": 999999, "output_tokens": 100},
            "content": [{"type": "text", "text": "ROLE: scout\\nPartial before cap"}],
        },
    }
    sys.stdout.write(json.dumps(ev) + "\\n")
    sys.stdout.flush()
    time.sleep(0.2)
    sys.exit(0)

if mode == "fail":
    sys.stderr.write("Simulated harness crash\\n")
    sys.stderr.flush()
    sys.exit(1)

if mode == "slow_hang":
    ev = {
        "type": "assistant",
        "message": {
            "id": "m_slow",
            "usage": {"input_tokens": 500, "output_tokens": 50},
            "content": [{"type": "text", "text": f"ROLE: {role_val}\\nWorking on snippet...\\nLine 2 of output\\n"}],
        },
    }
    sys.stdout.write(json.dumps(ev) + "\\n")
    sys.stdout.flush()
    time.sleep(60)
    sys.exit(0)

if mode == "medium":
    # Emit partial ROLE line first so live polling detects role before completion!
    ev1 = {
        "type": "assistant",
        "message": {
            "id": "m_med_1",
            "usage": {"input_tokens": 1200, "output_tokens": 80},
            "content": [
                {"type": "tool_use", "name": "Read"},
                {"type": "text", "text": f"ROLE: {role_val}\\nScanning workspace...\\n"},
            ],
        },
    }
    sys.stdout.write(json.dumps(ev1) + "\\n")
    sys.stdout.flush()
    if delay > 0:
        time.sleep(delay)
    snippet_body = f"Fix fold in right rail.\\n- verified: mods-local/_lib/fold.js\\nPacket: {pkt_path}"
    packet_body = f"# Investigation ({role_val})\\n\\n- Verified \`mods-local/_lib/fold.js\`.\\n- Prompt saw ticket: {'#42' in prompt}\\n"
    full = f"ROLE: {role_val}\\n{s_begin}\\n{snippet_body}\\n{s_end}\\n{p_begin}\\n{packet_body}\\n{p_end}\\n"
    ev2 = {
        "type": "result",
        "subtype": "success",
        "is_error": False,
        "usage": {"input_tokens": 2400, "output_tokens": 300},
        "result": full,
    }
    sys.stdout.write(json.dumps(ev2) + "\\n")
    sys.stdout.flush()
    sys.exit(0)

# Default: small
ev1 = {
    "type": "assistant",
    "message": {
        "id": "m_s1",
        "usage": {"input_tokens": 400, "output_tokens": 30},
        "content": [
            {"type": "tool_use", "name": "Glob"},
            {"type": "text", "text": "Checking workspace files...\\nFound src/main.js\\n"},
        ],
    },
}
sys.stdout.write(json.dumps(ev1) + "\\n")
sys.stdout.flush()
if delay > 0:
    time.sleep(delay)

has_ticket = "Fix fold bug" in prompt
ticket_line = "\\n- ticket: https://github.com/org/app/issues/42" if has_ticket else ""
answer = f"{s_begin}\\nFix fold of the editor block (src/main.js).{ticket_line}\\n{s_end}\\n"
ev2 = {
    "type": "result",
    "subtype": "success",
    "is_error": False,
    "usage": {"input_tokens": 800, "output_tokens": 120},
    "result": answer,
}
sys.stdout.write(json.dumps(ev2) + "\\n")
sys.stdout.flush()
`,
  );
}

// Each editor-run that a fake hc started. It lives longer than its harness: after the harness process group is gone, it
// still writes result.txt and state.json into its run folder. On SIGTERM it ends its harness too.
const runners = trackChildren({ term: true });

function makeTempEnv(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "enhance-test-")));
  const scratchDir = join(base, "scratch");
  const cwd = join(base, "repo");
  const runtimeDir = join(base, "runtime");
  mkdirSync(scratchDir, { recursive: true });
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(join(cwd, "src", "main.js"), "export const ok = true;\n", "utf8");
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  chmodSync(runtimeDir, 0o700);
  t.after(async () => {
    await runners.end();
    rmSync(base, { recursive: true, force: true });
  });
  return { base, scratchDir, cwd, runtimeDir };
}

function makeFakeHcRunner({ onSpawn = null } = {}) {
  let termCounter = 0;
  const hcCalls = [];
  const liveMap = new Map();
  const children = [];

  const hc = async (args) => {
    hcCalls.push([...args]);
    if (args[0] === "run") {
      const sep = args.indexOf("--");
      assert.ok(sep > 0, "hc run must separate argv with --");
      const labels = {};
      for (let i = 1; i < sep; i += 1) {
        if (args[i] === "--label" && args[i + 1]) {
          const eq = args[i + 1].indexOf("=");
          if (eq > 0) labels[args[i + 1].slice(0, eq)] = args[i + 1].slice(eq + 1);
          i += 1;
        }
      }
      const cmd = args[sep + 1];
      const cmdArgs = args.slice(sep + 2);
      termCounter += 1;
      const address = `t${termCounter}`;
      const record = { address, state: "live", labels, created_ms: Date.now() };
      liveMap.set(address, record);

      const child = spawn(cmd, cmdArgs, {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env },
      });
      children.push(child);
      runners.add(child);
      if (onSpawn) onSpawn({ address, child, labels, cmd, cmdArgs });
      child.on("exit", () => {
        record.state = "finished";
      });
      return { code: 0, stdout: JSON.stringify({ address }), stderr: "" };
    }
    if (args[0] === "ls") {
      const wantLabels = [];
      for (let i = 1; i < args.length; i += 1) {
        if (args[i] === "--label" && args[i + 1]) {
          const eq = args[i + 1].indexOf("=");
          if (eq > 0) wantLabels.push([args[i + 1].slice(0, eq), args[i + 1].slice(eq + 1)]);
          i += 1;
        }
      }
      const matches = [...liveMap.values()].filter((r) =>
        r.state === "live" && wantLabels.every(([k, v]) => r.labels[k] === v));
      return { code: 0, stdout: JSON.stringify(matches), stderr: "" };
    }
    if (args[0] === "get") {
      const addr = args[1];
      const rec = liveMap.get(addr);
      if (!rec) return { code: 1, stdout: "", stderr: "not_found" };
      return { code: 0, stdout: JSON.stringify(rec), stderr: "" };
    }
    if (args[0] === "kill") {
      const addr = args[1];
      const rec = liveMap.get(addr);
      if (rec) rec.state = "finished";
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "rm") {
      const addr = args[1];
      liveMap.delete(addr);
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };

  return {
    hc,
    hcCalls,
    liveMap,
    getTerminals: () => [...liveMap.values()],
    cleanup: () => {
      for (const c of children) {
        try { c.kill("SIGKILL"); } catch { /* ignore */ }
      }
    },
  };
}

// ---- 1. End-to-end Small run, Original toggle, and ticket pre-fetch ----------------------------

test("end-to-end Small Enhance with real editor-run replaces snippet, toggles Original back and forth, and handles ticket pre-fetch + fallback", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const harness = makeFakeEnhanceHarness(base);
  const { readTextFile, writeTextFile } = makeFileHost();
  const ghCalls = [];
  const exec = makeExec((cmd, args) => {
    if (cmd === "git" && args[2] === "remote" && args[3] === "get-url") {
      return { code: 0, stdout: "git@github.com:org/app.git\n", stderr: "" };
    }
    if (cmd === "gh" && args[0] === "issue" && args[1] === "view") {
      ghCalls.push(args);
      return {
        code: 0,
        stdout: JSON.stringify({
          number: 42,
          title: "Fix fold bug",
          state: "OPEN",
          url: "https://github.com/org/app/issues/42",
          body: "Editor block fold breaks at 44px.",
        }),
        stderr: "",
      };
    }
    return undefined;
  });

  const store = createSnippetStore({ readTextFile, writeTextFile, exec });
  const spaceKey = "sp1-key";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: { type: "prepend", items: [createSnippet({ id: "s1", text: "Fix fold of the editor block (#42)" })] },
  });

  const ctrl = createEnhanceController({
    exec,
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({
      enabled: true,
      isRemote: false,
      space: "sp1",
      spaceKey,
      spaceName: "demo",
      scratchDir,
      cwd,
      treeRoot: cwd,
      runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 200000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: harness,
    pollIntervalMs: 40,
  });

  process.env.FAKE_ENHANCE_MODE = "small";
  process.env.FAKE_ENHANCE_DELAY = "0";
  t.after(() => {
    delete process.env.FAKE_ENHANCE_MODE;
    delete process.env.FAKE_ENHANCE_DELAY;
  });

  const res = await ctrl.start({ snippetId: "s1", level: "small", spaceKey });
  assert.equal(res.ok, true);
  assert.equal(res.state, "done");
  assert.equal(res.mode, "replaced");
  assert.equal(ghCalls.length, 1);
  assert.deepEqual(ghCalls[0], ["issue", "view", "42", "--json", "number,title,state,url,body"]);

  // Verify private 0700/0600 permissions on run dir & files.
  assert.equal(statSync(res.runDir).mode & 0o777, 0o700);
  assert.equal(statSync(join(res.runDir, "request.json")).mode & 0o777, 0o600);
  assert.equal(statSync(join(res.runDir, "prompt.txt")).mode & 0o777, 0o600);

  // Verify replaced text includes verified path + ticket URL, and original is preserved.
  await store.load(scratchDir);
  let item = store.stateFor(spaceKey, scratchDir).items[0];
  assert.ok(item.text.includes("src/main.js"));
  assert.equal(item.text.split("\n").at(-1), "- ticket: https://github.com/org/app/issues/42");
  assert.equal(item.original, "Fix fold of the editor block (#42)");
  assert.equal(item.run.status, "done");
  assert.equal(item.run.delivered, true);

  // Toggle Original: first click restores old text, second click brings back enhanced text.
  const tog1 = await ctrl.toggleOriginal({ snippetId: "s1", spaceKey });
  assert.equal(tog1.ok, true);
  item = store.stateFor(spaceKey, scratchDir).items[0];
  assert.equal(item.text, "Fix fold of the editor block (#42)");
  assert.equal(item.showingOriginal, true);

  const tog2 = await ctrl.toggleOriginal({ snippetId: "s1", spaceKey });
  assert.equal(tog2.ok, true);
  item = store.stateFor(spaceKey, scratchDir).items[0];
  assert.ok(item.text.includes("src/main.js"));
  assert.equal(item.showingOriginal, false);

  // Ticket pre-fetch graceful degradation: gh logged out & non-GitHub forge.
  const loggedOut = await prefetchTickets({
    exec: makeExec((cmd, args) => {
      if (cmd === "git") return { code: 0, stdout: "https://github.com/org/app.git\n", stderr: "" };
      if (cmd === "gh") return { code: 1, stdout: "", stderr: "To get started with GitHub CLI, please run: gh auth login" };
      return undefined;
    }),
    cwd,
    snippetText: "Check #10 and #11",
  });
  assert.deepEqual(loggedOut.tickets, []);
  assert.match(loggedOut.note, /not logged in/i);

  const otherForge = await prefetchTickets({
    exec: makeExec((cmd) => {
      if (cmd === "git") return { code: 0, stdout: "git@gitlab.com:group/proj.git\n", stderr: "" };
      return undefined;
    }),
    cwd,
    snippetText: "Check #10",
  });
  assert.deepEqual(otherForge.tickets, []);
  assert.equal(otherForge.note, "No forge CLI configured for gitlab.com; ticket lookup skipped.");
});

// ---- 2. End-to-end Medium run, hc labels, live ROLE detection, safe packet write, pane close ---

test("end-to-end Medium Enhance verifies hc labels, live ROLE detection, safe 0600 packet creation, no focus steal, Show focus, and pane close on done", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const harness = makeFakeEnhanceHarness(base);
  const { readTextFile, writeTextFile } = makeFileHost();
  const exec = makeExec((cmd) => (cmd === "git" ? { code: 1, stdout: "", stderr: "" } : undefined));
  const fakeHc = makeFakeHcRunner();
  t.after(() => fakeHc.cleanup());

  const runCommands = [];
  const panesList = [];
  const store = createSnippetStore({ readTextFile, writeTextFile, exec });
  const spaceKey = "sp1-key";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: { type: "prepend", items: [createSnippet({ id: "s1", text: "Research fold code in rail" })] },
  });

  const seenLiveRoles = [];
  let ctrlRef = null;
  const ctrl = createEnhanceController({
    exec,
    hc: async (args) => {
      const r = await fakeHc.hc(args);
      if (args[0] === "run" && r.code === 0) {
        const addr = JSON.parse(r.stdout).address;
        panesList.push({ pane: `p-${addr}`, terminal: addr, tab: editorTabId("sp1") });
      }
      return r;
    },
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({
      enabled: true,
      isRemote: false,
      space: "sp1",
      spaceKey,
      spaceName: "demo",
      scratchDir,
      cwd,
      treeRoot: cwd,
      runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 200000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    getTerminals: fakeHc.getTerminals,
    getPanes: () => panesList,
    runCommand: async (name, args) => {
      runCommands.push([name, args]);
      return { ok: true };
    },
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: harness,
    pollIntervalMs: 35,
    onChange: () => {
      const liveRole = ctrlRef?.stateFor(spaceKey)?.runs?.s1?.role;
      if (liveRole) seenLiveRoles.push(liveRole);
    },
  });
  ctrlRef = ctrl;

  process.env.FAKE_ENHANCE_MODE = "medium";
  process.env.FAKE_ENHANCE_DELAY = "0.28";
  process.env.FAKE_ENHANCE_ROLE = "researcher";
  t.after(() => {
    delete process.env.FAKE_ENHANCE_MODE;
    delete process.env.FAKE_ENHANCE_DELAY;
    delete process.env.FAKE_ENHANCE_ROLE;
  });

  const runPromise = ctrl.start({ snippetId: "s1", level: "medium", spaceKey });

  // Wait briefly until pane launched so we can confirm focus was NOT stolen on start.
  while (fakeHc.hcCalls.length === 0) await sleep(15);
  assert.equal(runCommands.some(([name]) => name === "pane.focus" || name === "tab.select"), false);

  // Verify exact hc run --bg --json labels!
  const runArgv = fakeHc.hcCalls[0];
  assert.equal(runArgv[0], "run");
  assert.ok(runArgv.includes("--bg"));
  assert.ok(runArgv.includes("--json"));
  assert.ok(runArgv.includes(`herdr.space=sp1`));
  assert.ok(runArgv.includes(`herdr.tab=${editorTabId("sp1")}`));
  assert.ok(runArgv.includes("herdr.tab.name=Editor"));
  assert.ok(runArgv.includes("herdr.split=auto"));
  assert.ok(runArgv.some((a) => a.startsWith(`${RUN_LABEL}=enh-m-`)));

  // Clicking Show during the run focuses the Medium pane.
  const showRes = await ctrl.show({ snippetId: "s1", spaceKey });
  assert.equal(showRes.ok, true);
  assert.ok(runCommands.some(([name, a]) => name === "pane.focus" && a.terminal === "t1"));

  const res = await runPromise;
  assert.equal(res.ok, true);
  assert.equal(res.state, "done");
  assert.equal(res.role, "researcher");
  assert.ok(seenLiveRoles.includes("researcher"), "expected live ROLE: researcher detection during polling");

  // Packet exists on disk with mode 0600 and snippet ends with exact packet path.
  assert.ok(res.packetPath);
  const { mode: packetMode, content: packetContent } = readFileWithMode(res.packetPath);
  assert.equal(packetMode, 0o600);
  assert.ok(packetContent.includes("# Investigation (researcher)"));

  await store.load(scratchDir);
  const item = store.stateFor(spaceKey, scratchDir).items[0];
  assert.ok(item.text.trim().endsWith(`Packet: ${res.packetPath}`));
  assert.equal(item.original, "Research fold code in rail");
  assert.equal(item.run.role, "researcher");

  // Pane was closed on `done`!
  assert.ok(runCommands.some(([name, a]) => name === "pane.close" && a.pane === "p-t1"));

  // Failure-path probe: symlinked packets directory is refused cleanly without touching victim file!
  const victim = join(base, "victim.md");
  writeFileSync(victim, "SENSITIVE", "utf8");
  const evilScratch = join(base, "evil-scratch");
  mkdirSync(evilScratch, { recursive: true });
  symlinkSync(base, join(evilScratch, "packets"));
  const badPkt = await writePrivatePacketFile({
    exec,
    writeTextFile,
    scratchDir: evilScratch,
    runtimeDir,
    fileName: "20261218-090507-victim.md",
    content: "OVERWRITE",
  });
  assert.equal(badPkt.ok, false);
  assert.match(badPkt.error, /symlink/i);
  assert.equal(readFileSync(victim, "utf8"), "SENSITIVE");
  // Staging folder cleaned up on failure.
  assert.deepEqual(readdirSync(runtimeDir), []);
});

// ---- 3. Capped & failed runs keep snippet text untouched and keep Medium pane open -------------

test("capped and failed Medium runs leave snippet text untouched, persist reason, and keep Medium pane open", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const harness = makeFakeEnhanceHarness(base);
  const { readTextFile, writeTextFile } = makeFileHost();
  const exec = makeExec((cmd) => (cmd === "git" ? { code: 1, stdout: "", stderr: "" } : undefined));
  const fakeHc = makeFakeHcRunner();
  t.after(() => fakeHc.cleanup());

  const runCommands = [];
  const store = createSnippetStore({ readTextFile, writeTextFile, exec });
  const spaceKey = "sp1-key";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-cap", text: "Keep me on cap" }),
        createSnippet({ id: "s-fail", text: "Keep me on fail" }),
      ],
    },
  });

  const ctrl = createEnhanceController({
    exec,
    hc: fakeHc.hc,
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({
      enabled: true,
      isRemote: false,
      space: "sp1",
      spaceKey,
      spaceName: "demo",
      scratchDir,
      cwd,
      treeRoot: cwd,
      runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 1000, large: 200000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    getTerminals: fakeHc.getTerminals,
    getPanes: () => [{ pane: "p-t1", terminal: "t1" }, { pane: "p-t2", terminal: "t2" }],
    runCommand: async (name, args) => {
      runCommands.push([name, args]);
      return { ok: true };
    },
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: harness,
    pollIntervalMs: 30,
  });

  process.env.FAKE_ENHANCE_MODE = "cap";
  t.after(() => { delete process.env.FAKE_ENHANCE_MODE; });
  const capRes = await ctrl.start({ snippetId: "s-cap", level: "medium", spaceKey });
  assert.equal(capRes.state, "capped");

  process.env.FAKE_ENHANCE_MODE = "fail";
  const failRes = await ctrl.start({ snippetId: "s-fail", level: "medium", spaceKey });
  assert.equal(failRes.state, "failed");

  await store.load(scratchDir);
  const items = store.stateFor(spaceKey, scratchDir).items;
  assert.equal(items.find((i) => i.id === "s-cap").text, "Keep me on cap");
  assert.equal(items.find((i) => i.id === "s-cap").run.status, "capped");
  assert.match(items.find((i) => i.id === "s-cap").run.reason, /Token cap/i);

  assert.equal(items.find((i) => i.id === "s-fail").text, "Keep me on fail");
  assert.equal(items.find((i) => i.id === "s-fail").run.status, "failed");

  // Neither pane was closed (user can inspect both!).
  assert.equal(runCommands.some(([name]) => name === "pane.close"), false);
  assert.equal(fakeHc.hcCalls.some((c) => c[0] === "kill" || c[0] === "rm"), false);
});

// ---- 4. Edit snippet during run (saved edit AND unsaved live draft) ----------------------------

test("editing a snippet during Enhance (saved edit OR unsaved live draft) leaves user edit intact and inserts result directly below", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const harness = makeFakeEnhanceHarness(base);
  const { readTextFile, writeTextFile } = makeFileHost();
  const exec = makeExec((cmd) => (cmd === "git" ? { code: 1, stdout: "", stderr: "" } : undefined));
  const drafts = createDraftRegistry();

  const store = createSnippetStore({ readTextFile, writeTextFile, exec });
  const spaceKey = "sp1-key";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-saved", text: "Original saved text" }),
        createSnippet({ id: "s-draft", text: "Original draft text" }),
      ],
    },
  });

  const ctrl = createEnhanceController({
    exec,
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    readTextFile,
    writeTextFile,
    store,
    hasLiveDraft: ({ dir, spaceKey: k, snippetId }) => drafts.has(dir, k, snippetId),
    getContext: () => ({
      enabled: true,
      isRemote: false,
      space: "sp1",
      spaceKey,
      spaceName: "demo",
      scratchDir,
      cwd,
      treeRoot: cwd,
      runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 200000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: harness,
    pollIntervalMs: 30,
  });

  process.env.FAKE_ENHANCE_MODE = "small";
  process.env.FAKE_ENHANCE_DELAY = "0.25";
  t.after(() => {
    delete process.env.FAKE_ENHANCE_MODE;
    delete process.env.FAKE_ENHANCE_DELAY;
  });

  // Case A: saved edit written to snippets.json while run is in flight.
  const p1 = ctrl.start({ snippetId: "s-saved", level: "small", spaceKey });
  await sleep(100);
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: { type: "update-text", id: "s-saved", text: "User saved edit mid-run" },
  });
  const r1 = await p1;
  assert.equal(r1.ok, true);
  assert.equal(r1.mode, "inserted");

  // Case B: unsaved live draft in snippetDrafts while run is in flight (disk text unchanged!).
  const p2 = ctrl.start({ snippetId: "s-draft", level: "small", spaceKey });
  await sleep(100);
  drafts.recordChange({
    dir: scratchDir,
    spaceKey,
    id: "s-draft",
    baseText: "Original draft text",
    draftText: "User typing unsaved draft...",
  });
  const r2 = await p2;
  assert.equal(r2.ok, true);
  assert.equal(r2.mode, "inserted");

  await store.load(scratchDir);
  const items = store.stateFor(spaceKey, scratchDir).items;
  assert.equal(items.length, 4);
  assert.equal(items[0].id, "s-saved");
  assert.equal(items[0].text, "User saved edit mid-run");
  assert.equal(items[1].id, r1.createdId);
  assert.ok(items[1].text.includes("src/main.js"));
  assert.equal(items[2].id, "s-draft");
  assert.equal(items[2].text, "Original draft text");
  assert.equal(drafts.get(scratchDir, spaceKey, "s-draft").draftText, "User typing unsaved draft...");
  assert.equal(items[3].id, r2.createdId);
  assert.ok(items[3].text.includes("src/main.js"));
});

// ---- 5. Concurrency caps (1/snippet, 3/space) & space-switch isolation -------------------------

test("concurrency caps enforce 1/snippet and 3/space synchronously, and space switch delivers strictly to originating space", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const harness = makeFakeEnhanceHarness(base);
  const { readTextFile, writeTextFile } = makeFileHost();
  const exec = makeExec((cmd) => (cmd === "git" ? { code: 1, stdout: "", stderr: "" } : undefined));

  const store = createSnippetStore({ readTextFile, writeTextFile, exec });
  await store.mutate({
    dir: scratchDir,
    spaceKey: "spA",
    spaceName: "A",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "a1", text: "item a1" }),
        createSnippet({ id: "a2", text: "item a2" }),
        createSnippet({ id: "a3", text: "item a3" }),
        createSnippet({ id: "a4", text: "item a4" }),
      ],
    },
  });
  await store.mutate({
    dir: scratchDir,
    spaceKey: "spB",
    spaceName: "B",
    op: { type: "prepend", items: [createSnippet({ id: "b1", text: "item b1" })] },
  });

  let activeSpace = { space: "spA", spaceKey: "spA", spaceName: "A" };
  const ctrl = createEnhanceController({
    exec,
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({
      enabled: true,
      isRemote: false,
      ...activeSpace,
      scratchDir,
      cwd,
      treeRoot: cwd,
      runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 200000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: harness,
    pollIntervalMs: 40,
  });

  process.env.FAKE_ENHANCE_MODE = "small";
  process.env.FAKE_ENHANCE_DELAY = "0.25";
  t.after(() => {
    delete process.env.FAKE_ENHANCE_MODE;
    delete process.env.FAKE_ENHANCE_DELAY;
  });

  const p1 = ctrl.start({ snippetId: "a1", level: "small", spaceKey: "spA" });
  // 2nd run on same snippet refused synchronously!
  const dup = await ctrl.start({ snippetId: "a1", level: "small", spaceKey: "spA" });
  assert.equal(dup.ok, false);
  assert.match(dup.error, /already running/i);

  const p2 = ctrl.start({ snippetId: "a2", level: "small", spaceKey: "spA" });
  const p3 = ctrl.start({ snippetId: "a3", level: "small", spaceKey: "spA" });
  // 4th concurrent run in same space refused synchronously!
  const fourth = await ctrl.start({ snippetId: "a4", level: "small", spaceKey: "spA" });
  assert.equal(fourth.ok, false);
  assert.match(fourth.error, /at most 3/i);

  // Switch active space to spB while spA runs are in flight.
  activeSpace = { space: "spB", spaceKey: "spB", spaceName: "B" };

  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, true);

  await store.load(scratchDir);
  assert.ok(store.stateFor("spA", scratchDir).items[0].text.includes("src/main.js"));
  assert.equal(store.stateFor("spB", scratchDir).items[0].text, "item b1");
});

// ---- 6. Stop during Small & Medium, late Stop, applying refusal, retryable stop failure --------

test("Stop kills process group cleanly, suppresses late done & packet write, refuses once applying, and retries failed stop writes", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const harness = makeFakeEnhanceHarness(base);
  const { readTextFile, writeTextFile } = makeFileHost();
  let failStopOnce = false;
  const exec = makeExec((cmd, args) => {
    if (cmd === "git") return { code: 1, stdout: "", stderr: "" };
    if (failStopOnce && cmd === "python3" && args?.[3] === CHAT_HELPER_ACTIONS.WRITE_STOP) {
      failStopOnce = false;
      return { code: 1, stdout: "", stderr: "EIO simulated stop failure\n" };
    }
    return undefined;
  });
  const fakeHc = makeFakeHcRunner();
  t.after(() => fakeHc.cleanup());

  const store = createSnippetStore({ readTextFile, writeTextFile, exec });
  const spaceKey = "sp1-key";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-med-stop", text: "Long medium run" }),
        createSnippet({ id: "s-late-stop", text: "Late stop test" }),
      ],
    },
  });

  // 1. Stop during hanging Medium run kills entire process group (harness + grandchild) within 3 s,
  //    writes no packet, leaves text untouched, and keeps pane open!
  const pidFile = join(base, "pids.txt");
  process.env.FAKE_ENHANCE_MODE = "slow_hang";
  process.env.FAKE_ENHANCE_PID_FILE = pidFile;
  t.after(() => {
    delete process.env.FAKE_ENHANCE_MODE;
    delete process.env.FAKE_ENHANCE_PID_FILE;
  });

  const ctrl = createEnhanceController({
    exec,
    hc: fakeHc.hc,
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({
      enabled: true,
      isRemote: false,
      space: "sp1",
      spaceKey,
      spaceName: "demo",
      scratchDir,
      cwd,
      treeRoot: cwd,
      runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 200000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    getTerminals: fakeHc.getTerminals,
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: harness,
    pollIntervalMs: 35,
  });

  const runP = ctrl.start({ snippetId: "s-med-stop", level: "medium", spaceKey });
  const waitDeadline = Date.now() + 4000;
  while (!existsSync(pidFile) && Date.now() < waitDeadline) await sleep(30);
  assert.ok(existsSync(pidFile), "expected hanging harness + grandchild pids");
  const pids = readFileSync(pidFile, "utf8").trim().split(/\s+/).map(Number);
  assert.equal(pids.length, 2);

  // First Stop fails stop-file write -> stays retryable!
  failStopOnce = true;
  const failedStop = await ctrl.stop({ snippetId: "s-med-stop", spaceKey });
  assert.equal(failedStop.ok, false);
  assert.equal(ctrl.stateFor(spaceKey).runs["s-med-stop"].stopFailed, true);

  // Retry Stop succeeds and kills entire process group within 3 s!
  const stopT0 = Date.now();
  const okStop = await ctrl.stop({ snippetId: "s-med-stop", spaceKey });
  assert.equal(okStop.ok, true);
  const stopRes = await runP;
  const stopElapsed = Date.now() - stopT0;
  assert.equal(stopRes.state, "stopped");
  assert.ok(stopElapsed < 3000, `expected process group killed < 3000ms, took ${stopElapsed}ms`);

  for (const pid of pids) {
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch { alive = false; }
    assert.equal(alive, false, `process ${pid} should be dead after Stop`);
  }

  // No packet file written, snippet text untouched.
  const pktEntries = existsSync(join(scratchDir, "packets"))
    ? readdirSync(join(scratchDir, "packets")).filter((f) => f.endsWith(".md"))
    : [];
  assert.deepEqual(pktEntries, []);
  await store.load(scratchDir);
  assert.equal(store.stateFor(spaceKey, scratchDir).items.find((i) => i.id === "s-med-stop").text, "Long medium run");

  // 2. Late Stop during final result.txt read suppresses apply!
  delete process.env.FAKE_ENHANCE_PID_FILE;
  process.env.FAKE_ENHANCE_MODE = "small";
  let triggeredLateStop = false;
  let ctrlLate = null;
  const readWithHook = async (path) => {
    const out = await readTextFile(path);
    if (!triggeredLateStop && path.endsWith("/result.txt") && out && out.includes("ENHANCE_SNIPPET_BEGIN")) {
      triggeredLateStop = true;
      await ctrlLate.stop({ snippetId: "s-late-stop", spaceKey });
    }
    return out;
  };
  ctrlLate = createEnhanceController({
    exec,
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    readTextFile: readWithHook,
    writeTextFile,
    store,
    getContext: () => ({
      enabled: true,
      isRemote: false,
      space: "sp1",
      spaceKey,
      spaceName: "demo",
      scratchDir,
      cwd,
      treeRoot: cwd,
      runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 200000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: harness,
    pollIntervalMs: 250,
  });

  const lateRes = await ctrlLate.start({ snippetId: "s-late-stop", level: "small", spaceKey });
  assert.equal(triggeredLateStop, true);
  assert.equal(lateRes.state, "stopped");
  await store.load(scratchDir);
  assert.equal(store.stateFor(spaceKey, scratchDir).items.find((i) => i.id === "s-late-stop").text, "Late stop test");

  // 3. Stop is refused once applying starts!
  let stopDuringApplyRes = null;
  let ctrlApply = null;
  const slowStore = {
    ...store,
    async mutate(params) {
      if (params?.op?.type === "enhance-finish") {
        stopDuringApplyRes = await ctrlApply.stop({ snippetId: "s-late-stop", spaceKey });
      }
      return store.mutate(params);
    },
  };
  ctrlApply = createEnhanceController({
    exec,
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    readTextFile,
    writeTextFile,
    store: slowStore,
    getContext: () => ({
      enabled: true,
      isRemote: false,
      space: "sp1",
      spaceKey,
      spaceName: "demo",
      scratchDir,
      cwd,
      treeRoot: cwd,
      runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 200000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: harness,
    pollIntervalMs: 250,
  });
  const applyRes = await ctrlApply.start({ snippetId: "s-late-stop", level: "small", spaceKey });
  assert.equal(applyRes.ok, true);
  assert.equal(stopDuringApplyRes.ok, false);
  assert.match(stopDuringApplyRes.error, /already being applied/i);
});

// ---- 7. App restart recovery (Small stopped, Medium resumed, Medium done idempotent, gone failed)

test("app restart recovery handles Small stopped, live Medium resumed once, already-finished Medium delivered exactly once across two restarts, and gone Medium failed", async (t) => {
  const { base, scratchDir, runtimeDir } = makeTempEnv(t);
  const { readTextFile, writeTextFile } = makeFileHost();
  const exec = makeExec();
  const closedPanes = [];

  // Prepare 3 run directories on disk simulating pre-restart runs.
  const runsRoot = join(scratchDir, "packets", ".runs");
  const doneRunDir = join(runsRoot, "enh-m-done");
  const liveRunDir = join(runsRoot, "enh-m-live");
  const goneRunDir = join(runsRoot, "enh-m-gone");
  mkdirSync(doneRunDir, { recursive: true, mode: 0o700 });
  mkdirSync(liveRunDir, { recursive: true, mode: 0o700 });
  mkdirSync(goneRunDir, { recursive: true, mode: 0o700 });

  const sBegin = "<<<ENHANCE_SNIPPET_BEGIN_rec11111>>>";
  const sEnd = "<<<ENHANCE_SNIPPET_END_rec11111>>>";
  const pBegin = "<<<ENHANCE_PACKET_BEGIN_rec22222>>>";
  const pEnd = "<<<ENHANCE_PACKET_END_rec22222>>>";

  const donePacketName = "20261218-090507-done-recovered.md";
  const donePacketPath = join(scratchDir, "packets", donePacketName);
  writeFileSync(
    join(doneRunDir, "result.txt"),
    `ROLE: scout\n${sBegin}\nRecovered done snippet\nPacket: ${donePacketPath}\n${sEnd}\n${pBegin}\n# Done packet\n${pEnd}\n`,
    "utf8",
  );
  writeFileSync(
    join(doneRunDir, "state.json"),
    JSON.stringify({ state: "done", tokens: 5000, seconds: 8, result_path: join(doneRunDir, "result.txt") }),
    "utf8",
  );

  const livePacketName = "20261218-090508-live-recovered.md";
  const livePacketPath = join(scratchDir, "packets", livePacketName);
  writeFileSync(
    join(liveRunDir, "state.json"),
    JSON.stringify({ state: "running", tokens: 1000, seconds: 3, result_path: join(liveRunDir, "result.txt") }),
    "utf8",
  );
  writeFileSync(join(liveRunDir, "result.txt"), "ROLE: researcher\nWorking...\n", "utf8");

  writeFileSync(
    join(goneRunDir, "state.json"),
    JSON.stringify({ state: "running", tokens: 500, seconds: 2, result_path: join(goneRunDir, "result.txt") }),
    "utf8",
  );

  const store = createSnippetStore({ readTextFile, writeTextFile, exec });
  const spaceKey = "sp1-key";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-small", text: "Small interrupted" }),
        createSnippet({ id: "s-done", text: "Medium done while closed" }),
        createSnippet({ id: "s-live", text: "Medium still live" }),
        createSnippet({ id: "s-gone", text: "Medium pane vanished" }),
      ],
    },
  });

  // Mark all 4 running on disk via enhance-start.
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    op: { type: "enhance-start", id: "s-small", run: { id: "enh-s-1", level: "small", startedAt: 100, baseText: "Small interrupted", cap: 50000 } },
  });
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    op: {
      type: "enhance-start",
      id: "s-done",
      run: {
        id: "enh-m-done",
        level: "medium",
        startedAt: 100,
        runDir: doneRunDir,
        paneId: "t10",
        packetPath: donePacketPath,
        packetFileName: donePacketName,
        snippetBeginTag: sBegin,
        snippetEndTag: sEnd,
        packetBeginTag: pBegin,
        packetEndTag: pEnd,
        baseText: "Medium done while closed",
        cap: 150000,
      },
    },
  });
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    op: {
      type: "enhance-start",
      id: "s-live",
      run: {
        id: "enh-m-live",
        level: "medium",
        startedAt: 100,
        runDir: liveRunDir,
        paneId: "t11",
        packetPath: livePacketPath,
        packetFileName: livePacketName,
        snippetBeginTag: sBegin,
        snippetEndTag: sEnd,
        packetBeginTag: pBegin,
        packetEndTag: pEnd,
        baseText: "Medium still live",
        cap: 150000,
      },
    },
  });
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    op: {
      type: "enhance-start",
      id: "s-gone",
      run: {
        id: "enh-m-gone",
        level: "medium",
        startedAt: 100,
        runDir: goneRunDir,
        paneId: "t12",
        baseText: "Medium pane vanished",
        cap: 150000,
      },
    },
  });

  // Simulate app restart #1: ONLY t11 (`enh-m-live`, space `sp1`) is still live in core!
  const liveTerms = [{ address: "t11", state: "live", labels: { [RUN_LABEL]: "enh-m-live", "herdr.space": "sp1" } }];
  const panes = [
    { pane: "p-t10", terminal: "t10" },
    { pane: "p-t11", terminal: "t11" },
  ];

  const makeRecoveredCtrl = () => createEnhanceController({
    exec,
    hc: async (args) => {
      if (args[0] === "ls") {
        const lbl = args.find((a) => a.startsWith(`${RUN_LABEL}=`))?.split("=")[1];
        return { code: 0, stdout: JSON.stringify(liveTerms.filter((lt) => lt.labels[RUN_LABEL] === lbl)), stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "not_found" };
    },
    readTextFile,
    writeTextFile,
    store: createSnippetStore({ readTextFile, writeTextFile, exec }),
    getContext: () => ({ enabled: true, isRemote: false, space: "sp1", spaceKey, scratchDir, runtimeDir }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: () => liveTerms,
    getPanes: () => panes,
    runCommand: async (name, args) => {
      if (name === "pane.close") closedPanes.push(args.pane);
      return { ok: true };
    },
    runnerPath: () => EDITOR_RUN,
    pollIntervalMs: 30,
  });

  const ctrl1 = makeRecoveredCtrl();
  const rec1 = await ctrl1.recoverRuns({ scratchDir });
  assert.equal(rec1.ok, true);
  assert.equal(rec1.recovered, 4);

  // Now complete the live resumed run on disk!
  await sleep(70);
  writeFileSync(
    join(liveRunDir, "result.txt"),
    `ROLE: researcher\n${sBegin}\nRecovered live snippet\nPacket: ${livePacketPath}\n${sEnd}\n${pBegin}\n# Live packet\n${pEnd}\n`,
    "utf8",
  );
  writeFileSync(
    join(liveRunDir, "state.json"),
    JSON.stringify({ state: "done", tokens: 8000, seconds: 11, result_path: join(liveRunDir, "result.txt") }),
    "utf8",
  );
  await Promise.all(rec1.resumed);

  await store.load(scratchDir);
  const itemsAfter1 = store.stateFor(spaceKey, scratchDir).items;
  assert.equal(itemsAfter1.length, 4);
  assert.equal(itemsAfter1.find((i) => i.id === "s-small").text, "Small interrupted");
  assert.equal(itemsAfter1.find((i) => i.id === "s-small").run.status, "stopped");
  assert.match(itemsAfter1.find((i) => i.id === "s-small").run.reason, /restarted/i);

  assert.equal(itemsAfter1.find((i) => i.id === "s-done").text, `Recovered done snippet\nPacket: ${donePacketPath}`);
  assert.equal(itemsAfter1.find((i) => i.id === "s-done").run.delivered, true);
  assert.ok(existsSync(donePacketPath));

  assert.equal(itemsAfter1.find((i) => i.id === "s-live").text, `Recovered live snippet\nPacket: ${livePacketPath}`);
  assert.equal(itemsAfter1.find((i) => i.id === "s-live").run.role, "researcher");
  assert.ok(existsSync(livePacketPath));

  assert.equal(itemsAfter1.find((i) => i.id === "s-gone").text, "Medium pane vanished");
  assert.equal(itemsAfter1.find((i) => i.id === "s-gone").run.status, "failed");
  assert.match(itemsAfter1.find((i) => i.id === "s-gone").run.reason, /ended before completion/i);

  assert.equal(closedPanes.includes("p-t10"), false);
  assert.ok(closedPanes.includes("p-t11"));

  // Simulate app restart #2: MUST NOT duplicate any delivery!
  const ctrl2 = makeRecoveredCtrl();
  const rec2 = await ctrl2.recoverRuns({ scratchDir });
  assert.equal(rec2.ok, true);
  assert.equal(rec2.recovered, 0);
  await store.load(scratchDir);
  assert.equal(store.stateFor(spaceKey, scratchDir).items.length, 4);
});

// ---- 8. sync.js active-local-space guards & controller swap with disposed timer context --------

test("sync.js refuses remote and cross-space Enhance actions with 0 calls and preserves delayed Enhance delivery across controller swap with disposed timer context", async (t) => {
  const { base, scratchDir, cwd } = makeTempEnv(t);
  const appHomeDir = join(base, "app-home");
  const modRunDir = join(appHomeDir, "mods", "nvim-editor", "run");
  mkdirSync(modRunDir, { recursive: true });
  // Symlink editor-run into the mock appHome path that sync.js expects.
  symlinkSync(EDITOR_RUN, join(modRunDir, "editor-run"));
  const harness = makeFakeEnhanceHarness(base);
  const { readTextFile, writeTextFile } = makeFileHost();

  const localSpaceId = "sp-local";
  const localKey = computeSpaceKey(appHomeDir, localSpaceId);
  const execCalls = [];
  const hcCalls = [];
  const realExec = makeExec((cmd) => (cmd === "git" ? { code: 1, stdout: "", stderr: "" } : undefined));

  let activeSpaces = [{ id: localSpaceId, name: "local", folder: cwd, machine: null, active: true }];
  const sharedMap = new Map([
    ["editor.features", { enabled: true }],
    ["editor.scratch", { dir: scratchDir }],
    ["editor.model", { [localKey]: { harness: "claude", model: "sonnet5.6", thinking: "medium" } }],
  ]);

  // Seed snippets.json in scratchDir.
  const seedStore = createSnippetStore({ readTextFile, writeTextFile, exec: realExec });
  await seedStore.mutate({
    dir: scratchDir,
    spaceKey: localKey,
    spaceName: "local",
    op: { type: "prepend", items: [createSnippet({ id: "s1", text: "Swap test snippet" })] },
  });

  // Seed fake model table via herdr-role-set stub inside exec.
  const modelsJson = JSON.stringify({
    version: 1,
    ok: true,
    providers: {},
    table: {
      version: 1,
      status: "ok",
      error: null,
      active: { claude: "1" },
      rows: [
        {
          label: "table/claude/sonnet5.6",
          name: "sonnet5.6",
          harness: "claude",
          family: "claude",
          levels: ["low", "medium", "high"],
          needs_level: false,
          account: "1",
          accounts: ["1"],
          model: "claude-sonnet-5-6",
          problem: null,
        },
      ],
      left_out: [],
      labels: {},
    },
  });

  let releaseRunner = null;
  let notifyRunnerStarted = null;
  const runnerStarted = new Promise((resolve) => { notifyRunnerStarted = resolve; });
  const envState = {
    appHome: () => appHomeDir,
    home: () => base,
    spaces: () => activeSpaces,
    terminals: () => [],
    layout: () => ({ id: "root", children: [] }),
    machines: () => [{ name: null, layout: "ready" }],
    focused: () => null,
    shared: (k) => sharedMap.get(k),
    setShared: (k, v) => { sharedMap.set(k, v); return null; },
    readTextFile,
    writeTextFile,
    watchFolder: () => {
      const p = new Promise(() => {});
      p.cancel = () => {};
      return p;
    },
    hc: async (args) => {
      hcCalls.push(args);
      return { code: 0, stdout: "", stderr: "" };
    },
    exec: async (cmd, args = [], opts = {}) => {
      execCalls.push([cmd, args]);
      if (cmd === "herdr-role-set" || String(cmd).endsWith("/herdr-role-set")) {
        return { code: 0, stdout: modelsJson, stderr: "" };
      }
      if (cmd.endsWith("/editor-run")) {
        // Wait until test explicitly swaps the controller and releases completion!
        const runDir = args[args.indexOf("--run-dir") + 1];
        await new Promise((r) => {
          releaseRunner = r;
          notifyRunnerStarted();
        });
        return realExec(EDITOR_RUN, ["--run-dir", runDir, "--test-harness-bin", harness], opts);
      }
      return realExec(cmd, args, opts);
    },
    nextCommand: () => new Promise(() => {}),
  };
  const prevStorage = globalThis.localStorage;
  const memStorage = new Map();
  globalThis.localStorage = {
    getItem: (k) => (memStorage.has(k) ? memStorage.get(k) : null),
    setItem: (k, v) => { memStorage.set(k, String(v)); },
    removeItem: (k) => { memStorage.delete(k); },
    clear: () => { memStorage.clear(); },
  };
  globalThis.__enhanceSyncTest = envState;

  const stubs = {
    "gpui-kit": `export const div = () => ({});`,
    herdr: `
      const s = () => globalThis.__enhanceSyncTest;
      export const appHome = () => s().appHome();
      export const exec = (c, a, o) => s().exec(c, a, o);
      export const focused = () => s().focused();
      export const hc = (a) => s().hc(a);
      export const home = () => s().home();
      export const layout = () => s().layout();
      export const machines = () => s().machines();
      export const nextCommand = () => s().nextCommand();
      export const notify = () => null;
      export const panes = () => (typeof s().panes === "function" ? s().panes() : []);
      export const readTextFile = (p) => s().readTextFile(p);
      export const run = () => null;
      export const runResult = async () => ({ ok: true });
      export const setShared = (k, v) => s().setShared(k, v);
      export const settings = () => ({});
      export const shared = (k) => s().shared(k);
      export const spaces = () => s().spaces();
      export const terminals = () => s().terminals();
      export const watchFolder = (d) => s().watchFolder(d);
      export const writeTextFile = (p, t, e) => s().writeTextFile(p, t, e);
    `,
  };

  const tag = `enh-sync=${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (Object.hasOwn(stubs, specifier)) return { url: `stub-es:${specifier}?${tag}`, shortCircuit: true };
      const res = next(specifier, context);
      if (res?.url?.startsWith("file:") && res.url.includes("/mods-local/") && !res.url.includes(tag)) {
        const sep = res.url.includes("?") ? "&" : "?";
        return { ...res, url: `${res.url}${sep}${tag}` };
      }
      return res;
    },
    load(url, context, next) {
      if (url.startsWith("stub-es:")) {
        const key = url.slice("stub-es:".length).split("?")[0];
        return { format: "module", source: stubs[key], shortCircuit: true };
      }
      return next(url, context);
    },
  });

  const startSyncCopy = () => {
    const copy = { role: "sync", checking: false, own: {} };
    const timers = new Set();
    let disposed = false;
    let afterCalls = 0;
    let renderQueued = false;
    let notifyAfter = null;
    const firstTimerAfter = new Promise((resolve) => { notifyAfter = resolve; });
    const cx = {
      get afterCalls() { return afterCalls; },
      firstTimerAfter,
      notify() {
        if (disposed || renderQueued) return;
        renderQueued = true;
        queueMicrotask(() => {
          renderQueued = false;
          if (!disposed) sync.render(copy, cx);
        });
      },
      sleep: (ms) => sleep(ms),
      spawn(fn) { Promise.resolve().then(() => fn(cx)).catch(() => {}); },
      dispose() {
        disposed = true;
        for (const t of [...timers]) {
          clearTimeout(t);
          timers.delete(t);
        }
      },
      timer: {
        after(ms, fn) {
          if (disposed) throw new Error("timer context disposed");
          afterCalls += 1;
          notifyAfter?.();
          notifyAfter = null;
          const id = setTimeout(() => {
            timers.delete(id);
            if (!disposed) fn();
          }, Math.min(ms, 25));
          timers.add(id);
          return { cancel: () => { clearTimeout(id); timers.delete(id); } };
        },
        every() { return { cancel: () => {} }; },
      },
    };
    sync.init(copy, cx);
    sync.render(copy, cx);
    return { copy, cx };
  };

  const waitUntil = async (pred, label, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (!pred()) {
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for: ${label}`);
      await new Promise((r) => setImmediate(r));
    }
  };

  process.env.FAKE_ENHANCE_MODE = "small";
  t.after(() => {
    delete process.env.FAKE_ENHANCE_MODE;
    hooks.deregister();
    delete globalThis.__enhanceSyncTest;
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  });

  const sync = await import(`${new URL("../sync.js", import.meta.url).href}?${tag}`);
  const storeMod = await import(`${new URL("../store.js", import.meta.url).href}?${tag}`);

  const c1 = startSyncCopy();
  await waitUntil(() => Boolean(c1.copy.own.controller?.syncCx && c1.copy.own.controller?.roots), "c1 ready");

  // 1. Remote space refuses ALL 6 Enhance actions with 0 exec/hc calls!
  activeSpaces = [{ id: "vps/sp-remote", name: "remote", folder: "/srv", machine: "vps", active: true }];
  sync.render(c1.copy, c1.cx);
  const callsBeforeRemote = execCalls.length;
  const hcBeforeRemote = hcCalls.length;
  for (const type of ["start", "stop", "show", "toggleOriginal", "dismissStatus", "dismissError"]) {
    const res = await storeMod.controller().enhance({ type, snippetId: "s1", level: "small", spaceKey: localKey });
    assert.equal(res.ok, false);
    assert.match(res.error, /local spaces only/i);
  }
  assert.equal(execCalls.length, callsBeforeRemote);
  assert.equal(hcCalls.length, hcBeforeRemote);

  // 2. Local space rejects stale cross-space spaceKey on ALL 6 actions with 0 calls!
  activeSpaces = [{ id: localSpaceId, name: "local", folder: cwd, machine: null, active: true }];
  sync.render(c1.copy, c1.cx);
  const callsBeforeStale = execCalls.length;
  for (const type of ["start", "stop", "show", "toggleOriginal", "dismissStatus", "dismissError"]) {
    const res = await storeMod.controller().enhance({ type, snippetId: "s1", level: "small", spaceKey: "other-space-key" });
    assert.equal(res.ok, false);
    assert.match(res.error, /Space changed/i);
  }
  assert.equal(execCalls.length, callsBeforeStale);

  // 3. Start Enhance Small, swap controller & dispose cx1 while in-flight, release runner -> delivers cleanly!
  const startPromise = storeMod.controller().enhance({ type: "start", snippetId: "s1", level: "small", spaceKey: localKey });
  await runnerStarted;
  assert.ok(releaseRunner, "expected editor-run to start");

  // Mount replacement controller (layout switch), wait for its syncCx, then close + dispose the first controller!
  const c2 = startSyncCopy();
  await waitUntil(() => Boolean(c2.copy.own.controller?.syncCx), "c2 syncCx bound");
  await sync.close(c1.copy);
  c1.cx.dispose();
  await c2.cx.firstTimerAfter;
  assert.ok(c2.cx.afterCalls > 0, "expected shared Enhance poll timer to re-arm onto replacement controller c2");

  // Release completion after controller swap!
  releaseRunner();
  const doneRes = await startPromise;
  assert.equal(doneRes.ok, true);
  assert.equal(doneRes.state, "done");

  const reloaded = JSON.parse(readFileSync(storePathOf(scratchDir), "utf8"));
  assert.ok(reloaded.spaces[localKey].snippets[0].text.includes("src/main.js"));
  assert.equal(reloaded.spaces[localKey].snippets[0].original, "Swap test snippet");

  await sync.close(c2.copy);
  c2.cx.dispose();
});

// ---- 9. View tests: Enhance popup, warnings, running bar, Small tail, Original, remote, depth <= 16

test("views/snippets.js and enhance overlay render popup warnings, live status/tail, Original toggle, remote disabled, and depth <= 16 in hairline and pill", async (t) => {
  function makeElement(kind = "div", idArg = null) {
    const node = { kind, id: idArg, disabled: false, handlers: new Map(), kids: [] };
    const el = new Proxy(node, {
      get(target, prop) {
        if (prop === "__node") return target;
        if (typeof prop === "symbol" || prop === "then") return undefined;
        if (prop === "id") return (id) => { target.id = id; return el; };
        if (prop === "disabled") return (v) => { target.disabled = Boolean(v); return el; };
        if (prop === "on_click") return (fn) => { target.handlers.set("on_click", fn); return el; };
        if (prop === "on_key_down") return (fn) => { target.handlers.set("on_key_down", fn); return el; };
        if (prop === "child") return (kid) => { target.kids.push(kid); return el; };
        if (prop === "children") return (kids) => { target.kids.push(...kids); return el; };
        if (prop === "when") return (on, fn) => (on ? fn(el) : el);
        return () => el;
      },
    });
    return el;
  }

  function findById(el, id) {
    if (!el || typeof el !== "object") return null;
    const n = el.__node ?? el;
    if (n.id === id) return n;
    for (const kid of n.kids ?? []) {
      const found = findById(kid, id);
      if (found) return found;
    }
    return null;
  }

  function collectText(el, out = []) {
    if (typeof el === "string") { out.push(el); return out; }
    if (!el || typeof el !== "object") return out;
    const n = el.__node ?? el;
    for (const kid of n.kids ?? []) collectText(kid, out);
    return out;
  }

  function maxDepth(el, depth = 1) {
    if (!el || typeof el !== "object") return depth - 1;
    const n = el.__node ?? el;
    let best = depth;
    for (const kid of n.kids ?? []) {
      if (kid && typeof kid === "object") {
        best = Math.max(best, maxDepth(kid, depth + 1));
      }
    }
    return best;
  }

  const uiState = {
    themeName: "obsidian-hairline",
    props: {},
    openedOverlays: [],
    closedOverlays: [],
    makeElement,
    newTextareaState(opts) {
      let text = opts?.value ?? "";
      return {
        value: () => text,
        set_value: (v) => { text = v; },
        set_soft_wrap: () => {},
        on: () => true,
        release: () => true,
      };
    },
  };
  globalThis.__enhanceViewTest = uiState;

  const stubs = {
    "gpui-kit": `
      export const div = () => globalThis.__enhanceViewTest.makeElement("div");
      export const svg = () => globalThis.__enhanceViewTest.makeElement("svg");
    `,
    "gpui-base": `
      export const h_flex = () => globalThis.__enhanceViewTest.makeElement("h_flex");
      export const v_flex = () => globalThis.__enhanceViewTest.makeElement("v_flex");
      export const Checkbox = { new: (id) => globalThis.__enhanceViewTest.makeElement("Checkbox", id) };
      export const Textarea = { new: () => globalThis.__enhanceViewTest.makeElement("Textarea") };
      export const TextView = { markdown: (id, text) => { const e = globalThis.__enhanceViewTest.makeElement("TextView", id); e.child(text); return e; } };
      export const TextareaState = { new: (opts) => globalThis.__enhanceViewTest.newTextareaState(opts) };
    `,
    herdr: `
      const s = () => globalThis.__enhanceViewTest;
      export const closeOverlay = (id) => { s().closedOverlays.push(id); return null; };
      export const layout = () => ({});
      export const openOverlay = (spec) => { s().openedOverlays.push(spec); return "ov-enh-1"; };
      export const props = () => s().props;
      export const run = () => null;
      export const setShared = () => null;
      export const settings = () => ({ theme: s().themeName, font_family: "JetBrains Mono", zoom: 1 });
      export const shared = () => null;
      export const theme = () => new Proxy({}, { get: () => "#808080" });
    `,
  };

  const tag = `enh-view=${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (Object.hasOwn(stubs, specifier)) return { url: `stub-ev:${specifier}?${tag}`, shortCircuit: true };
      const res = next(specifier, context);
      if (res?.url?.startsWith("file:") && res.url.includes("/mods-local/") && !res.url.includes(tag)) {
        const sep = res.url.includes("?") ? "&" : "?";
        return { ...res, url: `${res.url}${sep}${tag}` };
      }
      return res;
    },
    load(url, context, next) {
      if (url.startsWith("stub-ev:")) {
        const key = url.slice("stub-ev:".length).split("?")[0];
        return { format: "module", source: stubs[key], shortCircuit: true };
      }
      return next(url, context);
    },
  });

  t.after(() => {
    hooks.deregister();
    delete globalThis.__enhanceViewTest;
  });

  const side = await import(`${new URL("../views/side.js", import.meta.url).href}?${tag}`);
  const snippetsView = await import(`${new URL("../views/snippets.js", import.meta.url).href}?${tag}`);

  const enhanceActions = [];
  const cx = {
    notify() {},
    stop_propagation() {},
    focus_handle() { return { focus() {} }; },
    write_to_clipboard() {},
    bind_keys() {},
  };

  const editorSnap = {
    features: { enabled: true, pickr: true, queue: true },
    space: "sp1",
    key: "sp1-key",
    scratchDir: "/tmp/scratch",
    status: "live",
    shell: { spaceName: "demo" },
    state: { cwd: "/repo", pickr: { on: true, marks: [] } },
    queue: { items: [], paused: false, reason: null },
    model: {
      choice: { harness: "agy", model: "neon", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 200000, chat: 75000 },
      machineModels: { ok: false, loading: false },
    },
    snippets: {
      loaded: true,
      error: null,
      items: [
        { id: "s1", text: "Idle snippet", checked: false, height: 80, original: "Before enhance", showingOriginal: false, run: null },
        { id: "s2", text: "Small running", checked: false, height: 80, original: null, run: { id: "r2", level: "small", status: "running" } },
        { id: "s3", text: "Medium capped", checked: false, height: 80, original: null, run: { id: "r3", level: "medium", status: "capped", paneId: "t7", reason: "Token cap reached" } },
      ],
    },
    enhance: {
      activeCount: 1,
      runs: {
        s2: {
          runId: "r2",
          snippetId: "s2",
          level: "small",
          role: null,
          applying: false,
          stopping: false,
          stopFailed: false,
          seconds: 5,
          tokens: 12000,
          tokenCap: 50000,
          tailOpen: true,
          tail: "Checking mods-local/_lib/fold.js\nFound helper",
        },
      },
      error: null,
    },
    chat: { messages: [], running: null, error: null, loaded: true, scratchFile: "scratch.md" },
    coordinator: null,
    notice: null,
  };

  const copy = {
    role: "side",
    checking: false,
    own: {},
    get editor() { return editorSnap; },
    call: async () => ({ ok: true }),
    command: () => {},
    queue: () => {},
    snippets: async () => ({ ok: true }),
    enhance: (a) => { enhanceActions.push(a); return Promise.resolve({ ok: true }); },
    chat: async () => ({ ok: true }),
  };

  side.init(copy, cx);

  for (const themeName of ["obsidian-hairline", "tokyo-pill"]) {
    uiState.themeName = themeName;
    const tree = side.render(copy);
    const depth = maxDepth(tree);
    assert.ok(depth <= 16, `side depth in ${themeName} was ${depth} (must be <= 16)`);

    // Running row shows compact bar + Show/Stop + bounded Small tail preview.
    const runBar = findById(tree, "editor-snippet-run-s2");
    assert.ok(runBar);
    assert.ok(collectText(runBar).join(" ").includes("Small · 5s · 12k/50k"));
    assert.ok(findById(tree, "editor-snippet-run-show-s2"));
    assert.ok(findById(tree, "editor-snippet-run-stop-s2"));
    const tailBox = findById(tree, "editor-snippet-run-tail-s2");
    assert.ok(tailBox);
    assert.ok(collectText(tailBox).join("\n").includes("Checking mods-local/_lib/fold.js"));

    // Terminal capped row shows reason banner + inspect Show + dismiss x.
    const capBanner = findById(tree, "editor-snippet-run-status-s3");
    assert.ok(capBanner);
    assert.ok(collectText(capBanner).join(" ").includes("Medium capped: Token cap reached"));
    assert.ok(findById(tree, "editor-snippet-run-inspect-s3"));
    assert.ok(findById(tree, "editor-snippet-run-dismiss-s3"));

    // Enhance popup renders options + agy note + startup-cost warning + enabled Large, depth <= 16.
    uiState.props = { overlay: "ov-enh-1", snippetId: "s1", spaceKey: "sp1-key" };
    const popCopy = { ...copy, role: "enhance", own: {} };
    snippetsView.initEnhancePopup(popCopy, cx);
    const popTree = snippetsView.renderEnhancePopup(popCopy);
    const popDepth = maxDepth(popTree);
    assert.ok(popDepth <= 16, `enhance popup depth in ${themeName} was ${popDepth} (must be <= 16)`);
    assert.ok(findById(popTree, "editor-enhance-agy-note"));
    assert.ok(findById(popTree, "editor-enhance-warn-small"));
    const largeOpt = findById(popTree, "editor-enhance-opt-large");
    assert.ok(largeOpt);
    assert.equal(largeOpt.handlers.has("on_click"), true);
    assert.ok(collectText(largeOpt).join(" ").includes("200k/pane"));
  }

  // Large live status bar (lead · planning, gatherers 1/3, lead · joining) + Retry Stop + terminal Large Show, depth <= 16.
  editorSnap.snippets.items.push(
    { id: "s-lg-run", text: "Large running", checked: false, height: 80, original: null, run: { id: "rl1", level: "large", status: "running", phase: "gather" } },
    { id: "s-lg-cap", text: "Large capped", checked: false, height: 80, original: null, run: { id: "rl2", level: "large", status: "capped", paneId: "t9", partPanes: { "lead-join": "t9" }, reason: "Lead reached cap" } },
  );
  editorSnap.enhance.activeCount = 2;
  editorSnap.enhance.runs["s-lg-run"] = {
    runId: "rl1",
    snippetId: "s-lg-run",
    level: "large",
    role: null,
    phase: "gather",
    stageLabel: "gatherers 1/3",
    applying: false,
    stopping: false,
    stopFailed: false,
    seconds: 14,
    tokens: 45000,
    tokenCap: 200000,
    lastTool: "Grep",
  };
  for (const themeName of ["obsidian-hairline", "tokyo-pill"]) {
    uiState.themeName = themeName;
    const lgTree = side.render(copy);
    assert.ok(maxDepth(lgTree) <= 16, `side depth with Large run in ${themeName} must be <= 16`);
    const lgBar = findById(lgTree, "editor-snippet-run-s-lg-run");
    assert.ok(lgBar);
    assert.ok(collectText(lgBar).join(" ").includes("Large · gatherers 1/3 · 14s · 45k/200k"));
    assert.ok(findById(lgTree, "editor-snippet-run-show-s-lg-run"));
    assert.ok(findById(lgTree, "editor-snippet-run-stop-s-lg-run"));

    const lgCap = findById(lgTree, "editor-snippet-run-status-s-lg-cap");
    assert.ok(lgCap);
    assert.ok(collectText(lgCap).join(" ").includes("Large capped: Lead reached cap"));
    assert.ok(findById(lgTree, "editor-snippet-run-inspect-s-lg-cap"));
  }
  editorSnap.enhance.runs["s-lg-run"].stageLabel = "lead · joining";
  assert.ok(collectText(findById(side.render(copy), "editor-snippet-run-s-lg-run")).join(" ").includes("Large · lead · joining · 14s · 45k/200k"));
  editorSnap.enhance.runs["s-lg-run"].stopFailed = true;
  editorSnap.enhance.runs["s-lg-run"].stopError = "disk error";
  assert.ok(collectText(findById(side.render(copy), "editor-snippet-run-stop-s-lg-run")).includes("Retry Stop"));
  delete editorSnap.enhance.runs["s-lg-run"];
  editorSnap.snippets.items = editorSnap.snippets.items.filter((s) => s.id !== "s-lg-run" && s.id !== "s-lg-cap");
  editorSnap.enhance.activeCount = 1;

  // Click interactions: Enhance opens overlay, popup Medium & Large close & start, Original toggles, Show & Stop dispatch.
  const tree = side.render(copy);
  findById(tree, "editor-snippet-enhance-s1").handlers.get("on_click")({ bounds: { x: 100, y: 100, height: 22 } }, cx);
  assert.equal(uiState.openedOverlays.at(-1).props.role, "enhance");
  assert.equal(uiState.openedOverlays.at(-1).props.snippetId, "s1");

  const popCopy = { ...copy, role: "enhance", own: {} };
  const popTree = snippetsView.renderEnhancePopup(popCopy);
  findById(popTree, "editor-enhance-opt-medium").handlers.get("on_click")({}, cx);
  assert.ok(uiState.closedOverlays.includes("ov-enh-1"));
  assert.deepEqual(enhanceActions.at(-1), { type: "start", snippetId: "s1", level: "medium", spaceKey: "sp1-key" });

  findById(popTree, "editor-enhance-opt-large").handlers.get("on_click")({}, cx);
  assert.deepEqual(enhanceActions.at(-1), { type: "start", snippetId: "s1", level: "large", spaceKey: "sp1-key" });

  findById(tree, "editor-snippet-original-s1").handlers.get("on_click")({}, cx);
  assert.deepEqual(enhanceActions.at(-1), { type: "toggleOriginal", snippetId: "s1", spaceKey: "sp1-key" });

  findById(tree, "editor-snippet-run-show-s2").handlers.get("on_click")({}, cx);
  assert.deepEqual(enhanceActions.at(-1), { type: "show", snippetId: "s2", spaceKey: "sp1-key" });

  findById(tree, "editor-snippet-run-stop-s2").handlers.get("on_click")({}, cx);
  assert.deepEqual(enhanceActions.at(-1), { type: "stop", snippetId: "s2", spaceKey: "sp1-key" });

  // Applying state disables Stop button and labels it "Applying".
  editorSnap.enhance.runs.s2.applying = true;
  const applyingTree = side.render(copy);
  const stopBtn = findById(applyingTree, "editor-snippet-run-stop-s2");
  assert.equal(stopBtn.handlers.has("on_click"), false);
  assert.ok(collectText(stopBtn).includes("Applying"));

  // Finding 6: stopFailed keeps Retry Stop & right-rail Retry clickable even if stopping was set.
  editorSnap.enhance.runs.s2.applying = false;
  editorSnap.enhance.runs.s2.stopping = false;
  editorSnap.enhance.runs.s2.stopFailed = true;
  editorSnap.enhance.runs.s2.stopError = "permission denied";
  const retryTree = side.render(copy);
  const retryStopBtn = findById(retryTree, "editor-snippet-run-stop-s2");
  const retryPillBtn = findById(retryTree, "editor-snippet-enhance-s2");
  assert.equal(retryStopBtn.handlers.has("on_click"), true);
  assert.ok(collectText(retryStopBtn).includes("Retry Stop"));
  assert.equal(retryPillBtn.handlers.has("on_click"), true);
  assert.ok(collectText(retryPillBtn).includes("Retry"));

  // Finding 8: dismissible space-scoped Enhance start error banner renders in hairline & pill (depth <= 16).
  editorSnap.enhance.error = "Runner executable path is unavailable.";
  for (const themeName of ["obsidian-hairline", "tokyo-pill"]) {
    uiState.themeName = themeName;
    const errTree = side.render(copy);
    assert.ok(maxDepth(errTree) <= 16, `side depth with enhance error in ${themeName} must be <= 16`);
    const errBanner = findById(errTree, "editor-enhance-error");
    assert.ok(errBanner, `expected #editor-enhance-error banner in ${themeName}`);
    assert.ok(collectText(errBanner).join(" ").includes("Runner executable path is unavailable."));
    const dismissBtn = findById(errTree, "editor-enhance-error-dismiss");
    assert.ok(dismissBtn);
    dismissBtn.handlers.get("on_click")({}, cx);
    assert.deepEqual(enhanceActions.at(-1), { type: "dismissError", spaceKey: "sp1-key" });
  }
  editorSnap.enhance.error = null;

  // Remote space disables Enhance and renders remote notice (and hides start error banner).
  editorSnap.key = null;
  editorSnap.space = "vps/sp2";
  editorSnap.enhance.error = "Should not show on remote";
  const remoteTree = side.render(copy);
  assert.ok(collectText(remoteTree).join(" ").includes("local spaces only"));
  assert.equal(findById(remoteTree, "editor-enhance-error"), null);

  await side.close(copy);
});

// ---- 10. Regression (Finding 2): strict tenant.editor.run + herdr.space verification & no-getPanes fallback

test("Finding 2: fallback without getPanes and mismatched tenant.editor.run / herdr.space labels never adopt, focus, close, or kill unrelated panes", async (t) => {
  const { scratchDir, runtimeDir } = makeTempEnv(t);
  const { readTextFile, writeTextFile } = makeFileHost();
  const exec = makeExec();
  const store = createSnippetStore({ readTextFile, writeTextFile, exec });
  const spaceKey = "sp1-key";

  const runsRoot = join(scratchDir, "packets", ".runs");
  const runDirRunMismatch = join(runsRoot, "enh-m-run-mismatch");
  const runDirSpaceMismatch = join(runsRoot, "enh-m-space-mismatch");
  const runDirMissing = join(runsRoot, "enh-m-missing-term");
  const runDirValid = join(runsRoot, "enh-m-valid-fallback");
  for (const d of [runDirRunMismatch, runDirSpaceMismatch, runDirMissing, runDirValid]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
  }

  const sBegin = "<<<ENHANCE_SNIPPET_BEGIN_f2a>>>";
  const sEnd = "<<<ENHANCE_SNIPPET_END_f2a>>>";
  const pBegin = "<<<ENHANCE_PACKET_BEGIN_f2b>>>";
  const pEnd = "<<<ENHANCE_PACKET_END_f2b>>>";

  const writeDone = (dir, name) => {
    const pktPath = join(scratchDir, "packets", name);
    writeFileSync(
      join(dir, "result.txt"),
      `ROLE: scout\n${sBegin}\nDone ${name}\nPacket: ${pktPath}\n${sEnd}\n${pBegin}\n# ${name}\n${pEnd}\n`,
      "utf8",
    );
    writeFileSync(
      join(dir, "state.json"),
      JSON.stringify({ state: "done", tokens: 1000, seconds: 2, result_path: join(dir, "result.txt") }),
      "utf8",
    );
    return pktPath;
  };

  const p1 = writeDone(runDirRunMismatch, "20261218-100001-run-mismatch.md");
  const p2 = writeDone(runDirSpaceMismatch, "20261218-100002-space-mismatch.md");
  const p3 = writeDone(runDirMissing, "20261218-100003-missing-term.md");
  const p4 = writeDone(runDirValid, "20261218-100004-valid-fallback.md");

  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s1", text: "Run label mismatch" }),
        createSnippet({ id: "s2", text: "Space label mismatch" }),
        createSnippet({ id: "s3", text: "Missing terminal" }),
        createSnippet({ id: "s4", text: "Valid fallback match" }),
      ],
    },
  });

  const seedRun = (id, runId, runDir, paneId, pktPath, pktName) => store.mutate({
    dir: scratchDir,
    spaceKey,
    op: {
      type: "enhance-start",
      id,
      run: {
        id: runId,
        level: "medium",
        spaceId: "sp1",
        startedAt: 100,
        runDir,
        paneId,
        packetPath: pktPath,
        packetFileName: pktName,
        snippetBeginTag: sBegin,
        snippetEndTag: sEnd,
        packetBeginTag: pBegin,
        packetEndTag: pEnd,
        baseText: store.stateFor(spaceKey, scratchDir).items.find((x) => x.id === id).text,
        cap: 150000,
      },
    },
  });

  await seedRun("s1", "enh-m-run-mismatch", runDirRunMismatch, "t10", p1, "20261218-100001-run-mismatch.md");
  await seedRun("s2", "enh-m-space-mismatch", runDirSpaceMismatch, "t20", p2, "20261218-100002-space-mismatch.md");
  await seedRun("s3", "enh-m-missing-term", runDirMissing, "t30", p3, "20261218-100003-missing-term.md");
  await seedRun("s4", "enh-m-valid-fallback", runDirValid, "t40", p4, "20261218-100004-valid-fallback.md");

  // t10 reused by a different run; t20 matches runId but belongs to sp-other; t30 absent; t40 matches BOTH labels!
  const terms = [
    { address: "t10", state: "live", labels: { [RUN_LABEL]: "other-run", "herdr.space": "sp1" } },
    { address: "t20", state: "live", labels: { [RUN_LABEL]: "enh-m-space-mismatch", "herdr.space": "sp-other" } },
    { address: "t40", state: "live", labels: { [RUN_LABEL]: "enh-m-valid-fallback", "herdr.space": "sp1" } },
  ];
  const hcMutations = [];
  const runCommands = [];

  // Intentionally omit `getPanes` to exercise the fallback without `getPanes` (`hc kill`/`hc rm`).
  const ctrl = createEnhanceController({
    exec,
    hc: async (args) => {
      if (args[0] === "ls") {
        const lbls = [];
        for (let i = 1; i < args.length; i += 1) {
          if (args[i] === "--label" && args[i + 1]) {
            const eq = args[i + 1].indexOf("=");
            lbls.push([args[i + 1].slice(0, eq), args[i + 1].slice(eq + 1)]);
          }
        }
        const matched = terms.filter((tm) => tm.state === "live" && lbls.every(([k, v]) => tm.labels[k] === v));
        return { code: 0, stdout: JSON.stringify(matched), stderr: "" };
      }
      if (args[0] === "get") {
        const rec = terms.find((tm) => tm.address === args[1]);
        return rec ? { code: 0, stdout: JSON.stringify(rec), stderr: "" } : { code: 1, stdout: "", stderr: "not_found" };
      }
      if (args[0] === "kill" || args[0] === "rm") {
        hcMutations.push(args);
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    readTextFile,
    writeTextFile,
    store: createSnippetStore({ readTextFile, writeTextFile, exec }),
    getContext: () => ({ enabled: true, isRemote: false, space: "sp1", spaceKey, scratchDir, runtimeDir }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: () => terms,
    runCommand: async (name, args) => {
      runCommands.push([name, args]);
      return { ok: true };
    },
    runnerPath: () => EDITOR_RUN,
    pollIntervalMs: 30,
  });

  const rec = await ctrl.recoverRuns({ scratchDir });
  assert.equal(rec.ok, true);
  await Promise.all(rec.resumed);

  // ONLY t40 (matching BOTH tenant.editor.run AND herdr.space) was killed! t10, t20, t30 were NEVER touched!
  assert.deepEqual(hcMutations, [["kill", "t40"]]);
  assert.equal(runCommands.some(([n]) => n === "pane.close"), false);

  // Also verify show() refuses to focus a mismatched terminal address (t10) and only focuses verified terminals.
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    op: {
      type: "enhance-status",
      id: "s1",
      runId: "enh-m-show-mismatch",
      level: "medium",
      spaceId: "sp1",
      status: "capped",
      paneId: "t10",
      reason: "capped",
    },
  });
  const freshStore = createSnippetStore({ readTextFile, writeTextFile, exec });
  await freshStore.load(scratchDir);
  const showCtrl = createEnhanceController({
    exec,
    hc: async (args) => {
      if (args[0] === "get") {
        const rec = terms.find((tm) => tm.address === args[1]);
        return rec ? { code: 0, stdout: JSON.stringify(rec), stderr: "" } : { code: 1, stdout: "", stderr: "not_found" };
      }
      return { code: 0, stdout: "[]", stderr: "" };
    },
    readTextFile,
    writeTextFile,
    store: freshStore,
    getContext: () => ({ enabled: true, isRemote: false, space: "sp1", spaceKey, scratchDir, runtimeDir }),
    getTerminals: () => terms,
    runCommand: async (name, args) => {
      runCommands.push([name, args]);
      return { ok: true };
    },
    runnerPath: () => EDITOR_RUN,
  });
  await showCtrl.show({ snippetId: "s1", spaceKey });
  assert.equal(runCommands.some(([n, a]) => n === "pane.focus" && a.terminal === "t10"), false);
});

// ---- 11. Regression (Finding 3): persisted cancellation + stop marker honored across restart ----

test("Finding 3: Stop persists cancellation before returning ok, and recovery/late done honors both persisted stopRequested and stop file", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const harness = makeFakeEnhanceHarness(base);
  const { readTextFile, writeTextFile } = makeFileHost();
  const exec = makeExec((cmd) => (cmd === "git" ? { code: 1, stdout: "", stderr: "" } : undefined));
  const fakeHc = makeFakeHcRunner();
  t.after(() => fakeHc.cleanup());

  const store = createSnippetStore({ readTextFile, writeTextFile, exec });
  const spaceKey = "sp1-key";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-live-stop", text: "Live stop persistence" }),
        createSnippet({ id: "s-persisted-only", text: "Persisted stopRequested only" }),
        createSnippet({ id: "s-marker-only", text: "Stop file marker only" }),
      ],
    },
  });

  // 1. Verify stop() persists stopRequested: true into snippets.json AND writes 0600 stop file BEFORE returning ok!
  const pidFile = join(base, "f3-pids.txt");
  process.env.FAKE_ENHANCE_MODE = "slow_hang";
  process.env.FAKE_ENHANCE_PID_FILE = pidFile;
  t.after(() => {
    delete process.env.FAKE_ENHANCE_MODE;
    delete process.env.FAKE_ENHANCE_PID_FILE;
  });

  const ctrl = createEnhanceController({
    exec,
    hc: fakeHc.hc,
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({
      enabled: true,
      isRemote: false,
      space: "sp1",
      spaceKey,
      spaceName: "demo",
      scratchDir,
      cwd,
      treeRoot: cwd,
      runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 200000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    getTerminals: fakeHc.getTerminals,
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: harness,
    pollIntervalMs: 30,
  });

  const runP = ctrl.start({ snippetId: "s-live-stop", level: "medium", spaceKey });
  const waitStart = Date.now() + 4000;
  while (!existsSync(pidFile) && Date.now() < waitStart) await sleep(20);
  assert.ok(existsSync(pidFile));

  const stopAck = await ctrl.stop({ snippetId: "s-live-stop", spaceKey });
  assert.equal(stopAck.ok, true);
  // Immediately upon stop() returning ok, snippets.json already holds stopRequested: true (or final stopped)!
  const diskDoc = JSON.parse(readFileSync(storePathOf(scratchDir), "utf8"));
  const stoppedRec = diskDoc.spaces[spaceKey].snippets.find((s) => s.id === "s-live-stop");
  assert.ok(stoppedRec.run.stopRequested === true || stoppedRec.run.status === "stopped");
  assert.ok(existsSync(join(stoppedRec.run.runDir || "", "stop")) || stoppedRec.run.status === "stopped");
  const finalStopRes = await runP;
  assert.equal(finalStopRes.state, "stopped");

  // 2. Restart recovery: BOTH persisted stopRequested (without stop file) AND stop file (without stopRequested)
  // prevent packet creation and prevent applying a late `done` state!
  const sBegin = "<<<ENHANCE_SNIPPET_BEGIN_f3s>>>";
  const sEnd = "<<<ENHANCE_SNIPPET_END_f3s>>>";
  const pBegin = "<<<ENHANCE_PACKET_BEGIN_f3p>>>";
  const pEnd = "<<<ENHANCE_PACKET_END_f3p>>>";

  const dirA = join(scratchDir, "packets", ".runs", "enh-m-f3-persisted");
  const dirB = join(scratchDir, "packets", ".runs", "enh-m-f3-marker");
  mkdirSync(dirA, { recursive: true, mode: 0o700 });
  mkdirSync(dirB, { recursive: true, mode: 0o700 });
  const pktA = join(scratchDir, "packets", "20261218-100101-persisted-stop.md");
  const pktB = join(scratchDir, "packets", "20261218-100102-marker-stop.md");

  for (const [dir, pkt] of [[dirA, pktA], [dirB, pktB]]) {
    writeFileSync(
      join(dir, "result.txt"),
      `ROLE: scout\n${sBegin}\nSHOULD NOT APPLY\nPacket: ${pkt}\n${sEnd}\n${pBegin}\n# Should not write\n${pEnd}\n`,
      "utf8",
    );
    writeFileSync(
      join(dir, "state.json"),
      JSON.stringify({ state: "done", tokens: 2000, seconds: 4, result_path: join(dir, "result.txt") }),
      "utf8",
    );
  }
  writeFileSync(join(dirB, "stop"), "stop\n", { mode: 0o600 });

  await store.mutate({
    dir: scratchDir,
    spaceKey,
    op: {
      type: "enhance-start",
      id: "s-persisted-only",
      run: {
        id: "enh-m-f3-persisted",
        level: "medium",
        spaceId: "sp1",
        startedAt: 100,
        runDir: dirA,
        paneId: "t91",
        packetPath: pktA,
        packetFileName: "20261218-100101-persisted-stop.md",
        snippetBeginTag: sBegin,
        snippetEndTag: sEnd,
        packetBeginTag: pBegin,
        packetEndTag: pEnd,
        baseText: "Persisted stopRequested only",
        stopRequested: true,
        cap: 150000,
      },
    },
  });
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    op: {
      type: "enhance-start",
      id: "s-marker-only",
      run: {
        id: "enh-m-f3-marker",
        level: "medium",
        spaceId: "sp1",
        startedAt: 100,
        runDir: dirB,
        paneId: "t92",
        packetPath: pktB,
        packetFileName: "20261218-100102-marker-stop.md",
        snippetBeginTag: sBegin,
        snippetEndTag: sEnd,
        packetBeginTag: pBegin,
        packetEndTag: pEnd,
        baseText: "Stop file marker only",
        cap: 150000,
      },
    },
  });

  const recCtrl = createEnhanceController({
    exec,
    hc: async () => ({ code: 0, stdout: "[]", stderr: "" }),
    readTextFile,
    writeTextFile,
    store: createSnippetStore({ readTextFile, writeTextFile, exec }),
    getContext: () => ({ enabled: true, isRemote: false, space: "sp1", spaceKey, scratchDir, runtimeDir }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: () => [],
    runnerPath: () => EDITOR_RUN,
  });
  const recRes = await recCtrl.recoverRuns({ scratchDir });
  assert.equal(recRes.ok, true);
  await Promise.all(recRes.resumed);

  assert.equal(existsSync(pktA), false, "persisted stopRequested must not write packet");
  assert.equal(existsSync(pktB), false, "stop file marker must not write packet");
  await store.load(scratchDir);
  const afterItems = store.stateFor(spaceKey, scratchDir).items;
  assert.equal(afterItems.find((s) => s.id === "s-persisted-only").text, "Persisted stopRequested only");
  assert.equal(afterItems.find((s) => s.id === "s-persisted-only").run.status, "stopped");
  assert.equal(afterItems.find((s) => s.id === "s-marker-only").text, "Stop file marker only");
  assert.equal(afterItems.find((s) => s.id === "s-marker-only").run.status, "stopped");
});

// ---- 12. Regression (Finding 4): atomic packet publish, strict 0600+content reuse, deterministic fallback

test("Finding 4: packet helper uses atomic temp+link publish, refuses unrelated 0644/partial reuse, falls back deterministically, and refuses leaf symlinks", async (t) => {
  const { base, scratchDir, runtimeDir } = makeTempEnv(t);
  const { writeTextFile } = makeFileHost();
  const exec = makeExec();
  const packetsDir = join(scratchDir, "packets");
  mkdirSync(packetsDir, { recursive: true, mode: 0o700 });

  const preferred = "20261218-100201-collision.md";
  const prefPath = join(packetsDir, preferred);
  const body = "# Verified packet content\nLine 2\n";

  // 1. Existing 0644 UNRELATED file is never overwritten or reused -> publishes deterministic -run1234.md (0600)!
  writeFileSync(prefPath, "UNRELATED", { mode: 0o644 });
  chmodSync(prefPath, 0o644);
  const res1 = await writePrivatePacketFile({
    exec,
    writeTextFile,
    scratchDir,
    runtimeDir,
    fileName: preferred,
    content: body,
    allowExisting: true,
    runSuffix: "run1234",
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.existed, false);
  assert.equal(res1.packetPath, join(packetsDir, "20261218-100201-collision-run1234.md"));
  const prefFile = readFileWithMode(prefPath);
  assert.equal(prefFile.content, "UNRELATED");
  assert.equal(prefFile.mode, 0o644);
  const firstPacket = readFileWithMode(res1.packetPath);
  assert.equal(firstPacket.content, body);
  assert.equal(firstPacket.mode, 0o600);

  // 2. Idempotent second recovery with same content reuses the deterministic 0600 fallback file!
  const res2 = await writePrivatePacketFile({
    exec,
    writeTextFile,
    scratchDir,
    runtimeDir,
    fileName: preferred,
    content: body,
    allowExisting: true,
    runSuffix: "run1234",
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.existed, true);
  assert.equal(res2.packetPath, res1.packetPath);

  // 3. Existing 0600 partial/different file is NOT reused -> falls back to -run1234-2.md!
  const res3 = await writePrivatePacketFile({
    exec,
    writeTextFile,
    scratchDir,
    runtimeDir,
    fileName: preferred,
    content: "# Different body for collision\n",
    allowExisting: true,
    runSuffix: "run1234",
  });
  assert.equal(res3.ok, true);
  assert.equal(res3.existed, false);
  assert.equal(res3.packetPath, join(packetsDir, "20261218-100201-collision-run1234-2.md"));
  assert.equal(readFileSync(res1.packetPath, "utf8"), body);
  assert.equal(statSync(res3.packetPath).mode & 0o777, 0o600);

  // 4. Symlink leaf is refused without touching target and leaves 0 .packet.tmp.* files behind!
  const victim = join(base, "leaf-victim.md");
  writeFileSync(victim, "KEEP", "utf8");
  symlinkSync(victim, join(packetsDir, "20261218-100202-link.md"));
  const symRes = await writePrivatePacketFile({
    exec,
    writeTextFile,
    scratchDir,
    runtimeDir,
    fileName: "20261218-100202-link.md",
    content: "OVERWRITE",
    allowExisting: true,
    runSuffix: "run9999",
  });
  assert.equal(symRes.ok, false);
  assert.match(symRes.error, /symlink/i);
  assert.equal(readFileSync(victim, "utf8"), "KEEP");
  assert.deepEqual(readdirSync(packetsDir).filter((f) => f.startsWith(".packet.tmp.")), []);
  assert.deepEqual(readdirSync(runtimeDir), []);
});

// ---- 13. Regression (Finding 5): reserve Medium before hc run & stop untrackable launches -------

test("Finding 5: Medium aborts before hc run when enhance-start fails and stops+cleans pane when post-launch paneId save fails", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const harness = makeFakeEnhanceHarness(base);
  const { readTextFile, writeTextFile } = makeFileHost();
  const exec = makeExec((cmd) => (cmd === "git" ? { code: 1, stdout: "", stderr: "" } : undefined));
  const store = createSnippetStore({ readTextFile, writeTextFile, exec });
  const spaceKey = "sp1-key";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: { type: "prepend", items: [createSnippet({ id: "s1", text: "Medium tracking test" })] },
  });

  // 1. Failing enhance-start aborts cleanly with ZERO hc run calls and sets enhanceState.error!
  let hcRunCount = 0;
  const failStartStore = {
    ...store,
    async mutate(params) {
      if (params?.op?.type === "enhance-start") {
        return { ok: false, code: "size", error: "snippets.json would exceed the 1 MiB file limit" };
      }
      return store.mutate(params);
    },
  };
  const ctrl1 = createEnhanceController({
    exec,
    hc: async (args) => {
      if (args[0] === "run") hcRunCount += 1;
      return { code: 0, stdout: JSON.stringify({ address: "t1" }), stderr: "" };
    },
    readTextFile,
    writeTextFile,
    store: failStartStore,
    getContext: () => ({
      enabled: true,
      isRemote: false,
      space: "sp1",
      spaceKey,
      spaceName: "demo",
      scratchDir,
      cwd,
      treeRoot: cwd,
      runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 200000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: harness,
  });
  const res1 = await ctrl1.start({ snippetId: "s1", level: "medium", spaceKey });
  assert.equal(res1.ok, false);
  assert.equal(hcRunCount, 0);
  assert.match(ctrl1.stateFor(spaceKey).error, /1 MiB/i);

  // 2. Post-launch paneId update failure writes <runDir>/stop, cleans verified pane, and reports error!
  process.env.FAKE_ENHANCE_MODE = "slow_hang";
  t.after(() => { delete process.env.FAKE_ENHANCE_MODE; });
  const fakeHc = makeFakeHcRunner();
  t.after(() => fakeHc.cleanup());
  const closedPanes = [];
  const panesList = [];
  let failPaneUpdate = true;
  const failPaneStore = {
    ...store,
    async mutate(params) {
      if (failPaneUpdate && params?.op?.type === "enhance-status" && params?.op?.status === "running" && params?.op?.paneId) {
        failPaneUpdate = false;
        return { ok: false, code: "size", error: "snippets.json exceeded 1 MiB during pane update" };
      }
      return store.mutate(params);
    },
  };
  const ctrl2 = createEnhanceController({
    exec,
    hc: async (args) => {
      const r = await fakeHc.hc(args);
      if (args[0] === "run" && r.code === 0) {
        const addr = JSON.parse(r.stdout).address;
        panesList.push({ pane: `p-${addr}`, terminal: addr });
      }
      return r;
    },
    readTextFile,
    writeTextFile,
    store: failPaneStore,
    getContext: () => ({
      enabled: true,
      isRemote: false,
      space: "sp1",
      spaceKey,
      spaceName: "demo",
      scratchDir,
      cwd,
      treeRoot: cwd,
      runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 200000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    getTerminals: fakeHc.getTerminals,
    getPanes: () => panesList,
    runCommand: async (name, args) => {
      if (name === "pane.close") closedPanes.push(args.pane);
      return { ok: true };
    },
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: harness,
  });
  const res2 = await ctrl2.start({ snippetId: "s1", level: "medium", spaceKey });
  assert.equal(res2.ok, false);
  assert.equal(res2.state, "failed");
  assert.match(ctrl2.stateFor(spaceKey).error, /1 MiB/i);
  assert.ok(closedPanes.includes("p-t1"), "untrackable pane must be cleaned up immediately");
  const runDir = join(scratchDir, "packets", ".runs", res2.runId);
  assert.ok(existsSync(join(runDir, "stop")), "untrackable launch must immediately write <runDir>/stop");
});

// ---- 14. Regression (Finding 6): deferred Stop while hc run is pending exposes Retry on failure -

test("Finding 6: Stop clicked while hc run is pending checks stop-file write, exposes Retry Stop on failure, and stops on retry", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const harness = makeFakeEnhanceHarness(base);
  const { readTextFile, writeTextFile } = makeFileHost();
  const fakeHc = makeFakeHcRunner();
  t.after(() => fakeHc.cleanup());

  let failStopOnce = true;
  const exec = makeExec((cmd, args) => {
    if (cmd === "git") return { code: 1, stdout: "", stderr: "" };
    if (cmd === "python3" && args[3] === CHAT_HELPER_ACTIONS.WRITE_STOP && failStopOnce) {
      failStopOnce = false;
      return { code: 1, stdout: "", stderr: "simulated pending-hc stop write failure\n" };
    }
    return undefined;
  });

  const store = createSnippetStore({ readTextFile, writeTextFile, exec });
  const spaceKey = "sp1-key";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: { type: "prepend", items: [createSnippet({ id: "s-defer", text: "Deferred stop test" })] },
  });

  process.env.FAKE_ENHANCE_MODE = "slow_hang";
  t.after(() => { delete process.env.FAKE_ENHANCE_MODE; });

  let notifyHcStarted = null;
  let releaseHcRun = null;
  const hcStarted = new Promise((r) => { notifyHcStarted = r; });

  const ctrl = createEnhanceController({
    exec,
    hc: async (args) => {
      if (args[0] === "run") {
        notifyHcStarted();
        await new Promise((r) => { releaseHcRun = r; });
      }
      return fakeHc.hc(args);
    },
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({
      enabled: true,
      isRemote: false,
      space: "sp1",
      spaceKey,
      spaceName: "demo",
      scratchDir,
      cwd,
      treeRoot: cwd,
      runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 200000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    getTerminals: fakeHc.getTerminals,
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: harness,
    pollIntervalMs: 30,
  });

  const startP = ctrl.start({ snippetId: "s-defer", level: "medium", spaceKey });
  await hcStarted;

  // Click Stop while hc run is STILL pending, with WRITE_STOP failing once!
  const stopFail = await ctrl.stop({ snippetId: "s-defer", spaceKey });
  assert.equal(stopFail.ok, false);
  assert.match(stopFail.error, /simulated pending-hc stop write failure/i);

  // Release hc run: stopFailed stays true, stopping stays false (Retry Stop remains clickable!).
  releaseHcRun();
  const waitLaunched = Date.now() + 3000;
  while (ctrl.stateFor(spaceKey).runs["s-defer"]?.paneId == null && Date.now() < waitLaunched) {
    await new Promise((r) => setImmediate(r));
  }
  const stAfterLaunch = ctrl.stateFor(spaceKey).runs["s-defer"];
  assert.equal(stAfterLaunch.stopFailed, true);
  assert.equal(stAfterLaunch.stopping, false);
  assert.match(stAfterLaunch.stopError, /simulated pending-hc stop write failure/i);

  // Retry Stop succeeds and cleanly stops the launched pane!
  const retryRes = await ctrl.stop({ snippetId: "s-defer", spaceKey });
  assert.equal(retryRes.ok, true);
  const doneRes = await startP;
  assert.equal(doneRes.state, "stopped");
});

// ---- 15. Regression (Finding 7): synchronous recovery reservation & gating new starts -----------

test("Finding 7: recoverRuns synchronously reserves pending slots before async lookups and gates new starts at the 3-per-space cap", async (t) => {
  const { scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const { readTextFile, writeTextFile } = makeFileHost();
  const exec = makeExec((cmd) => (cmd === "git" ? { code: 1, stdout: "", stderr: "" } : undefined));
  const store = createSnippetStore({ readTextFile, writeTextFile, exec });
  const spaceKey = "sp1-key";

  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s1", text: "Run 1" }),
        createSnippet({ id: "s2", text: "Run 2" }),
        createSnippet({ id: "s3", text: "Run 3" }),
        createSnippet({ id: "s4", text: "Fourth snippet blocked by cap" }),
      ],
    },
  });

  const liveTerms = [];
  for (const idx of [1, 2, 3]) {
    const rdir = join(scratchDir, "packets", ".runs", `enh-m-cap-${idx}`);
    mkdirSync(rdir, { recursive: true, mode: 0o700 });
    writeFileSync(join(rdir, "state.json"), JSON.stringify({ state: "running", tokens: 100, seconds: 1 }), "utf8");
    liveTerms.push({ address: `t${idx}`, state: "live", labels: { [RUN_LABEL]: `enh-m-cap-${idx}`, "herdr.space": "sp1" } });
    await store.mutate({
      dir: scratchDir,
      spaceKey,
      op: {
        type: "enhance-start",
        id: `s${idx}`,
        run: {
          id: `enh-m-cap-${idx}`,
          level: "medium",
          spaceId: "sp1",
          startedAt: 100,
          runDir: rdir,
          paneId: `t${idx}`,
          baseText: `Run ${idx}`,
          cap: 150000,
        },
      },
    });
  }

  // Delay the first hc ls lookup so s4 attempts to start right in the middle of recovery!
  let notifyFirstLookup = null;
  let releaseFirstLookup = null;
  const firstLookupReached = new Promise((r) => { notifyFirstLookup = r; });
  let heldOnce = false;

  const recStore = createSnippetStore({ readTextFile, writeTextFile, exec });
  const ctrl = createEnhanceController({
    exec,
    hc: async (args) => {
      if (args[0] === "ls") {
        if (!heldOnce) {
          heldOnce = true;
          notifyFirstLookup();
          await new Promise((r) => { releaseFirstLookup = r; });
        }
        const runArg = args.find((a) => a.startsWith(`${RUN_LABEL}=`))?.split("=")[1];
        return { code: 0, stdout: JSON.stringify(liveTerms.filter((tm) => tm.labels[RUN_LABEL] === runArg)), stderr: "" };
      }
      return { code: 0, stdout: "[]", stderr: "" };
    },
    readTextFile,
    writeTextFile,
    store: recStore,
    getContext: () => ({
      enabled: true,
      isRemote: false,
      space: "sp1",
      spaceKey,
      spaceName: "demo",
      scratchDir,
      cwd,
      treeRoot: cwd,
      runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 200000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    // Empty app terminals forces async hc ls query!
    getTerminals: () => [],
    runnerPath: () => EDITOR_RUN,
    pollIntervalMs: 40,
  });

  const recP = ctrl.recoverRuns({ scratchDir });
  await firstLookupReached;

  // All 3 pending runs were ALREADY reserved synchronously before the first async lookup!
  assert.equal(ctrl.stateFor(spaceKey).activeCount, 3);

  // Start s4 during the async recovery lookup -> must gate until initial inventory finishes, then fail at cap 3!
  const s4Promise = ctrl.start({ snippetId: "s4", level: "small", spaceKey });
  releaseFirstLookup();

  const [recRes, s4Res] = await Promise.all([recP, s4Promise]);
  assert.equal(recRes.ok, true);
  assert.equal(s4Res.ok, false);
  assert.match(s4Res.error, /At most 3 Enhance runs/i);
  assert.equal(ctrl.stateFor(spaceKey).activeCount, 3);
  assert.match(ctrl.stateFor(spaceKey).error, /At most 3 Enhance runs/i);

  // Clean up the 3 resumed poll loops cleanly by marking them stopped on disk.
  for (const idx of [1, 2, 3]) {
    writeFileSync(
      join(scratchDir, "packets", ".runs", `enh-m-cap-${idx}`, "state.json"),
      JSON.stringify({ state: "stopped", tokens: 100, seconds: 2, error: "Stopped in test" }),
      "utf8",
    );
  }
  await Promise.all(recRes.resumed);
  assert.equal(ctrl.stateFor(spaceKey).activeCount, 0);
});

// ---- 16. Regression (Findings 8, 10, & Item 11 mid-read draft recheck) --------------------------

test("Findings 8, 10 & Item 11: space-scoped start errors, final Packet line clamp after collision, and mid-read draft recheck triggers insert-below", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const harness = makeFakeEnhanceHarness(base);
  const { readTextFile, writeTextFile } = makeFileHost();
  const exec = makeExec((cmd) => (cmd === "git" ? { code: 1, stdout: "", stderr: "" } : undefined));
  const store = createSnippetStore({ readTextFile, writeTextFile, exec });
  const spaceKey = "sp1-key";
  const otherSpaceKey = "sp2-key";

  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-err", text: "Start error test" }),
        createSnippet({ id: "s-mid-small", text: "Mid-read draft Small" }),
        createSnippet({ id: "s-mid-med", text: "Mid-read draft Medium" }),
      ],
    },
  });

  // 1. Finding 8: start errors (unavailable runner, failed hc run, draft flush failure) set space-scoped error
  // only for originating space and dismissError clears it.
  let failFlush = true;
  let runnerBinValue = EDITOR_RUN;
  const errCtrl = createEnhanceController({
    exec,
    hc: async () => ({ code: 1, stdout: "", stderr: "hc daemon unavailable" }),
    readTextFile,
    writeTextFile,
    store,
    flushSnippetDrafts: async () => (failFlush ? { ok: false, error: "Draft flush failed" } : { ok: true }),
    getContext: () => ({
      enabled: true,
      isRemote: false,
      space: "sp1",
      spaceKey,
      spaceName: "demo",
      scratchDir,
      cwd,
      treeRoot: cwd,
      runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 200000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    runnerPath: () => runnerBinValue,
  });

  const flushFailRes = await errCtrl.start({ snippetId: "s-err", level: "small", spaceKey });
  assert.equal(flushFailRes.ok, false);
  assert.equal(errCtrl.stateFor(spaceKey).error, "Draft flush failed");
  assert.equal(errCtrl.stateFor(otherSpaceKey).error, null);

  failFlush = false;
  runnerBinValue = "";
  const noRunnerRes = await errCtrl.start({ snippetId: "s-err", level: "small", spaceKey });
  assert.equal(noRunnerRes.ok, false);
  assert.match(errCtrl.stateFor(spaceKey).error, /Runner executable path is unavailable/i);

  runnerBinValue = EDITOR_RUN;
  const hcFailRes = await errCtrl.start({ snippetId: "s-err", level: "medium", spaceKey });
  assert.equal(hcFailRes.ok, false);
  assert.match(errCtrl.stateFor(spaceKey).error, /hc daemon unavailable/i);
  assert.equal(errCtrl.stateFor(otherSpaceKey).error, null);

  const dismissRes = errCtrl.dismissError({ spaceKey });
  assert.equal(dismissRes.ok, true);
  assert.equal(errCtrl.stateFor(spaceKey).error, null);

  // 2. Item 11 (mid-read draft recheck): a live draft that appears DURING readTextFile of snippets.json
  // inside enhance-finish (after initial pre-mutate sampling saw false!) triggers insert-below instead of replacing!
  const drafts = createDraftRegistry();
  let armDraftOnNextStoreRead = null;
  const hookedReadTextFile = async (path) => {
    const out = await readTextFile(path);
    if (armDraftOnNextStoreRead && path === storePathOf(scratchDir)) {
      const targetId = armDraftOnNextStoreRead;
      armDraftOnNextStoreRead = null;
      drafts.recordChange({
        dir: scratchDir,
        spaceKey,
        id: targetId,
        baseText: "original",
        draftText: "Typed mid-read!",
      });
    }
    return out;
  };
  const hookedStore = createSnippetStore({ readTextFile: hookedReadTextFile, writeTextFile, exec });
  const wrappingStore = {
    ...hookedStore,
    mutate(params) {
      if (params?.op?.type === "enhance-finish" && (params.op.id === "s-mid-small" || params.op.id === "s-mid-med")) {
        armDraftOnNextStoreRead = params.op.id;
      }
      return hookedStore.mutate(params);
    },
  };

  const fakeHc = makeFakeHcRunner();
  t.after(() => fakeHc.cleanup());
  const midCtrl = createEnhanceController({
    exec,
    hc: fakeHc.hc,
    readTextFile,
    writeTextFile,
    store: wrappingStore,
    hasLiveDraft: ({ dir, spaceKey: sk, snippetId }) => drafts.has(dir, sk, snippetId),
    getContext: () => ({
      enabled: true,
      isRemote: false,
      space: "sp1",
      spaceKey,
      spaceName: "demo",
      scratchDir,
      cwd,
      treeRoot: cwd,
      runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 200000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    getTerminals: fakeHc.getTerminals,
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: harness,
    pollIntervalMs: 30,
  });

  process.env.FAKE_ENHANCE_MODE = "small";
  process.env.FAKE_ENHANCE_DELAY = "0";
  t.after(() => {
    delete process.env.FAKE_ENHANCE_MODE;
    delete process.env.FAKE_ENHANCE_DELAY;
  });

  const smallMidRes = await midCtrl.start({ snippetId: "s-mid-small", level: "small", spaceKey });
  assert.equal(smallMidRes.ok, true);
  assert.equal(smallMidRes.mode, "inserted", "Small mid-read draft must trigger insert-below instead of replace");

  process.env.FAKE_ENHANCE_MODE = "medium";
  const medMidRes = await midCtrl.start({ snippetId: "s-mid-med", level: "medium", spaceKey });
  assert.equal(medMidRes.ok, true);
  assert.equal(medMidRes.mode, "inserted", "Medium mid-read draft must trigger insert-below instead of replace");

  await store.load(scratchDir);
  const finalItems = store.stateFor(spaceKey, scratchDir).items;
  assert.equal(finalItems.find((x) => x.id === "s-mid-small").text, "Mid-read draft Small");
  assert.equal(finalItems.find((x) => x.id === "s-mid-med").text, "Mid-read draft Medium");

  // 3. Finding 10 end-to-end via Medium recovery: earlier bullet mentioning packet path + collision suffix
  // + near-20,000-char snippet body -> final line is `Packet: <actualAltPath>` and total code points <= 20,000!
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    op: { type: "prepend", items: [createSnippet({ id: "s-f10", text: "Finding 10 clamp test" })] },
  });
  const f10Dir = join(scratchDir, "packets", ".runs", "enh-m-f10clamp");
  mkdirSync(f10Dir, { recursive: true, mode: 0o700 });
  const f10PrefName = "20261218-100500-f10-clamp.md";
  const f10PrefPath = join(scratchDir, "packets", f10PrefName);
  mkdirSync(join(scratchDir, "packets"), { recursive: true, mode: 0o700 });
  writeFileSync(f10PrefPath, "OCCUPIED", { mode: 0o644 });
  chmodSync(f10PrefPath, 0o644);
  const f10SB = "<<<ENHANCE_SNIPPET_BEGIN_f10>>>";
  const f10SE = "<<<ENHANCE_SNIPPET_END_f10>>>";
  const f10PB = "<<<ENHANCE_PACKET_BEGIN_f10>>>";
  const f10PE = "<<<ENHANCE_PACKET_END_f10>>>";
  // Fill the limit regardless of the temp path. Only the final Packet line should force a clamp.
  const f10Prefix = `- Earlier bullet referencing ${f10PrefPath}\n`;
  const f10Body = f10Prefix + "b".repeat(20_000 - Array.from(f10Prefix).length);
  writeFileSync(
    join(f10Dir, "result.txt"),
    `ROLE: scout\n${f10SB}\n${f10Body}\n${f10SE}\n${f10PB}\n# F10 packet\n${f10PE}\n`,
    "utf8",
  );
  writeFileSync(
    join(f10Dir, "state.json"),
    JSON.stringify({ state: "done", tokens: 1200, seconds: 3, result_path: join(f10Dir, "result.txt") }),
    "utf8",
  );
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    op: {
      type: "enhance-start",
      id: "s-f10",
      run: {
        id: "enh-m-f10clamp",
        level: "medium",
        spaceId: "sp1",
        startedAt: 100,
        runDir: f10Dir,
        paneId: null,
        packetPath: f10PrefPath,
        packetFileName: f10PrefName,
        snippetBeginTag: f10SB,
        snippetEndTag: f10SE,
        packetBeginTag: f10PB,
        packetEndTag: f10PE,
        baseText: "Finding 10 clamp test",
        cap: 150000,
      },
    },
  });
  const f10Ctrl = createEnhanceController({
    exec,
    hc: async () => ({ code: 0, stdout: "[]", stderr: "" }),
    readTextFile,
    writeTextFile,
    store: createSnippetStore({ readTextFile, writeTextFile, exec }),
    getContext: () => ({ enabled: true, isRemote: false, space: "sp1", spaceKey, scratchDir, runtimeDir }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: () => [],
    runnerPath: () => EDITOR_RUN,
  });
  const f10Rec = await f10Ctrl.recoverRuns({ scratchDir });
  assert.equal(f10Rec.ok, true);
  await Promise.all(f10Rec.resumed);
  await store.load(scratchDir);
  const f10Item = store.stateFor(spaceKey, scratchDir).items.find((x) => x.id === "s-f10");
  assert.equal(f10Item.run.status, "done");
  const expectedAltPath = join(scratchDir, "packets", "20261218-100500-f10-clamp-f10clamp.md");
  assert.equal(f10Item.run.packetPath, expectedAltPath);
  assert.ok(Array.from(f10Item.text).length <= 20_000, "clamped snippet must stay <= 20,000 code points");
  assert.equal(f10Item.text.split("\n").at(-1), `Packet: ${expectedAltPath}`);
  assert.equal(readFileSync(f10PrefPath, "utf8"), "OCCUPIED");
});

// ---- 17. Regression (Review 2 Finding 1): stale cached recovery reconciliation & pre-publish check

test("Review 2 Finding 1: recovery reconciles stale cached running metadata against fresh stopRequested/stopped/superseded disk state with 0 packets written", async (t) => {
  const { scratchDir, runtimeDir } = makeTempEnv(t);
  const { readTextFile, writeTextFile } = makeFileHost();
  const exec = makeExec();
  const spaceKey = "sp1-key";

  const writerStore = createSnippetStore({ readTextFile, writeTextFile, exec });
  const recStore = createSnippetStore({ readTextFile, writeTextFile, exec });

  const sBegin = "<<<ENHANCE_SNIPPET_BEGIN_r2f1s>>>";
  const sEnd = "<<<ENHANCE_SNIPPET_END_r2f1s>>>";
  const pBegin = "<<<ENHANCE_PACKET_BEGIN_r2f1p>>>";
  const pEnd = "<<<ENHANCE_PACKET_END_r2f1p>>>";

  const runsRoot = join(scratchDir, "packets", ".runs");
  const makeDoneRun = (runId, pktName, body) => {
    const dir = join(runsRoot, runId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const pktPath = join(scratchDir, "packets", pktName);
    writeFileSync(
      join(dir, "result.txt"),
      `ROLE: scout\n${sBegin}\n${body}\nPacket: ${pktPath}\n${sEnd}\n${pBegin}\n# ${runId}\n${pEnd}\n`,
      "utf8",
    );
    writeFileSync(
      join(dir, "state.json"),
      JSON.stringify({ state: "done", tokens: 1200, seconds: 3, result_path: join(dir, "result.txt") }),
      "utf8",
    );
    return { dir, pktPath, pktName };
  };

  const rFlag = makeDoneRun("enh-m-r2-flag", "20261218-110001-stale-flag.md", "SHOULD NOT APPLY FLAG");
  const rStopped = makeDoneRun("enh-m-r2-stopped", "20261218-110002-stale-stopped.md", "SHOULD NOT APPLY STOPPED");
  const rOld = makeDoneRun("enh-m-r2-old", "20261218-110003-stale-old.md", "SHOULD NOT APPLY OLD");
  const rNew = makeDoneRun("enh-m-r2-new", "20261218-110004-fresh-new.md", "FRESH NEW RESULT");
  const rRace = makeDoneRun("enh-m-r2-race", "20261218-110005-prepub-race.md", "SHOULD NOT APPLY RACE");

  await writerStore.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-flag", text: "Keep flag original" }),
        createSnippet({ id: "s-stopped", text: "Keep stopped original" }),
        createSnippet({ id: "s-superseded", text: "Keep superseded original" }),
        createSnippet({ id: "s-race", text: "Keep race original" }),
      ],
    },
  });

  const seedRunning = (id, runId, r, baseText) => writerStore.mutate({
    dir: scratchDir,
    spaceKey,
    op: {
      type: "enhance-start",
      id,
      run: {
        id: runId,
        level: "medium",
        spaceId: "sp1",
        startedAt: 100,
        runDir: r.dir,
        paneId: null,
        packetPath: r.pktPath,
        packetFileName: r.pktName,
        snippetBeginTag: sBegin,
        snippetEndTag: sEnd,
        packetBeginTag: pBegin,
        packetEndTag: pEnd,
        baseText,
        cap: 150000,
      },
    },
  });

  await seedRunning("s-flag", "enh-m-r2-flag", rFlag, "Keep flag original");
  await seedRunning("s-stopped", "enh-m-r2-stopped", rStopped, "Keep stopped original");
  await seedRunning("s-superseded", "enh-m-r2-old", rOld, "Keep superseded original");
  await seedRunning("s-race", "enh-m-r2-race", rRace, "Keep race original");

  // Prime recStore cache with all 4 stale "running" records BEFORE disk changes!
  await recStore.load(scratchDir);
  assert.equal(recStore.runningSnippets(scratchDir).length, 4);

  // Now update disk via writerStore (no stop marker files written anywhere!):
  // 1) s-flag -> stopRequested: true (still status: "running")
  await writerStore.mutate({
    dir: scratchDir,
    spaceKey,
    op: { type: "enhance-status", id: "s-flag", runId: "enh-m-r2-flag", status: "running", stopRequested: true },
  });
  // 2) s-stopped -> finalized status: "stopped" (drops stopRequested)
  await writerStore.mutate({
    dir: scratchDir,
    spaceKey,
    op: { type: "enhance-status", id: "s-stopped", runId: "enh-m-r2-stopped", status: "stopped", reason: "Stopped externally" },
  });
  // 3) s-superseded -> old run stopped, superseded by enh-m-r2-new!
  await writerStore.mutate({
    dir: scratchDir,
    spaceKey,
    op: { type: "enhance-status", id: "s-superseded", runId: "enh-m-r2-old", status: "stopped", reason: "Old run stopped" },
  });
  await seedRunning("s-superseded", "enh-m-r2-new", rNew, "Keep superseded original");

  // 4) s-race stays running during recoverRuns' load(), then flips to status: "stopped" on disk
  //    right as verifyTerminalForRun queries hc ls, BEFORE finalizeMediumRun publishes any packet!
  let flippedRace = false;
  const ctrl = createEnhanceController({
    exec,
    hc: async (args) => {
      if (!flippedRace && args[0] === "ls" && args.includes(`${RUN_LABEL}=enh-m-r2-race`)) {
        flippedRace = true;
        await writerStore.mutate({
          dir: scratchDir,
          spaceKey,
          op: { type: "enhance-status", id: "s-race", runId: "enh-m-r2-race", status: "stopped", reason: "Stopped before publish" },
        });
      }
      return { code: 0, stdout: "[]", stderr: "" };
    },
    readTextFile,
    writeTextFile,
    store: recStore,
    getContext: () => ({ enabled: true, isRemote: false, space: "sp1", spaceKey, scratchDir, runtimeDir }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: () => [],
    runnerPath: () => EDITOR_RUN,
  });

  const rec = await ctrl.recoverRuns({ scratchDir });
  assert.equal(rec.ok, true);
  await Promise.all(rec.resumed);

  // Zero packets written for stopped / superseded / pre-publish-stopped runs; ONLY fresh superseding run published!
  assert.equal(existsSync(rFlag.pktPath), false, "stale cached stopRequested must not write packet");
  assert.equal(existsSync(rStopped.pktPath), false, "stale cached status:stopped must not write packet");
  assert.equal(existsSync(rOld.pktPath), false, "stale cached superseded run must not write packet");
  assert.equal(existsSync(rRace.pktPath), false, "pre-publish disk stop must not write packet");
  assert.equal(existsSync(rNew.pktPath), true, "fresh superseding run must write its packet");

  await writerStore.load(scratchDir);
  const items = writerStore.stateFor(spaceKey, scratchDir).items;
  assert.equal(items.find((s) => s.id === "s-flag").text, "Keep flag original");
  assert.equal(items.find((s) => s.id === "s-flag").run.status, "stopped");
  assert.equal(items.find((s) => s.id === "s-stopped").text, "Keep stopped original");
  assert.equal(items.find((s) => s.id === "s-stopped").run.status, "stopped");
  assert.equal(items.find((s) => s.id === "s-stopped").run.reason, "Stopped externally");
  assert.equal(items.find((s) => s.id === "s-race").text, "Keep race original");
  assert.equal(items.find((s) => s.id === "s-race").run.status, "stopped");
  assert.equal(items.find((s) => s.id === "s-race").run.reason, "Stopped before publish");
  assert.equal(items.find((s) => s.id === "s-superseded").text, `FRESH NEW RESULT\nPacket: ${rNew.pktPath}`);
  assert.equal(items.find((s) => s.id === "s-superseded").run.id, "enh-m-r2-new");
  assert.equal(ctrl.stateFor(spaceKey).activeCount, 0);
});

// ---- 18. Regression (Review 2 Item 6): post-launch paneId save rejects stopped/superseded run ---

test("Review 2 Item 6: post-launch paneId save rejects stopped or superseded run via requireRunningMatch and cleans up pane", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const harness = makeFakeEnhanceHarness(base);
  const { readTextFile, writeTextFile } = makeFileHost();
  const exec = makeExec((cmd) => (cmd === "git" ? { code: 1, stdout: "", stderr: "" } : undefined));
  const fakeHc = makeFakeHcRunner();
  t.after(() => fakeHc.cleanup());

  const store = createSnippetStore({ readTextFile, writeTextFile, exec });
  const extStore = createSnippetStore({ readTextFile, writeTextFile, exec });
  const spaceKey = "sp1-key";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-stop-hc", text: "Stopped while hc run pending" }),
        createSnippet({ id: "s-sup-hc", text: "Superseded while hc run pending" }),
      ],
    },
  });

  process.env.FAKE_ENHANCE_MODE = "slow_hang";
  t.after(() => { delete process.env.FAKE_ENHANCE_MODE; });

  const closedPanes = [];
  const panesList = [];
  let onHcRun = null;

  const ctrl = createEnhanceController({
    exec,
    hc: async (args) => {
      if (args[0] === "run" && typeof onHcRun === "function") {
        const hook = onHcRun;
        onHcRun = null;
        const runLbl = args.find((a) => a.startsWith(`${RUN_LABEL}=`))?.split("=")[1];
        await hook(runLbl);
      }
      const r = await fakeHc.hc(args);
      if (args[0] === "run" && r.code === 0) {
        const addr = JSON.parse(r.stdout).address;
        panesList.push({ pane: `p-${addr}`, terminal: addr });
      }
      return r;
    },
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({
      enabled: true,
      isRemote: false,
      space: "sp1",
      spaceKey,
      spaceName: "demo",
      scratchDir,
      cwd,
      treeRoot: cwd,
      runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 200000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    getTerminals: fakeHc.getTerminals,
    getPanes: () => panesList,
    runCommand: async (name, args) => {
      if (name === "pane.close") closedPanes.push(args.pane);
      return { ok: true };
    },
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: harness,
    pollIntervalMs: 30,
  });

  // Case 1: externally stopped while hc run is pending.
  onHcRun = async (runId) => {
    await extStore.mutate({
      dir: scratchDir,
      spaceKey,
      op: { type: "enhance-status", id: "s-stop-hc", runId, status: "stopped", reason: "Stopped mid-launch" },
    });
  };
  const stopRes = await ctrl.start({ snippetId: "s-stop-hc", level: "medium", spaceKey });
  assert.equal(stopRes.state, "stopped");
  assert.ok(closedPanes.includes(`p-${stopRes.paneId}`));
  assert.ok(existsSync(join(scratchDir, "packets", ".runs", stopRes.runId, "stop")));
  await extStore.load(scratchDir);
  const stopItem = extStore.stateFor(spaceKey, scratchDir).items.find((s) => s.id === "s-stop-hc");
  assert.equal(stopItem.run.status, "stopped");
  assert.equal(stopItem.run.reason, "Stopped mid-launch");
  assert.equal(stopItem.run.paneId ?? null, null);

  // Case 2: externally superseded by another run while hc run is pending.
  onHcRun = async (runId) => {
    await extStore.mutate({
      dir: scratchDir,
      spaceKey,
      op: { type: "enhance-status", id: "s-sup-hc", runId, status: "stopped", reason: "Replaced" },
    });
    await extStore.mutate({
      dir: scratchDir,
      spaceKey,
      op: {
        type: "enhance-start",
        id: "s-sup-hc",
        run: { id: "enh-m-winner", level: "medium", spaceId: "sp1", startedAt: 999, baseText: "Superseded while hc run pending", cap: 150000 },
      },
    });
  };
  const supRes = await ctrl.start({ snippetId: "s-sup-hc", level: "medium", spaceKey });
  assert.equal(supRes.ok, false);
  assert.equal(supRes.state, "failed");
  assert.match(supRes.error, /superseded/i);
  assert.ok(closedPanes.includes(`p-${supRes.paneId}`));
  assert.ok(existsSync(join(scratchDir, "packets", ".runs", supRes.runId, "stop")));
  await extStore.load(scratchDir);
  const supItem = extStore.stateFor(spaceKey, scratchDir).items.find((s) => s.id === "s-sup-hc");
  assert.equal(supItem.run.id, "enh-m-winner");
  assert.equal(supItem.run.status, "running");
});

// ---- 19. Regression (Review 2 Finding 2): re-verify labels after async hc kill failure ---------

test("Review 2 Finding 2: closeMediumPane re-verifies labels after hc kill failure and never calls hc rm if labels were lost", async (t) => {
  const { scratchDir, runtimeDir } = makeTempEnv(t);
  const { readTextFile, writeTextFile } = makeFileHost();
  const exec = makeExec();
  const store = createSnippetStore({ readTextFile, writeTextFile, exec });
  const spaceKey = "sp1-key";

  const sBegin = "<<<ENHANCE_SNIPPET_BEGIN_r2f2s>>>";
  const sEnd = "<<<ENHANCE_SNIPPET_END_r2f2s>>>";
  const pBegin = "<<<ENHANCE_PACKET_BEGIN_r2f2p>>>";
  const pEnd = "<<<ENHANCE_PACKET_END_r2f2p>>>";

  const makeDoneRun = (runId, pktName) => {
    const dir = join(scratchDir, "packets", ".runs", runId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const pktPath = join(scratchDir, "packets", pktName);
    writeFileSync(
      join(dir, "result.txt"),
      `ROLE: scout\n${sBegin}\nDone ${runId}\nPacket: ${pktPath}\n${sEnd}\n${pBegin}\n# ${runId}\n${pEnd}\n`,
      "utf8",
    );
    writeFileSync(
      join(dir, "state.json"),
      JSON.stringify({ state: "done", tokens: 500, seconds: 1, result_path: join(dir, "result.txt") }),
      "utf8",
    );
    return { dir, pktPath, pktName };
  };

  const rLost = makeDoneRun("enh-m-kill-lost", "20261218-111001-kill-lost.md");
  const rSame = makeDoneRun("enh-m-kill-same", "20261218-111002-kill-same.md");

  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-lost", text: "Kill failure lost labels" }),
        createSnippet({ id: "s-same", text: "Kill failure kept labels" }),
      ],
    },
  });
  for (const [id, runId, r, paneId, baseText] of [
    ["s-lost", "enh-m-kill-lost", rLost, "t40", "Kill failure lost labels"],
    ["s-same", "enh-m-kill-same", rSame, "t41", "Kill failure kept labels"],
  ]) {
    await store.mutate({
      dir: scratchDir,
      spaceKey,
      op: {
        type: "enhance-start",
        id,
        run: {
          id: runId,
          level: "medium",
          spaceId: "sp1",
          startedAt: 100,
          runDir: r.dir,
          paneId,
          packetPath: r.pktPath,
          packetFileName: r.pktName,
          snippetBeginTag: sBegin,
          snippetEndTag: sEnd,
          packetBeginTag: pBegin,
          packetEndTag: pEnd,
          baseText,
          cap: 150000,
        },
      },
    });
  }

  // Keep a stale app terminal snapshot so we also prove core re-verification ignores stale getTerminals!
  const staleAppTerms = [
    { address: "t40", state: "live", labels: { [RUN_LABEL]: "enh-m-kill-lost", "herdr.space": "sp1" } },
    { address: "t41", state: "live", labels: { [RUN_LABEL]: "enh-m-kill-same", "herdr.space": "sp1" } },
  ];
  const coreTerms = [
    { address: "t40", state: "live", labels: { [RUN_LABEL]: "enh-m-kill-lost", "herdr.space": "sp1" } },
    { address: "t41", state: "live", labels: { [RUN_LABEL]: "enh-m-kill-same", "herdr.space": "sp1" } },
  ];
  const hcMutations = [];

  const ctrl = createEnhanceController({
    exec,
    hc: async (args) => {
      if (args[0] === "ls") {
        const lbls = [];
        for (let i = 1; i < args.length; i += 1) {
          if (args[i] === "--label" && args[i + 1]) {
            const eq = args[i + 1].indexOf("=");
            lbls.push([args[i + 1].slice(0, eq), args[i + 1].slice(eq + 1)]);
          }
        }
        const matched = coreTerms.filter((tm) => tm.state === "live" && lbls.every(([k, v]) => tm.labels[k] === v));
        return { code: 0, stdout: JSON.stringify(matched), stderr: "" };
      }
      if (args[0] === "get") {
        const rec = coreTerms.find((tm) => tm.address === args[1]);
        return rec ? { code: 0, stdout: JSON.stringify(rec), stderr: "" } : { code: 1, stdout: "", stderr: "not_found" };
      }
      if (args[0] === "kill") {
        hcMutations.push([...args]);
        if (args[1] === "t40") {
          // Simulate t40 losing both labels while hc kill was in flight!
          coreTerms[0].labels = {};
          return { code: 1, stdout: "", stderr: "already_exited" };
        }
        if (args[1] === "t41") {
          // Simulate t41 finishing while retaining exact matching labels!
          coreTerms[1].state = "finished";
          return { code: 1, stdout: "", stderr: "not_live" };
        }
      }
      if (args[0] === "rm") {
        hcMutations.push([...args]);
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    readTextFile,
    writeTextFile,
    store: createSnippetStore({ readTextFile, writeTextFile, exec }),
    getContext: () => ({ enabled: true, isRemote: false, space: "sp1", spaceKey, scratchDir, runtimeDir }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: () => staleAppTerms,
    runnerPath: () => EDITOR_RUN,
  });

  const rec = await ctrl.recoverRuns({ scratchDir });
  assert.equal(rec.ok, true);
  await Promise.all(rec.resumed);

  assert.deepEqual(hcMutations, [
    ["kill", "t40"],
    ["kill", "t41"],
    ["rm", "t41"],
  ]);
});

// ---- 20. Regression (Review 2 Findings 3 & 4): special permission bits & world-writable packets -

test("Review 2 Findings 3 & 4: packet helper rejects 04600 reuse and world-writable packets dir (while allowing 0775) and stop check rejects 04600", async (t) => {
  const { scratchDir, runtimeDir } = makeTempEnv(t);
  const { writeTextFile } = makeFileHost();
  const exec = makeExec();
  const packetsDir = join(scratchDir, "packets");
  mkdirSync(packetsDir, { recursive: true, mode: 0o700 });

  const preferred = "20261218-112001-special-bits.md";
  const prefPath = join(packetsDir, preferred);
  const body = "# Special bits check\n";
  writeFileSync(prefPath, body, { mode: 0o600 });
  chmodSync(prefPath, 0o4600);
  const specialMode = statSync(prefPath).mode & 0o7777;
  assert.equal(specialMode, 0o4600, "test filesystem should preserve 04600 mode on user file");

  // 1. Existing single-link 04600 packet with identical bytes must NOT be reused -> falls back to -r2bit.md (exact 0600)!
  const bitRes = await writePrivatePacketFile({
    exec,
    writeTextFile,
    scratchDir,
    runtimeDir,
    fileName: preferred,
    content: body,
    allowExisting: true,
    runSuffix: "r2bit",
  });
  assert.equal(bitRes.ok, true);
  assert.equal(bitRes.existed, false);
  assert.equal(bitRes.packetPath, join(packetsDir, "20261218-112001-special-bits-r2bit.md"));
  assert.equal(statSync(bitRes.packetPath).mode & 0o7777, 0o600);
  assert.equal(statSync(prefPath).mode & 0o7777, 0o4600);

  // 2. CHECK_STOP_FILE_PY rejects a 04600 stop marker file!
  const runDir = join(packetsDir, ".runs", "enh-m-special-stop");
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  chmodSync(runDir, 0o700);
  const stopPath = join(runDir, "stop");
  writeFileSync(stopPath, "stop\n", { mode: 0o600 });
  chmodSync(stopPath, 0o4600);
  const stopCheck = await hasPrivateStopFile({ exec, runDir });
  assert.equal(stopCheck.ok, false);
  assert.match(stopCheck.error, /not private/i);

  // 3. World-writable packets dir (0777) is refused cleanly without publishing any file!
  chmodSync(packetsDir, 0o777);
  const wwRes = await writePrivatePacketFile({
    exec,
    writeTextFile,
    scratchDir,
    runtimeDir,
    fileName: "20261218-112002-world-writable.md",
    content: "# Refused\n",
    allowExisting: false,
    runSuffix: "r2ww",
  });
  assert.equal(wwRes.ok, false);
  assert.match(wwRes.error, /world-writable/i);
  assert.equal(existsSync(join(packetsDir, "20261218-112002-world-writable.md")), false);
  assert.deepEqual(readdirSync(packetsDir).filter((f) => f.startsWith(".packet.tmp.")), []);

  // 4. Linux UPG group-writable packets dir (0775) continues working!
  chmodSync(packetsDir, 0o775);
  const upgRes = await writePrivatePacketFile({
    exec,
    writeTextFile,
    scratchDir,
    runtimeDir,
    fileName: "20261218-112003-upg-group.md",
    content: "# UPG allowed\n",
    allowExisting: false,
    runSuffix: "r2upg",
  });
  assert.equal(upgRes.ok, true);
  assert.equal(existsSync(upgRes.packetPath), true);
  assert.equal(statSync(upgRes.packetPath).mode & 0o7777, 0o600);
});

// ---- 21. Regression (Review 3 Finding 1): reject stale:true loads after bounded retries --------

test("Review 3 Finding 1: competing loads on every attempt reject stale cache in recoverRuns and inspectFreshRunState without deadlock or packet publish", async (t) => {
  const { scratchDir, runtimeDir } = makeTempEnv(t);
  const { readTextFile: baseReadTextFile, writeTextFile } = makeFileHost();
  const exec = makeExec();
  const spaceKey = "sp1-key";
  const storePath = storePathOf(scratchDir);

  const writerStore = createSnippetStore({ readTextFile: baseReadTextFile, writeTextFile, exec });

  let trapArmed = false;
  let trapRemaining = 0;
  let inCompeteRead = false;
  const heldCompetingReleases = [];
  const competingLoadPromises = [];
  let recStoreRef = null;

  const interceptedReadTextFile = async (path) => {
    if (trapArmed && path === storePath) {
      if (inCompeteRead) {
        inCompeteRead = false;
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        heldCompetingReleases.push(release);
        await gate;
        return baseReadTextFile(path);
      }
      if (trapRemaining > 0) {
        trapRemaining -= 1;
        const raw = await baseReadTextFile(path);
        inCompeteRead = true;
        competingLoadPromises.push(recStoreRef.load(scratchDir));
        return raw;
      }
    }
    return baseReadTextFile(path);
  };

  const recStore = createSnippetStore({ readTextFile: interceptedReadTextFile, writeTextFile, exec });
  recStoreRef = recStore;

  const sBegin = "<<<ENHANCE_SNIPPET_BEGIN_r3f1s>>>";
  const sEnd = "<<<ENHANCE_SNIPPET_END_r3f1s>>>";
  const pBegin = "<<<ENHANCE_PACKET_BEGIN_r3f1p>>>";
  const pEnd = "<<<ENHANCE_PACKET_END_r3f1p>>>";

  const runsRoot = join(scratchDir, "packets", ".runs");
  const makeDoneRun = (runId, pktName, body) => {
    const dir = join(runsRoot, runId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const pktPath = join(scratchDir, "packets", pktName);
    writeFileSync(
      join(dir, "result.txt"),
      `ROLE: scout\n${sBegin}\n${body}\nPacket: ${pktPath}\n${sEnd}\n${pBegin}\n# ${runId}\n${pEnd}\n`,
      "utf8",
    );
    writeFileSync(
      join(dir, "state.json"),
      JSON.stringify({ state: "done", tokens: 900, seconds: 2, result_path: join(dir, "result.txt") }),
      "utf8",
    );
    return { dir, pktPath, pktName };
  };

  const rRec = makeDoneRun("enh-m-r3-rec", "20261218-120001-r3-rec.md", "MUST NOT PUBLISH REC");
  const rPub = makeDoneRun("enh-m-r3-pub", "20261218-120002-r3-pub.md", "MUST NOT PUBLISH PUB");
  const rTransient = makeDoneRun("enh-m-r3-retry", "20261218-120003-r3-retry.md", "PUBLISHED AFTER RETRY");

  await writerStore.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-rec", text: "Keep rec original" }),
        createSnippet({ id: "s-pub", text: "Keep pub original" }),
        createSnippet({ id: "s-retry", text: "Keep retry original" }),
      ],
    },
  });

  const seedRunning = (id, runId, r, baseText) => writerStore.mutate({
    dir: scratchDir,
    spaceKey,
    op: {
      type: "enhance-start",
      id,
      run: {
        id: runId,
        level: "medium",
        spaceId: "sp1",
        startedAt: 100,
        runDir: r.dir,
        paneId: null,
        packetPath: r.pktPath,
        packetFileName: r.pktName,
        snippetBeginTag: sBegin,
        snippetEndTag: sEnd,
        packetBeginTag: pBegin,
        packetEndTag: pEnd,
        baseText,
        cap: 150000,
      },
    },
  });

  // Phase A: competing loads on EVERY load attempt of recoverRuns (4 attempts), held open until return!
  await seedRunning("s-rec", "enh-m-r3-rec", rRec, "Keep rec original");
  await recStore.load(scratchDir);
  assert.equal(recStore.runningSnippets(scratchDir).length, 1);

  await writerStore.mutate({
    dir: scratchDir,
    spaceKey,
    op: { type: "enhance-status", id: "s-rec", runId: "enh-m-r3-rec", status: "stopped", reason: "Stopped before recover" },
  });

  let flipPubOnHcLs = false;
  const ctrl = createEnhanceController({
    exec,
    hc: async (args) => {
      if (flipPubOnHcLs && args[0] === "ls" && args.includes(`${RUN_LABEL}=enh-m-r3-pub`)) {
        flipPubOnHcLs = false;
        await writerStore.mutate({
          dir: scratchDir,
          spaceKey,
          op: { type: "enhance-status", id: "s-pub", runId: "enh-m-r3-pub", status: "stopped", reason: "Stopped before inspect" },
        });
        trapArmed = true;
        trapRemaining = 4;
      }
      return { code: 0, stdout: "[]", stderr: "" };
    },
    readTextFile: baseReadTextFile,
    writeTextFile,
    store: recStore,
    getContext: () => ({ enabled: true, isRemote: false, space: "sp1", spaceKey, scratchDir, runtimeDir }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: () => [],
    runnerPath: () => EDITOR_RUN,
  });

  trapArmed = true;
  trapRemaining = 4;
  const recStale = await ctrl.recoverRuns({ scratchDir });
  assert.equal(recStale.ok, false);
  assert.equal(recStale.stale, true);
  assert.equal(recStale.recovered, 0);
  assert.deepEqual(recStale.resumed, []);
  assert.match(recStale.error, /concurrent reloads/i);
  assert.equal(heldCompetingReleases.length, 4, "all 4 competing loads remained open without deadlocking recoverRuns");
  assert.equal(existsSync(rRec.pktPath), false, "stale recoverRuns must not write any packet");
  assert.equal(ctrl.stateFor(spaceKey).activeCount, 0, "stale recoverRuns must release placeholder slots");

  await writerStore.load(scratchDir);
  assert.equal(writerStore.stateFor(spaceKey, scratchDir).items.find((s) => s.id === "s-rec").text, "Keep rec original");
  assert.equal(writerStore.stateFor(spaceKey, scratchDir).items.find((s) => s.id === "s-rec").run.status, "stopped");

  // Release all held competing loads -> contention ends -> subsequent recoverRuns sees fresh disk stopped cleanly!
  trapArmed = false;
  for (const rel of heldCompetingReleases.splice(0)) rel();
  await Promise.all(competingLoadPromises.splice(0));

  const recAfterA = await ctrl.recoverRuns({ scratchDir });
  assert.equal(recAfterA.ok, true);
  assert.equal(recAfterA.recovered, 0);
  assert.deepEqual(recAfterA.resumed, []);
  assert.equal(existsSync(rRec.pktPath), false);
  assert.equal(recStore.stateFor(spaceKey, scratchDir).items.find((s) => s.id === "s-rec").run.status, "stopped");

  // Phase B: competing loads on EVERY load attempt of inspectFreshRunState right before packet publish!
  await seedRunning("s-pub", "enh-m-r3-pub", rPub, "Keep pub original");
  await recStore.load(scratchDir);
  assert.equal(recStore.runningSnippets(scratchDir).length, 1);

  flipPubOnHcLs = true;
  const recPub = await ctrl.recoverRuns({ scratchDir });
  assert.equal(recPub.ok, true);
  assert.equal(recPub.recovered, 1);
  const [finalRes] = await Promise.all(recPub.resumed);
  assert.equal(finalRes.ok, false);
  assert.equal(finalRes.state, "failed");
  assert.equal(finalRes.stale, true);
  assert.match(finalRes.error, /concurrent reloads/i);
  assert.equal(heldCompetingReleases.length, 4, "all 4 competing loads remained open without deadlocking finalizeMediumRun");
  assert.equal(existsSync(rPub.pktPath), false, "stale inspectFreshRunState must not write any packet");
  assert.equal(ctrl.stateFor(spaceKey).activeCount, 0, "stale finalizeMediumRun must release active slot");

  await writerStore.load(scratchDir);
  const pubItem = writerStore.stateFor(spaceKey, scratchDir).items.find((s) => s.id === "s-pub");
  assert.equal(pubItem.text, "Keep pub original");
  assert.equal(pubItem.run.status, "stopped");
  assert.equal(pubItem.run.reason, "Stopped before inspect");

  // Release competing loads -> contention ends -> subsequent recoverRuns sees fresh disk stopped cleanly!
  trapArmed = false;
  for (const rel of heldCompetingReleases.splice(0)) rel();
  await Promise.all(competingLoadPromises.splice(0));

  const recAfterB = await ctrl.recoverRuns({ scratchDir });
  assert.equal(recAfterB.ok, true);
  assert.equal(recAfterB.recovered, 0);
  assert.deepEqual(recAfterB.resumed, []);
  assert.equal(existsSync(rPub.pktPath), false);
  assert.equal(recStore.stateFor(spaceKey, scratchDir).items.find((s) => s.id === "s-pub").run.status, "stopped");

  // Phase C: transient contention (2 stale attempts, fresh on attempt 3) recovers cleanly within retry bound!
  await seedRunning("s-retry", "enh-m-r3-retry", rTransient, "Keep retry original");
  await recStore.load(scratchDir);
  trapArmed = true;
  trapRemaining = 2;
  const recRetry = await ctrl.recoverRuns({ scratchDir });
  assert.equal(recRetry.ok, true);
  assert.equal(recRetry.recovered, 1);
  const [retryRes] = await Promise.all(recRetry.resumed);
  assert.equal(retryRes.ok, true);
  assert.equal(retryRes.state, "done");
  assert.equal(existsSync(rTransient.pktPath), true);
  trapArmed = false;
  for (const rel of heldCompetingReleases.splice(0)) rel();
  await Promise.all(competingLoadPromises.splice(0));
  assert.equal(ctrl.stateFor(spaceKey).activeCount, 0);
});

// ---- 22. Regression (Review 3 coverage gap): stale cached stopRequested vs real local Stop -----

test("Review 3 coverage gap: refreshPlaceholderFromRun clears stale cached stopRequested while preserving a real local stop() click during recovery", async (t) => {
  const { scratchDir, runtimeDir } = makeTempEnv(t);
  const { readTextFile: baseReadTextFile, writeTextFile: baseWriteTextFile } = makeFileHost();
  const exec = makeExec();
  const spaceKey = "sp1-key";
  const storePath = storePathOf(scratchDir);

  const writerStore = createSnippetStore({ readTextFile: baseReadTextFile, writeTextFile: baseWriteTextFile, exec });

  const sBegin = "<<<ENHANCE_SNIPPET_BEGIN_r3c2s>>>";
  const sEnd = "<<<ENHANCE_SNIPPET_END_r3c2s>>>";
  const pBegin = "<<<ENHANCE_PACKET_BEGIN_r3c2p>>>";
  const pEnd = "<<<ENHANCE_PACKET_END_r3c2p>>>";

  const runsRoot = join(scratchDir, "packets", ".runs");
  const makeDoneRun = (runId, pktName, body) => {
    const dir = join(runsRoot, runId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const pktPath = join(scratchDir, "packets", pktName);
    writeFileSync(
      join(dir, "result.txt"),
      `ROLE: scout\n${sBegin}\n${body}\nPacket: ${pktPath}\n${sEnd}\n${pBegin}\n# ${runId}\n${pEnd}\n`,
      "utf8",
    );
    writeFileSync(
      join(dir, "state.json"),
      JSON.stringify({ state: "done", tokens: 700, seconds: 1.5, result_path: join(dir, "result.txt") }),
      "utf8",
    );
    return { dir, pktPath, pktName };
  };

  const rStale = makeDoneRun("enh-m-r3-stale-stop", "20261218-121001-stale-stop.md", "CLEARED STALE STOP RESULT");
  const rLocal = makeDoneRun("enh-m-r3-local-stop", "20261218-121002-local-stop.md", "MUST NOT PUBLISH LOCAL STOP");

  await writerStore.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-stale-stop", text: "Stale stop original" }),
        createSnippet({ id: "s-local-stop", text: "Local stop original" }),
      ],
    },
  });

  const seedRunning = (id, runId, r, baseText) => writerStore.mutate({
    dir: scratchDir,
    spaceKey,
    op: {
      type: "enhance-start",
      id,
      run: {
        id: runId,
        level: "medium",
        spaceId: "sp1",
        startedAt: 100,
        runDir: r.dir,
        paneId: null,
        packetPath: r.pktPath,
        packetFileName: r.pktName,
        snippetBeginTag: sBegin,
        snippetEndTag: sEnd,
        packetBeginTag: pBegin,
        packetEndTag: pEnd,
        baseText,
        cap: 150000,
      },
    },
  });

  await seedRunning("s-stale-stop", "enh-m-r3-stale-stop", rStale, "Stale stop original");
  await seedRunning("s-local-stop", "enh-m-r3-local-stop", rLocal, "Local stop original");

  // Put stopRequested: true on s-stale-stop so recStore caches it BEFORE disk is cleaned!
  await writerStore.mutate({
    dir: scratchDir,
    spaceKey,
    op: { type: "enhance-status", id: "s-stale-stop", runId: "enh-m-r3-stale-stop", status: "running", stopRequested: true },
  });

  let gateFirstRecoverRead = false;
  let notifyLoadStarted = null;
  const loadStarted = new Promise((resolve) => { notifyLoadStarted = resolve; });
  let releaseLoad = null;
  const loadGate = new Promise((resolve) => { releaseLoad = resolve; });

  let gateFirstStopWrite = false;
  let notifyStopWriteStarted = null;
  const stopWriteStarted = new Promise((resolve) => { notifyStopWriteStarted = resolve; });
  let releaseStopWrite = null;
  const stopWriteGate = new Promise((resolve) => { releaseStopWrite = resolve; });

  const recStore = createSnippetStore({
    readTextFile: async (path) => {
      if (gateFirstRecoverRead && path === storePath) {
        gateFirstRecoverRead = false;
        notifyLoadStarted();
        await loadGate;
      }
      return baseReadTextFile(path);
    },
    writeTextFile: async (path, text, expected) => {
      if (gateFirstStopWrite && path === storePath) {
        gateFirstStopWrite = false;
        notifyStopWriteStarted();
        await stopWriteGate;
      }
      return baseWriteTextFile(path, text, expected);
    },
    exec,
  });

  // Prime recStore with cached stopRequested: true on s-stale-stop and unset on s-local-stop.
  await recStore.load(scratchDir);
  assert.equal(recStore.stateFor(spaceKey, scratchDir).items.find((s) => s.id === "s-stale-stop").run.stopRequested, true);

  // Rewrite fresh snippets.json on disk with stopRequested UNSET on BOTH running records!
  const diskDoc = JSON.parse(readFileSync(storePath, "utf8"));
  for (const s of diskDoc.spaces[spaceKey].snippets) {
    if (s.run) delete s.run.stopRequested;
  }
  writeFileSync(storePath, JSON.stringify(diskDoc, null, 2), "utf8");

  let postRefreshSnapshot = null;
  const ctrl = createEnhanceController({
    exec,
    hc: async (args) => {
      if (!postRefreshSnapshot && args[0] === "ls") {
        // Captured right after refreshPlaceholderFromRun ran for all placeholders!
        postRefreshSnapshot = structuredClone(ctrl.stateFor(spaceKey).runs);
        releaseStopWrite();
      }
      return { code: 0, stdout: "[]", stderr: "" };
    },
    readTextFile: baseReadTextFile,
    writeTextFile: baseWriteTextFile,
    store: recStore,
    getContext: () => ({ enabled: true, isRemote: false, space: "sp1", spaceKey, scratchDir, runtimeDir }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: () => [],
    runnerPath: () => EDITOR_RUN,
  });

  gateFirstRecoverRead = true;
  const recPromise = ctrl.recoverRuns({ scratchDir });
  await loadStarted;

  // Before reload finishes: placeholder reflects stale cached stopRequested on s-stale-stop.
  assert.equal(ctrl.stateFor(spaceKey).runs["s-stale-stop"].stopRequested, true);
  assert.equal(ctrl.stateFor(spaceKey).runs["s-stale-stop"].stopping, true);
  assert.equal(ctrl.stateFor(spaceKey).runs["s-local-stop"].stopRequested, false);

  // Trigger a real local Stop click on s-local-stop while recoverRuns' load is paused,
  // holding its disk write open so refreshPlaceholderFromRun sees a clean disk record!
  gateFirstStopWrite = true;
  const stopPromise = ctrl.stop({ snippetId: "s-local-stop", spaceKey });
  assert.equal(ctrl.stateFor(spaceKey).runs["s-local-stop"].stopRequested, true);
  assert.equal(ctrl.stateFor(spaceKey).runs["s-local-stop"].stopping, true);
  await stopWriteStarted;

  // Release the reload so refreshPlaceholderFromRun reconciles both placeholders against fresh disk!
  releaseLoad();

  const rec = await recPromise;
  const stopRes = await stopPromise;
  const resumedResults = await Promise.all(rec.resumed);
  assert.equal(rec.ok, true);
  assert.equal(rec.recovered, 2);
  assert.equal(stopRes.ok, true);
  assert.equal(resumedResults.length, 2);

  // Verify refreshPlaceholderFromRun cleared the stale non-local stopRequested AND preserved the real local Stop click!
  assert.ok(postRefreshSnapshot, "expected snapshot immediately after refreshPlaceholderFromRun");
  assert.equal(postRefreshSnapshot["s-stale-stop"].stopRequested, false, "stale cached stopRequested must be cleared by clean disk record");
  assert.equal(postRefreshSnapshot["s-stale-stop"].stopping, false, "stale cached stopping must be cleared by clean disk record");
  assert.equal(postRefreshSnapshot["s-local-stop"].stopRequested, true, "real local Stop click must survive clean disk refresh");
  assert.equal(postRefreshSnapshot["s-local-stop"].stopping, true, "real local stopping state must survive clean disk refresh");

  // Verify final outcomes: s-stale-stop delivered normally; s-local-stop suppressed packet and ended stopped!
  assert.equal(existsSync(rStale.pktPath), true, "cleared stale stopRequested run must publish packet and finish");
  assert.equal(existsSync(rLocal.pktPath), false, "locally stopped run must not publish packet");

  await writerStore.load(scratchDir);
  const items = writerStore.stateFor(spaceKey, scratchDir).items;
  const staleItem = items.find((s) => s.id === "s-stale-stop");
  const localItem = items.find((s) => s.id === "s-local-stop");
  assert.equal(staleItem.text, `CLEARED STALE STOP RESULT\nPacket: ${rStale.pktPath}`);
  assert.equal(staleItem.run.status, "done");
  assert.equal(staleItem.run.delivered, true);
  assert.equal(localItem.text, "Local stop original");
  assert.equal(localItem.run.status, "stopped");
  assert.equal(ctrl.stateFor(spaceKey).activeCount, 0);
});

// ---- 23. Regression (Review 3 Finding 1, sync.js): stale reloadSnippets skips maybeRecoverEnhance

test("Review 3 Finding 1 (sync.js): reloadSnippets skips maybeRecoverEnhance on stale load and triggers recovery on the winning non-stale load", async (t) => {
  const { base, scratchDir, cwd } = makeTempEnv(t);
  const appHomeDir = join(base, "app-home");
  mkdirSync(appHomeDir, { recursive: true });
  const localSpaceId = "sp-sync-r3";
  const localKey = computeSpaceKey(localSpaceId);
  const storePath = storePathOf(scratchDir);
  const { readTextFile: baseReadTextFile, writeTextFile } = makeFileHost();
  const realExec = makeExec();

  const seedStore = createSnippetStore({ readTextFile: baseReadTextFile, writeTextFile, exec: realExec });
  await seedStore.mutate({
    dir: scratchDir,
    spaceKey: localKey,
    spaceName: "local",
    op: { type: "prepend", items: [createSnippet({ id: "s1", text: "Sync stale guard test" })] },
  });
  await seedStore.mutate({
    dir: scratchDir,
    spaceKey: localKey,
    op: {
      type: "enhance-start",
      id: "s1",
      run: { id: "enh-m-sync-r3", level: "medium", spaceId: localSpaceId, startedAt: 100, baseText: "Sync stale guard test", cap: 150000 },
    },
  });

  const sharedMap = new Map([
    ["layout", "tenant-hairline"],
    ["editor.features", { enabled: true, column: true, side: true, pickr: true, queue: true, tree: true, chrome: true }],
    ["editor.scratch", { dir: scratchDir }],
  ]);

  let gateReads = false;
  const pendingReads = [];
  const waitForReadCount = (n) => new Promise((resolve) => {
    const check = () => {
      if (pendingReads.length >= n) resolve();
      else queueMicrotask(check);
    };
    check();
  });

  const envState = {
    appHome: () => appHomeDir,
    home: () => base,
    spaces: () => [{ id: localSpaceId, name: "local", folder: cwd, machine: null, active: true }],
    terminals: () => [],
    layout: () => ({ id: "root", children: [] }),
    machines: () => [{ name: null, layout: "ready" }],
    focused: () => null,
    shared: (k) => sharedMap.get(k),
    setShared: (k, v) => { sharedMap.set(k, v); return null; },
    readTextFile: async (p) => {
      if (gateReads && p === storePath) {
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        pendingReads.push({ release });
        await gate;
      }
      return baseReadTextFile(p);
    },
    writeTextFile,
    watchFolder: () => {
      const p = new Promise(() => {});
      p.cancel = () => {};
      return p;
    },
    hc: async () => ({ code: 0, stdout: "[]", stderr: "" }),
    exec: (cmd, args = [], opts = {}) => realExec(cmd, args, opts),
    nextCommand: () => new Promise(() => {}),
  };

  const prevStorage = globalThis.localStorage;
  const memStorage = new Map();
  globalThis.localStorage = {
    getItem: (k) => (memStorage.has(k) ? memStorage.get(k) : null),
    setItem: (k, v) => { memStorage.set(k, String(v)); },
    removeItem: (k) => { memStorage.delete(k); },
    clear: () => { memStorage.clear(); },
  };
  globalThis.__enhanceSyncR3Test = envState;

  const stubs = {
    "gpui-kit": `export const div = () => ({});`,
    herdr: `
      const s = () => globalThis.__enhanceSyncR3Test;
      export const appHome = () => s().appHome();
      export const exec = (c, a, o) => s().exec(c, a, o);
      export const focused = () => s().focused();
      export const hc = (a) => s().hc(a);
      export const home = () => s().home();
      export const layout = () => s().layout();
      export const machines = () => s().machines();
      export const nextCommand = () => s().nextCommand();
      export const notify = () => null;
      export const panes = () => [];
      export const readTextFile = (p) => s().readTextFile(p);
      export const run = () => null;
      export const runResult = async () => ({ ok: true });
      export const setShared = (k, v) => s().setShared(k, v);
      export const settings = () => ({});
      export const shared = (k) => s().shared(k);
      export const spaces = () => s().spaces();
      export const terminals = () => s().terminals();
      export const watchFolder = (d) => s().watchFolder(d);
      export const writeTextFile = (p, t, e) => s().writeTextFile(p, t, e);
    `,
  };

  const tag = `enh-sync-r3=${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (Object.hasOwn(stubs, specifier)) return { url: `stub-es-r3:${specifier}?${tag}`, shortCircuit: true };
      const res = next(specifier, context);
      if (res?.url?.startsWith("file:") && res.url.includes("/mods-local/") && !res.url.includes(tag)) {
        const sep = res.url.includes("?") ? "&" : "?";
        return { ...res, url: `${res.url}${sep}${tag}` };
      }
      return res;
    },
    load(url, context, next) {
      if (url.startsWith("stub-es-r3:")) {
        const key = url.slice("stub-es-r3:".length).split("?")[0];
        return { format: "module", source: stubs[key], shortCircuit: true };
      }
      return next(url, context);
    },
  });

  t.after(() => {
    hooks.deregister();
    delete globalThis.__enhanceSyncR3Test;
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  });

  const sync = await import(`${new URL("../sync.js", import.meta.url).href}?${tag}`);
  const copy = { role: "sync", checking: false, own: {} };
  let disposed = false;
  const cx = {
    notify() {
      if (!disposed) queueMicrotask(() => { if (!disposed) sync.render(copy, cx); });
    },
    sleep: () => new Promise(() => {}),
    spawn() {},
    timer: {
      after: () => ({ cancel: () => {} }),
      every: () => ({ cancel: () => {} }),
    },
  };

  sync.init(copy, cx);
  sync.render(copy, cx);
  const ctrl = copy.own.controller;

  const recoverCalls = [];
  ctrl.maybeRecoverEnhance = (dir) => { recoverCalls.push(dir); };

  // Overlap two reloadSnippets() calls: load 1 becomes stale:true when load 2 starts!
  gateReads = true;
  const p1 = ctrl.reloadSnippets();
  await waitForReadCount(1);
  const p2 = ctrl.reloadSnippets();
  await waitForReadCount(2);

  // Release load 1 first -> returns { ok: true, stale: true } -> MUST NOT call maybeRecoverEnhance!
  pendingReads[0].release();
  await p1;
  assert.deepEqual(recoverCalls, [], "stale reloadSnippets load must not trigger maybeRecoverEnhance");

  // Release load 2 -> winning non-stale load returns { ok: true } -> MUST call maybeRecoverEnhance!
  pendingReads[1].release();
  await p2;
  assert.deepEqual(recoverCalls, [scratchDir], "winning non-stale reloadSnippets load must trigger maybeRecoverEnhance");

  disposed = true;
  await sync.close(copy);
});

// ---- Step 8: Enhance Large test harness helper (file-driven, zero fixed sleeps) ----------------

function makeFakeLargeHarness(dir, configPath, name = "fake-large-harness") {
  return writeExecutable(
    dir,
    name,
    `#!/usr/bin/env python3
import json, os, re, subprocess, sys, time

cfg = {}
with open(${JSON.stringify(configPath)}, "r", encoding="utf-8") as fh:
    cfg = json.load(fh)

prompt = sys.stdin.read()

def extract_tag(prefix):
    m_b = re.search(rf"<<<{prefix}_BEGIN_([A-Za-z0-9_-]+)>>>", prompt)
    m_e = re.search(rf"<<<{prefix}_END_([A-Za-z0-9_-]+)>>>", prompt)
    return (m_b.group(0), m_e.group(0)) if (m_b and m_e) else (None, None)

plan_b, plan_e = extract_tag("ENHANCE_PLAN")
find_b, find_e = extract_tag("ENHANCE_FINDINGS")
snip_b, snip_e = extract_tag("ENHANCE_SNIPPET")
pkt_b, pkt_e = extract_tag("ENHANCE_PACKET")

part = "unknown"
if plan_b:
    part = "lead-plan"
elif find_b:
    m_g = re.search(r"^Gatherer:\\s*(gatherer-[123])\\s*$", prompt, re.M)
    part = m_g.group(1) if m_g else "gatherer-1"
elif snip_b and pkt_b:
    part = "lead-join"

pcfg = cfg.get(part, {})
rec_dir = cfg.get("recordDir")
if rec_dir:
    os.makedirs(rec_dir, exist_ok=True)
    with open(os.path.join(rec_dir, f"{part}.prompt.txt"), "w", encoding="utf-8") as fh:
        fh.write(prompt)
    with open(os.path.join(rec_dir, f"{part}.argv.json"), "w", encoding="utf-8") as fh:
        json.dump(sys.argv[1:], fh)

pid_file = pcfg.get("pidFile")
if pid_file:
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    with open(pid_file, "w", encoding="utf-8") as fh:
        fh.write(f"{os.getpid()}\\n{child.pid}\\n")

ready_file = pcfg.get("readyFile")
if ready_file:
    with open(ready_file, "w", encoding="utf-8") as fh:
        fh.write(part + "\\n")

def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\\n")
    sys.stdout.flush()

mode = pcfg.get("mode", "ok")
tokens = int(pcfg.get("tokens", 1200))
in_tok = max(1, tokens - 100)
out_tok = max(1, tokens - in_tok)

emit({
    "type": "assistant",
    "message": {
        "id": f"m_{part}_1",
        "usage": {"input_tokens": max(1, in_tok // 2), "output_tokens": max(1, out_tok // 2)},
        "content": [
            {"type": "tool_use", "name": pcfg.get("tool", "Read")},
            {"type": "text", "text": f"[{part}] inspecting workspace...\\n"},
        ],
    },
})

gate_file = pcfg.get("gateFile")
if gate_file:
    deadline = time.monotonic() + 20.0
    while not os.path.exists(gate_file) and time.monotonic() < deadline:
        time.sleep(0.02)

if mode == "hang":
    time.sleep(60)
    sys.exit(0)

if mode == "fail":
    sys.stderr.write(pcfg.get("error", f"Simulated {part} crash") + "\\n")
    sys.stderr.flush()
    sys.exit(1)

if mode == "cap":
    emit({
        "type": "assistant",
        "message": {
            "id": f"m_{part}_cap",
            "usage": {"input_tokens": int(pcfg.get("capTokens", 999999)), "output_tokens": 100},
            "content": [{"type": "text", "text": f"[{part}] exceeding token cap"}],
        },
    })
    sys.exit(0)

if mode == "malformed":
    emit({
        "type": "result",
        "subtype": "success",
        "is_error": False,
        "usage": {"input_tokens": in_tok, "output_tokens": out_tok},
        "result": "Malformed output without required delimiters",
    })
    sys.exit(0)

if part == "lead-plan":
    plan_obj = pcfg.get("plan") or {
        "summary": "Split work across controller, views, and docs.",
        "gatherers": [
            {"id": "gatherer-1", "role": "scout", "title": "Controller flow", "brief": "Check src/main.js controller logic."},
            {"id": "gatherer-2", "role": "scout", "title": "UI rendering", "brief": "Check UI rendering details."},
            {"id": "gatherer-3", "role": "researcher", "title": "External docs", "brief": "Check external reference behavior."},
        ],
    }
    text = f"{plan_b}\\n{json.dumps(plan_obj, indent=2)}\\n{plan_e}\\n"
elif part.startswith("gatherer-"):
    body = pcfg.get("findings") or f"- Verified facts from {part}: \`src/main.js\` exports \`ok\`."
    text = f"{find_b}\\n{body}\\n{find_e}\\n"
elif part == "lead-join":
    pkt_match = re.search(r"^Packet path:\\s*(.+)$", prompt, re.M)
    pkt_path = pkt_match.group(1).strip() if pkt_match else ""
    has_inc = "## Incomplete gatherer notice" in prompt
    gap_line = "\\n- Note: 1 gatherer did not complete (see packet)." if has_inc else ""
    snip_body = pcfg.get("snippet") or f"Synthesized Large snippet for src/main.js.{gap_line}\\nPacket: {pkt_path}"
    pkt_body = pcfg.get("packet") or f"# Large Digest\\n\\nSynthesized from gatherers. Incomplete notice present: {has_inc}.\\n"
    text = f"{snip_b}\\n{snip_body}\\n{snip_e}\\n{pkt_b}\\n{pkt_body}\\n{pkt_e}\\n"
else:
    text = "unexpected part"

emit({
    "type": "result",
    "subtype": "success",
    "is_error": False,
    "usage": {"input_tokens": in_tok, "output_tokens": out_tok},
    "result": text,
})
`,
  );
}

async function waitForFile(path, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for file: ${path}`);
    await sleep(15);
  }
}

async function waitForPidDead(pid, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err?.code === "ESRCH") return true;
    }
    await sleep(20);
  }
  return false;
}

// ---- 24. Enhance Large happy path: 4 panes, concurrent gatherers, combined lead cap, 0600 packet

test("Large happy path runs lead-plan -> 3 concurrent gatherers -> lead-join (remaining lead cap), writes 0600 packet, toggles Original, closes all panes without focus steal", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const cfgPath = join(base, "large-cfg.json");
  const recDir = join(base, "records");
  const g1Ready = join(base, "g1.ready");
  const g2Ready = join(base, "g2.ready");
  const g3Ready = join(base, "g3.ready");
  const gRelease = join(base, "g.release");

  writeFileSync(cfgPath, JSON.stringify({
    recordDir: recDir,
    "lead-plan": { tokens: 3000 },
    "gatherer-1": { tokens: 2000, readyFile: g1Ready, gateFile: gRelease },
    "gatherer-2": { tokens: 2500, readyFile: g2Ready, gateFile: gRelease },
    "gatherer-3": { tokens: 1500, readyFile: g3Ready, gateFile: gRelease },
    "lead-join": { tokens: 4000 },
  }), "utf8");

  const harness = makeFakeLargeHarness(base, cfgPath);
  const { readTextFile, writeTextFile } = makeFileHost();
  const exec = makeExec();
  const store = createSnippetStore({ readTextFile, writeTextFile, exec });
  const spaceKey = "sp-large-happy";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: { type: "prepend", items: [createSnippet({ id: "s1", text: "Audit editor Large flow" })] },
  });

  const spawnedParts = [];
  const fakeHc = makeFakeHcRunner({
    onSpawn: ({ address, labels, cmdArgs }) => {
      spawnedParts.push({ address, labels: { ...labels }, cmdArgs: [...cmdArgs] });
    },
  });
  t.after(() => fakeHc.cleanup());

  const appCmds = [];
  const stageLabelsSeen = [];
  const ctrl = createEnhanceController({
    exec,
    hc: fakeHc.hc,
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({
      enabled: true,
      isRemote: false,
      space: "sp1",
      spaceKey,
      spaceName: "demo",
      scratchDir,
      cwd,
      treeRoot: cwd,
      runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 20000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: fakeHc.getTerminals,
    getPanes: () => fakeHc.getTerminals().map((tm) => ({ pane: `p-${tm.address}`, terminal: tm.address })),
    runCommand: async (name, args) => {
      appCmds.push({ name, args });
      if (name === "pane.close") {
        const tm = fakeHc.getTerminals().find((x) => `p-${x.address}` === args.pane);
        if (tm) fakeHc.liveMap.delete(tm.address);
      }
      return { ok: true };
    },
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: harness,
    pollIntervalMs: 25,
    onChange: () => {
      const cur = ctrl.stateFor(spaceKey).runs.s1;
      if (cur?.stageLabel && stageLabelsSeen.at(-1) !== cur.stageLabel) {
        stageLabelsSeen.push(cur.stageLabel);
      }
    },
  });

  const runPromise = ctrl.start({ snippetId: "s1", level: "large", spaceKey });

  // Wait until ALL 3 gatherers are concurrently running before releasing them!
  await Promise.all([waitForFile(g1Ready), waitForFile(g2Ready), waitForFile(g3Ready)]);
  assert.equal(spawnedParts.length, 4, "lead-plan + 3 concurrent gatherers must all have spawned");
  assert.equal(
    fakeHc.getTerminals().filter((tm) => tm.labels[PART_LABEL]?.startsWith("gatherer-")).length,
    3,
    "all 3 gatherer panes must be open concurrently",
  );
  // Active tab/focus must NEVER have been stolen during launch!
  assert.equal(appCmds.some((c) => c.name === "tab.select" || c.name === "pane.focus"), false);

  // Verify Show focuses verified Editor pane during run!
  const showRes = await ctrl.show({ snippetId: "s1", spaceKey });
  assert.equal(showRes.ok, true);
  assert.equal(showRes.focused, "pane");

  // Release the 3 gatherers so they finish and transition to lead-join!
  writeFileSync(gRelease, "go\n", "utf8");
  const res = await runPromise;

  assert.equal(res.ok, true, `Large run failed: ${res.error}`);
  assert.equal(res.state, "done");
  assert.equal(res.level, "large");
  assert.equal(res.mode, "replaced");
  assert.ok(res.packetPath && existsSync(res.packetPath));
  assert.equal(statSync(res.packetPath).mode & 0o777, 0o600, "packet must be mode 0600");

  // Verify private 0700/0600 per-part run layout + plan.json!
  const runDir = res.runDir;
  assert.equal(statSync(runDir).mode & 0o777, 0o700);
  assert.equal(statSync(join(runDir, "plan.json")).mode & 0o777, 0o600);
  for (const partKey of ["lead-plan", "gatherer-1", "gatherer-2", "gatherer-3", "lead-join"]) {
    const pDir = join(runDir, partKey);
    assert.equal(statSync(pDir).mode & 0o777, 0o700, `${partKey} dir must be 0700`);
    assert.equal(statSync(join(pDir, "request.json")).mode & 0o777, 0o600);
    assert.equal(statSync(join(pDir, "prompt.txt")).mode & 0o777, 0o600);
  }

  // Verify exact pane labels, roles -> web flag, and combined lead cap (20000 - 3000 = 17000)!
  const expectedTab = editorTabId("sp1");
  assert.equal(spawnedParts.length, 5);
  assert.deepEqual(
    spawnedParts.map((p) => p.labels[PART_LABEL]),
    ["lead-plan", "gatherer-1", "gatherer-2", "gatherer-3", "lead-join"],
  );
  for (const sp of spawnedParts) {
    assert.equal(sp.labels["herdr.space"], "sp1");
    assert.equal(sp.labels["herdr.tab"], expectedTab);
    assert.equal(sp.labels["herdr.tab.name"], "Editor");
    assert.equal(sp.labels["herdr.split"], "auto");
    assert.equal(sp.labels[RUN_LABEL], res.runId);
  }
  const g1Req = JSON.parse(readFileSync(join(runDir, "gatherer-1", "request.json"), "utf8"));
  const g3Req = JSON.parse(readFileSync(join(runDir, "gatherer-3", "request.json"), "utf8"));
  const joinReq = JSON.parse(readFileSync(join(runDir, "lead-join", "request.json"), "utf8"));
  assert.equal(g1Req.web, false, "scout gatherer gets code read tools only");
  assert.equal(g3Req.web, true, "researcher gatherer gets web tools");
  assert.equal(joinReq.token_cap, 20000 - 3000, "lead-join cap must subtract lead-plan tokens");

  // All 5 launched part panes must be closed cleanly!
  assert.equal(fakeHc.liveMap.size, 0, "all succeeded Large panes must close");
  assert.ok(stageLabelsSeen.includes("lead · planning"));
  assert.ok(stageLabelsSeen.some((l) => l.startsWith("gatherers ")));
  assert.ok(stageLabelsSeen.includes("lead · joining"));

  // Verify snippet updated with final Packet: line and Original toggle round-trips cleanly!
  await store.load(scratchDir);
  const item = store.stateFor(spaceKey, scratchDir).items.find((s) => s.id === "s1");
  assert.equal(item.text.split("\n").at(-1), `Packet: ${res.packetPath}`);
  assert.equal(item.original, "Audit editor Large flow");
  assert.equal(item.run.status, "done");
  assert.equal(item.run.delivered, true);

  const tog1 = await ctrl.toggleOriginal({ snippetId: "s1", spaceKey });
  assert.equal(tog1.ok, true);
  assert.equal(store.stateFor(spaceKey, scratchDir).items[0].text, "Audit editor Large flow");
  const tog2 = await ctrl.toggleOriginal({ snippetId: "s1", spaceKey });
  assert.equal(tog2.ok, true);
  assert.equal(store.stateFor(spaceKey, scratchDir).items[0].text.split("\n").at(-1), `Packet: ${res.packetPath}`);
});

// ---- 25. Large partial failure (2/3 proceeds with notice) vs >=2 failures (aborts before lead-join)

test("Large proceeds with 2/3 gatherers (noting 1 failed/capped gatherer and keeping its pane open) and aborts without lead-join when >=2 gatherers fail or cap", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const { readTextFile, writeTextFile } = makeFileHost();
  const exec = makeExec();
  const store = createSnippetStore({ readTextFile, writeTextFile, exec });
  const spaceKey = "sp-large-partial";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-one-cap", text: "One gatherer capped" }),
        createSnippet({ id: "s-two-fail", text: "Two gatherers fail" }),
        createSnippet({ id: "s-two-cap", text: "Two gatherers capped" }),
      ],
    },
  });

  // Subcase A: gatherer-2 hits cap -> its pane stays open, lead-join runs with gatherer-1 + gatherer-3 & notice!
  const cfgA = join(base, "cfg-a.json");
  const recA = join(base, "rec-a");
  writeFileSync(cfgA, JSON.stringify({
    recordDir: recA,
    "lead-plan": { tokens: 1000 },
    "gatherer-1": { tokens: 1000 },
    "gatherer-2": { mode: "cap", capTokens: 500000 },
    "gatherer-3": { tokens: 1000 },
    "lead-join": { tokens: 1500 },
  }), "utf8");
  const harnessA = makeFakeLargeHarness(base, cfgA, "h-large-a");
  const hcA = makeFakeHcRunner();
  t.after(() => hcA.cleanup());

  const makeCtrl = (hcObj, harnessBin) => createEnhanceController({
    exec,
    hc: hcObj.hc,
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({
      enabled: true,
      isRemote: false,
      space: "sp1",
      spaceKey,
      spaceName: "demo",
      scratchDir,
      cwd,
      treeRoot: cwd,
      runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 20000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: hcObj.getTerminals,
    getPanes: () => hcObj.getTerminals().map((tm) => ({ pane: `p-${tm.address}`, terminal: tm.address })),
    runCommand: async (name, args) => {
      if (name === "pane.close") {
        const tm = hcObj.getTerminals().find((x) => `p-${x.address}` === args.pane);
        if (tm) hcObj.liveMap.delete(tm.address);
      }
      return { ok: true };
    },
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: harnessBin,
    pollIntervalMs: 25,
  });

  const ctrlA = makeCtrl(hcA, harnessA);
  const resA = await ctrlA.start({ snippetId: "s-one-cap", level: "large", spaceKey });
  assert.equal(resA.ok, true);
  assert.equal(resA.state, "done");
  assert.ok(existsSync(resA.packetPath));
  const joinPromptA = readFileSync(join(recA, "lead-join.prompt.txt"), "utf8");
  assert.ok(joinPromptA.includes("## Incomplete gatherer notice"));
  assert.ok(joinPromptA.includes("gatherer-2"));
  assert.ok(joinPromptA.includes("capped"));
  const pktA = readFileSync(resA.packetPath, "utf8");
  assert.ok(pktA.includes("Incomplete notice present: True"));
  // ONLY gatherer-2's capped pane stayed open; lead-plan, gatherer-1, gatherer-3, and lead-join closed!
  const remainingA = [...hcA.liveMap.values()];
  assert.equal(remainingA.length, 1);
  assert.equal(remainingA[0].labels[PART_LABEL], "gatherer-2");

  // Subcase B: gatherer-1 fails + gatherer-2 caps -> lead-join NEVER launched, snippet unchanged, both panes open!
  const cfgB = join(base, "cfg-b.json");
  const recB = join(base, "rec-b");
  writeFileSync(cfgB, JSON.stringify({
    recordDir: recB,
    "lead-plan": { tokens: 1000 },
    "gatherer-1": { mode: "fail" },
    "gatherer-2": { mode: "cap", capTokens: 500000 },
    "gatherer-3": { tokens: 1000 },
    "lead-join": { tokens: 1000 },
  }), "utf8");
  const harnessB = makeFakeLargeHarness(base, cfgB, "h-large-b");
  const hcB = makeFakeHcRunner();
  t.after(() => hcB.cleanup());

  const pktsBeforeB = readdirSync(join(scratchDir, "packets")).filter((f) => f.endsWith(".md")).length;
  const resB = await makeCtrl(hcB, harnessB).start({ snippetId: "s-two-fail", level: "large", spaceKey });
  assert.equal(resB.ok, false);
  assert.equal(resB.state, "failed");
  assert.equal(existsSync(join(recB, "lead-join.prompt.txt")), false, "lead-join must NOT run when <2 gatherers succeed");
  assert.equal(readdirSync(join(scratchDir, "packets")).filter((f) => f.endsWith(".md")).length, pktsBeforeB);
  const remB = [...hcB.liveMap.values()].map((t) => t.labels[PART_LABEL]).sort();
  assert.deepEqual(remB, ["gatherer-1", "gatherer-2"]);
  await store.load(scratchDir);
  assert.equal(store.stateFor(spaceKey, scratchDir).items.find((s) => s.id === "s-two-fail").text, "Two gatherers fail");

  // Subcase C: 2 gatherers capped (all failures were capped) -> status is "capped", lead-join NEVER launched!
  const cfgC = join(base, "cfg-c.json");
  const recC = join(base, "rec-c");
  writeFileSync(cfgC, JSON.stringify({
    recordDir: recC,
    "lead-plan": { tokens: 1000 },
    "gatherer-1": { mode: "cap", capTokens: 500000 },
    "gatherer-2": { mode: "cap", capTokens: 500000 },
    "gatherer-3": { tokens: 1000 },
  }), "utf8");
  const harnessC = makeFakeLargeHarness(base, cfgC, "h-large-c");
  const hcC = makeFakeHcRunner();
  t.after(() => hcC.cleanup());

  const resC = await makeCtrl(hcC, harnessC).start({ snippetId: "s-two-cap", level: "large", spaceKey });
  assert.equal(resC.state, "capped");
  assert.equal(existsSync(join(recC, "lead-join.prompt.txt")), false);
  await store.load(scratchDir);
  assert.equal(store.stateFor(spaceKey, scratchDir).items.find((s) => s.id === "s-two-cap").text, "Two gatherers capped");
});

// ---- 26. Large combined lead cap (exhausted during plan OR exceeded during join) ---------------

test("Large enforces combined lead cap across lead-plan and lead-join, marking capped without altering snippet", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const { readTextFile, writeTextFile } = makeFileHost();
  const exec = makeExec();
  const store = createSnippetStore({ readTextFile, writeTextFile, exec });
  const spaceKey = "sp-large-leadcap";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-plan-cap", text: "Plan exhausts lead cap" }),
        createSnippet({ id: "s-join-cap", text: "Join exhausts remaining lead cap" }),
      ],
    },
  });

  const makeCtrl = (hcObj, harnessBin) => createEnhanceController({
    exec,
    hc: hcObj.hc,
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({
      enabled: true,
      isRemote: false,
      space: "sp1",
      spaceKey,
      spaceName: "demo",
      scratchDir,
      cwd,
      treeRoot: cwd,
      runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 10000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: hcObj.getTerminals,
    getPanes: () => hcObj.getTerminals().map((tm) => ({ pane: `p-${tm.address}`, terminal: tm.address })),
    runCommand: async (name, args) => {
      if (name === "pane.close") {
        const tm = hcObj.getTerminals().find((x) => `p-${x.address}` === args.pane);
        if (tm) hcObj.liveMap.delete(tm.address);
      }
      return { ok: true };
    },
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: harnessBin,
    pollIntervalMs: 25,
  });

  // Subcase A: lead-plan uses exactly 10000 (= caps.large -> remainingLeadCap === 0) -> capped, 0 gatherers launched!
  const cfgA = join(base, "leadcap-a.json");
  const recA = join(base, "rec-lca");
  writeFileSync(cfgA, JSON.stringify({
    recordDir: recA,
    "lead-plan": { tokens: 10000 },
  }), "utf8");
  const hcA = makeFakeHcRunner();
  t.after(() => hcA.cleanup());
  const resA = await makeCtrl(hcA, makeFakeLargeHarness(base, cfgA, "h-lca")).start({
    snippetId: "s-plan-cap",
    level: "large",
    spaceKey,
  });
  assert.equal(resA.state, "capped");
  assert.equal(existsSync(join(recA, "gatherer-1.prompt.txt")), false, "must not launch gatherers when remainingLeadCap <= 0");
  assert.equal([...hcA.liveMap.values()].length, 1, "lead-plan pane stays open when it exhausts lead cap");

  // Subcase B: lead-plan uses 6000 (remaining 4000), gatherers pass, lead-join emits 5000 (> 4000) -> capped!
  const cfgB = join(base, "leadcap-b.json");
  const recB = join(base, "rec-lcb");
  writeFileSync(cfgB, JSON.stringify({
    recordDir: recB,
    "lead-plan": { tokens: 6000 },
    "gatherer-1": { tokens: 7000 },
    "gatherer-2": { tokens: 7000 },
    "gatherer-3": { tokens: 7000 },
    "lead-join": { tokens: 5000 },
  }), "utf8");
  const hcB = makeFakeHcRunner();
  t.after(() => hcB.cleanup());
  const resB = await makeCtrl(hcB, makeFakeLargeHarness(base, cfgB, "h-lcb")).start({
    snippetId: "s-join-cap",
    level: "large",
    spaceKey,
  });
  assert.equal(resB.state, "capped");
  const joinReq = JSON.parse(readFileSync(join(resB.runDir, "lead-join", "request.json"), "utf8"));
  assert.equal(joinReq.token_cap, 4000);
  const remB = [...hcB.liveMap.values()];
  assert.equal(remB.length, 1);
  assert.equal(remB[0].labels[PART_LABEL], "lead-join");
  await store.load(scratchDir);
  assert.equal(store.stateFor(spaceKey, scratchDir).items.find((s) => s.id === "s-join-cap").text, "Join exhausts remaining lead cap");
  const mdPkts = existsSync(join(scratchDir, "packets"))
    ? readdirSync(join(scratchDir, "packets")).filter((f) => f.endsWith(".md"))
    : [];
  assert.equal(mdPkts.length, 0);
});

// ---- 27. Large Stop mid-run (plan, gather with 3 live panes, pending hc run + Retry Stop) ------

test("Large Stop mid-run persists cancellation, writes parent + per-part stop markers, kills process groups, writes 0 packets, and exposes Retry Stop on marker failure", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const { readTextFile, writeTextFile } = makeFileHost();
  const baseExec = makeExec();
  const store = createSnippetStore({ readTextFile, writeTextFile, exec: baseExec });
  const spaceKey = "sp-large-stop";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-stop-plan", text: "Stop during plan" }),
        createSnippet({ id: "s-stop-gather", text: "Stop during gather" }),
        createSnippet({ id: "s-stop-retry", text: "Stop while hc pending + retry" }),
      ],
    },
  });

  // Subcase A: Stop during plan
  const cfgA = join(base, "stop-plan.json");
  const pidPlan = join(base, "plan.pids");
  const readyPlan = join(base, "plan.ready");
  writeFileSync(cfgA, JSON.stringify({
    "lead-plan": { mode: "hang", pidFile: pidPlan, readyFile: readyPlan },
  }), "utf8");
  const hcA = makeFakeHcRunner();
  t.after(() => hcA.cleanup());

  const makeCtrl = (hcObj, harnessBin, execFn = baseExec) => createEnhanceController({
    exec: execFn,
    hc: hcObj.hc,
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({
      enabled: true,
      isRemote: false,
      space: "sp1",
      spaceKey,
      spaceName: "demo",
      scratchDir,
      cwd,
      treeRoot: cwd,
      runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 200000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: hcObj.getTerminals,
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: harnessBin,
    pollIntervalMs: 25,
  });

  const ctrlA = makeCtrl(hcA, makeFakeLargeHarness(base, cfgA, "h-stop-a"));
  const pA = ctrlA.start({ snippetId: "s-stop-plan", level: "large", spaceKey });
  await waitForFile(readyPlan);
  const stopResA = await ctrlA.stop({ snippetId: "s-stop-plan", spaceKey });
  assert.equal(stopResA.ok, true);
  const resA = await pA;
  assert.equal(resA.state, "stopped");
  assert.equal(existsSync(join(resA.runDir, "stop")), true);
  assert.equal(existsSync(join(resA.runDir, "lead-plan", "stop")), true);
  assert.equal(existsSync(join(resA.runDir, "gatherer-1")), false, "no gatherers after plan stop");
  for (const pid of readFileSync(pidPlan, "utf8").trim().split(/\s+/).map(Number)) {
    assert.equal(await waitForPidDead(pid), true, `plan process ${pid} must be terminated`);
  }

  // Subcase B: Stop during gather with ALL 3 gatherers live!
  const cfgB = join(base, "stop-gather.json");
  const pidsG = [1, 2, 3].map((n) => join(base, `g${n}.pids`));
  const readyG = [1, 2, 3].map((n) => join(base, `g${n}.ready`));
  writeFileSync(cfgB, JSON.stringify({
    "lead-plan": { tokens: 1000 },
    "gatherer-1": { mode: "hang", pidFile: pidsG[0], readyFile: readyG[0] },
    "gatherer-2": { mode: "hang", pidFile: pidsG[1], readyFile: readyG[1] },
    "gatherer-3": { mode: "hang", pidFile: pidsG[2], readyFile: readyG[2] },
  }), "utf8");
  const hcB = makeFakeHcRunner();
  t.after(() => hcB.cleanup());

  const ctrlB = makeCtrl(hcB, makeFakeLargeHarness(base, cfgB, "h-stop-b"));
  const pB = ctrlB.start({ snippetId: "s-stop-gather", level: "large", spaceKey });
  await Promise.all(readyG.map((f) => waitForFile(f)));
  const stopResB = await ctrlB.stop({ snippetId: "s-stop-gather", spaceKey });
  assert.equal(stopResB.ok, true);
  const resB = await pB;
  assert.equal(resB.state, "stopped");
  assert.equal(existsSync(join(resB.runDir, "stop")), true);
  for (const gId of ["gatherer-1", "gatherer-2", "gatherer-3"]) {
    assert.equal(existsSync(join(resB.runDir, gId, "stop")), true, `${gId} must have stop file`);
  }
  assert.equal(existsSync(join(resB.runDir, "lead-join")), false, "lead-join must never launch after gather stop");
  for (const pf of pidsG) {
    for (const pid of readFileSync(pf, "utf8").trim().split(/\s+/).map(Number)) {
      assert.equal(await waitForPidDead(pid), true, `gatherer process ${pid} must be terminated`);
    }
  }

  // Subcase C: Stop clicked while hc run is pending + stop-marker write fails once -> Retry Stop succeeds!
  const cfgC = join(base, "stop-retry.json");
  writeFileSync(cfgC, JSON.stringify({
    "lead-plan": { mode: "hang" },
  }), "utf8");
  let failStopWrite = true;
  const execFlakyStop = makeExec((cmd, args) => {
    if (cmd === "python3" && args[3] === CHAT_HELPER_ACTIONS.WRITE_STOP && failStopWrite) {
      return { code: 1, stdout: "", stderr: "simulated EIO writing stop marker\n" };
    }
    return undefined;
  });
  let notifyHcStarted;
  const hcStarted = new Promise((resolve) => { notifyHcStarted = resolve; });
  let releaseHc;
  const hcGate = new Promise((resolve) => { releaseHc = resolve; });
  const innerHcC = makeFakeHcRunner();
  t.after(() => innerHcC.cleanup());
  let gatedOnce = false;
  const gatedHcC = {
    ...innerHcC,
    hc: async (args) => {
      if (args[0] === "run" && !gatedOnce) {
        gatedOnce = true;
        notifyHcStarted();
        await hcGate;
      }
      return innerHcC.hc(args);
    },
  };

  const ctrlC = makeCtrl(gatedHcC, makeFakeLargeHarness(base, cfgC, "h-stop-c"), execFlakyStop);
  const pC = ctrlC.start({ snippetId: "s-stop-retry", level: "large", spaceKey });
  await hcStarted;

  const failedStop = await ctrlC.stop({ snippetId: "s-stop-retry", spaceKey });
  assert.equal(failedStop.ok, false);
  assert.equal(ctrlC.stateFor(spaceKey).runs["s-stop-retry"].stopFailed, true);

  releaseHc();
  // Wait for pane launch, then allow stop write and click Retry Stop!
  while (!ctrlC.stateFor(spaceKey).runs["s-stop-retry"]?.paneId) {
    await sleep(15);
  }
  assert.equal(ctrlC.stateFor(spaceKey).runs["s-stop-retry"].stopFailed, true);
  failStopWrite = false;
  const retryRes = await ctrlC.stop({ snippetId: "s-stop-retry", spaceKey });
  assert.equal(retryRes.ok, true);
  assert.equal(ctrlC.stateFor(spaceKey).runs["s-stop-retry"]?.stopFailed ?? false, false);

  const resC = await pC;
  assert.equal(resC.state, "stopped");
  await store.load(scratchDir);
  for (const [id, orig] of [
    ["s-stop-plan", "Stop during plan"],
    ["s-stop-gather", "Stop during gather"],
    ["s-stop-retry", "Stop while hc pending + retry"],
  ]) {
    assert.equal(store.stateFor(spaceKey, scratchDir).items.find((s) => s.id === id).text, orig);
  }
  const mdPkts = existsSync(join(scratchDir, "packets"))
    ? readdirSync(join(scratchDir, "packets")).filter((f) => f.endsWith(".md"))
    : [];
  assert.equal(mdPkts.length, 0, "stopped Large runs must publish 0 packets");
});

// ---- 28. Large edit-during-run (saved edit AND mid-read live draft) ----------------------------

test("Large edit-during-run (saved edit and mid-read live draft) preserves user edit and inserts result below", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const { readTextFile, writeTextFile } = makeFileHost();
  const exec = makeExec();
  const store = createSnippetStore({ readTextFile, writeTextFile, exec });
  const spaceKey = "sp-large-edit";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-saved-edit", text: "Original before saved edit" }),
        createSnippet({ id: "s-draft-edit", text: "Original before live draft" }),
      ],
    },
  });

  // Subcase A: saved edit during gather phase
  const cfgA = join(base, "edit-a.json");
  const g1Ready = join(base, "edit-g1.ready");
  const gRelease = join(base, "edit-g.release");
  writeFileSync(cfgA, JSON.stringify({
    "lead-plan": { tokens: 1000 },
    "gatherer-1": { tokens: 1000, readyFile: g1Ready, gateFile: gRelease },
    "gatherer-2": { tokens: 1000 },
    "gatherer-3": { tokens: 1000 },
    "lead-join": { tokens: 1000 },
  }), "utf8");
  const hcA = makeFakeHcRunner();
  t.after(() => hcA.cleanup());

  let liveDraftFlag = false;
  const ctrl = createEnhanceController({
    exec,
    hc: hcA.hc,
    readTextFile,
    writeTextFile,
    store,
    hasLiveDraft: ({ snippetId }) => liveDraftFlag && snippetId === "s-draft-edit",
    getContext: () => ({
      enabled: true,
      isRemote: false,
      space: "sp1",
      spaceKey,
      spaceName: "demo",
      scratchDir,
      cwd,
      treeRoot: cwd,
      runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 200000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: hcA.getTerminals,
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: makeFakeLargeHarness(base, cfgA, "h-edit-a"),
    pollIntervalMs: 25,
  });

  const pA = ctrl.start({ snippetId: "s-saved-edit", level: "large", spaceKey });
  await waitForFile(g1Ready);
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    op: { type: "update-text", id: "s-saved-edit", text: "User saved edit during Large" },
  });
  writeFileSync(gRelease, "go\n", "utf8");
  const resA = await pA;
  assert.equal(resA.ok, true);
  assert.equal(resA.mode, "inserted");
  assert.ok(resA.createdId);
  await store.load(scratchDir);
  const itemsA = store.stateFor(spaceKey, scratchDir).items;
  const idxA = itemsA.findIndex((s) => s.id === "s-saved-edit");
  assert.equal(itemsA[idxA].text, "User saved edit during Large");
  assert.equal(itemsA[idxA + 1].id, resA.createdId);
  assert.equal(itemsA[idxA + 1].text.split("\n").at(-1), `Packet: ${resA.packetPath}`);

  // Subcase B: unsaved mid-read live draft during lead-join finish
  liveDraftFlag = true;
  const resB = await ctrl.start({ snippetId: "s-draft-edit", level: "large", spaceKey });
  assert.equal(resB.ok, true);
  assert.equal(resB.mode, "inserted");
  await store.load(scratchDir);
  const itemsB = store.stateFor(spaceKey, scratchDir).items;
  const idxB = itemsB.findIndex((s) => s.id === "s-draft-edit");
  assert.equal(itemsB[idxB].text, "Original before live draft");
  assert.equal(itemsB[idxB + 1].id, resB.createdId);
});

// ---- 29. Large restart recovery across phases + idempotency + stopped/stale refusals -----------

test("Large restart recovery resumes cleanly across plan -> gather -> join once, rejects stopped runs and stale reloads", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const { readTextFile, writeTextFile } = makeFileHost();
  const exec = makeExec();
  const store = createSnippetStore({ readTextFile, writeTextFile, exec });
  const spaceKey = "sp-large-rec";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-rec-plan", text: "Recover from done lead-plan" }),
        createSnippet({ id: "s-rec-stop", text: "Recover stopped lead-join" }),
      ],
    },
  });

  // Prepare a Large run whose lead-plan already finished `done` on disk BEFORE restart!
  const runId1 = "enh-l-rec-plan-1";
  const created1 = await createPrivateRunDir({ exec, scratchDir, cwd, runId: runId1 });
  assert.equal(created1.ok, true);
  const lpBegin = "<<<ENHANCE_PLAN_BEGIN_rec11111>>>";
  const lpEnd = "<<<ENHANCE_PLAN_END_rec11111>>>";
  const prepLp = await writePrivateRunPartFiles({
    exec,
    writeTextFile,
    runDir: created1.runDir,
    runDev: created1.runDev,
    runIno: created1.runIno,
    cwd: created1.cwd,
    partKey: "lead-plan",
    runtimeDir,
    requestObj: { harness: "claude", mode: "large", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude", web: false, token_cap: 20000, timeout_sec: 2400 },
    promptText: "plan prompt",
  });
  assert.equal(prepLp.ok, true);
  writeFileSync(
    join(prepLp.partDir, "result.txt"),
    `${lpBegin}\n${JSON.stringify({
      summary: "Recovered plan",
      gatherers: [
        { id: "gatherer-1", role: "scout", title: "Part 1", brief: "Inspect 1" },
        { id: "gatherer-2", role: "scout", title: "Part 2", brief: "Inspect 2" },
        { id: "gatherer-3", role: "researcher", title: "Part 3", brief: "Inspect 3" },
      ],
    })}\n${lpEnd}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  writeFileSync(
    join(prepLp.partDir, "state.json"),
    JSON.stringify({ state: "done", tokens: 2000, seconds: 1.1, result_path: join(prepLp.partDir, "result.txt") }),
    { encoding: "utf8", mode: 0o600 },
  );

  const pktName1 = "20261218-130000-recovered-large.md";
  const pktPath1 = join(scratchDir, "packets", pktName1);
  const planObj1 = {
    v: 1,
    runId: runId1,
    snippetId: "s-rec-plan",
    spaceId: "sp1",
    spaceKey,
    spaceName: "demo",
    startedAt: 1000,
    cap: 20000,
    timeoutSec: 2400,
    cwd: created1.cwd,
    treeRoot: created1.cwd,
    packetFileName: pktName1,
    packetPath: pktPath1,
    baseText: "Recover from done lead-plan",
    baseHash: null,
    baseLen: 27,
    scratchSummary: "",
    treeEntries: ["src/main.js"],
    treeTruncated: false,
    tickets: [],
    ticketNote: null,
    launch: { harness: "claude", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude" },
    phase: "plan",
    leadPlanTokens: 0,
    plan: null,
    parts: {
      "lead-plan": {
        dir: prepLp.partDir,
        dev: prepLp.partDev,
        ino: prepLp.partIno,
        paneId: "t-old-plan",
        launched: true,
        role: "lead",
        status: "running",
        tokens: 0,
        seconds: 0,
        beginTag: lpBegin,
        endTag: lpEnd,
        cap: 20000,
        reason: null,
      },
    },
  };
  assert.equal((await writePrivatePlanFile({
    exec,
    writeTextFile,
    runDir: created1.runDir,
    runDev: created1.runDev,
    runIno: created1.runIno,
    runtimeDir,
    planObj: planObj1,
  })).ok, true);

  await store.mutate({
    dir: scratchDir,
    spaceKey,
    op: {
      type: "enhance-start",
      id: "s-rec-plan",
      run: {
        id: runId1,
        level: "large",
        phase: "plan",
        spaceId: "sp1",
        startedAt: 1000,
        runDir: created1.runDir,
        runDev: created1.runDev,
        runIno: created1.runIno,
        paneId: "t-old-plan",
        partPanes: { "lead-plan": "t-old-plan" },
        packetPath: pktPath1,
        packetFileName: pktName1,
        baseText: "Recover from done lead-plan",
        cap: 20000,
      },
    },
  });

  // Also prepare a second Large run whose lead-join finished `done` on disk, BUT `<runDir>/stop` exists -> MUST refuse delivery!
  const runId2 = "enh-l-rec-stop-2";
  const created2 = await createPrivateRunDir({ exec, scratchDir, cwd, runId: runId2 });
  const prepLj = await writePrivateRunPartFiles({
    exec,
    writeTextFile,
    runDir: created2.runDir,
    runDev: created2.runDev,
    runIno: created2.runIno,
    cwd: created2.cwd,
    partKey: "lead-join",
    runtimeDir,
    requestObj: { harness: "claude", mode: "large", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude", web: false, token_cap: 15000, timeout_sec: 2400 },
    promptText: "join prompt",
  });
  const sB = "<<<ENHANCE_SNIPPET_BEGIN_st2222>>>";
  const sE = "<<<ENHANCE_SNIPPET_END_st2222>>>";
  const pB = "<<<ENHANCE_PACKET_BEGIN_st2222>>>";
  const pE = "<<<ENHANCE_PACKET_END_st2222>>>";
  const pktName2 = "20261218-130001-must-not-write.md";
  const pktPath2 = join(scratchDir, "packets", pktName2);
  writeFileSync(join(prepLj.partDir, "result.txt"), `${sB}\nSHOULD NOT APPLY\nPacket: ${pktPath2}\n${sE}\n${pB}\n# NO\n${pE}\n`, { encoding: "utf8", mode: 0o600 });
  writeFileSync(join(prepLj.partDir, "state.json"), JSON.stringify({ state: "done", tokens: 500, seconds: 1, result_path: join(prepLj.partDir, "result.txt") }), { encoding: "utf8", mode: 0o600 });
  writeFileSync(join(created2.runDir, "stop"), "stop\n", { encoding: "utf8", mode: 0o600 });
  await writePrivatePlanFile({
    exec,
    writeTextFile,
    runDir: created2.runDir,
    runDev: created2.runDev,
    runIno: created2.runIno,
    runtimeDir,
    planObj: {
      v: 1,
      runId: runId2,
      snippetId: "s-rec-stop",
      spaceId: "sp1",
      spaceKey,
      spaceName: "demo",
      startedAt: 1000,
      cap: 20000,
      timeoutSec: 2400,
      cwd: created2.cwd,
      treeRoot: created2.cwd,
      packetFileName: pktName2,
      packetPath: pktPath2,
      baseText: "Recover stopped lead-join",
      launch: { harness: "claude", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude" },
      phase: "join",
      leadPlanTokens: 1000,
      plan: { summary: "S", gatherers: [] },
      parts: {
        "lead-join": {
          dir: prepLj.partDir,
          dev: prepLj.partDev,
          ino: prepLj.partIno,
          paneId: null,
          launched: true,
          role: "lead",
          status: "running",
          tokens: 0,
          seconds: 0,
          snippetBeginTag: sB,
          snippetEndTag: sE,
          packetBeginTag: pB,
          packetEndTag: pE,
          cap: 19000,
          reason: null,
        },
      },
    },
  });
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    op: {
      type: "enhance-start",
      id: "s-rec-stop",
      run: {
        id: runId2,
        level: "large",
        phase: "join",
        spaceId: "sp1",
        startedAt: 1000,
        runDir: created2.runDir,
        runDev: created2.runDev,
        runIno: created2.runIno,
        packetPath: pktPath2,
        packetFileName: pktName2,
        baseText: "Recover stopped lead-join",
        cap: 20000,
      },
    },
  });

  const cfg = join(base, "rec-cfg.json");
  writeFileSync(cfg, JSON.stringify({
    "gatherer-1": { tokens: 1200 },
    "gatherer-2": { tokens: 1200 },
    "gatherer-3": { tokens: 1200 },
    "lead-join": { tokens: 2000 },
  }), "utf8");
  const hcRec = makeFakeHcRunner();
  t.after(() => hcRec.cleanup());
  // Seed the exited lead-plan terminal so recovery verifies & closes it cleanly.
  hcRec.liveMap.set("t-old-plan", {
    address: "t-old-plan",
    state: "finished",
    labels: { "herdr.space": "sp1", [RUN_LABEL]: runId1, [PART_LABEL]: "lead-plan" },
  });

  const ctrl = createEnhanceController({
    exec,
    hc: hcRec.hc,
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({ enabled: true, isRemote: false, space: "sp1", spaceKey, scratchDir, runtimeDir }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: hcRec.getTerminals,
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: makeFakeLargeHarness(base, cfg, "h-rec"),
    pollIntervalMs: 25,
  });

  const rec = await ctrl.recoverRuns({ scratchDir });
  assert.equal(rec.ok, true);
  assert.equal(rec.recovered, 2);
  const outcomes = await Promise.all(rec.resumed);
  const okOut = outcomes.find((o) => o.runId === runId1);
  const stopOut = outcomes.find((o) => o.runId === runId2);
  assert.equal(okOut.ok, true);
  assert.equal(okOut.state, "done");
  assert.equal(existsSync(pktPath1), true);
  assert.equal(hcRec.liveMap.has("t-old-plan"), false, "old lead-plan pane must be closed on recovery");
  assert.equal(stopOut.state, "stopped");
  assert.equal(existsSync(pktPath2), false, "stopped Large run must NOT write packet");

  // Second recovery must be a clean no-op (single idempotent delivery)!
  const rec2 = await ctrl.recoverRuns({ scratchDir });
  assert.equal(rec2.ok, true);
  assert.equal(rec2.recovered, 0);
  await store.load(scratchDir);
  const items = store.stateFor(spaceKey, scratchDir).items;
  assert.equal(items.find((s) => s.id === "s-rec-plan").text.split("\n").at(-1), `Packet: ${pktPath1}`);
  assert.equal(items.find((s) => s.id === "s-rec-stop").text, "Recover stopped lead-join");

  // Stale reload rejection on recoverRuns: store returning stale:true on every attempt must abort cleanly!
  const staleStore = {
    load: async () => ({ ok: true, stale: true, changed: false }),
    drain: async () => {},
    runningSnippets: () => [],
    stateFor: () => ({ items: [], loaded: false, error: null }),
  };
  const staleCtrl = createEnhanceController({
    exec,
    hc: hcRec.hc,
    readTextFile,
    writeTextFile,
    store: staleStore,
    getContext: () => ({ enabled: true, isRemote: false, space: "sp1", spaceKey, scratchDir, runtimeDir }),
    runnerPath: () => EDITOR_RUN,
  });
  const staleRes = await staleCtrl.recoverRuns({ scratchDir });
  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.stale, true);
});

// ---- 30. Failure-path probes for Large private run-file helpers and part-label isolation -------

test("Large private run-file helpers and part-label pane cleanup refuse invalid part keys, symlinks, permission tampering, and mismatched part labels", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const { writeTextFile } = makeFileHost();
  const exec = makeExec();

  // 1. Valid parent run dir + invalid partKey refused.
  const created = await createPrivateRunDir({ exec, scratchDir, cwd, runId: "probe-lg-1" });
  assert.equal(created.ok, true);
  assert.equal(statSync(created.runDir).mode & 0o777, 0o700);

  const badPart = await writePrivateRunPartFiles({
    exec,
    writeTextFile,
    runDir: created.runDir,
    runDev: created.runDev,
    runIno: created.runIno,
    cwd: created.cwd,
    partKey: "../escape",
    runtimeDir,
    requestObj: { harness: "claude" },
    promptText: "hi",
  });
  assert.equal(badPart.ok, false);
  assert.match(badPart.error, /invalid part_key/i);

  // 2. Wrong dev/ino refused on writePrivatePlanFile and writePrivateRunPartFiles.
  const wrongIno = await writePrivatePlanFile({
    exec,
    writeTextFile,
    runDir: created.runDir,
    runDev: created.runDev,
    runIno: created.runIno + 999999,
    runtimeDir,
    planObj: { v: 1 },
  });
  assert.equal(wrongIno.ok, false);
  assert.match(wrongIno.error, /identity changed/i);

  // 3. Symlinked plan.json inside run_dir refused!
  const decoy = join(base, "decoy.json");
  writeFileSync(decoy, "secret", "utf8");
  symlinkSync(decoy, join(created.runDir, "plan.json"));
  const symPlan = await writePrivatePlanFile({
    exec,
    writeTextFile,
    runDir: created.runDir,
    runDev: created.runDev,
    runIno: created.runIno,
    runtimeDir,
    planObj: { v: 1 },
  });
  assert.equal(symPlan.ok, false);
  assert.match(symPlan.error, /symlink/i);
  assert.equal(readFileSync(decoy, "utf8"), "secret");

  // 4. Non-private (0755) run_dir refused!
  const created2 = await createPrivateRunDir({ exec, scratchDir, cwd, runId: "probe-lg-2" });
  chmodSync(created2.runDir, 0o755);
  const nonPrivate = await writePrivateRunPartFiles({
    exec,
    writeTextFile,
    runDir: created2.runDir,
    runDev: created2.runDev,
    runIno: created2.runIno,
    cwd: created2.cwd,
    partKey: "lead-plan",
    runtimeDir,
    requestObj: { harness: "claude" },
    promptText: "hi",
  });
  assert.equal(nonPrivate.ok, false);
  assert.match(nonPrivate.error, /not private/i);

  // 5. largePaneRunArgs rejects invalid part keys and remote spaceIds.
  assert.throws(() => largePaneRunArgs({ spaceId: "sp1", cwd, runId: "r1", partKey: "bad", runnerBin: EDITOR_RUN, partDir: created.runDir }));
  assert.throws(() => largePaneRunArgs({ spaceId: "vps/sp1", cwd, runId: "r1", partKey: "lead-plan", runnerBin: EDITOR_RUN, partDir: created.runDir }));

  // 6. Large aborts with 0 hc run calls when enhance-start fails, and closePartPane never closes/kills a terminal with mismatched tenant.editor.part!
  const { readTextFile } = makeFileHost();
  const hcCalls = [];
  const failStartCtrl = createEnhanceController({
    exec,
    hc: async (args) => { hcCalls.push(args); return { code: 0, stdout: '{"address":"t1"}', stderr: "" }; },
    readTextFile,
    writeTextFile,
    store: {
      load: async () => ({ ok: true, stale: false }),
      drain: async () => {},
      stateFor: () => ({ items: [createSnippet({ id: "s1", text: "Abort before hc" })], loaded: true, error: null }),
      mutate: async () => ({ ok: false, code: "size", error: "snippets.json would exceed 1 MiB" }),
    },
    getContext: () => ({
      enabled: true,
      isRemote: false,
      space: "sp1",
      spaceKey: "sp-abort",
      spaceName: "demo",
      scratchDir,
      cwd,
      treeRoot: cwd,
      runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 200000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    ensureRuntimeDir: async () => runtimeDir,
    runnerPath: () => EDITOR_RUN,
  });
  const abortRes = await failStartCtrl.start({ snippetId: "s1", level: "large", spaceKey: "sp-abort" });
  assert.equal(abortRes.ok, false);
  assert.equal(hcCalls.filter((a) => a[0] === "run").length, 0, "must abort with 0 hc run calls when enhance-start fails");

  // 7. Mid-gather restart recovery (1 already done, 1 failed, 1 live) + mismatched part-label protection:
  // A terminal with the same runId & spaceId but WRONG tenant.editor.part MUST NOT be closed when closing another part!
  const midStore = createSnippetStore({ readTextFile, writeTextFile, exec });
  const midSpace = "sp-large-mid-gather";
  await midStore.mutate({
    dir: scratchDir,
    spaceKey: midSpace,
    spaceName: "demo",
    op: { type: "prepend", items: [createSnippet({ id: "s-mid", text: "Mid-gather recovery test" })] },
  });
  const midRunId = "enh-l-mid-gather-1";
  const midCreated = await createPrivateRunDir({ exec, scratchDir, cwd, runId: midRunId });
  const g1B = "<<<ENHANCE_FINDINGS_BEGIN_midg1>>>";
  const g1E = "<<<ENHANCE_FINDINGS_END_midg1>>>";
  const g2B = "<<<ENHANCE_FINDINGS_BEGIN_midg2>>>";
  const g2E = "<<<ENHANCE_FINDINGS_END_midg2>>>";
  const g3B = "<<<ENHANCE_FINDINGS_BEGIN_midg3>>>";
  const g3E = "<<<ENHANCE_FINDINGS_END_midg3>>>";
  const baseReq = { harness: "claude", mode: "large", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude", web: false, token_cap: 20000, timeout_sec: 2400 };
  const pG1 = await writePrivateRunPartFiles({ exec, writeTextFile, runDir: midCreated.runDir, runDev: midCreated.runDev, runIno: midCreated.runIno, cwd: midCreated.cwd, partKey: "gatherer-1", runtimeDir, requestObj: baseReq, promptText: "g1" });
  const pG2 = await writePrivateRunPartFiles({ exec, writeTextFile, runDir: midCreated.runDir, runDev: midCreated.runDev, runIno: midCreated.runIno, cwd: midCreated.cwd, partKey: "gatherer-2", runtimeDir, requestObj: baseReq, promptText: "g2" });
  const pG3 = await writePrivateRunPartFiles({ exec, writeTextFile, runDir: midCreated.runDir, runDev: midCreated.runDev, runIno: midCreated.runIno, cwd: midCreated.cwd, partKey: "gatherer-3", runtimeDir, requestObj: baseReq, promptText: "g3" });
  writeFileSync(join(pG1.partDir, "result.txt"), `${g1B}\nG1 facts\n${g1E}\n`, { encoding: "utf8", mode: 0o600 });
  writeFileSync(join(pG1.partDir, "state.json"), JSON.stringify({ state: "done", tokens: 900, seconds: 1, result_path: join(pG1.partDir, "result.txt") }), { encoding: "utf8", mode: 0o600 });
  writeFileSync(join(pG2.partDir, "state.json"), JSON.stringify({ state: "failed", tokens: 300, seconds: 1, error: "g2 failed" }), { encoding: "utf8", mode: 0o600 });
  // g3 starts live and finishes after recovery attaches!
  writeFileSync(join(pG3.partDir, "state.json"), JSON.stringify({ state: "running", tokens: 200, seconds: 0.5 }), { encoding: "utf8", mode: 0o600 });

  const midPktName = "20261218-131000-mid-gather.md";
  const midPktPath = join(scratchDir, "packets", midPktName);
  const midRecDir = join(base, "mid-rec");
  const midCfg = join(base, "mid-cfg.json");
  writeFileSync(midCfg, JSON.stringify({ recordDir: midRecDir, "lead-join": { tokens: 1500 } }), "utf8");
  const midPlanObj = {
    v: 1,
    runId: midRunId,
    snippetId: "s-mid",
    spaceId: "sp1",
    spaceKey: midSpace,
    spaceName: "demo",
    startedAt: 1000,
    cap: 20000,
    timeoutSec: 2400,
    cwd: midCreated.cwd,
    treeRoot: midCreated.cwd,
    packetFileName: midPktName,
    packetPath: midPktPath,
    baseText: "Mid-gather recovery test",
    launch: { harness: "claude", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude" },
    phase: "gather",
    leadPlanTokens: 1500,
    plan: {
      summary: "Mid gather plan",
      gatherers: [
        { id: "gatherer-1", role: "scout", title: "G1", brief: "Check 1" },
        { id: "gatherer-2", role: "scout", title: "G2", brief: "Check 2" },
        { id: "gatherer-3", role: "researcher", title: "G3", brief: "Check 3" },
      ],
    },
    parts: {
      "lead-plan": { status: "done", tokens: 1500, seconds: 1, paneId: null },
      "gatherer-1": { dir: pG1.partDir, dev: pG1.partDev, ino: pG1.partIno, paneId: "t-wrong-part", launched: true, role: "scout", title: "G1", status: "running", tokens: 0, seconds: 0, beginTag: g1B, endTag: g1E, cap: 20000 },
      "gatherer-2": { dir: pG2.partDir, dev: pG2.partDev, ino: pG2.partIno, paneId: "t-g2-failed", launched: true, role: "scout", title: "G2", status: "running", tokens: 0, seconds: 0, beginTag: g2B, endTag: g2E, cap: 20000 },
      "gatherer-3": { dir: pG3.partDir, dev: pG3.partDev, ino: pG3.partIno, paneId: "t-g3-live", launched: true, role: "researcher", title: "G3", status: "running", tokens: 200, seconds: 0.5, beginTag: g3B, endTag: g3E, cap: 20000 },
    },
  };
  assert.equal((await writePrivatePlanFile({ exec, writeTextFile, runDir: midCreated.runDir, runDev: midCreated.runDev, runIno: midCreated.runIno, runtimeDir, planObj: midPlanObj })).ok, true);
  await midStore.mutate({
    dir: scratchDir,
    spaceKey: midSpace,
    op: {
      type: "enhance-start",
      id: "s-mid",
      run: {
        id: midRunId,
        level: "large",
        phase: "gather",
        spaceId: "sp1",
        startedAt: 1000,
        runDir: midCreated.runDir,
        runDev: midCreated.runDev,
        runIno: midCreated.runIno,
        packetPath: midPktPath,
        packetFileName: midPktName,
        baseText: "Mid-gather recovery test",
        cap: 20000,
      },
    },
  });

  const midHc = makeFakeHcRunner();
  t.after(() => midHc.cleanup());
  // Point gatherer-1's stale paneId at a terminal actually labeled gatherer-2 (mismatched PART_LABEL) -> MUST NOT be closed!
  midHc.liveMap.set("t-wrong-part", {
    address: "t-wrong-part",
    state: "live",
    labels: { "herdr.space": "sp1", [RUN_LABEL]: midRunId, [PART_LABEL]: "gatherer-2" },
  });
  midHc.liveMap.set("t-g2-failed", {
    address: "t-g2-failed",
    state: "finished",
    labels: { "herdr.space": "sp1", [RUN_LABEL]: midRunId, [PART_LABEL]: "gatherer-2" },
  });
  midHc.liveMap.set("t-g3-live", {
    address: "t-g3-live",
    state: "live",
    labels: { "herdr.space": "sp1", [RUN_LABEL]: midRunId, [PART_LABEL]: "gatherer-3" },
  });

  let sawHcLsAllWithoutLabels = false;
  let sawHcGetVerify = false;
  const realShapeHc = async (args) => {
    const res = await midHc.hc(args);
    if (args[0] === "ls" && res?.code === 0) {
      if (args.includes("--all")) sawHcLsAllWithoutLabels = true;
      const rows = JSON.parse(res.stdout || "[]").map((r) => ({ address: r.address, state: r.state }));
      return { code: 0, stdout: JSON.stringify({ hidden_finished: 0, terminals: rows }), stderr: "" };
    }
    if (args[0] === "get" && res?.code === 0) sawHcGetVerify = true;
    return res;
  };

  const midCtrl = createEnhanceController({
    exec,
    hc: realShapeHc,
    readTextFile,
    writeTextFile,
    store: midStore,
    getContext: () => ({ enabled: true, isRemote: false, space: "sp1", spaceKey: midSpace, scratchDir, runtimeDir }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: () => [],
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: makeFakeLargeHarness(base, midCfg, "h-mid-rec"),
    pollIntervalMs: 25,
  });

  const midRec = await midCtrl.recoverRuns({ scratchDir });
  assert.equal(midRec.ok, true);
  assert.equal(midRec.recovered, 1);

  // Now complete gatherer-3 on disk so the recovered run transitions into lead-join!
  writeFileSync(join(pG3.partDir, "result.txt"), `${g3B}\nG3 live findings\n${g3E}\n`, { encoding: "utf8", mode: 0o600 });
  writeFileSync(join(pG3.partDir, "state.json"), JSON.stringify({ state: "done", tokens: 1100, seconds: 1.5, result_path: join(pG3.partDir, "result.txt") }), { encoding: "utf8", mode: 0o600 });

  const [midOut] = await Promise.all(midRec.resumed);
  assert.equal(midOut.ok, true);
  assert.equal(midOut.state, "done");
  assert.equal(sawHcLsAllWithoutLabels, true, "closePartPane must pass --all to hc ls when requireLive is false");
  assert.equal(sawHcGetVerify, true, "queryHcTerminalForRun must verify label-less hc ls rows via hc get");
  assert.equal(existsSync(midPktPath), true);
  assert.equal(midHc.liveMap.get("t-wrong-part")?.state, "live", "mismatched PART_LABEL terminal must NEVER be killed or closed");
  assert.equal(
    midHc.hcCalls.some((a) => (a[0] === "kill" || a[0] === "rm") && a[1] === "t-wrong-part"),
    false,
    "mismatched PART_LABEL terminal must never receive hc kill/rm",
  );
  assert.equal(midHc.liveMap.has("t-g2-failed"), true, "failed gatherer-2 pane must stay open");
  assert.equal(midHc.liveMap.get("t-g3-live")?.state, "finished", "succeeded gatherer-3 pane must be killed/closed");
  assert.equal(
    midHc.hcCalls.some((a) => (a[0] === "kill" || a[0] === "rm") && a[1] === "t-g3-live"),
    true,
    "succeeded gatherer-3 pane must receive hc kill/rm",
  );
  const midJoinPrompt = readFileSync(join(midRecDir, "lead-join.prompt.txt"), "utf8");
  assert.ok(midJoinPrompt.includes("G1 facts"));
  assert.ok(midJoinPrompt.includes("G3 live findings"));
  assert.ok(midJoinPrompt.includes("gatherer-2"));
});

// ---- 31. Step 8 Fix 1 (Finding 1): independent gatherer launch settlement & uncertain launch reconciliation

test("Step 8 Fix 1 Finding 1: rejected gatherer hc run settles independently, reconciles uncertain spawns, continues 2/3, and stops siblings on >=2 failures or Stop", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const { readTextFile, writeTextFile } = makeFileHost();
  const exec = makeExec();
  const store = createSnippetStore({ readTextFile, writeTextFile, exec });
  const spaceKey = "sp-fix1-f1";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-rej-one", text: "One gatherer hc run rejects" }),
        createSnippet({ id: "s-rej-spawned", text: "One gatherer rejects after spawn" }),
        createSnippet({ id: "s-rej-two", text: "Two gatherers reject, third hangs" }),
        createSnippet({ id: "s-rej-stop", text: "Stop during gated gatherer launches with one reject" }),
      ],
    },
  });

  const makeCtrl = (hcFn, hcObj, harnessBin) => createEnhanceController({
    exec,
    hc: hcFn,
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({
      enabled: true,
      isRemote: false,
      space: "sp1",
      spaceKey,
      spaceName: "demo",
      scratchDir,
      cwd,
      treeRoot: cwd,
      runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 20000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: hcObj.getTerminals,
    getPanes: () => hcObj.getTerminals().map((tm) => ({ pane: `p-${tm.address}`, terminal: tm.address })),
    runCommand: async (name, args) => {
      if (name === "pane.close") {
        const tm = hcObj.getTerminals().find((x) => `p-${x.address}` === args.pane);
        if (tm) hcObj.liveMap.delete(tm.address);
      }
      return { ok: true };
    },
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: harnessBin,
    pollIntervalMs: 25,
  });

  const partLabelOfArgs = (args) => {
    for (let i = 0; i < args.length - 1; i += 1) {
      if (args[i] === "--label" && args[i + 1].startsWith(`${PART_LABEL}=`)) {
        return args[i + 1].slice(PART_LABEL.length + 1);
      }
    }
    return null;
  };

  // Subcase A: gatherer-2 hc run rejects (never spawns); gatherer-1 & gatherer-3 succeed -> 2/3 continuation!
  const cfgA = join(base, "f1-a.json");
  const recA = join(base, "f1-rec-a");
  writeFileSync(cfgA, JSON.stringify({
    recordDir: recA,
    "lead-plan": { tokens: 1000 },
    "gatherer-1": { tokens: 1000 },
    "gatherer-3": { tokens: 1000 },
    "lead-join": { tokens: 1500 },
  }), "utf8");
  const hcA = makeFakeHcRunner();
  t.after(() => hcA.cleanup());
  const wrappedHcA = async (args) => {
    if (args[0] === "run" && partLabelOfArgs(args) === "gatherer-2") {
      throw new Error("hc command timed out for gatherer-2");
    }
    return hcA.hc(args);
  };
  const resA = await makeCtrl(wrappedHcA, hcA, makeFakeLargeHarness(base, cfgA, "h-f1-a")).start({
    snippetId: "s-rej-one",
    level: "large",
    spaceKey,
  });
  assert.equal(resA.ok, true, `2/3 continuation after rejected launch failed: ${resA.error}`);
  assert.equal(resA.state, "done");
  assert.ok(resA.packetPath && existsSync(resA.packetPath));
  const joinPromptA = readFileSync(join(recA, "lead-join.prompt.txt"), "utf8");
  assert.ok(joinPromptA.includes("## Incomplete gatherer notice"));
  assert.ok(joinPromptA.includes("gatherer-2"));
  assert.equal(hcA.liveMap.size, 0, "all succeeded siblings and lead panes must close cleanly");

  // Subcase B: gatherer-1 hc run spawns in core THEN rejects -> uncertain launch reconciles to live terminal (3/3)!
  const cfgB = join(base, "f1-b.json");
  const recB = join(base, "f1-rec-b");
  writeFileSync(cfgB, JSON.stringify({
    recordDir: recB,
    "lead-plan": { tokens: 1000 },
    "gatherer-1": { tokens: 1000 },
    "gatherer-2": { tokens: 1000 },
    "gatherer-3": { tokens: 1000 },
    "lead-join": { tokens: 1500 },
  }), "utf8");
  const hcB = makeFakeHcRunner();
  t.after(() => hcB.cleanup());
  const wrappedHcB = async (args) => {
    if (args[0] === "run" && partLabelOfArgs(args) === "gatherer-1") {
      await hcB.hc(args);
      throw new Error("hc timed out after spawning gatherer-1");
    }
    return hcB.hc(args);
  };
  const resB = await makeCtrl(wrappedHcB, hcB, makeFakeLargeHarness(base, cfgB, "h-f1-b")).start({
    snippetId: "s-rej-spawned",
    level: "large",
    spaceKey,
  });
  assert.equal(resB.ok, true, `uncertain launch reconciliation failed: ${resB.error}`);
  assert.equal(resB.state, "done");
  const joinPromptB = readFileSync(join(recB, "lead-join.prompt.txt"), "utf8");
  assert.equal(joinPromptB.includes("## Incomplete gatherer notice"), false, "reconciled gatherer-1 must count as 3/3");
  assert.ok(joinPromptB.includes("Verified facts from gatherer-1"));
  assert.equal(hcB.liveMap.size, 0, "reconciled gatherer-1 pane must also close on done");

  // Subcase C: gatherer-1 & gatherer-2 reject; gatherer-3 launches live (hang) -> stops gatherer-3 cleanly, reports failed (not Stopped by user)!
  const cfgC = join(base, "f1-c.json");
  const recC = join(base, "f1-rec-c");
  const g3PidsC = join(base, "f1-c-g3.pids");
  writeFileSync(cfgC, JSON.stringify({
    recordDir: recC,
    "lead-plan": { tokens: 1000 },
    "gatherer-3": { mode: "hang", pidFile: g3PidsC },
  }), "utf8");
  const hcC = makeFakeHcRunner();
  t.after(() => hcC.cleanup());
  const wrappedHcC = async (args) => {
    const pk = args[0] === "run" ? partLabelOfArgs(args) : null;
    if (pk === "gatherer-1" || pk === "gatherer-2") {
      throw new Error(`hc command error launching ${pk}`);
    }
    return hcC.hc(args);
  };
  const resC = await makeCtrl(wrappedHcC, hcC, makeFakeLargeHarness(base, cfgC, "h-f1-c")).start({
    snippetId: "s-rej-two",
    level: "large",
    spaceKey,
  });
  assert.equal(resC.ok, false);
  assert.equal(resC.state, "failed");
  assert.doesNotMatch(resC.error || "", /Stopped by user/i);
  assert.equal(existsSync(join(resC.runDir, "gatherer-3", "stop")), true, "sibling gatherer-3 must receive stop marker");
  assert.equal(existsSync(join(resC.runDir, "stop")), false, "internal >=2 failure cleanup must not write parent stop marker");
  assert.equal(existsSync(join(recC, "lead-join.prompt.txt")), false);
  if (existsSync(g3PidsC)) {
    for (const pid of readFileSync(g3PidsC, "utf8").trim().split(/\s+/).map(Number)) {
      assert.equal(await waitForPidDead(pid), true, `sibling gatherer-3 pid ${pid} must not be orphaned`);
    }
  }

  // Subcase D: User Stop arrives while gatherer launches are in flight (g1 rejects, g2 & g3 hang) -> stops both siblings before exit!
  const cfgD = join(base, "f1-d.json");
  const g2PidsD = join(base, "f1-d-g2.pids");
  const g3PidsD = join(base, "f1-d-g3.pids");
  writeFileSync(cfgD, JSON.stringify({
    "lead-plan": { tokens: 1000 },
    "gatherer-2": { mode: "hang", pidFile: g2PidsD },
    "gatherer-3": { mode: "hang", pidFile: g3PidsD },
  }), "utf8");
  const hcD = makeFakeHcRunner();
  t.after(() => hcD.cleanup());
  let gatherCallsSeen = 0;
  let notifyAllGatherersInFlight;
  const allGatherersInFlight = new Promise((resolve) => { notifyAllGatherersInFlight = resolve; });
  let releaseGatherLaunches;
  const gatherLaunchGate = new Promise((resolve) => { releaseGatherLaunches = resolve; });
  const wrappedHcD = async (args) => {
    const pk = args[0] === "run" ? partLabelOfArgs(args) : null;
    if (pk && pk.startsWith("gatherer-")) {
      gatherCallsSeen += 1;
      if (gatherCallsSeen === 3) notifyAllGatherersInFlight();
      await gatherLaunchGate;
      if (pk === "gatherer-1") throw new Error("hc error during gated stop");
    }
    return hcD.hc(args);
  };
  const ctrlD = makeCtrl(wrappedHcD, hcD, makeFakeLargeHarness(base, cfgD, "h-f1-d"));
  const pD = ctrlD.start({ snippetId: "s-rej-stop", level: "large", spaceKey });
  await allGatherersInFlight;
  const stopD = await ctrlD.stop({ snippetId: "s-rej-stop", spaceKey });
  assert.equal(stopD.ok, true);
  releaseGatherLaunches();
  const resD = await pD;
  assert.equal(resD.state, "stopped");
  assert.equal(existsSync(join(resD.runDir, "stop")), true);
  assert.equal(existsSync(join(resD.runDir, "gatherer-2", "stop")), true);
  assert.equal(existsSync(join(resD.runDir, "gatherer-3", "stop")), true);
  for (const pf of [g2PidsD, g3PidsD]) {
    if (existsSync(pf)) {
      for (const pid of readFileSync(pf, "utf8").trim().split(/\s+/).map(Number)) {
        assert.equal(await waitForPidDead(pid), true, `stopped sibling pid ${pid} must exit cleanly`);
      }
    }
  }
});

// ---- 32. Step 8 Fix 1 (Finding 2): Stop during Large recovery discovers parts before acknowledging Stop

test("Step 8 Fix 1 Finding 2: Stop pressed during Large recovery while plan.json load is delayed discovers verified part dirs, writes part stop markers before ok:true, and exposes retryable failure on discovery/write error", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const { readTextFile: baseReadTextFile, writeTextFile } = makeFileHost();
  const baseExec = makeExec();
  const store = createSnippetStore({ readTextFile: baseReadTextFile, writeTextFile, exec: baseExec });
  const spaceKey = "sp-fix1-f2";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: { type: "prepend", items: [createSnippet({ id: "s-rec-stop-delay", text: "Stop while plan.json load is blocked" })] },
  });

  const runId = "enh-l-rec-delay-1";
  const created = await createPrivateRunDir({ exec: baseExec, scratchDir, cwd, runId });
  assert.equal(created.ok, true);
  const cfgPath = join(base, "f2-cfg.json");
  const lpPids = join(base, "f2-lp.pids");
  const lpReady = join(base, "f2-lp.ready");
  writeFileSync(cfgPath, JSON.stringify({
    "lead-plan": { mode: "hang", pidFile: lpPids, readyFile: lpReady },
  }), "utf8");
  const harness = makeFakeLargeHarness(base, cfgPath, "h-f2");

  const lpBegin = "<<<ENHANCE_PLAN_BEGIN_f2delay>>>";
  const lpEnd = "<<<ENHANCE_PLAN_END_f2delay>>>";
  const prepLp = await writePrivateRunPartFiles({
    exec: baseExec,
    writeTextFile,
    runDir: created.runDir,
    runDev: created.runDev,
    runIno: created.runIno,
    cwd: created.cwd,
    partKey: "lead-plan",
    runtimeDir,
    requestObj: { harness: "claude", mode: "large", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude", web: false, token_cap: 20000, timeout_sec: 2400 },
    promptText: `${lpBegin}\nplan\n${lpEnd}\n`,
  });
  assert.equal(prepLp.ok, true);

  const pktName = "20261218-140000-f2-delay.md";
  const pktPath = join(scratchDir, "packets", pktName);
  assert.equal((await writePrivatePlanFile({
    exec: baseExec,
    writeTextFile,
    runDir: created.runDir,
    runDev: created.runDev,
    runIno: created.runIno,
    runtimeDir,
    planObj: {
      v: 1,
      runId,
      snippetId: "s-rec-stop-delay",
      spaceId: "sp1",
      spaceKey,
      spaceName: "demo",
      startedAt: 1000,
      cap: 20000,
      timeoutSec: 2400,
      cwd: created.cwd,
      treeRoot: created.cwd,
      packetFileName: pktName,
      packetPath: pktPath,
      baseText: "Stop while plan.json load is blocked",
      launch: { harness: "claude", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude" },
      phase: "plan",
      leadPlanTokens: 0,
      plan: null,
      parts: {
        "lead-plan": {
          dir: prepLp.partDir,
          dev: prepLp.partDev,
          ino: prepLp.partIno,
          paneId: "t-live-lp",
          launched: true,
          role: "lead",
          status: "running",
          tokens: 0,
          seconds: 0,
          beginTag: lpBegin,
          endTag: lpEnd,
          cap: 20000,
          reason: null,
        },
      },
    },
  })).ok, true);

  // Start a real live editor-run child watching lead-plan/stop BEFORE recovery starts!
  const hcF2 = makeFakeHcRunner();
  t.after(() => hcF2.cleanup());
  const spawnRes = await hcF2.hc(largePaneRunArgs({
    spaceId: "sp1",
    cwd: created.cwd,
    runId,
    partKey: "lead-plan",
    runnerBin: EDITOR_RUN,
    partDir: prepLp.partDir,
    testHarnessBin: harness,
  }));
  assert.equal(spawnRes.code, 0);
  const spawnedAddr = JSON.parse(spawnRes.stdout).address;
  await waitForFile(lpReady);

  await store.mutate({
    dir: scratchDir,
    spaceKey,
    op: {
      type: "enhance-start",
      id: "s-rec-stop-delay",
      run: {
        id: runId,
        level: "large",
        phase: "plan",
        spaceId: "sp1",
        startedAt: 1000,
        runDir: created.runDir,
        runDev: created.runDev,
        runIno: created.runIno,
        paneId: spawnedAddr,
        partPanes: { "lead-plan": spawnedAddr },
        packetPath: pktPath,
        packetFileName: pktName,
        baseText: "Stop while plan.json load is blocked",
        cap: 20000,
      },
    },
  });

  // Gate plan.json read so recovery pauses in phase === "recovering" with empty runRec.parts!
  let notifyPlanReadStarted;
  const planReadStarted = new Promise((resolve) => { notifyPlanReadStarted = resolve; });
  let releasePlanRead;
  const planReadGate = new Promise((resolve) => { releasePlanRead = resolve; });
  const gatedReadTextFile = async (p) => {
    if (p === join(created.runDir, "plan.json")) {
      notifyPlanReadStarted();
      await planReadGate;
    }
    return baseReadTextFile(p);
  };

  let failDiscovery = true;
  let failPartStopWrite = false;
  const flakyExec = makeExec((cmd, args) => {
    if (cmd === "python3" && args[3] === RUN_HELPER_ACTIONS.DISCOVER_RUN_PARTS && failDiscovery) {
      return { code: 1, stdout: "", stderr: "simulated part discovery failure\n" };
    }
    if (cmd === "python3" && args[3] === CHAT_HELPER_ACTIONS.WRITE_STOP && args[4] === prepLp.partDir && failPartStopWrite) {
      return { code: 1, stdout: "", stderr: "simulated part stop write EIO\n" };
    }
    return undefined;
  });

  const ctrl = createEnhanceController({
    exec: flakyExec,
    hc: hcF2.hc,
    readTextFile: gatedReadTextFile,
    writeTextFile,
    store,
    getContext: () => ({ enabled: true, isRemote: false, space: "sp1", spaceKey, spaceName: "demo", scratchDir, runtimeDir }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: hcF2.getTerminals,
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: harness,
    pollIntervalMs: 25,
  });

  const recPromise = ctrl.recoverRuns({ scratchDir });
  await planReadStarted;
  assert.equal(ctrl.stateFor(spaceKey).runs["s-rec-stop-delay"]?.phase, "recovering");

  // 1. Discovery failure while plan.json is delayed -> stop() returns ok:false and keeps Retry Stop clickable!
  const stopFail1 = await ctrl.stop({ snippetId: "s-rec-stop-delay", spaceKey });
  assert.equal(stopFail1.ok, false);
  assert.match(stopFail1.error, /discovery failure/i);
  assert.equal(ctrl.stateFor(spaceKey).runs["s-rec-stop-delay"].stopFailed, true);
  assert.equal(ctrl.stateFor(spaceKey).runs["s-rec-stop-delay"].stopping, false);

  // 2. Discovery succeeds, part stop marker write fails -> still returns ok:false with Retry Stop clickable!
  failDiscovery = false;
  failPartStopWrite = true;
  const stopFail2 = await ctrl.stop({ snippetId: "s-rec-stop-delay", spaceKey });
  assert.equal(stopFail2.ok, false);
  assert.match(stopFail2.error, /part stop write/i);
  assert.equal(ctrl.stateFor(spaceKey).runs["s-rec-stop-delay"].stopFailed, true);
  assert.equal(ctrl.stateFor(spaceKey).runs["s-rec-stop-delay"].stopping, false);
  assert.equal(existsSync(join(prepLp.partDir, "stop")), false);

  // 3. Retry Stop succeeds while plan.json read is STILL blocked: BOTH parent + part stop files exist BEFORE ok:true!
  failPartStopWrite = false;
  const stopOk = await ctrl.stop({ snippetId: "s-rec-stop-delay", spaceKey });
  assert.equal(stopOk.ok, true);
  assert.equal(ctrl.stateFor(spaceKey).runs["s-rec-stop-delay"].stopFailed, false);
  assert.equal(existsSync(join(created.runDir, "stop")), true);
  assert.equal(existsSync(join(prepLp.partDir, "stop")), true, "lead-plan/stop must be written before stop() returns ok:true");
  assert.equal(statSync(join(prepLp.partDir, "stop")).mode & 0o777, 0o600);

  // Running editor-run process group terminates EVEN BEFORE plan.json finishes loading!
  for (const pid of readFileSync(lpPids, "utf8").trim().split(/\s+/).map(Number)) {
    assert.equal(await waitForPidDead(pid), true, `lead-plan pid ${pid} must exit before plan.json unblocks`);
  }

  // Now unblock plan.json -> recovery finishes cleanly as stopped with 0 packets written!
  releasePlanRead();
  const rec = await recPromise;
  assert.equal(rec.ok, true);
  const [res] = await Promise.all(rec.resumed);
  assert.equal(res.state, "stopped");
  assert.equal(existsSync(pktPath), false);
});

// ---- 33. Step 8 Fix 1 (Finding 3 & Hardening 8b): show() phase-matched partKey & fail-closed spaceId

test("Step 8 Fix 1 Finding 3 & 8b: show() focuses only the active phase's verified partKey (never a kept-open failed gatherer during join or unrelated part label) and recovery fails closed on missing spaceId", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const { readTextFile, writeTextFile } = makeFileHost();
  const exec = makeExec();
  const store = createSnippetStore({ readTextFile, writeTextFile, exec });
  const spaceKey = "sp-fix1-f3";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-show-join", text: "Show focuses lead-join during join" }),
        createSnippet({ id: "s-no-space", text: "Fail closed when spaceId missing" }),
      ],
    },
  });

  // Subcase A: gatherer-2 fails (pane kept open) while lead-join is live (gated); rogue/unlabeled terminals also exist!
  const cfg = join(base, "f3-cfg.json");
  const g1Ready = join(base, "f3-g1.ready");
  const g1Gate = join(base, "f3-g1.gate");
  const g3Ready = join(base, "f3-g3.ready");
  const joinReady = join(base, "f3-join.ready");
  const joinGate = join(base, "f3-join.gate");
  writeFileSync(cfg, JSON.stringify({
    "lead-plan": { tokens: 1000 },
    "gatherer-1": { mode: "fail" },
    "gatherer-2": { tokens: 1000, readyFile: g1Ready, gateFile: g1Gate },
    "gatherer-3": { tokens: 1000, readyFile: g3Ready, gateFile: g1Gate },
    "lead-join": { tokens: 1500, readyFile: joinReady, gateFile: joinGate },
  }), "utf8");

  const hcF3 = makeFakeHcRunner();
  t.after(() => hcF3.cleanup());
  const focusCmds = [];
  let extraTerminals = [];
  const getTerminalsOrdered = () => {
    // Deliberately put kept-open failed gatherer-1 and rogue terminals FIRST before live parts!
    const live = hcF3.getTerminals();
    const g1 = live.filter((tm) => tm.labels[PART_LABEL] === "gatherer-1");
    const rest = live.filter((tm) => tm.labels[PART_LABEL] !== "gatherer-1");
    return [...extraTerminals, ...g1, ...rest];
  };

  let notifyG1Failed;
  const g1FailedPromise = new Promise((resolve) => { notifyG1Failed = resolve; });
  const ctrl = createEnhanceController({
    exec,
    hc: hcF3.hc,
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({
      enabled: true,
      isRemote: false,
      space: "sp1",
      spaceKey,
      spaceName: "demo",
      scratchDir,
      cwd,
      treeRoot: cwd,
      runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 20000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: getTerminalsOrdered,
    getPanes: () => getTerminalsOrdered().map((tm) => ({ pane: `p-${tm.address}`, terminal: tm.address })),
    runCommand: async (name, args) => {
      focusCmds.push({ name, args });
      if (name === "pane.close") {
        const tm = hcF3.getTerminals().find((x) => `p-${x.address}` === args.pane);
        if (tm) hcF3.liveMap.delete(tm.address);
      }
      return { ok: true };
    },
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: makeFakeLargeHarness(base, cfg, "h-f3"),
    pollIntervalMs: 25,
    onChange: () => {
      const cur = ctrl.stateFor(spaceKey).runs["s-show-join"];
      if (cur?.phase === "gather" && cur?.stageLabel === "gatherers 1/3") {
        notifyG1Failed();
      }
    },
  });

  const runP = ctrl.start({ snippetId: "s-show-join", level: "large", spaceKey });
  await Promise.all([waitForFile(g1Ready), waitForFile(g3Ready)]);
  const activeRunId = ctrl.stateFor(spaceKey).runs["s-show-join"].runId;

  // Wait deterministically until gatherer-1 has recorded failed status in live terminals.
  const g1Term = hcF3.getTerminals().find((tm) => tm.labels[PART_LABEL] === "gatherer-1");
  const g2Term = hcF3.getTerminals().find((tm) => tm.labels[PART_LABEL] === "gatherer-2");
  assert.ok(g1Term && g2Term);
  extraTerminals = [
    { address: "t-rogue-part", state: "live", labels: { [RUN_LABEL]: activeRunId, [SPACE_LABEL]: "sp1", [PART_LABEL]: "unrelated-part" } },
    { address: "t-no-part", state: "live", labels: { [RUN_LABEL]: activeRunId, [SPACE_LABEL]: "sp1" } },
  ];

  // Wait deterministically via onChange until gatherer-1's failed outcome is recorded, then verify show() prefers live un-failed gatherer-2!
  await g1FailedPromise;
  const showGather = await ctrl.show({ snippetId: "s-show-join", spaceKey });
  assert.equal(showGather.ok, true);
  assert.equal(showGather.focused, "pane");
  assert.equal(showGather.paneId, g2Term.address, "during gather, show() must focus a live un-failed gatherer");

  // Release gatherers -> transition to join phase while gatherer-1's failed pane stays open!
  writeFileSync(g1Gate, "go\n", "utf8");
  await waitForFile(joinReady);
  const joinTerm = hcF3.getTerminals().find((tm) => tm.labels[PART_LABEL] === "lead-join");
  assert.ok(joinTerm);

  // During join: show() MUST focus lead-join ONLY (never kept-open failed gatherer-1, rogue-part, or missing part)!
  const showJoin = await ctrl.show({ snippetId: "s-show-join", spaceKey });
  assert.equal(showJoin.ok, true);
  assert.equal(showJoin.focused, "pane");
  assert.equal(showJoin.paneId, joinTerm.address, "during join, show() must focus lead-join, not failed gatherer-1 or rogue part");

  // If lead-join terminal is absent during join, show() MUST fall back to Editor tab (NEVER focus failed gatherer-1 or rogue-part)!
  const savedJoinEntry = hcF3.liveMap.get(joinTerm.address);
  hcF3.liveMap.delete(joinTerm.address);
  const showJoinFallback = await ctrl.show({ snippetId: "s-show-join", spaceKey });
  assert.equal(showJoinFallback.ok, true);
  assert.equal(showJoinFallback.focused, "tab");
  assert.equal(showJoinFallback.tabId, editorTabId("sp1"));
  hcF3.liveMap.set(joinTerm.address, savedJoinEntry);

  writeFileSync(joinGate, "go\n", "utf8");
  const res = await runP;
  assert.equal(res.ok, true);
  assert.equal(res.state, "done");

  // Subcase B (Hardening 8b): recoverRuns fails closed when spaceId cannot be resolved (never matches on tenant.editor.run alone)!
  const noSpRunId = "enh-l-nospace-1";
  const createdNoSp = await createPrivateRunDir({ exec, scratchDir, cwd, runId: noSpRunId });
  assert.equal(createdNoSp.ok, true);
  const prepNoSp = await writePrivateRunPartFiles({
    exec,
    writeTextFile,
    runDir: createdNoSp.runDir,
    runDev: createdNoSp.runDev,
    runIno: createdNoSp.runIno,
    cwd: createdNoSp.cwd,
    partKey: "lead-plan",
    runtimeDir,
    requestObj: { harness: "claude", mode: "large", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude", web: false, token_cap: 20000, timeout_sec: 2400 },
    promptText: "plan",
  });
  assert.equal(prepNoSp.ok, true);
  await writePrivatePlanFile({
    exec,
    writeTextFile,
    runDir: createdNoSp.runDir,
    runDev: createdNoSp.runDev,
    runIno: createdNoSp.runIno,
    runtimeDir,
    planObj: {
      v: 1,
      runId: noSpRunId,
      snippetId: "s-no-space",
      spaceId: null,
      spaceKey,
      spaceName: "demo",
      startedAt: 1000,
      cap: 20000,
      timeoutSec: 2400,
      cwd: createdNoSp.cwd,
      treeRoot: createdNoSp.cwd,
      packetFileName: "20261218-140500-nospace.md",
      packetPath: join(scratchDir, "packets", "20261218-140500-nospace.md"),
      baseText: "Fail closed when spaceId missing",
      launch: { harness: "claude", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude" },
      phase: "plan",
      leadPlanTokens: 0,
      plan: null,
      parts: {
        "lead-plan": { dir: prepNoSp.partDir, dev: prepNoSp.partDev, ino: prepNoSp.partIno, paneId: "t-other-sp", launched: true, role: "lead", status: "running", tokens: 0, seconds: 0, cap: 20000 },
      },
    },
  });
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    op: {
      type: "enhance-start",
      id: "s-no-space",
      run: {
        id: noSpRunId,
        level: "large",
        phase: "plan",
        spaceId: null,
        startedAt: 1000,
        runDir: createdNoSp.runDir,
        runDev: createdNoSp.runDev,
        runIno: createdNoSp.runIno,
        paneId: "t-other-sp",
        baseText: "Fail closed when spaceId missing",
        cap: 20000,
      },
    },
  });

  const otherSpaceHcCalls = [];
  const otherSpaceTerm = { address: "t-other-sp", state: "live", labels: { [RUN_LABEL]: noSpRunId, [SPACE_LABEL]: "other-space", [PART_LABEL]: "lead-plan" } };
  const noSpCtrl = createEnhanceController({
    exec,
    hc: async (args) => {
      otherSpaceHcCalls.push(args);
      return { code: 0, stdout: JSON.stringify([otherSpaceTerm]), stderr: "" };
    },
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({ enabled: true, isRemote: false, space: "", spaceKey, scratchDir, runtimeDir }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: () => [otherSpaceTerm],
    runnerPath: () => EDITOR_RUN,
  });
  const noSpRec = await noSpCtrl.recoverRuns({ scratchDir });
  assert.equal(noSpRec.ok, true);
  assert.equal(noSpRec.resumed.length, 0, "missing spaceId must fail closed without resuming Large pipeline");
  assert.equal(otherSpaceHcCalls.length, 0, "missing spaceId must not query or touch other-space terminals");
  await store.load(scratchDir);
  const noSpItem = store.stateFor(spaceKey, scratchDir).items.find((s) => s.id === "s-no-space");
  assert.equal(noSpItem.run.status, "failed");
  assert.match(noSpItem.run.reason, /Space ID/i);
});

// ---- 34. Step 8 Fix 1 (Finding 4 & Hardening 8a): refuse 0777 packets dir up front (allow 0775) + plan/discover hardening

test("Step 8 Fix 1 Finding 4 & 8a: createPrivateRunDir and writePrivateRunFiles refuse 0777 packets dir up front while allowing 0775, and discover/plan helpers fail closed cleanly", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const { writeTextFile } = makeFileHost();
  const exec = makeExec();

  const packetsDir = join(scratchDir, "packets");
  mkdirSync(packetsDir, { recursive: true, mode: 0o755 });
  chmodSync(packetsDir, 0o777);
  assert.equal(statSync(packetsDir).mode & 0o777, 0o777);

  // 1. Both createPrivateRunDir and writePrivateRunFiles MUST refuse 0777 BEFORE creating .runs!
  const badLarge = await createPrivateRunDir({ exec, scratchDir, cwd, runId: "enh-l-777" });
  assert.equal(badLarge.ok, false);
  assert.match(badLarge.error, /world-writable/i);
  assert.equal(existsSync(join(packetsDir, ".runs")), false, "must refuse 0777 before creating .runs");

  const badRunFiles = await writePrivateRunFiles({
    exec,
    writeTextFile,
    scratchDir,
    cwd,
    runId: "enh-m-777",
    runtimeDir,
    requestObj: { harness: "claude", mode: "medium" },
    promptText: "hi",
  });
  assert.equal(badRunFiles.ok, false);
  assert.match(badRunFiles.error, /world-writable/i);
  assert.equal(existsSync(join(packetsDir, ".runs")), false, "COMMIT_RUN_DIR_PY must refuse 0777 before creating .runs");

  // 2. Linux UPG 0775 MUST remain allowed for both!
  chmodSync(packetsDir, 0o775);
  assert.equal(statSync(packetsDir).mode & 0o777, 0o775);

  const okLarge = await createPrivateRunDir({ exec, scratchDir, cwd, runId: "enh-l-775" });
  assert.equal(okLarge.ok, true, `0775 packets dir must be allowed: ${okLarge.error}`);
  const okRunFiles = await writePrivateRunFiles({
    exec,
    writeTextFile,
    scratchDir,
    cwd,
    runId: "enh-m-775",
    runtimeDir,
    requestObj: { harness: "claude", mode: "medium" },
    promptText: "hi",
  });
  assert.equal(okRunFiles.ok, true, `0775 packets dir must be allowed for COMMIT_RUN_DIR_PY: ${okRunFiles.error}`);

  // 3. discoverPrivateRunParts verifies 0700 parts & plan.json, refusing tampered part modes, symlinks, and missing expected parts!
  const prepLp = await writePrivateRunPartFiles({
    exec,
    writeTextFile,
    runDir: okLarge.runDir,
    runDev: okLarge.runDev,
    runIno: okLarge.runIno,
    cwd: okLarge.cwd,
    partKey: "lead-plan",
    runtimeDir,
    requestObj: { harness: "claude", mode: "large" },
    promptText: "plan",
  });
  assert.equal(prepLp.ok, true);
  const discOk = await discoverPrivateRunParts({ exec, runDir: okLarge.runDir, runDev: okLarge.runDev, runIno: okLarge.runIno });
  assert.equal(discOk.ok, true);
  assert.equal(discOk.parts["lead-plan"]?.dir, prepLp.partDir);

  // Non-0700 part dir refused by discoverPrivateRunParts.
  chmodSync(prepLp.partDir, 0o755);
  const discBadMode = await discoverPrivateRunParts({ exec, runDir: okLarge.runDir, runDev: okLarge.runDev, runIno: okLarge.runIno });
  assert.equal(discBadMode.ok, false);
  assert.match(discBadMode.error, /0700/i);
  chmodSync(prepLp.partDir, 0o700);

  // Symlinked part dir refused by discoverPrivateRunParts.
  const decoyDir = join(base, "decoy-part");
  mkdirSync(decoyDir, { mode: 0o700 });
  symlinkSync(decoyDir, join(okLarge.runDir, "gatherer-1"));
  const discSym = await discoverPrivateRunParts({ exec, runDir: okLarge.runDir, runDev: okLarge.runDev, runIno: okLarge.runIno });
  assert.equal(discSym.ok, false);
  assert.match(discSym.error, /symlink/i);
  rmSync(join(okLarge.runDir, "gatherer-1"));

  // writePrivatePlanFile cleans up verified temp file and leaves 0 .plan.tmp.* when plan.json is a symlink.
  const decoyPlan = join(base, "decoy-plan.json");
  writeFileSync(decoyPlan, "untouched", "utf8");
  symlinkSync(decoyPlan, join(okLarge.runDir, "plan.json"));
  const symPlan = await writePrivatePlanFile({
    exec,
    writeTextFile,
    runDir: okLarge.runDir,
    runDev: okLarge.runDev,
    runIno: okLarge.runIno,
    runtimeDir,
    planObj: { v: 1 },
  });
  assert.equal(symPlan.ok, false);
  assert.match(symPlan.error, /symlink/i);
  assert.equal(readFileSync(decoyPlan, "utf8"), "untouched");
  assert.deepEqual(readdirSync(okLarge.runDir).filter((f) => f.startsWith(".plan.tmp.")), []);
});

// ---- 35. Step 8 Fix 1 (Finding 5 & Item 9.5): recovery during mid-preparation, live gather, and live join

test("Step 8 Fix 1 Finding 5: recovery safely reconciles unfinished part dirs without EEXIST, preserves already-launched dirs without overwriting, and resumes live gather and live join", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const { readTextFile, writeTextFile } = makeFileHost();
  const exec = makeExec();
  const store = createSnippetStore({ readTextFile, writeTextFile, exec });
  const spaceKey = "sp-fix1-f5";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-mid-prep", text: "Recover mid-prep unfinished + already-launched dirs" }),
        createSnippet({ id: "s-live-gather", text: "Recover during live gather" }),
        createSnippet({ id: "s-live-join", text: "Recover during live join" }),
      ],
    },
  });

  // 1. Direct writePrivateRunPartFiles checks: unfinished 0700 dir rewritten atomically; launched dir NEVER overwritten; bad modes/symlinks refused!
  const probeRun = await createPrivateRunDir({ exec, scratchDir, cwd, runId: "enh-l-f5-probe" });
  assert.equal(probeRun.ok, true);
  const g1Unfinished = join(probeRun.runDir, "gatherer-1");
  mkdirSync(g1Unfinished, { mode: 0o700 });
  writeFileSync(join(g1Unfinished, "request.json"), '{"stale":true}\n', { mode: 0o600 });
  const rewritten = await writePrivateRunPartFiles({
    exec,
    writeTextFile,
    runDir: probeRun.runDir,
    runDev: probeRun.runDev,
    runIno: probeRun.runIno,
    cwd: probeRun.cwd,
    partKey: "gatherer-1",
    runtimeDir,
    requestObj: { harness: "claude", mode: "large", fresh: true },
    promptText: "fresh prompt",
  });
  assert.equal(rewritten.ok, true);
  assert.equal(rewritten.alreadyPrepared, true);
  assert.equal(rewritten.alreadyLaunched, false);
  assert.equal(rewritten.dir, g1Unfinished);
  assert.equal(JSON.parse(readFileSync(join(g1Unfinished, "request.json"), "utf8")).fresh, true);
  assert.equal(readFileSync(join(g1Unfinished, "prompt.txt"), "utf8"), "fresh prompt");
  assert.equal(statSync(join(g1Unfinished, "request.json")).mode & 0o777, 0o600);
  assert.equal(statSync(join(g1Unfinished, "prompt.txt")).mode & 0o777, 0o600);

  // Now add state.json (launched artifact!) -> writePrivateRunPartFiles MUST NOT overwrite request.json or prompt.txt!
  writeFileSync(join(g1Unfinished, "state.json"), JSON.stringify({ state: "done", tokens: 500 }), { mode: 0o600 });
  const preserved = await writePrivateRunPartFiles({
    exec,
    writeTextFile,
    runDir: probeRun.runDir,
    runDev: probeRun.runDev,
    runIno: probeRun.runIno,
    cwd: probeRun.cwd,
    partKey: "gatherer-1",
    runtimeDir,
    requestObj: { harness: "claude", mode: "large", clobbered: true },
    promptText: "MUST NOT OVERWRITE",
  });
  assert.equal(preserved.ok, true);
  assert.equal(preserved.alreadyPrepared, true);
  assert.equal(preserved.alreadyLaunched, true);
  assert.equal(JSON.parse(readFileSync(join(g1Unfinished, "request.json"), "utf8")).fresh, true);
  assert.equal(readFileSync(join(g1Unfinished, "prompt.txt"), "utf8"), "fresh prompt");

  // Failure probes on existing part dir: 0755 mode, symlinked part dir, and symlinked prompt.txt refused!
  const g2BadMode = join(probeRun.runDir, "gatherer-2");
  mkdirSync(g2BadMode, { mode: 0o755 });
  chmodSync(g2BadMode, 0o755);
  const badModeRes = await writePrivateRunPartFiles({
    exec, writeTextFile, runDir: probeRun.runDir, runDev: probeRun.runDev, runIno: probeRun.runIno,
    cwd: probeRun.cwd, partKey: "gatherer-2", runtimeDir, requestObj: { harness: "claude" }, promptText: "x",
  });
  assert.equal(badModeRes.ok, false);
  assert.match(badModeRes.error, /0700/i);

  const symTarget = join(base, "sym-part-target");
  mkdirSync(symTarget, { mode: 0o700 });
  symlinkSync(symTarget, join(probeRun.runDir, "gatherer-3"));
  const symPartRes = await writePrivateRunPartFiles({
    exec, writeTextFile, runDir: probeRun.runDir, runDev: probeRun.runDev, runIno: probeRun.runIno,
    cwd: probeRun.cwd, partKey: "gatherer-3", runtimeDir, requestObj: { harness: "claude" }, promptText: "x",
  });
  assert.equal(symPartRes.ok, false);
  assert.match(symPartRes.error, /symlink/i);

  const ljDirProbe = join(probeRun.runDir, "lead-join");
  mkdirSync(ljDirProbe, { mode: 0o700 });
  const victimFile = join(base, "victim-prompt.txt");
  writeFileSync(victimFile, "safe", "utf8");
  symlinkSync(victimFile, join(ljDirProbe, "prompt.txt"));
  const symFileRes = await writePrivateRunPartFiles({
    exec, writeTextFile, runDir: probeRun.runDir, runDev: probeRun.runDev, runIno: probeRun.runIno,
    cwd: probeRun.cwd, partKey: "lead-join", runtimeDir, requestObj: { harness: "claude" }, promptText: "overwrite",
  });
  assert.equal(symFileRes.ok, false);
  assert.match(symFileRes.error, /symlink/i);
  assert.equal(readFileSync(victimFile, "utf8"), "safe");

  // 2. End-to-end recovery (a) mid-preparation:
  //    - gatherer-1 already exists with state.json (done) while plan.json still has dir: null -> MUST adopt without overwriting or relaunching!
  //    - gatherer-2 already exists with NO state.json (crashed mid-prep) while plan.json has dir: null -> MUST rewrite atomically without EEXIST!
  //    - lead-join dir ALSO pre-exists empty (crashed mid-prep) while plan.json has no lead-join entry -> MUST rewrite atomically without EEXIST!
  const runPrepId = "enh-l-midprep-1";
  const cPrep = await createPrivateRunDir({ exec, scratchDir, cwd, runId: runPrepId });
  assert.equal(cPrep.ok, true);
  const g1B = "<<<ENHANCE_FINDINGS_BEGIN_keepg1>>>";
  const g1E = "<<<ENHANCE_FINDINGS_END_keepg1>>>";
  const g1PrepDir = join(cPrep.runDir, "gatherer-1");
  mkdirSync(g1PrepDir, { mode: 0o700 });
  writeFileSync(join(g1PrepDir, "request.json"), JSON.stringify({ sentinel: "keep-g1" }) + "\n", { mode: 0o600 });
  writeFileSync(join(g1PrepDir, "prompt.txt"), `Original g1 prompt\n${g1B}\n${g1E}\n`, { mode: 0o600 });
  writeFileSync(join(g1PrepDir, "result.txt"), `${g1B}\nPreserved G1 findings from before crash\n${g1E}\n`, { mode: 0o600 });
  writeFileSync(join(g1PrepDir, "state.json"), JSON.stringify({ state: "done", tokens: 700, seconds: 1, result_path: join(g1PrepDir, "result.txt") }), { mode: 0o600 });

  // Pre-create unfinished gatherer-2/ and lead-join/ (no state.json) before plan.json records them!
  mkdirSync(join(cPrep.runDir, "gatherer-2"), { mode: 0o700 });
  writeFileSync(join(cPrep.runDir, "gatherer-2", "request.json"), '{"partial":true}\n', { mode: 0o600 });
  mkdirSync(join(cPrep.runDir, "lead-join"), { mode: 0o700 });

  const pktPrepName = "20261218-141000-midprep.md";
  const pktPrepPath = join(scratchDir, "packets", pktPrepName);
  await writePrivatePlanFile({
    exec, writeTextFile, runDir: cPrep.runDir, runDev: cPrep.runDev, runIno: cPrep.runIno, runtimeDir,
    planObj: {
      v: 1, runId: runPrepId, snippetId: "s-mid-prep", spaceId: "sp1", spaceKey, spaceName: "demo",
      startedAt: 1000, cap: 20000, timeoutSec: 2400, cwd: cPrep.cwd, treeRoot: cPrep.cwd,
      packetFileName: pktPrepName, packetPath: pktPrepPath, baseText: "Recover mid-prep unfinished + already-launched dirs",
      launch: { harness: "claude", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude" },
      phase: "gather", leadPlanTokens: 1000,
      plan: {
        summary: "Mid prep recovery",
        gatherers: [
          { id: "gatherer-1", role: "scout", title: "G1", brief: "Check 1" },
          { id: "gatherer-2", role: "scout", title: "G2", brief: "Check 2" },
          { id: "gatherer-3", role: "researcher", title: "G3", brief: "Check 3" },
        ],
      },
      parts: {
        "lead-plan": { status: "done", tokens: 1000, seconds: 1, paneId: null },
        "gatherer-1": { dir: null, dev: null, ino: null, paneId: null, launched: false, role: "scout", title: "G1", status: "pending", tokens: 0, seconds: 0, beginTag: null, endTag: null, cap: 20000, reason: null },
        "gatherer-2": { dir: null, dev: null, ino: null, paneId: null, launched: false, role: "scout", title: "G2", status: "pending", tokens: 0, seconds: 0, beginTag: null, endTag: null, cap: 20000, reason: null },
        "gatherer-3": { dir: null, dev: null, ino: null, paneId: null, launched: false, role: "researcher", title: "G3", status: "pending", tokens: 0, seconds: 0, beginTag: null, endTag: null, cap: 20000, reason: null },
      },
    },
  });
  await store.mutate({
    dir: scratchDir, spaceKey,
    op: {
      type: "enhance-start", id: "s-mid-prep",
      run: {
        id: runPrepId, level: "large", phase: "gather", spaceId: "sp1", startedAt: 1000,
        runDir: cPrep.runDir, runDev: cPrep.runDev, runIno: cPrep.runIno,
        packetPath: pktPrepPath, packetFileName: pktPrepName, baseText: "Recover mid-prep unfinished + already-launched dirs", cap: 20000,
      },
    },
  });

  // 3. End-to-end recovery (b) live gather AND (c) live join with real editor-run gated processes!
  const cfgRec = join(base, "f5-rec-cfg.json");
  const recRecDir = join(base, "f5-rec-records");
  const g3LiveReady = join(base, "f5-g3.ready");
  const g3LiveGate = join(base, "f5-g3.gate");
  const joinLiveReady = join(base, "f5-join.ready");
  const joinLiveGate = join(base, "f5-join.gate");
  writeFileSync(cfgRec, JSON.stringify({
    recordDir: recRecDir,
    "gatherer-2": { tokens: 900 },
    "gatherer-3": { tokens: 900 },
    "lead-join": { tokens: 1200 },
  }), "utf8");
  const cfgLiveG = join(base, "f5-liveg-cfg.json");
  writeFileSync(cfgLiveG, JSON.stringify({
    "gatherer-3": { tokens: 800, readyFile: g3LiveReady, gateFile: g3LiveGate },
  }), "utf8");
  const cfgLiveJ = join(base, "f5-livej-cfg.json");
  writeFileSync(cfgLiveJ, JSON.stringify({
    "lead-join": { tokens: 1100, readyFile: joinLiveReady, gateFile: joinLiveGate },
  }), "utf8");

  const spawnedByRun = [];
  const hcF5 = makeFakeHcRunner({
    onSpawn: ({ labels }) => {
      spawnedByRun.push({ runId: labels[RUN_LABEL], part: labels[PART_LABEL] });
    },
  });
  t.after(() => hcF5.cleanup());

  // Seed s-live-gather (g1 done, g2 done, g3 LIVE real editor-run!)
  const runLgId = "enh-l-liveg-1";
  const cLg = await createPrivateRunDir({ exec, scratchDir, cwd, runId: runLgId });
  const baseReq = { harness: "claude", mode: "large", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude", web: false, token_cap: 20000, timeout_sec: 2400 };
  const lg1 = await writePrivateRunPartFiles({ exec, writeTextFile, runDir: cLg.runDir, runDev: cLg.runDev, runIno: cLg.runIno, cwd: cLg.cwd, partKey: "gatherer-1", runtimeDir, requestObj: baseReq, promptText: "g1" });
  const lg2 = await writePrivateRunPartFiles({ exec, writeTextFile, runDir: cLg.runDir, runDev: cLg.runDev, runIno: cLg.runIno, cwd: cLg.cwd, partKey: "gatherer-2", runtimeDir, requestObj: baseReq, promptText: "g2" });
  const lg3B = "<<<ENHANCE_FINDINGS_BEGIN_lg3live>>>";
  const lg3E = "<<<ENHANCE_FINDINGS_END_lg3live>>>";
  const lg3 = await writePrivateRunPartFiles({ exec, writeTextFile, runDir: cLg.runDir, runDev: cLg.runDev, runIno: cLg.runIno, cwd: cLg.cwd, partKey: "gatherer-3", runtimeDir, requestObj: baseReq, promptText: `Gatherer: gatherer-3\n${lg3B}\n${lg3E}\n` });
  const lg1B = "<<<ENHANCE_FINDINGS_BEGIN_lg1>>>"; const lg1E = "<<<ENHANCE_FINDINGS_END_lg1>>>";
  const lg2B = "<<<ENHANCE_FINDINGS_BEGIN_lg2>>>"; const lg2E = "<<<ENHANCE_FINDINGS_END_lg2>>>";
  writeFileSync(join(lg1.partDir, "result.txt"), `${lg1B}\nLG1 facts\n${lg1E}\n`, { mode: 0o600 });
  writeFileSync(join(lg1.partDir, "state.json"), JSON.stringify({ state: "done", tokens: 600, seconds: 1, result_path: join(lg1.partDir, "result.txt") }), { mode: 0o600 });
  writeFileSync(join(lg2.partDir, "result.txt"), `${lg2B}\nLG2 facts\n${lg2E}\n`, { mode: 0o600 });
  writeFileSync(join(lg2.partDir, "state.json"), JSON.stringify({ state: "done", tokens: 600, seconds: 1, result_path: join(lg2.partDir, "result.txt") }), { mode: 0o600 });
  const lg3Spawn = await hcF5.hc(largePaneRunArgs({
    spaceId: "sp1", cwd: cLg.cwd, runId: runLgId, partKey: "gatherer-3", runnerBin: EDITOR_RUN,
    partDir: lg3.partDir, testHarnessBin: makeFakeLargeHarness(base, cfgLiveG, "h-f5-lg"),
  }));
  const lg3Addr = JSON.parse(lg3Spawn.stdout).address;
  await waitForFile(g3LiveReady);
  const pktLgName = "20261218-141001-liveg.md";
  const pktLgPath = join(scratchDir, "packets", pktLgName);
  await writePrivatePlanFile({
    exec, writeTextFile, runDir: cLg.runDir, runDev: cLg.runDev, runIno: cLg.runIno, runtimeDir,
    planObj: {
      v: 1, runId: runLgId, snippetId: "s-live-gather", spaceId: "sp1", spaceKey, spaceName: "demo",
      startedAt: 1000, cap: 20000, timeoutSec: 2400, cwd: cLg.cwd, treeRoot: cLg.cwd,
      packetFileName: pktLgName, packetPath: pktLgPath, baseText: "Recover during live gather",
      launch: { harness: "claude", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude" },
      phase: "gather", leadPlanTokens: 1000,
      plan: { summary: "Live gather", gatherers: [{ id: "gatherer-1", role: "scout", title: "1", brief: "1" }, { id: "gatherer-2", role: "scout", title: "2", brief: "2" }, { id: "gatherer-3", role: "researcher", title: "3", brief: "3" }] },
      parts: {
        "lead-plan": { status: "done", tokens: 1000, seconds: 1, paneId: null },
        "gatherer-1": { dir: lg1.partDir, dev: lg1.partDev, ino: lg1.partIno, paneId: null, launched: true, role: "scout", title: "1", status: "done", tokens: 600, seconds: 1, beginTag: lg1B, endTag: lg1E, cap: 20000 },
        "gatherer-2": { dir: lg2.partDir, dev: lg2.partDev, ino: lg2.partIno, paneId: null, launched: true, role: "scout", title: "2", status: "done", tokens: 600, seconds: 1, beginTag: lg2B, endTag: lg2E, cap: 20000 },
        "gatherer-3": { dir: lg3.partDir, dev: lg3.partDev, ino: lg3.partIno, paneId: lg3Addr, launched: true, role: "researcher", title: "3", status: "running", tokens: 0, seconds: 0, beginTag: lg3B, endTag: lg3E, cap: 20000 },
      },
    },
  });
  await store.mutate({
    dir: scratchDir, spaceKey,
    op: {
      type: "enhance-start", id: "s-live-gather",
      run: { id: runLgId, level: "large", phase: "gather", spaceId: "sp1", startedAt: 1000, runDir: cLg.runDir, runDev: cLg.runDev, runIno: cLg.runIno, paneId: lg3Addr, partPanes: { "gatherer-3": lg3Addr }, packetPath: pktLgPath, packetFileName: pktLgName, baseText: "Recover during live gather", cap: 20000 },
    },
  });

  // Seed s-live-join (lead-join LIVE real editor-run!)
  const runLjId = "enh-l-livej-1";
  const cLj = await createPrivateRunDir({ exec, scratchDir, cwd, runId: runLjId });
  const pktLjName = "20261218-141002-livej.md";
  const pktLjPath = join(scratchDir, "packets", pktLjName);
  const ljSB = "<<<ENHANCE_SNIPPET_BEGIN_ljlive>>>"; const ljSE = "<<<ENHANCE_SNIPPET_END_ljlive>>>";
  const ljPB = "<<<ENHANCE_PACKET_BEGIN_ljlive>>>"; const ljPE = "<<<ENHANCE_PACKET_END_ljlive>>>";
  const ljPart = await writePrivateRunPartFiles({
    exec, writeTextFile, runDir: cLj.runDir, runDev: cLj.runDev, runIno: cLj.runIno, cwd: cLj.cwd, partKey: "lead-join", runtimeDir,
    requestObj: baseReq, promptText: `Packet path: ${pktLjPath}\n${ljSB}\n${ljSE}\n${ljPB}\n${ljPE}\n`,
  });
  const ljSpawn = await hcF5.hc(largePaneRunArgs({
    spaceId: "sp1", cwd: cLj.cwd, runId: runLjId, partKey: "lead-join", runnerBin: EDITOR_RUN,
    partDir: ljPart.partDir, testHarnessBin: makeFakeLargeHarness(base, cfgLiveJ, "h-f5-lj"),
  }));
  const ljAddr = JSON.parse(ljSpawn.stdout).address;
  await waitForFile(joinLiveReady);
  await writePrivatePlanFile({
    exec, writeTextFile, runDir: cLj.runDir, runDev: cLj.runDev, runIno: cLj.runIno, runtimeDir,
    planObj: {
      v: 1, runId: runLjId, snippetId: "s-live-join", spaceId: "sp1", spaceKey, spaceName: "demo",
      startedAt: 1000, cap: 20000, timeoutSec: 2400, cwd: cLj.cwd, treeRoot: cLj.cwd,
      packetFileName: pktLjName, packetPath: pktLjPath, baseText: "Recover during live join",
      launch: { harness: "claude", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude" },
      phase: "join", leadPlanTokens: 1000, plan: { summary: "Live join", gatherers: [] },
      parts: {
        "lead-join": { dir: ljPart.partDir, dev: ljPart.partDev, ino: ljPart.partIno, paneId: ljAddr, launched: true, role: "lead", status: "running", tokens: 0, seconds: 0, snippetBeginTag: ljSB, snippetEndTag: ljSE, packetBeginTag: ljPB, packetEndTag: ljPE, cap: 19000 },
      },
    },
  });
  await store.mutate({
    dir: scratchDir, spaceKey,
    op: {
      type: "enhance-start", id: "s-live-join",
      run: { id: runLjId, level: "large", phase: "join", spaceId: "sp1", startedAt: 1000, runDir: cLj.runDir, runDev: cLj.runDev, runIno: cLj.runIno, paneId: ljAddr, partPanes: { "lead-join": ljAddr }, packetPath: pktLjPath, packetFileName: pktLjName, baseText: "Recover during live join", cap: 20000 },
    },
  });

  // Clear pre-seeded spawns so we can assert recovery launches ZERO duplicates for already-launched/live parts!
  spawnedByRun.length = 0;

  const ctrl = createEnhanceController({
    exec,
    hc: hcF5.hc,
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({ enabled: true, isRemote: false, space: "sp1", spaceKey, scratchDir, runtimeDir }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: hcF5.getTerminals,
    getPanes: () => hcF5.getTerminals().map((tm) => ({ pane: `p-${tm.address}`, terminal: tm.address })),
    runCommand: async (name, args) => {
      if (name === "pane.close") {
        const tm = hcF5.getTerminals().find((x) => `p-${x.address}` === args.pane);
        if (tm) hcF5.liveMap.delete(tm.address);
      }
      return { ok: true };
    },
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: makeFakeLargeHarness(base, cfgRec, "h-f5-rec"),
    pollIntervalMs: 25,
  });

  const rec = await ctrl.recoverRuns({ scratchDir });
  assert.equal(rec.ok, true);
  assert.equal(rec.recovered, 3);

  // Release both live gated panes!
  writeFileSync(g3LiveGate, "go\n", "utf8");
  writeFileSync(joinLiveGate, "go\n", "utf8");
  const outcomes = await Promise.all(rec.resumed);
  for (const out of outcomes) {
    assert.equal(out.ok, true, `recovery outcome for ${out.runId} failed: ${out.error}`);
    assert.equal(out.state, "done");
  }

  // Verify mid-prep run adopted g1 without overwriting or relaunching, and reconciled g2 & lead-join cleanly!
  assert.equal(JSON.parse(readFileSync(join(g1PrepDir, "request.json"), "utf8")).sentinel, "keep-g1");
  assert.deepEqual(
    spawnedByRun.filter((s) => s.runId === runPrepId).map((s) => s.part).sort(),
    ["gatherer-2", "gatherer-3", "lead-join"],
    "already-launched gatherer-1 must NOT be relaunched",
  );
  // Verify live-gather run did NOT relaunch gatherer-3, and live-join run did NOT relaunch lead-join!
  assert.deepEqual(
    spawnedByRun.filter((s) => s.runId === runLgId).map((s) => s.part),
    ["lead-join"],
    "live gatherer-3 must be attached, not relaunched",
  );
  assert.deepEqual(
    spawnedByRun.filter((s) => s.runId === runLjId),
    [],
    "live lead-join must be attached, not relaunched",
  );
  assert.equal(existsSync(pktPrepPath), true);
  assert.equal(existsSync(pktLgPath), true);
  assert.equal(existsSync(pktLjPath), true);
  assert.equal(hcF5.liveMap.size, 0, "all recovered succeeded panes must close cleanly");
});

// ---- 36. Step 8 Fix 1 (Finding 6): internal sibling abort reports capped/failed, NOT Stopped by user

test("Step 8 Fix 1 Finding 6: internal early-abort with 2 capped + 1 live gatherer reports capped (and 2 failed + 1 live reports failed), never Stopped by user", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const { readTextFile, writeTextFile } = makeFileHost();
  const exec = makeExec();
  const store = createSnippetStore({ readTextFile, writeTextFile, exec });
  const spaceKey = "sp-fix1-f6";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-int-cap", text: "Two capped plus one live gatherer" }),
        createSnippet({ id: "s-int-fail", text: "Two failed plus one live gatherer" }),
      ],
    },
  });

  const hcF6 = makeFakeHcRunner();
  t.after(() => hcF6.cleanup());

  const setupCase = async ({ snippetId, runId, g1State, g2State, tag }) => {
    const c = await createPrivateRunDir({ exec, scratchDir, cwd, runId });
    assert.equal(c.ok, true);
    const baseReq = { harness: "claude", mode: "large", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude", web: false, token_cap: 20000, timeout_sec: 2400 };
    const p1 = await writePrivateRunPartFiles({ exec, writeTextFile, runDir: c.runDir, runDev: c.runDev, runIno: c.runIno, cwd: c.cwd, partKey: "gatherer-1", runtimeDir, requestObj: baseReq, promptText: "g1" });
    const p2 = await writePrivateRunPartFiles({ exec, writeTextFile, runDir: c.runDir, runDev: c.runDev, runIno: c.runIno, cwd: c.cwd, partKey: "gatherer-2", runtimeDir, requestObj: baseReq, promptText: "g2" });
    const p3 = await writePrivateRunPartFiles({ exec, writeTextFile, runDir: c.runDir, runDev: c.runDev, runIno: c.runIno, cwd: c.cwd, partKey: "gatherer-3", runtimeDir, requestObj: baseReq, promptText: "Gatherer: gatherer-3\n<<<ENHANCE_FINDINGS_BEGIN_f6>>>\n<<<ENHANCE_FINDINGS_END_f6>>>\n" });

    writeFileSync(join(p1.partDir, "state.json"), JSON.stringify({ state: g1State, tokens: 20001, seconds: 2, error: g1State === "capped" ? "Token cap reached" : "g1 crashed" }), { mode: 0o600 });
    writeFileSync(join(p2.partDir, "state.json"), JSON.stringify({ state: g2State, tokens: 20002, seconds: 2, error: g2State === "capped" ? "Token cap reached" : "g2 crashed" }), { mode: 0o600 });

    const cfgP = join(base, `f6-${tag}.json`);
    const pidsP = join(base, `f6-${tag}.pids`);
    const readyP = join(base, `f6-${tag}.ready`);
    writeFileSync(cfgP, JSON.stringify({
      "gatherer-3": { mode: "hang", pidFile: pidsP, readyFile: readyP },
    }), "utf8");
    const spawn3 = await hcF6.hc(largePaneRunArgs({
      spaceId: "sp1", cwd: c.cwd, runId, partKey: "gatherer-3", runnerBin: EDITOR_RUN,
      partDir: p3.partDir, testHarnessBin: makeFakeLargeHarness(base, cfgP, `h-f6-${tag}`),
    }));
    const g3Addr = JSON.parse(spawn3.stdout).address;
    await waitForFile(readyP);

    const pktName = `20261218-142000-f6-${tag}.md`;
    const pktPath = join(scratchDir, "packets", pktName);
    await writePrivatePlanFile({
      exec, writeTextFile, runDir: c.runDir, runDev: c.runDev, runIno: c.runIno, runtimeDir,
      planObj: {
        v: 1, runId, snippetId, spaceId: "sp1", spaceKey, spaceName: "demo",
        startedAt: 1000, cap: 20000, timeoutSec: 2400, cwd: c.cwd, treeRoot: c.cwd,
        packetFileName: pktName, packetPath: pktPath, baseText: "orig",
        launch: { harness: "claude", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude" },
        phase: "gather", leadPlanTokens: 1000,
        plan: { summary: "F6", gatherers: [{ id: "gatherer-1", role: "scout", title: "1", brief: "1" }, { id: "gatherer-2", role: "scout", title: "2", brief: "2" }, { id: "gatherer-3", role: "researcher", title: "3", brief: "3" }] },
        parts: {
          "lead-plan": { status: "done", tokens: 1000, seconds: 1, paneId: null },
          "gatherer-1": { dir: p1.partDir, dev: p1.partDev, ino: p1.partIno, paneId: null, launched: true, role: "scout", title: "1", status: "running", tokens: 0, seconds: 0, cap: 20000 },
          "gatherer-2": { dir: p2.partDir, dev: p2.partDev, ino: p2.partIno, paneId: null, launched: true, role: "scout", title: "2", status: "running", tokens: 0, seconds: 0, cap: 20000 },
          "gatherer-3": { dir: p3.partDir, dev: p3.partDev, ino: p3.partIno, paneId: g3Addr, launched: true, role: "researcher", title: "3", status: "running", tokens: 0, seconds: 0, cap: 20000 },
        },
      },
    });
    await store.mutate({
      dir: scratchDir, spaceKey,
      op: {
        type: "enhance-start", id: snippetId,
        run: { id: runId, level: "large", phase: "gather", spaceId: "sp1", startedAt: 1000, runDir: c.runDir, runDev: c.runDev, runIno: c.runIno, paneId: g3Addr, partPanes: { "gatherer-3": g3Addr }, packetPath: pktPath, packetFileName: pktName, baseText: "orig", cap: 20000 },
      },
    });
    return { runDir: c.runDir, p3Dir: p3.partDir, pidsP, pktPath };
  };

  const capCase = await setupCase({ snippetId: "s-int-cap", runId: "enh-l-f6-cap", g1State: "capped", g2State: "capped", tag: "cap" });
  const failCase = await setupCase({ snippetId: "s-int-fail", runId: "enh-l-f6-fail", g1State: "failed", g2State: "failed", tag: "fail" });

  const ctrl = createEnhanceController({
    exec,
    hc: hcF6.hc,
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({ enabled: true, isRemote: false, space: "sp1", spaceKey, scratchDir, runtimeDir }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: hcF6.getTerminals,
    runnerPath: () => EDITOR_RUN,
    pollIntervalMs: 25,
  });

  const rec = await ctrl.recoverRuns({ scratchDir });
  assert.equal(rec.ok, true);
  assert.equal(rec.recovered, 2);
  const outcomes = await Promise.all(rec.resumed);
  const capOut = outcomes.find((o) => o.runId === "enh-l-f6-cap");
  const failOut = outcomes.find((o) => o.runId === "enh-l-f6-fail");

  // 2 capped + 1 internally-aborted live gatherer -> MUST report "capped", NOT "stopped" / "Stopped by user"!
  assert.equal(capOut.state, "capped");
  assert.doesNotMatch(capOut.error || "", /Stopped by user/i);
  assert.equal(existsSync(join(capCase.p3Dir, "stop")), true, "3rd live gatherer must be stopped internally");
  assert.equal(existsSync(join(capCase.runDir, "stop")), false, "parent runDir/stop must NOT be written on internal abort");
  assert.equal(existsSync(join(capCase.runDir, "lead-join")), false);
  for (const pid of readFileSync(capCase.pidsP, "utf8").trim().split(/\s+/).map(Number)) {
    assert.equal(await waitForPidDead(pid), true, `aborted gatherer-3 pid ${pid} must exit`);
  }

  // 2 failed + 1 internally-aborted live gatherer -> MUST report "failed", NOT "stopped" / "Stopped by user"!
  assert.equal(failOut.state, "failed");
  assert.doesNotMatch(failOut.error || "", /Stopped by user/i);
  assert.equal(existsSync(join(failCase.p3Dir, "stop")), true);
  assert.equal(existsSync(join(failCase.runDir, "stop")), false);
  assert.equal(existsSync(join(failCase.runDir, "lead-join")), false);
  for (const pid of readFileSync(failCase.pidsP, "utf8").trim().split(/\s+/).map(Number)) {
    assert.equal(await waitForPidDead(pid), true, `aborted gatherer-3 pid ${pid} must exit`);
  }

  await store.load(scratchDir);
  const items = store.stateFor(spaceKey, scratchDir).items;
  assert.equal(items.find((s) => s.id === "s-int-cap").run.status, "capped");
  assert.equal(items.find((s) => s.id === "s-int-cap").text, "Two capped plus one live gatherer");
  assert.equal(items.find((s) => s.id === "s-int-fail").run.status, "failed");
  assert.equal(items.find((s) => s.id === "s-int-fail").text, "Two failed plus one live gatherer");
});

// ---- 37. Step 8 Fix 2 (Finding 1): reconcile running state independently of pane visibility -----

test("Step 8 Fix 2 Finding 1: rejected launch with hidden pane and state.json running is monitored/stopped cleanly (never dropped), and absent state.json with events.jsonl writes stop defensively", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const { readTextFile, writeTextFile } = makeFileHost();
  const exec = makeExec();
  const store = createSnippetStore({ readTextFile, writeTextFile, exec });
  const spaceKey = "sp-fix2-f1";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-hid-done", text: "Hidden running gatherer finishes 3/3" }),
        createSnippet({ id: "s-hid-stop", text: "Hidden running gatherer stopped cleanly" }),
        createSnippet({ id: "s-ev-nostate", text: "Uncertain launch with events.jsonl only" }),
      ],
    },
  });

  const partLabelOfArgs = (args) => {
    for (let i = 0; i < args.length - 1; i += 1) {
      if (args[i] === "--label" && args[i + 1].startsWith(`${PART_LABEL}=`)) {
        return args[i + 1].slice(PART_LABEL.length + 1);
      }
    }
    return null;
  };
  const runDirOfArgs = (args) => {
    const idx = args.indexOf("--run-dir");
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : null;
  };

  async function waitForCondition(pred, label, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (!pred()) {
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for: ${label}`);
      await sleep(15);
    }
  }

  // Subcase A: gatherer-1 spawns real editor-run (file-gated), BOTH app & core lookups hide its pane,
  // and hc run rejects! gatherer-2 & gatherer-3 finish, yet run MUST wait for gatherer-1 (no early
  // delivery while gatherer-1 is still running), join 3/3 once released, and close pane when unhidden.
  const cfgA = join(base, "f2-1a.json");
  const recA = join(base, "f2-1a-rec");
  const g1ReadyA = join(base, "f2-1a-g1.ready");
  const g1GateA = join(base, "f2-1a-g1.gate");
  writeFileSync(cfgA, JSON.stringify({
    recordDir: recA,
    "lead-plan": { tokens: 1000 },
    "gatherer-1": { tokens: 1000, readyFile: g1ReadyA, gateFile: g1GateA },
    "gatherer-2": { tokens: 1000 },
    "gatherer-3": { tokens: 1000 },
    "lead-join": { tokens: 1500 },
  }), "utf8");

  const hcA = makeFakeHcRunner();
  t.after(() => hcA.cleanup());
  let hideG1A = false;
  let hiddenG1AddrA = null;
  let hiddenG1RecA = null;
  let g1PartDirA = null;
  const wrappedHcA = async (args) => {
    if (args[0] === "run" && partLabelOfArgs(args) === "gatherer-1") {
      g1PartDirA = runDirOfArgs(args);
      const res = await hcA.hc(args);
      hiddenG1AddrA = JSON.parse(res.stdout).address;
      await waitForFile(g1ReadyA);
      await waitForCondition(() => {
        const p = join(g1PartDirA, "state.json");
        if (!existsSync(p)) return false;
        try { return JSON.parse(readFileSync(p, "utf8")).state === "running"; } catch { return false; }
      }, "gatherer-1 state.json running");
      // Hide from BOTH app and core lookups before rejecting launch!
      hideG1A = true;
      hiddenG1RecA = hcA.liveMap.get(hiddenG1AddrA);
      hcA.liveMap.delete(hiddenG1AddrA);
      throw new Error("hc timed out after spawning gatherer-1");
    }
    if (hideG1A && args[0] === "get" && args[1] === hiddenG1AddrA) {
      return { code: 1, stdout: "", stderr: "not_found" };
    }
    return hcA.hc(args);
  };

  let notifyTwoDoneA;
  const twoDoneA = new Promise((resolve) => { notifyTwoDoneA = resolve; });
  let ctrlA = null;
  ctrlA = createEnhanceController({
    exec,
    hc: wrappedHcA,
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({
      enabled: true, isRemote: false, space: "sp1", spaceKey, spaceName: "demo",
      scratchDir, cwd, treeRoot: cwd, runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 20000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: () => hcA.getTerminals(),
    getPanes: () => hcA.getTerminals().map((tm) => ({ pane: `p-${tm.address}`, terminal: tm.address })),
    runCommand: async (name, args) => {
      if (name === "pane.close") {
        const tm = hcA.getTerminals().find((x) => `p-${x.address}` === args.pane);
        if (tm) hcA.liveMap.delete(tm.address);
      }
      return { ok: true };
    },
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: makeFakeLargeHarness(base, cfgA, "h-f2-1a"),
    pollIntervalMs: 25,
    onChange: () => {
      const cur = ctrlA?.stateFor(spaceKey)?.runs?.["s-hid-done"];
      if (cur?.phase === "gather" && cur?.stageLabel === "gatherers 2/3") {
        notifyTwoDoneA();
      }
    },
  });

  const runPA = ctrlA.start({ snippetId: "s-hid-done", level: "large", spaceKey });
  await twoDoneA;
  // While gatherer-1 is STILL held on its gate with hidden pane, run MUST remain active in gather (no delivery)!
  assert.equal(ctrlA.stateFor(spaceKey).runs["s-hid-done"]?.phase, "gather");
  assert.equal(existsSync(join(recA, "lead-join.prompt.txt")), false, "lead-join must not start while hidden gatherer-1 is running");
  assert.equal(JSON.parse(readFileSync(join(g1PartDirA, "state.json"), "utf8")).state, "running");

  // Unhide gatherer-1 before releasing gate to prove label-based pane cleanup also closes it on done.
  hideG1A = false;
  hcA.liveMap.set(hiddenG1AddrA, hiddenG1RecA);
  writeFileSync(g1GateA, "go\n", "utf8");

  const resA = await runPA;
  assert.equal(resA.ok, true, `hidden running gatherer should complete 3/3: ${resA.error}`);
  assert.equal(resA.state, "done");
  const joinPromptA = readFileSync(join(recA, "lead-join.prompt.txt"), "utf8");
  assert.equal(joinPromptA.includes("## Incomplete gatherer notice"), false, "reconciled hidden gatherer-1 must count as 3/3");
  assert.ok(joinPromptA.includes("Verified facts from gatherer-1"));
  assert.equal(hcA.liveMap.size, 0, "all succeeded panes including previously hidden gatherer-1 must close");
  assert.equal(JSON.parse(readFileSync(join(g1PartDirA, "state.json"), "utf8")).state, "done");

  // Subcase B: hidden running gatherer-1 stays hidden while user clicks Stop -> writes gatherer-1/stop & kills pg!
  const cfgB = join(base, "f2-1b.json");
  const g1ReadyB = join(base, "f2-1b-g1.ready");
  const g1PidsB = join(base, "f2-1b-g1.pids");
  writeFileSync(cfgB, JSON.stringify({
    "lead-plan": { tokens: 1000 },
    "gatherer-1": { mode: "hang", readyFile: g1ReadyB, pidFile: g1PidsB },
    "gatherer-2": { tokens: 1000 },
    "gatherer-3": { tokens: 1000 },
  }), "utf8");

  const hcB = makeFakeHcRunner();
  t.after(() => hcB.cleanup());
  let g1PartDirB = null;
  const wrappedHcB = async (args) => {
    if (args[0] === "run" && partLabelOfArgs(args) === "gatherer-1") {
      g1PartDirB = runDirOfArgs(args);
      const res = await hcB.hc(args);
      const addr = JSON.parse(res.stdout).address;
      await waitForFile(g1ReadyB);
      await waitForCondition(() => {
        const p = join(g1PartDirB, "state.json");
        if (!existsSync(p)) return false;
        try { return JSON.parse(readFileSync(p, "utf8")).state === "running"; } catch { return false; }
      }, "gatherer-1 subcase B state.json running");
      hcB.liveMap.delete(addr);
      throw new Error("hc timed out after spawning hidden gatherer-1");
    }
    return hcB.hc(args);
  };

  let notifyTwoDoneB;
  const twoDoneB = new Promise((resolve) => { notifyTwoDoneB = resolve; });
  let ctrlB = null;
  ctrlB = createEnhanceController({
    exec,
    hc: wrappedHcB,
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({
      enabled: true, isRemote: false, space: "sp1", spaceKey, spaceName: "demo",
      scratchDir, cwd, treeRoot: cwd, runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 20000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: () => hcB.getTerminals(),
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: makeFakeLargeHarness(base, cfgB, "h-f2-1b"),
    pollIntervalMs: 25,
    onChange: () => {
      const cur = ctrlB?.stateFor(spaceKey)?.runs?.["s-hid-stop"];
      if (cur?.phase === "gather" && cur?.stageLabel === "gatherers 2/3") {
        notifyTwoDoneB();
      }
    },
  });

  const runPB = ctrlB.start({ snippetId: "s-hid-stop", level: "large", spaceKey });
  await twoDoneB;
  const stopResB = await ctrlB.stop({ snippetId: "s-hid-stop", spaceKey });
  assert.equal(stopResB.ok, true);
  const resB = await runPB;
  assert.equal(resB.state, "stopped");
  assert.equal(existsSync(join(g1PartDirB, "stop")), true, "hidden running gatherer-1 must receive stop marker");
  for (const pid of readFileSync(g1PidsB, "utf8").trim().split(/\s+/).map(Number)) {
    assert.equal(await waitForPidDead(pid), true, `hidden gatherer-1 pid ${pid} must exit on Stop`);
  }

  // Subcase C: uncertain rejection with NO state.json but events.jsonl present -> writes <partDir>/stop defensively!
  const cfgC = join(base, "f2-1c.json");
  writeFileSync(cfgC, JSON.stringify({
    "lead-plan": { tokens: 1000 },
    "gatherer-1": { tokens: 1000 },
    "gatherer-3": { tokens: 1000 },
    "lead-join": { tokens: 1500 },
  }), "utf8");
  const hcC = makeFakeHcRunner();
  t.after(() => hcC.cleanup());
  let g2PartDirC = null;
  const wrappedHcC = async (args) => {
    if (args[0] === "run" && partLabelOfArgs(args) === "gatherer-2") {
      g2PartDirC = runDirOfArgs(args);
      writeFileSync(join(g2PartDirC, "events.jsonl"), '{"type":"assistant"}\n', { mode: 0o600 });
      throw new Error("hc rejected after creating events.jsonl without state.json");
    }
    return hcC.hc(args);
  };
  const ctrlC = createEnhanceController({
    exec,
    hc: wrappedHcC,
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({
      enabled: true, isRemote: false, space: "sp1", spaceKey, spaceName: "demo",
      scratchDir, cwd, treeRoot: cwd, runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 20000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: () => hcC.getTerminals(),
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: makeFakeLargeHarness(base, cfgC, "h-f2-1c"),
    pollIntervalMs: 25,
  });
  const resC = await ctrlC.start({ snippetId: "s-ev-nostate", level: "large", spaceKey });
  assert.equal(resC.ok, true);
  assert.equal(resC.state, "done");
  assert.equal(existsSync(join(g2PartDirC, "stop")), true, "defensive <partDir>/stop must be written when events.jsonl exists without state.json");
  assert.equal(statSync(join(g2PartDirC, "stop")).mode & 0o777, 0o600);
});

// ---- 38. Step 8 Fix 2 (Finding 2): incremental paneId persistence & never relaunch artifact dirs

test("Step 8 Fix 2 Finding 2: incremental paneId persistence while sibling launch is pending, and recovery adopts running/artifact gatherer and lead-join without duplicate launch", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const { readTextFile, writeTextFile } = makeFileHost();
  const exec = makeExec();
  const store = createSnippetStore({ readTextFile, writeTextFile, exec });
  const spaceKey = "sp-fix2-f2";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-inc-persist", text: "Incremental paneId persistence test" }),
        createSnippet({ id: "s-rec-g-run", text: "Recover pending gatherer with running state.json" }),
        createSnippet({ id: "s-rec-j-run", text: "Recover pending lead-join with running state.json" }),
        createSnippet({ id: "s-rec-g-ev", text: "Recover pending gatherer with events.jsonl only" }),
      ],
    },
  });

  const partLabelOfArgs = (args) => {
    for (let i = 0; i < args.length - 1; i += 1) {
      if (args[i] === "--label" && args[i + 1].startsWith(`${PART_LABEL}=`)) {
        return args[i + 1].slice(PART_LABEL.length + 1);
      }
    }
    return null;
  };
  async function waitForCondition(pred, label, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (!pred()) {
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for: ${label}`);
      await sleep(15);
    }
  }

  // Subcase A: Incremental paneId + launched:true persistence in plan.json AND snippets.json WHILE
  // sibling gatherer-2 hc run is STILL pending!
  const cfgA = join(base, "f2-2a.json");
  writeFileSync(cfgA, JSON.stringify({
    "lead-plan": { tokens: 1000 },
    "gatherer-1": { tokens: 1000 },
    "gatherer-2": { tokens: 1000 },
    "gatherer-3": { tokens: 1000 },
    "lead-join": { tokens: 1500 },
  }), "utf8");
  const hcA = makeFakeHcRunner();
  t.after(() => hcA.cleanup());
  let notifyG2Pending;
  const g2Pending = new Promise((resolve) => { notifyG2Pending = resolve; });
  let releaseG2;
  const g2Gate = new Promise((resolve) => { releaseG2 = resolve; });
  let g1AddrA = null;
  const wrappedHcA = async (args) => {
    const pk = args[0] === "run" ? partLabelOfArgs(args) : null;
    if (pk === "gatherer-2") {
      notifyG2Pending();
      await g2Gate;
    }
    const r = await hcA.hc(args);
    if (pk === "gatherer-1" && r.code === 0) {
      g1AddrA = JSON.parse(r.stdout).address;
    }
    return r;
  };
  const ctrlA = createEnhanceController({
    exec,
    hc: wrappedHcA,
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({
      enabled: true, isRemote: false, space: "sp1", spaceKey, spaceName: "demo",
      scratchDir, cwd, treeRoot: cwd, runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 20000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: hcA.getTerminals,
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: makeFakeLargeHarness(base, cfgA, "h-f2-2a"),
    pollIntervalMs: 25,
  });

  const pA = ctrlA.start({ snippetId: "s-inc-persist", level: "large", spaceKey });
  await g2Pending;
  // Wait until gatherer-1's paneId & launched:true are persisted to BOTH plan.json and snippets.json
  // while gatherer-2's hc run is STILL blocked!
  const runIdA = ctrlA.stateFor(spaceKey).runs["s-inc-persist"].runId;
  const planPathA = join(scratchDir, "packets", ".runs", runIdA, "plan.json");
  await waitForCondition(() => {
    if (!g1AddrA || !existsSync(planPathA)) return false;
    try {
      const pl = JSON.parse(readFileSync(planPathA, "utf8"));
      const sn = JSON.parse(readFileSync(storePathOf(scratchDir), "utf8"));
      const item = sn.spaces[spaceKey]?.snippets?.find((s) => s.id === "s-inc-persist");
      return pl.parts?.["gatherer-1"]?.launched === true
        && pl.parts?.["gatherer-1"]?.paneId === g1AddrA
        && item?.run?.partPanes?.["gatherer-1"] === g1AddrA;
    } catch { return false; }
  }, "incremental gatherer-1 paneId persistence while gatherer-2 pending");
  const planMidA = JSON.parse(readFileSync(planPathA, "utf8"));
  assert.equal(planMidA.parts["gatherer-1"].launched, true);
  assert.equal(planMidA.parts["gatherer-1"].paneId, g1AddrA);
  assert.equal(planMidA.parts["gatherer-2"].launched, false, "gatherer-2 must still be pending when gatherer-1 persisted");
  releaseG2();
  const resA = await pA;
  assert.equal(resA.ok, true);
  assert.equal(resA.state, "done");

  // Subcase B: Restart recovery of gatherer-1 with status:"pending", launched:false in plan.json,
  // empty terminal lookups, AND real editor-run running in gatherer-1/state.json!
  const runIdB = "enh-l-f2-rec-g";
  const cB = await createPrivateRunDir({ exec, scratchDir, cwd, runId: runIdB });
  const baseReq = { harness: "claude", mode: "large", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude", web: false, token_cap: 20000, timeout_sec: 2400 };
  const g1B = "<<<ENHANCE_FINDINGS_BEGIN_f2g1>>>"; const g1E = "<<<ENHANCE_FINDINGS_END_f2g1>>>";
  const g2B = "<<<ENHANCE_FINDINGS_BEGIN_f2g2>>>"; const g2E = "<<<ENHANCE_FINDINGS_END_f2g2>>>";
  const g3B = "<<<ENHANCE_FINDINGS_BEGIN_f2g3>>>"; const g3E = "<<<ENHANCE_FINDINGS_END_f2g3>>>";
  const pG1B = await writePrivateRunPartFiles({ exec, writeTextFile, runDir: cB.runDir, runDev: cB.runDev, runIno: cB.runIno, cwd: cB.cwd, partKey: "gatherer-1", runtimeDir, requestObj: baseReq, promptText: `Gatherer: gatherer-1\n${g1B}\n${g1E}\n` });
  const pG2B = await writePrivateRunPartFiles({ exec, writeTextFile, runDir: cB.runDir, runDev: cB.runDev, runIno: cB.runIno, cwd: cB.cwd, partKey: "gatherer-2", runtimeDir, requestObj: baseReq, promptText: `Gatherer: gatherer-2\n${g2B}\n${g2E}\n` });
  const pG3B = await writePrivateRunPartFiles({ exec, writeTextFile, runDir: cB.runDir, runDev: cB.runDev, runIno: cB.runIno, cwd: cB.cwd, partKey: "gatherer-3", runtimeDir, requestObj: baseReq, promptText: `Gatherer: gatherer-3\n${g3B}\n${g3E}\n` });

  writeFileSync(join(pG2B.partDir, "result.txt"), `${g2B}\nG2 done findings\n${g2E}\n`, { mode: 0o600 });
  writeFileSync(join(pG2B.partDir, "state.json"), JSON.stringify({ state: "done", tokens: 600, seconds: 1, result_path: join(pG2B.partDir, "result.txt") }), { mode: 0o600 });

  const cfgG1Live = join(base, "f2-2b-g1.json");
  const g1ReadyB = join(base, "f2-2b-g1.ready");
  const g1GateB = join(base, "f2-2b-g1.gate");
  writeFileSync(cfgG1Live, JSON.stringify({
    "gatherer-1": { tokens: 900, readyFile: g1ReadyB, gateFile: g1GateB, findings: "Live running G1 adopted without relaunch" },
  }), "utf8");
  const hcPreB = makeFakeHcRunner();
  t.after(() => hcPreB.cleanup());
  await hcPreB.hc(largePaneRunArgs({
    spaceId: "sp1", cwd: cB.cwd, runId: runIdB, partKey: "gatherer-1", runnerBin: EDITOR_RUN,
    partDir: pG1B.partDir, testHarnessBin: makeFakeLargeHarness(base, cfgG1Live, "h-f2-2b-g1"),
  }));
  await waitForFile(g1ReadyB);
  await waitForCondition(() => {
    const p = join(pG1B.partDir, "state.json");
    if (!existsSync(p)) return false;
    try { return JSON.parse(readFileSync(p, "utf8")).state === "running"; } catch { return false; }
  }, "subcase B gatherer-1 state.json running");

  const pktB = join(scratchDir, "packets", "20261218-150000-f2b.md");
  await writePrivatePlanFile({
    exec, writeTextFile, runDir: cB.runDir, runDev: cB.runDev, runIno: cB.runIno, runtimeDir,
    planObj: {
      v: 1, runId: runIdB, snippetId: "s-rec-g-run", spaceId: "sp1", spaceKey, spaceName: "demo",
      startedAt: 1000, cap: 20000, timeoutSec: 2400, cwd: cB.cwd, treeRoot: cB.cwd,
      packetFileName: "20261218-150000-f2b.md", packetPath: pktB, baseText: "Recover pending gatherer with running state.json",
      launch: { harness: "claude", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude" },
      phase: "gather", leadPlanTokens: 1000,
      plan: { summary: "F2B", gatherers: [{ id: "gatherer-1", role: "scout", title: "1", brief: "1" }, { id: "gatherer-2", role: "scout", title: "2", brief: "2" }, { id: "gatherer-3", role: "researcher", title: "3", brief: "3" }] },
      parts: {
        "lead-plan": { status: "done", tokens: 1000, seconds: 1, paneId: null },
        "gatherer-1": { dir: pG1B.partDir, dev: pG1B.partDev, ino: pG1B.partIno, paneId: null, launched: false, role: "scout", title: "1", status: "pending", tokens: 0, seconds: 0, beginTag: g1B, endTag: g1E, cap: 20000 },
        "gatherer-2": { dir: pG2B.partDir, dev: pG2B.partDev, ino: pG2B.partIno, paneId: null, launched: true, role: "scout", title: "2", status: "done", tokens: 600, seconds: 1, beginTag: g2B, endTag: g2E, cap: 20000 },
        "gatherer-3": { dir: pG3B.partDir, dev: pG3B.partDev, ino: pG3B.partIno, paneId: null, launched: false, role: "researcher", title: "3", status: "pending", tokens: 0, seconds: 0, beginTag: g3B, endTag: g3E, cap: 20000 },
      },
    },
  });
  await store.mutate({
    dir: scratchDir, spaceKey,
    op: {
      type: "enhance-start", id: "s-rec-g-run",
      run: { id: runIdB, level: "large", phase: "gather", spaceId: "sp1", startedAt: 1000, runDir: cB.runDir, runDev: cB.runDev, runIno: cB.runIno, packetPath: pktB, packetFileName: "20261218-150000-f2b.md", baseText: "Recover pending gatherer with running state.json", cap: 20000 },
    },
  });

  // Subcase C: Restart recovery of lead-join with status:"pending", launched:false in plan.json,
  // empty terminal lookups, AND real editor-run running in lead-join/state.json!
  const runIdC = "enh-l-f2-rec-j";
  const cC = await createPrivateRunDir({ exec, scratchDir, cwd, runId: runIdC });
  const pktC = join(scratchDir, "packets", "20261218-150001-f2c.md");
  const ljSB = "<<<ENHANCE_SNIPPET_BEGIN_f2j>>>"; const ljSE = "<<<ENHANCE_SNIPPET_END_f2j>>>";
  const ljPB = "<<<ENHANCE_PACKET_BEGIN_f2j>>>"; const ljPE = "<<<ENHANCE_PACKET_END_f2j>>>";
  const pLjC = await writePrivateRunPartFiles({
    exec, writeTextFile, runDir: cC.runDir, runDev: cC.runDev, runIno: cC.runIno, cwd: cC.cwd,
    partKey: "lead-join", runtimeDir, requestObj: baseReq,
    promptText: `Packet path: ${pktC}\n${ljSB}\n${ljSE}\n${ljPB}\n${ljPE}\n`,
  });
  const cfgLjLive = join(base, "f2-2c-lj.json");
  const ljReadyC = join(base, "f2-2c-lj.ready");
  const ljGateC = join(base, "f2-2c-lj.gate");
  writeFileSync(cfgLjLive, JSON.stringify({
    "lead-join": { tokens: 1200, readyFile: ljReadyC, gateFile: ljGateC },
  }), "utf8");
  await hcPreB.hc(largePaneRunArgs({
    spaceId: "sp1", cwd: cC.cwd, runId: runIdC, partKey: "lead-join", runnerBin: EDITOR_RUN,
    partDir: pLjC.partDir, testHarnessBin: makeFakeLargeHarness(base, cfgLjLive, "h-f2-2c-lj"),
  }));
  await waitForFile(ljReadyC);
  await waitForCondition(() => {
    const p = join(pLjC.partDir, "state.json");
    if (!existsSync(p)) return false;
    try { return JSON.parse(readFileSync(p, "utf8")).state === "running"; } catch { return false; }
  }, "subcase C lead-join state.json running");
  await writePrivatePlanFile({
    exec, writeTextFile, runDir: cC.runDir, runDev: cC.runDev, runIno: cC.runIno, runtimeDir,
    planObj: {
      v: 1, runId: runIdC, snippetId: "s-rec-j-run", spaceId: "sp1", spaceKey, spaceName: "demo",
      startedAt: 1000, cap: 20000, timeoutSec: 2400, cwd: cC.cwd, treeRoot: cC.cwd,
      packetFileName: "20261218-150001-f2c.md", packetPath: pktC, baseText: "Recover pending lead-join with running state.json",
      launch: { harness: "claude", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude" },
      phase: "join", leadPlanTokens: 1000, plan: { summary: "F2C", gatherers: [] },
      parts: {
        "lead-join": { dir: pLjC.partDir, dev: pLjC.partDev, ino: pLjC.partIno, paneId: null, launched: false, role: "lead", status: "pending", tokens: 0, seconds: 0, snippetBeginTag: ljSB, snippetEndTag: ljSE, packetBeginTag: ljPB, packetEndTag: ljPE, cap: 19000 },
      },
    },
  });
  await store.mutate({
    dir: scratchDir, spaceKey,
    op: {
      type: "enhance-start", id: "s-rec-j-run",
      run: { id: runIdC, level: "large", phase: "join", spaceId: "sp1", startedAt: 1000, runDir: cC.runDir, runDev: cC.runDev, runIno: cC.runIno, packetPath: pktC, packetFileName: "20261218-150001-f2c.md", baseText: "Recover pending lead-join with running state.json", cap: 20000 },
    },
  });

  // Subcase D: Restart recovery of prepared gatherer-1 with events.jsonl ONLY (no state.json),
  // launched:false, empty terminal lookup -> MUST write gatherer-1/stop, NEVER relaunch gatherer-1, continue 2/3!
  const runIdD = "enh-l-f2-rec-ev";
  const cD = await createPrivateRunDir({ exec, scratchDir, cwd, runId: runIdD });
  const pG1D = await writePrivateRunPartFiles({ exec, writeTextFile, runDir: cD.runDir, runDev: cD.runDev, runIno: cD.runIno, cwd: cD.cwd, partKey: "gatherer-1", runtimeDir, requestObj: baseReq, promptText: `Gatherer: gatherer-1\n${g1B}\n${g1E}\n` });
  writeFileSync(join(pG1D.partDir, "events.jsonl"), '{"type":"assistant"}\n', { mode: 0o600 });
  const pktD = join(scratchDir, "packets", "20261218-150002-f2d.md");
  await writePrivatePlanFile({
    exec, writeTextFile, runDir: cD.runDir, runDev: cD.runDev, runIno: cD.runIno, runtimeDir,
    planObj: {
      v: 1, runId: runIdD, snippetId: "s-rec-g-ev", spaceId: "sp1", spaceKey, spaceName: "demo",
      startedAt: 1000, cap: 20000, timeoutSec: 2400, cwd: cD.cwd, treeRoot: cD.cwd,
      packetFileName: "20261218-150002-f2d.md", packetPath: pktD, baseText: "Recover pending gatherer with events.jsonl only",
      launch: { harness: "claude", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude" },
      phase: "gather", leadPlanTokens: 1000,
      plan: { summary: "F2D", gatherers: [{ id: "gatherer-1", role: "scout", title: "1", brief: "1" }, { id: "gatherer-2", role: "scout", title: "2", brief: "2" }, { id: "gatherer-3", role: "researcher", title: "3", brief: "3" }] },
      parts: {
        "lead-plan": { status: "done", tokens: 1000, seconds: 1, paneId: null },
        "gatherer-1": { dir: pG1D.partDir, dev: pG1D.partDev, ino: pG1D.partIno, paneId: null, launched: false, role: "scout", title: "1", status: "pending", tokens: 0, seconds: 0, beginTag: g1B, endTag: g1E, cap: 20000 },
        "gatherer-2": { dir: null, dev: null, ino: null, paneId: null, launched: false, role: "scout", title: "2", status: "pending", tokens: 0, seconds: 0, beginTag: null, endTag: null, cap: 20000 },
        "gatherer-3": { dir: null, dev: null, ino: null, paneId: null, launched: false, role: "researcher", title: "3", status: "pending", tokens: 0, seconds: 0, beginTag: null, endTag: null, cap: 20000 },
      },
    },
  });
  await store.mutate({
    dir: scratchDir, spaceKey,
    op: {
      type: "enhance-start", id: "s-rec-g-ev",
      run: { id: runIdD, level: "large", phase: "gather", spaceId: "sp1", startedAt: 1000, runDir: cD.runDir, runDev: cD.runDev, runIno: cD.runIno, packetPath: pktD, packetFileName: "20261218-150002-f2d.md", baseText: "Recover pending gatherer with events.jsonl only", cap: 20000 },
    },
  });

  // Fresh hc instance for recovery that has ZERO knowledge of pre-restart terminals (terminal lookups return empty)!
  const spawnedInRecovery = [];
  const hcRec = makeFakeHcRunner({
    onSpawn: ({ labels }) => {
      spawnedInRecovery.push({ runId: labels[RUN_LABEL], part: labels[PART_LABEL] });
    },
  });
  t.after(() => hcRec.cleanup());
  const recDirB = join(base, "f2-2b-rec");
  const cfgRec = join(base, "f2-2-rec.json");
  writeFileSync(cfgRec, JSON.stringify({
    recordDir: recDirB,
    "gatherer-2": { tokens: 800 },
    "gatherer-3": { tokens: 800 },
    "lead-join": { tokens: 1200 },
  }), "utf8");

  const ctrlRec = createEnhanceController({
    exec,
    hc: hcRec.hc,
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({ enabled: true, isRemote: false, space: "sp1", spaceKey, scratchDir, runtimeDir }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: () => [],
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: makeFakeLargeHarness(base, cfgRec, "h-f2-2-rec"),
    pollIntervalMs: 25,
  });

  const recRes = await ctrlRec.recoverRuns({ scratchDir });
  assert.equal(recRes.ok, true);
  assert.equal(recRes.recovered, 3);

  // Release both pre-restart running gates!
  writeFileSync(g1GateB, "go\n", "utf8");
  writeFileSync(ljGateC, "go\n", "utf8");
  const outcomes = await Promise.all(recRes.resumed);
  for (const out of outcomes) {
    assert.equal(out.ok, true, `recovery outcome for ${out.runId} failed: ${out.error}`);
    assert.equal(out.state, "done");
  }

  assert.deepEqual(
    spawnedInRecovery.filter((s) => s.runId === runIdB).map((s) => s.part).sort(),
    ["gatherer-3", "lead-join"],
    "pending gatherer-1 with running state.json must be adopted, NEVER relaunched",
  );
  assert.deepEqual(
    spawnedInRecovery.filter((s) => s.runId === runIdC),
    [],
    "pending lead-join with running state.json must be adopted, NEVER relaunched",
  );
  assert.deepEqual(
    spawnedInRecovery.filter((s) => s.runId === runIdD).map((s) => s.part).sort(),
    ["gatherer-2", "gatherer-3", "lead-join"],
    "pending gatherer-1 with events.jsonl only must NEVER be relaunched",
  );
  assert.equal(existsSync(join(pG1D.partDir, "stop")), true, "events.jsonl-only gatherer-1 must receive defensive stop marker");
  assert.equal(existsSync(pktB), true);
  assert.equal(existsSync(pktC), true);
  assert.equal(existsSync(pktD), true);

  // Failure-path probe on inspectPrivatePartArtifacts: refuses symlinked artifact and non-0700 dir!
  const probeArtRun = await createPrivateRunDir({ exec, scratchDir, cwd, runId: "enh-l-art-probe" });
  const probePartDir = join(probeArtRun.runDir, "gatherer-1");
  mkdirSync(probePartDir, { mode: 0o700 });
  const symDecoy = join(base, "art-decoy.txt");
  writeFileSync(symDecoy, "x", "utf8");
  symlinkSync(symDecoy, join(probePartDir, "events.jsonl"));
  const badArtSym = await inspectPrivatePartArtifacts({ exec, partDir: probePartDir });
  assert.equal(badArtSym.ok, false);
  assert.match(badArtSym.error, /symlink/i);
  rmSync(join(probePartDir, "events.jsonl"));
  chmodSync(probePartDir, 0o755);
  const badArtMode = await inspectPrivatePartArtifacts({ exec, partDir: probePartDir });
  assert.equal(badArtMode.ok, false);
  assert.match(badArtMode.error, /0700/i);
});

// ---- 39. Step 8 Fix 2 (Finding 3): stop & await attached live runners before every early exit ---

test("Step 8 Fix 2 Finding 3: recovery stops and awaits live gatherer before persisting failure when sibling file preparation or savePlanSnapshot fails", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const { readTextFile, writeTextFile } = makeFileHost();
  const baseExec = makeExec();
  const store = createSnippetStore({ readTextFile, writeTextFile, exec: baseExec });
  const spaceKey = "sp-fix2-f3";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-early-prep", text: "Early exit on sibling prep failure" }),
        createSnippet({ id: "s-early-plan", text: "Early exit on sibling savePlanSnapshot failure" }),
      ],
    },
  });

  const hcF3 = makeFakeHcRunner();
  t.after(() => hcF3.cleanup());

  const seedCase = async ({ snippetId, runId, tag }) => {
    const c = await createPrivateRunDir({ exec: baseExec, scratchDir, cwd, runId });
    const baseReq = { harness: "claude", mode: "large", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude", web: false, token_cap: 20000, timeout_sec: 2400 };
    const g1B = `<<<ENHANCE_FINDINGS_BEGIN_f3a_${tag}>>>`;
    const g1E = `<<<ENHANCE_FINDINGS_END_f3a_${tag}>>>`;
    const g3B = `<<<ENHANCE_FINDINGS_BEGIN_f3c_${tag}>>>`;
    const g3E = `<<<ENHANCE_FINDINGS_END_f3c_${tag}>>>`;
    const p1 = await writePrivateRunPartFiles({ exec: baseExec, writeTextFile, runDir: c.runDir, runDev: c.runDev, runIno: c.runIno, cwd: c.cwd, partKey: "gatherer-1", runtimeDir, requestObj: baseReq, promptText: `Gatherer: gatherer-1\n${g1B}\n${g1E}\n` });
    const p3 = await writePrivateRunPartFiles({ exec: baseExec, writeTextFile, runDir: c.runDir, runDev: c.runDev, runIno: c.runIno, cwd: c.cwd, partKey: "gatherer-3", runtimeDir, requestObj: baseReq, promptText: `Gatherer: gatherer-3\n${g3B}\n${g3E}\n` });
    writeFileSync(join(p3.partDir, "result.txt"), `${g3B}\nG3 done\n${g3E}\n`, { mode: 0o600 });
    writeFileSync(join(p3.partDir, "state.json"), JSON.stringify({ state: "done", tokens: 600, seconds: 1, result_path: join(p3.partDir, "result.txt") }), { mode: 0o600 });

    const cfgP = join(base, `f2-3-${tag}.json`);
    const pidsP = join(base, `f2-3-${tag}.pids`);
    const readyP = join(base, `f2-3-${tag}.ready`);
    writeFileSync(cfgP, JSON.stringify({
      "gatherer-1": { mode: "hang", pidFile: pidsP, readyFile: readyP },
    }), "utf8");
    const spawn1 = await hcF3.hc(largePaneRunArgs({
      spaceId: "sp1", cwd: c.cwd, runId, partKey: "gatherer-1", runnerBin: EDITOR_RUN,
      partDir: p1.partDir, testHarnessBin: makeFakeLargeHarness(base, cfgP, `h-f2-3-${tag}`),
    }));
    const g1Addr = JSON.parse(spawn1.stdout).address;
    await waitForFile(readyP);

    const pktName = `20261218-151000-f23-${tag}.md`;
    const pktPath = join(scratchDir, "packets", pktName);
    await writePrivatePlanFile({
      exec: baseExec, writeTextFile, runDir: c.runDir, runDev: c.runDev, runIno: c.runIno, runtimeDir,
      planObj: {
        v: 1, runId, snippetId, spaceId: "sp1", spaceKey, spaceName: "demo",
        startedAt: 1000, cap: 20000, timeoutSec: 2400, cwd: c.cwd, treeRoot: c.cwd,
        packetFileName: pktName, packetPath: pktPath, baseText: "orig",
        launch: { harness: "claude", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude" },
        phase: "gather", leadPlanTokens: 1000,
        plan: { summary: "F3", gatherers: [{ id: "gatherer-1", role: "scout", title: "1", brief: "1" }, { id: "gatherer-2", role: "scout", title: "2", brief: "2" }, { id: "gatherer-3", role: "researcher", title: "3", brief: "3" }] },
        parts: {
          "lead-plan": { status: "done", tokens: 1000, seconds: 1, paneId: null },
          "gatherer-1": { dir: p1.partDir, dev: p1.partDev, ino: p1.partIno, paneId: g1Addr, launched: true, role: "scout", title: "1", status: "running", tokens: 0, seconds: 0, beginTag: g1B, endTag: g1E, cap: 20000 },
          "gatherer-2": { dir: null, dev: null, ino: null, paneId: null, launched: false, role: "scout", title: "2", status: "pending", tokens: 0, seconds: 0, beginTag: null, endTag: null, cap: 20000 },
          "gatherer-3": { dir: p3.partDir, dev: p3.partDev, ino: p3.partIno, paneId: null, launched: true, role: "researcher", title: "3", status: "done", tokens: 600, seconds: 1, beginTag: g3B, endTag: g3E, cap: 20000 },
        },
      },
    });
    await store.mutate({
      dir: scratchDir, spaceKey,
      op: {
        type: "enhance-start", id: snippetId,
        run: { id: runId, level: "large", phase: "gather", spaceId: "sp1", startedAt: 1000, runDir: c.runDir, runDev: c.runDev, runIno: c.runIno, paneId: g1Addr, partPanes: { "gatherer-1": g1Addr }, packetPath: pktPath, packetFileName: pktName, baseText: "orig", cap: 20000 },
      },
    });
    return { runDir: c.runDir, p1Dir: p1.partDir, pidsP };
  };

  const prepCase = await seedCase({ snippetId: "s-early-prep", runId: "enh-l-f2-3-prep", tag: "prep" });
  const planCase = await seedCase({ snippetId: "s-early-plan", runId: "enh-l-f2-3-plan", tag: "plan" });

  let sawActiveWhileStoppingPrep = false;
  let sawActiveWhileStoppingPlan = false;
  let ctrlRef = null;
  const flakyExec = makeExec((cmd, args) => {
    // Fail gatherer-2 file preparation in prepCase
    if (cmd === "python3" && args[3] === RUN_HELPER_ACTIONS.COMMIT_PART_DIR && args[4] === prepCase.runDir && args[8] === "gatherer-2") {
      return { code: 1, stdout: "", stderr: "simulated gatherer-2 prep EIO\n" };
    }
    // Fail savePlanSnapshot in planCase
    if (cmd === "python3" && args[3] === RUN_HELPER_ACTIONS.WRITE_PLAN && args[4] === planCase.runDir) {
      return { code: 1, stdout: "", stderr: "simulated plan.json write EIO\n" };
    }
    if (cmd === "python3" && args[3] === CHAT_HELPER_ACTIONS.WRITE_STOP && args[4] === prepCase.p1Dir) {
      if (ctrlRef?.stateFor(spaceKey)?.runs?.["s-early-prep"]) sawActiveWhileStoppingPrep = true;
    }
    if (cmd === "python3" && args[3] === CHAT_HELPER_ACTIONS.WRITE_STOP && args[4] === planCase.p1Dir) {
      if (ctrlRef?.stateFor(spaceKey)?.runs?.["s-early-plan"]) sawActiveWhileStoppingPlan = true;
    }
    return undefined;
  });

  const ctrl = createEnhanceController({
    exec: flakyExec,
    hc: hcF3.hc,
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({ enabled: true, isRemote: false, space: "sp1", spaceKey, scratchDir, runtimeDir }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: hcF3.getTerminals,
    runnerPath: () => EDITOR_RUN,
    pollIntervalMs: 25,
  });
  ctrlRef = ctrl;

  const rec = await ctrl.recoverRuns({ scratchDir });
  assert.equal(rec.ok, true);
  assert.equal(rec.recovered, 2);
  const outcomes = await Promise.all(rec.resumed);
  const prepOut = outcomes.find((o) => o.runId === "enh-l-f2-3-prep");
  const planOut = outcomes.find((o) => o.runId === "enh-l-f2-3-plan");

  for (const [label, out, cInfo, sawActive] of [
    ["prep-fail", prepOut, prepCase, sawActiveWhileStoppingPrep],
    ["plan-fail", planOut, planCase, sawActiveWhileStoppingPlan],
  ]) {
    assert.equal(out.state, "failed", `${label} must finish failed`);
    assert.equal(sawActive, true, `${label} must keep Stop controls active while stopping live sibling`);
    assert.equal(existsSync(join(cInfo.p1Dir, "stop")), true, `${label} must write internal <partDir>/stop to live gatherer-1`);
    assert.equal(existsSync(join(cInfo.runDir, "stop")), false, `${label} must NOT write parent <runDir>/stop`);
    assert.equal(JSON.parse(readFileSync(join(cInfo.p1Dir, "state.json"), "utf8")).state, "stopped", `${label} must await live gatherer-1 exit BEFORE resolving`);
    // Child process group must ALREADY be dead the instant runLargePipeline resolves!
    for (const pid of readFileSync(cInfo.pidsP, "utf8").trim().split(/\s+/).map(Number)) {
      let alive = false;
      try { process.kill(pid, 0); alive = true; } catch { alive = false; }
      assert.equal(alive, false, `${label}: gatherer-1 pid ${pid} must already be dead before run finishes`);
    }
  }
});

// ---- 40. Step 8 Fix 2 (Finding 4): dynamic >=2 gatherer failure/cap threshold during monitoring -

test("Step 8 Fix 2 Finding 4: >=2 gatherer caps or failures during live monitoring immediately internal-abort remaining gatherer without user Stop", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const { readTextFile, writeTextFile } = makeFileHost();
  const exec = makeExec();
  const store = createSnippetStore({ readTextFile, writeTextFile, exec });
  const spaceKey = "sp-fix2-f4";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-dyn-cap", text: "Three live gatherers, two cap mid-monitoring" }),
        createSnippet({ id: "s-dyn-fail", text: "Three live gatherers, two fail mid-monitoring" }),
        createSnippet({ id: "s-rej-plus-cap", text: "One launch reject plus one mid-monitoring cap" }),
      ],
    },
  });

  const partLabelOfArgs = (args) => {
    for (let i = 0; i < args.length - 1; i += 1) {
      if (args[i] === "--label" && args[i + 1].startsWith(`${PART_LABEL}=`)) {
        return args[i + 1].slice(PART_LABEL.length + 1);
      }
    }
    return null;
  };

  const makeCtrl = (hcFn, hcObj, harnessBin) => createEnhanceController({
    exec,
    hc: hcFn,
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({
      enabled: true, isRemote: false, space: "sp1", spaceKey, spaceName: "demo",
      scratchDir, cwd, treeRoot: cwd, runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 20000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: hcObj.getTerminals,
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: harnessBin,
    pollIntervalMs: 25,
  });

  // Subcase A: 3 live gatherers; release g1 & g2 to hit cap AFTER all 3 are live; g3 gate is NEVER released!
  const cfgA = join(base, "f2-4a.json");
  const g1ReadyA = join(base, "f2-4a-g1.ready");
  const g2ReadyA = join(base, "f2-4a-g2.ready");
  const g3ReadyA = join(base, "f2-4a-g3.ready");
  const capGateA = join(base, "f2-4a-cap.gate");
  const g3NeverGateA = join(base, "f2-4a-g3-never.gate");
  const g3PidsA = join(base, "f2-4a-g3.pids");
  writeFileSync(cfgA, JSON.stringify({
    "lead-plan": { tokens: 1000 },
    "gatherer-1": { mode: "cap", capTokens: 25000, readyFile: g1ReadyA, gateFile: capGateA },
    "gatherer-2": { mode: "cap", capTokens: 25000, readyFile: g2ReadyA, gateFile: capGateA },
    "gatherer-3": { mode: "hang", readyFile: g3ReadyA, gateFile: g3NeverGateA, pidFile: g3PidsA },
  }), "utf8");
  const hcA = makeFakeHcRunner();
  t.after(() => hcA.cleanup());
  const pA = makeCtrl(hcA.hc, hcA, makeFakeLargeHarness(base, cfgA, "h-f2-4a")).start({
    snippetId: "s-dyn-cap", level: "large", spaceKey,
  });
  await Promise.all([waitForFile(g1ReadyA), waitForFile(g2ReadyA), waitForFile(g3ReadyA)]);
  writeFileSync(capGateA, "go\n", "utf8");
  const resA = await pA;
  assert.equal(resA.state, "capped");
  assert.doesNotMatch(resA.error || "", /Stopped by user/i);
  assert.equal(existsSync(join(resA.runDir, "gatherer-3", "stop")), true, "3rd live gatherer must receive internal stop marker immediately");
  assert.equal(existsSync(join(resA.runDir, "stop")), false, "parent runDir/stop must NOT be written on internal abort");
  assert.equal(existsSync(join(resA.runDir, "lead-join")), false);
  for (const pid of readFileSync(g3PidsA, "utf8").trim().split(/\s+/).map(Number)) {
    assert.equal(await waitForPidDead(pid), true, `aborted gatherer-3 pid ${pid} must exit`);
  }

  // Subcase B: 3 live gatherers; release g1 & g2 to fail AFTER all 3 are live; g3 gate is NEVER released!
  const cfgB = join(base, "f2-4b.json");
  const g1ReadyB = join(base, "f2-4b-g1.ready");
  const g2ReadyB = join(base, "f2-4b-g2.ready");
  const g3ReadyB = join(base, "f2-4b-g3.ready");
  const failGateB = join(base, "f2-4b-fail.gate");
  const g3NeverGateB = join(base, "f2-4b-g3-never.gate");
  const g3PidsB = join(base, "f2-4b-g3.pids");
  writeFileSync(cfgB, JSON.stringify({
    "lead-plan": { tokens: 1000 },
    "gatherer-1": { mode: "fail", readyFile: g1ReadyB, gateFile: failGateB },
    "gatherer-2": { mode: "fail", readyFile: g2ReadyB, gateFile: failGateB },
    "gatherer-3": { mode: "hang", readyFile: g3ReadyB, gateFile: g3NeverGateB, pidFile: g3PidsB },
  }), "utf8");
  const hcB = makeFakeHcRunner();
  t.after(() => hcB.cleanup());
  const pB = makeCtrl(hcB.hc, hcB, makeFakeLargeHarness(base, cfgB, "h-f2-4b")).start({
    snippetId: "s-dyn-fail", level: "large", spaceKey,
  });
  await Promise.all([waitForFile(g1ReadyB), waitForFile(g2ReadyB), waitForFile(g3ReadyB)]);
  writeFileSync(failGateB, "go\n", "utf8");
  const resB = await pB;
  assert.equal(resB.state, "failed");
  assert.doesNotMatch(resB.error || "", /Stopped by user/i);
  assert.equal(existsSync(join(resB.runDir, "gatherer-3", "stop")), true);
  assert.equal(existsSync(join(resB.runDir, "stop")), false);
  assert.equal(existsSync(join(resB.runDir, "lead-join")), false);
  for (const pid of readFileSync(g3PidsB, "utf8").trim().split(/\s+/).map(Number)) {
    assert.equal(await waitForPidDead(pid), true, `aborted gatherer-3 pid ${pid} must exit`);
  }

  // Subcase C: 1 launch rejection (g1) + 2 live gatherers (g2 & g3); g2 caps mid-monitoring while g3 stays gated!
  const cfgC = join(base, "f2-4c.json");
  const g2ReadyC = join(base, "f2-4c-g2.ready");
  const g3ReadyC = join(base, "f2-4c-g3.ready");
  const g2GateC = join(base, "f2-4c-g2.gate");
  const g3NeverGateC = join(base, "f2-4c-g3-never.gate");
  const g3PidsC = join(base, "f2-4c-g3.pids");
  writeFileSync(cfgC, JSON.stringify({
    "lead-plan": { tokens: 1000 },
    "gatherer-2": { mode: "cap", capTokens: 25000, readyFile: g2ReadyC, gateFile: g2GateC },
    "gatherer-3": { mode: "hang", readyFile: g3ReadyC, gateFile: g3NeverGateC, pidFile: g3PidsC },
  }), "utf8");
  const hcC = makeFakeHcRunner();
  t.after(() => hcC.cleanup());
  const wrappedHcC = async (args) => {
    if (args[0] === "run" && partLabelOfArgs(args) === "gatherer-1") {
      throw new Error("hc command error launching gatherer-1");
    }
    return hcC.hc(args);
  };
  const pC = makeCtrl(wrappedHcC, hcC, makeFakeLargeHarness(base, cfgC, "h-f2-4c")).start({
    snippetId: "s-rej-plus-cap", level: "large", spaceKey,
  });
  await Promise.all([waitForFile(g2ReadyC), waitForFile(g3ReadyC)]);
  writeFileSync(g2GateC, "go\n", "utf8");
  const resC = await pC;
  assert.equal(resC.state, "failed");
  assert.doesNotMatch(resC.error || "", /Stopped by user/i);
  assert.equal(existsSync(join(resC.runDir, "gatherer-3", "stop")), true);
  assert.equal(existsSync(join(resC.runDir, "stop")), false);
  assert.equal(existsSync(join(resC.runDir, "lead-join")), false);
  for (const pid of readFileSync(g3PidsC, "utf8").trim().split(/\s+/).map(Number)) {
    assert.equal(await waitForPidDead(pid), true, `aborted gatherer-3 pid ${pid} must exit`);
  }

  await store.load(scratchDir);
  const items = store.stateFor(spaceKey, scratchDir).items;
  assert.equal(items.find((s) => s.id === "s-dyn-cap").run.status, "capped");
  assert.equal(items.find((s) => s.id === "s-dyn-fail").run.status, "failed");
  assert.equal(items.find((s) => s.id === "s-rej-plus-cap").run.status, "failed");
});

// ---- 41. Step 8 Fix 2 (Coverage gaps): corrupt plan discovery, pre-recovery show(), recovery Stop retry

test("Step 8 Fix 2 coverage gaps: discoverPrivateRunParts returns verified parts on corrupt plan.json, pre-recovery show() prefers run.phase, and recovery preserves stopFailed for Retry Stop", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const { readTextFile, writeTextFile } = makeFileHost();
  const baseExec = makeExec();
  const store = createSnippetStore({ readTextFile, writeTextFile, exec: baseExec });
  const spaceKey = "sp-fix2-gaps";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-prerec-join", text: "Pre-recovery show join phase" }),
        createSnippet({ id: "s-prerec-plan", text: "Pre-recovery show plan phase" }),
        createSnippet({ id: "s-rec-stopfail", text: "Recovery stop fails then retries" }),
      ],
    },
  });

  // Gap A: DISCOVER_RUN_PARTS_PY returns verified existing parts + planInvalid:true when plan.json has invalid JSON!
  const cCorrupt = await createPrivateRunDir({ exec: baseExec, scratchDir, cwd, runId: "enh-l-corrupt-plan" });
  const baseReq = { harness: "claude", mode: "large", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude", web: false, token_cap: 20000, timeout_sec: 2400 };
  const pLp = await writePrivateRunPartFiles({ exec: baseExec, writeTextFile, runDir: cCorrupt.runDir, runDev: cCorrupt.runDev, runIno: cCorrupt.runIno, cwd: cCorrupt.cwd, partKey: "lead-plan", runtimeDir, requestObj: baseReq, promptText: "lp" });
  const pG1 = await writePrivateRunPartFiles({ exec: baseExec, writeTextFile, runDir: cCorrupt.runDir, runDev: cCorrupt.runDev, runIno: cCorrupt.runIno, cwd: cCorrupt.cwd, partKey: "gatherer-1", runtimeDir, requestObj: baseReq, promptText: "Gatherer: gatherer-1\n<<<ENHANCE_FINDINGS_BEGIN_gapc>>>\n<<<ENHANCE_FINDINGS_END_gapc>>>\n" });
  writeFileSync(join(cCorrupt.runDir, "plan.json"), "{not-valid-json", { mode: 0o600 });

  const discCorrupt = await discoverPrivateRunParts({
    exec: baseExec,
    runDir: cCorrupt.runDir,
    runDev: cCorrupt.runDev,
    runIno: cCorrupt.runIno,
  });
  assert.equal(discCorrupt.ok, true, `corrupt 0600 plan.json must still return verified parts: ${discCorrupt.error}`);
  assert.equal(discCorrupt.planPresent, true);
  assert.equal(discCorrupt.planInvalid, true);
  assert.equal(discCorrupt.parts["lead-plan"]?.dir, pLp.partDir);
  assert.equal(discCorrupt.parts["gatherer-1"]?.dir, pG1.partDir);

  // Failure-path probe: non-0600 corrupt plan.json is STILL refused!
  chmodSync(join(cCorrupt.runDir, "plan.json"), 0o644);
  const discBadPlanMode = await discoverPrivateRunParts({
    exec: baseExec,
    runDir: cCorrupt.runDir,
    runDev: cCorrupt.runDev,
    runIno: cCorrupt.runIno,
  });
  assert.equal(discBadPlanMode.ok, false);
  assert.match(discBadPlanMode.error, /0600/i);
  chmodSync(join(cCorrupt.runDir, "plan.json"), 0o600);

  // Gap B: show() without an active in-memory record (before recovery attaches) selects candidate
  // part keys by run.phase first instead of arbitrary saved partPanes key order!
  await store.mutate({
    dir: scratchDir, spaceKey,
    op: {
      type: "enhance-start", id: "s-prerec-join",
      run: {
        id: "enh-l-prerec-join", level: "large", phase: "join", spaceId: "sp1", startedAt: 1000,
        paneId: "t-g1-fail", partPanes: { "gatherer-1": "t-g1-fail" }, baseText: "Pre-recovery show join phase", cap: 20000,
      },
    },
  });
  await store.mutate({
    dir: scratchDir, spaceKey,
    op: {
      type: "enhance-start", id: "s-prerec-plan",
      run: {
        id: "enh-l-prerec-plan", level: "large", phase: "plan", spaceId: "sp1", startedAt: 1000,
        paneId: "t-g1-other", partPanes: { "gatherer-1": "t-g1-other", "lead-plan": "t-lp-live" }, baseText: "Pre-recovery show plan phase", cap: 20000,
      },
    },
  });
  await store.load(scratchDir);

  let preRecTerms = [
    { address: "t-g1-fail", state: "finished", labels: { [RUN_LABEL]: "enh-l-prerec-join", [SPACE_LABEL]: "sp1", [PART_LABEL]: "gatherer-1" } },
    { address: "t-join-live", state: "live", labels: { [RUN_LABEL]: "enh-l-prerec-join", [SPACE_LABEL]: "sp1", [PART_LABEL]: "lead-join" } },
    { address: "t-g1-other", state: "live", labels: { [RUN_LABEL]: "enh-l-prerec-plan", [SPACE_LABEL]: "sp1", [PART_LABEL]: "gatherer-1" } },
    { address: "t-lp-live", state: "live", labels: { [RUN_LABEL]: "enh-l-prerec-plan", [SPACE_LABEL]: "sp1", [PART_LABEL]: "lead-plan" } },
  ];
  const preRecShowCtrl = createEnhanceController({
    exec: baseExec,
    hc: async () => ({ code: 0, stdout: "[]", stderr: "" }),
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({ enabled: true, isRemote: false, space: "sp1", spaceKey, scratchDir, runtimeDir }),
    getTerminals: () => preRecTerms,
    runCommand: async () => ({ ok: true }),
    runnerPath: () => EDITOR_RUN,
  });

  // Notice activeRuns is empty (recoverRuns not called yet!):
  assert.equal(preRecShowCtrl.stateFor(spaceKey).activeCount, 0);
  const showJoinPre = await preRecShowCtrl.show({ snippetId: "s-prerec-join", spaceKey });
  assert.equal(showJoinPre.ok, true);
  assert.equal(showJoinPre.focused, "pane");
  assert.equal(showJoinPre.paneId, "t-join-live", "pre-recovery show() in join phase must prefer lead-join over saved gatherer-1");

  const showPlanPre = await preRecShowCtrl.show({ snippetId: "s-prerec-plan", spaceKey });
  assert.equal(showPlanPre.ok, true);
  assert.equal(showPlanPre.focused, "pane");
  assert.equal(showPlanPre.paneId, "t-lp-live", "pre-recovery show() in plan phase must prefer lead-plan over saved gatherer-1");

  // If lead-join terminal is absent while phase === "join", fall back to Editor tab (NEVER focus failed gatherer-1)!
  preRecTerms = preRecTerms.filter((tm) => tm.address !== "t-join-live");
  const showJoinTabFallback = await preRecShowCtrl.show({ snippetId: "s-prerec-join", spaceKey });
  assert.equal(showJoinTabFallback.ok, true);
  assert.equal(showJoinTabFallback.focused, "tab");
  assert.equal(showJoinTabFallback.tabId, editorTabId("sp1"));

  // Gap C: Recovery with persisted stopRequested:true + corrupt plan.json when Stop marker write fails
  // MUST NOT overwrite snippets.json with terminal status; MUST preserve stopFailed=true, stopping=false,
  // keep Retry Stop actionable, and stop the live runner cleanly on Retry Stop!
  const hcGapC = makeFakeHcRunner();
  t.after(() => hcGapC.cleanup());
  const cfgGapC = join(base, "f2-gapc.json");
  const pidsGapC = join(base, "f2-gapc.pids");
  const readyGapC = join(base, "f2-gapc.ready");
  writeFileSync(cfgGapC, JSON.stringify({
    "gatherer-1": { mode: "hang", pidFile: pidsGapC, readyFile: readyGapC },
  }), "utf8");
  const g1GapRun = await hcGapC.hc(largePaneRunArgs({
    spaceId: "sp1", cwd: cCorrupt.cwd, runId: "enh-l-corrupt-plan", partKey: "gatherer-1",
    runnerBin: EDITOR_RUN, partDir: pG1.partDir, testHarnessBin: makeFakeLargeHarness(base, cfgGapC, "h-f2-gapc"),
  }));
  assert.equal(g1GapRun.code, 0);
  await waitForFile(readyGapC);

  await store.mutate({
    dir: scratchDir, spaceKey,
    op: {
      type: "enhance-start", id: "s-rec-stopfail",
      run: {
        id: "enh-l-corrupt-plan", level: "large", phase: "gather", spaceId: "sp1", startedAt: 1000,
        runDir: cCorrupt.runDir, runDev: cCorrupt.runDev, runIno: cCorrupt.runIno,
        stopRequested: true, baseText: "Recovery stop fails then retries", cap: 20000,
      },
    },
  });
  await store.mutate({
    dir: scratchDir, spaceKey,
    op: {
      type: "enhance-status", id: "s-rec-stopfail", runId: "enh-l-corrupt-plan",
      level: "large", spaceId: "sp1", status: "running", stopRequested: true,
    },
  });

  let failStopWrites = true;
  const flakyStopExec = makeExec((cmd, args) => {
    if (cmd === "python3" && args[3] === CHAT_HELPER_ACTIONS.WRITE_STOP && failStopWrites) {
      return { code: 1, stdout: "", stderr: "simulated EIO writing recovery stop marker\n" };
    }
    return undefined;
  });

  const recCtrl = createEnhanceController({
    exec: flakyStopExec,
    hc: hcGapC.hc,
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({ enabled: true, isRemote: false, space: "sp1", spaceKey, spaceName: "demo", scratchDir, runtimeDir }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: hcGapC.getTerminals,
    runnerPath: () => EDITOR_RUN,
    pollIntervalMs: 25,
  });

  // Recover only s-rec-stopfail (clean up the two pre-rec show snippets first so recoverRuns doesn't touch them).
  await store.mutate({ dir: scratchDir, spaceKey, op: { type: "enhance-status", id: "s-prerec-join", runId: "enh-l-prerec-join", level: "large", status: "stopped", reason: "done" } });
  await store.mutate({ dir: scratchDir, spaceKey, op: { type: "enhance-status", id: "s-prerec-plan", runId: "enh-l-prerec-plan", level: "large", status: "stopped", reason: "done" } });

  const recGap = await recCtrl.recoverRuns({ scratchDir, spaceKey });
  assert.equal(recGap.ok, true);
  assert.equal(recGap.recovered, 1);

  // Must NOT have overwritten snippets.json with terminal status, and MUST expose Retry Stop!
  await store.load(scratchDir);
  const snMid = store.stateFor(spaceKey, scratchDir).items.find((s) => s.id === "s-rec-stopfail");
  assert.equal(snMid.run.status, "running", "failed recovery Stop must NOT overwrite snippets.json with terminal status");
  const liveRunMid = recCtrl.stateFor(spaceKey).runs["s-rec-stopfail"];
  assert.ok(liveRunMid, "run must stay in activeRuns so Retry Stop remains clickable");
  assert.equal(liveRunMid.stopFailed, true);
  assert.equal(liveRunMid.stopping, false);
  assert.match(liveRunMid.stopError || "", /EIO/i);

  // Now allow stop writes and click Retry Stop!
  failStopWrites = false;
  const retryStopRes = await recCtrl.stop({ snippetId: "s-rec-stopfail", spaceKey });
  assert.equal(retryStopRes.ok, true);
  assert.equal(existsSync(join(cCorrupt.runDir, "stop")), true);
  assert.equal(existsSync(join(pG1.partDir, "stop")), true, "Retry Stop must discover & stop gatherer-1 despite corrupt plan.json");
  for (const pid of readFileSync(pidsGapC, "utf8").trim().split(/\s+/).map(Number)) {
    assert.equal(await waitForPidDead(pid), true, `gatherer-1 pid ${pid} must exit on Retry Stop`);
  }
  await store.load(scratchDir);
  const snFinal = store.stateFor(spaceKey, scratchDir).items.find((s) => s.id === "s-rec-stopfail");
  assert.equal(snFinal.run.status, "stopped");
  assert.equal(recCtrl.stateFor(spaceKey).runs["s-rec-stopfail"], undefined);
});

// ---- 42. Step 8 Fix 3 (Finding 1): preserve running evidence across state.json read errors & refuse silent delivery on failed/unconfirmed stop

test("Step 8 Fix 3 Finding 1: hidden running gatherer with state.json read errors writes defensive stop, confirms exit before lead-join, and refuses silent delivery when stop fails or is unconfirmed", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const { readTextFile: baseReadTextFile, writeTextFile } = makeFileHost();
  const baseExec = makeExec();
  const store = createSnippetStore({ readTextFile: baseReadTextFile, writeTextFile, exec: baseExec });
  const spaceKey = "sp-fix3-f1";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-f3-1a1", text: "Transient state.json read errors after grace period" }),
        createSnippet({ id: "s-f3-1a2", text: "Permanent state.json read errors after grace period" }),
        createSnippet({ id: "s-f3-1b", text: "State read errors plus defensive stop write failure" }),
      ],
    },
  });

  const partLabelOfArgs = (args) => {
    for (let i = 0; i < args.length - 1; i += 1) {
      if (args[i] === "--label" && args[i + 1].startsWith(`${PART_LABEL}=`)) {
        return args[i + 1].slice(PART_LABEL.length + 1);
      }
    }
    return null;
  };
  const runDirOfArgs = (args) => {
    const idx = args.indexOf("--run-dir");
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : null;
  };
  const isPidAlive = (pid) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  async function waitForCondition(pred, label, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (!pred()) {
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for: ${label}`);
      await sleep(15);
    }
  }

  // Subcase A1: Hidden gatherer-1 has running heartbeat; after 2 siblings finish, 2 state.json reads
  // fail (null) past grace period then recover -> defensive <partDir>/stop IS written, gatherer-1
  // exits and is confirmed stopped BEFORE lead-join starts, then 2/3 delivers cleanly!
  const cfgA1 = join(base, "f3-1a1.json");
  const recA1 = join(base, "f3-1a1-rec");
  const g1ReadyA1 = join(base, "f3-1a1-g1.ready");
  const g1GateA1 = join(base, "f3-1a1-g1.gate");
  const g1PidsA1 = join(base, "f3-1a1-g1.pids");
  writeFileSync(cfgA1, JSON.stringify({
    recordDir: recA1,
    "lead-plan": { tokens: 1000 },
    "gatherer-1": { mode: "hang", readyFile: g1ReadyA1, gateFile: g1GateA1, pidFile: g1PidsA1 },
    "gatherer-2": { tokens: 1000 },
    "gatherer-3": { tokens: 1000 },
    "lead-join": { tokens: 1500 },
  }), "utf8");

  const hcA1 = makeFakeHcRunner();
  t.after(() => hcA1.cleanup());
  let g1PartDirA1 = null;
  let g1StateAtJoinLaunchA1 = null;
  let g1StopAtJoinLaunchA1 = false;
  let g1AllDeadAtJoinLaunchA1 = false;
  const wrappedHcA1 = async (args) => {
    const pk = args[0] === "run" ? partLabelOfArgs(args) : null;
    if (pk === "gatherer-1") {
      g1PartDirA1 = runDirOfArgs(args);
      const res = await hcA1.hc(args);
      const addr = JSON.parse(res.stdout).address;
      await waitForFile(g1ReadyA1);
      await waitForCondition(() => {
        const p = join(g1PartDirA1, "state.json");
        if (!existsSync(p)) return false;
        try { return JSON.parse(readFileSync(p, "utf8")).state === "running"; } catch { return false; }
      }, "subcase A1 gatherer-1 state.json running");
      hcA1.liveMap.delete(addr);
      throw new Error("hc rejected after spawning hidden gatherer-1");
    }
    if (pk === "lead-join") {
      g1StopAtJoinLaunchA1 = existsSync(join(g1PartDirA1, "stop"));
      try { g1StateAtJoinLaunchA1 = JSON.parse(readFileSync(join(g1PartDirA1, "state.json"), "utf8")).state; } catch { g1StateAtJoinLaunchA1 = null; }
      const pids = readFileSync(g1PidsA1, "utf8").trim().split(/\s+/).map(Number);
      g1AllDeadAtJoinLaunchA1 = pids.length > 0 && pids.every((pid) => !isPidAlive(pid));
    }
    return hcA1.hc(args);
  };

  let clockOffsetA1 = 0;
  let failReadsRemainingA1 = 0;
  const flakyReadA1 = async (p) => {
    if (g1PartDirA1 && p === join(g1PartDirA1, "state.json") && failReadsRemainingA1 > 0) {
      failReadsRemainingA1 -= 1;
      throw new Error("simulated transient state.json read error");
    }
    return baseReadTextFile(p);
  };
  let notifyTwoDoneA1;
  const twoDoneA1 = new Promise((resolve) => { notifyTwoDoneA1 = resolve; });
  let ctrlA1 = null;
  ctrlA1 = createEnhanceController({
    exec: baseExec,
    hc: wrappedHcA1,
    readTextFile: flakyReadA1,
    writeTextFile,
    store,
    getContext: () => ({
      enabled: true, isRemote: false, space: "sp1", spaceKey, spaceName: "demo",
      scratchDir, cwd, treeRoot: cwd, runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 20000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: () => hcA1.getTerminals(),
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: makeFakeLargeHarness(base, cfgA1, "h-f3-1a1"),
    pollIntervalMs: 25,
    now: () => Date.now() + clockOffsetA1,
    onChange: () => {
      const cur = ctrlA1?.stateFor(spaceKey)?.runs?.["s-f3-1a1"];
      if (cur?.phase === "gather" && cur?.stageLabel === "gatherers 2/3") {
        notifyTwoDoneA1();
      }
    },
  });

  const runPA1 = ctrlA1.start({ snippetId: "s-f3-1a1", level: "large", spaceKey });
  await twoDoneA1;
  // Trigger 2 failed state.json reads past PANE_GRACE_MS (matching Review 3's exact sequence).
  failReadsRemainingA1 = 2;
  clockOffsetA1 += 4_500;

  const resA1 = await runPA1;
  assert.equal(resA1.ok, true, `subcase A1 should deliver 2/3 after confirming defensive stop: ${resA1.error}`);
  assert.equal(resA1.state, "done");
  assert.equal(g1StopAtJoinLaunchA1, true, "defensive <partDir>/stop must exist before lead-join launches");
  assert.equal(g1StateAtJoinLaunchA1, "stopped", "gatherer-1 must reach terminal stopped state before lead-join launches");
  assert.equal(g1AllDeadAtJoinLaunchA1, true, "gatherer-1 process group must be dead before lead-join launches");
  assert.equal(statSync(join(g1PartDirA1, "stop")).mode & 0o777, 0o600);
  const joinPromptA1 = readFileSync(join(recA1, "lead-join.prompt.txt"), "utf8");
  assert.ok(joinPromptA1.includes("## Incomplete gatherer notice"));
  assert.ok(joinPromptA1.includes("gatherer-1"));

  // Subcase A2 (Review 3's exact probe): state.json reads for hidden gatherer-1 fail permanently after
  // 2 siblings finish -> defensive <partDir>/stop IS written and gatherer-1 exits on disk, AND because
  // controller cannot confirm exit through broken reads, lead-join NEVER silently delivers and Retry Stop stays active!
  const cfgA2 = join(base, "f3-1a2.json");
  const recA2 = join(base, "f3-1a2-rec");
  const g1ReadyA2 = join(base, "f3-1a2-g1.ready");
  const g1PidsA2 = join(base, "f3-1a2-g1.pids");
  writeFileSync(cfgA2, JSON.stringify({
    recordDir: recA2,
    "lead-plan": { tokens: 1000 },
    "gatherer-1": { mode: "hang", readyFile: g1ReadyA2, pidFile: g1PidsA2 },
    "gatherer-2": { tokens: 1000 },
    "gatherer-3": { tokens: 1000 },
    "lead-join": { tokens: 1500 },
  }), "utf8");

  const hcA2 = makeFakeHcRunner();
  t.after(() => hcA2.cleanup());
  let g1PartDirA2 = null;
  const wrappedHcA2 = async (args) => {
    if (args[0] === "run" && partLabelOfArgs(args) === "gatherer-1") {
      g1PartDirA2 = runDirOfArgs(args);
      const res = await hcA2.hc(args);
      const addr = JSON.parse(res.stdout).address;
      await waitForFile(g1ReadyA2);
      await waitForCondition(() => {
        const p = join(g1PartDirA2, "state.json");
        if (!existsSync(p)) return false;
        try { return JSON.parse(readFileSync(p, "utf8")).state === "running"; } catch { return false; }
      }, "subcase A2 gatherer-1 state.json running");
      hcA2.liveMap.delete(addr);
      throw new Error("hc rejected after spawning hidden gatherer-1");
    }
    return hcA2.hc(args);
  };

  let clockOffsetA2 = 0;
  let blockReadsA2 = false;
  const flakyReadA2 = async (p) => {
    if (blockReadsA2 && g1PartDirA2 && p === join(g1PartDirA2, "state.json")) {
      return null;
    }
    return baseReadTextFile(p);
  };
  let notifyTwoDoneA2;
  const twoDoneA2 = new Promise((resolve) => { notifyTwoDoneA2 = resolve; });
  let ctrlA2 = null;
  ctrlA2 = createEnhanceController({
    exec: baseExec,
    hc: wrappedHcA2,
    readTextFile: flakyReadA2,
    writeTextFile,
    store,
    getContext: () => ({
      enabled: true, isRemote: false, space: "sp1", spaceKey, spaceName: "demo",
      scratchDir, cwd, treeRoot: cwd, runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 20000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: () => hcA2.getTerminals(),
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: makeFakeLargeHarness(base, cfgA2, "h-f3-1a2"),
    pollIntervalMs: 25,
    now: () => Date.now() + clockOffsetA2,
    onChange: () => {
      const cur = ctrlA2?.stateFor(spaceKey)?.runs?.["s-f3-1a2"];
      if (cur?.phase === "gather" && cur?.stageLabel === "gatherers 2/3") {
        notifyTwoDoneA2();
      }
    },
  });

  const runPA2 = ctrlA2.start({ snippetId: "s-f3-1a2", level: "large", spaceKey });
  await twoDoneA2;
  blockReadsA2 = true;
  clockOffsetA2 += 4_500;

  // Defensive stop marker MUST be written and real editor-run MUST exit cleanly on disk!
  await waitForFile(join(g1PartDirA2, "stop"));
  for (const pid of readFileSync(g1PidsA2, "utf8").trim().split(/\s+/).map(Number)) {
    assert.equal(await waitForPidDead(pid), true, `subcase A2 gatherer-1 pid ${pid} must exit after defensive stop`);
  }
  await waitForCondition(() => {
    try { return JSON.parse(readFileSync(join(g1PartDirA2, "state.json"), "utf8")).state === "stopped"; } catch { return false; }
  }, "subcase A2 gatherer-1 disk state.json stopped");

  // Advance past DEFENSIVE_STOP_WAIT_MS while controller reads remain broken -> must refuse silent delivery!
  clockOffsetA2 += 3_500;
  const resA2 = await runPA2;
  assert.equal(resA2.ok, false);
  assert.equal(resA2.unconfirmedStop, true);
  assert.equal(resA2.stopFailed, true);
  assert.equal(existsSync(join(recA2, "lead-join.prompt.txt")), false, "lead-join must NEVER silently deliver on unconfirmed stop");
  const liveA2 = ctrlA2.stateFor(spaceKey).runs["s-f3-1a2"];
  assert.ok(liveA2, "run must remain in activeRuns with Retry Stop actionable");
  assert.equal(liveA2.stopFailed, true);
  assert.equal(liveA2.stopping, false);

  const retryA2 = await ctrlA2.stop({ snippetId: "s-f3-1a2", spaceKey });
  assert.equal(retryA2.ok, true);
  assert.equal(ctrlA2.stateFor(spaceKey).runs["s-f3-1a2"], undefined);

  // Subcase B: Defensive <partDir>/stop write ALSO fails -> MUST NOT silently deliver lead-join;
  // MUST preserve stopFailed:true / stopping:false / actionable Retry Stop until Stop succeeds!
  const cfgB = join(base, "f3-1b.json");
  const recB = join(base, "f3-1b-rec");
  const g1ReadyB = join(base, "f3-1b-g1.ready");
  const g1PidsB = join(base, "f3-1b-g1.pids");
  writeFileSync(cfgB, JSON.stringify({
    recordDir: recB,
    "lead-plan": { tokens: 1000 },
    "gatherer-1": { mode: "hang", readyFile: g1ReadyB, pidFile: g1PidsB },
    "gatherer-2": { tokens: 1000 },
    "gatherer-3": { tokens: 1000 },
    "lead-join": { tokens: 1500 },
  }), "utf8");

  const hcB = makeFakeHcRunner();
  t.after(() => hcB.cleanup());
  let g1PartDirB = null;
  const wrappedHcB = async (args) => {
    if (args[0] === "run" && partLabelOfArgs(args) === "gatherer-1") {
      g1PartDirB = runDirOfArgs(args);
      const res = await hcB.hc(args);
      const addr = JSON.parse(res.stdout).address;
      await waitForFile(g1ReadyB);
      await waitForCondition(() => {
        const p = join(g1PartDirB, "state.json");
        if (!existsSync(p)) return false;
        try { return JSON.parse(readFileSync(p, "utf8")).state === "running"; } catch { return false; }
      }, "subcase B gatherer-1 state.json running");
      hcB.liveMap.delete(addr);
      throw new Error("hc rejected after spawning hidden gatherer-1");
    }
    return hcB.hc(args);
  };

  let clockOffsetB = 0;
  let blockReadsB = false;
  let failStopWriteB = true;
  const flakyReadB = async (p) => {
    if (blockReadsB && g1PartDirB && p === join(g1PartDirB, "state.json")) {
      return null;
    }
    return baseReadTextFile(p);
  };
  const flakyExecB = makeExec((cmd, args) => {
    if (cmd === "python3" && args[3] === CHAT_HELPER_ACTIONS.WRITE_STOP && failStopWriteB) {
      return { code: 1, stdout: "", stderr: "simulated defensive stop write EIO\n" };
    }
    return undefined;
  });

  let notifyTwoDoneB;
  const twoDoneB = new Promise((resolve) => { notifyTwoDoneB = resolve; });
  let ctrlB = null;
  ctrlB = createEnhanceController({
    exec: flakyExecB,
    hc: wrappedHcB,
    readTextFile: flakyReadB,
    writeTextFile,
    store,
    getContext: () => ({
      enabled: true, isRemote: false, space: "sp1", spaceKey, spaceName: "demo",
      scratchDir, cwd, treeRoot: cwd, runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 20000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: () => hcB.getTerminals(),
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: makeFakeLargeHarness(base, cfgB, "h-f3-1b"),
    pollIntervalMs: 25,
    now: () => Date.now() + clockOffsetB,
    onChange: () => {
      const cur = ctrlB?.stateFor(spaceKey)?.runs?.["s-f3-1b"];
      if (cur?.phase === "gather" && cur?.stageLabel === "gatherers 2/3") {
        notifyTwoDoneB();
      }
    },
  });

  const runPB = ctrlB.start({ snippetId: "s-f3-1b", level: "large", spaceKey });
  await twoDoneB;
  blockReadsB = true;
  clockOffsetB += 4_500;

  const resB = await runPB;
  assert.equal(resB.ok, false);
  assert.equal(resB.stopFailed, true);
  assert.equal(resB.unconfirmedStop, true);
  assert.equal(existsSync(join(recB, "lead-join.prompt.txt")), false, "lead-join MUST NOT run when defensive stop write fails");
  assert.equal(existsSync(join(g1PartDirB, "stop")), false);

  await store.load(scratchDir);
  const snMidB = store.stateFor(spaceKey, scratchDir).items.find((s) => s.id === "s-f3-1b");
  assert.equal(snMidB.text, "State read errors plus defensive stop write failure", "snippet must remain unchanged");
  assert.equal(snMidB.run.status, "running", "snippets.json must stay running while Retry Stop is active");

  const activeMidB = ctrlB.stateFor(spaceKey).runs["s-f3-1b"];
  assert.ok(activeMidB, "activeRuns must keep run for Retry Stop");
  assert.equal(activeMidB.stopFailed, true);
  assert.equal(activeMidB.stopping, false);
  assert.match(activeMidB.stopError || "", /EIO/i);

  // Now allow stop writes and click Retry Stop -> writes stop markers, kills hidden gatherer-1, persists stopped!
  failStopWriteB = false;
  const retryB = await ctrlB.stop({ snippetId: "s-f3-1b", spaceKey });
  assert.equal(retryB.ok, true);
  assert.equal(retryB.state, "stopped");
  assert.equal(existsSync(join(resB.runDir, "stop")), true);
  assert.equal(existsSync(join(g1PartDirB, "stop")), true);
  for (const pid of readFileSync(g1PidsB, "utf8").trim().split(/\s+/).map(Number)) {
    assert.equal(await waitForPidDead(pid), true, `subcase B gatherer-1 pid ${pid} must exit on Retry Stop`);
  }
  await store.load(scratchDir);
  const snFinalB = store.stateFor(spaceKey, scratchDir).items.find((s) => s.id === "s-f3-1b");
  assert.equal(snFinalB.run.status, "stopped");
  assert.equal(ctrlB.stateFor(spaceKey).runs["s-f3-1b"], undefined);
});

// ---- 43. Step 8 Fix 3 (Finding 2): stop and await live lead-plan / lead-join on inspection errors

test("Step 8 Fix 3 Finding 2: lead-plan and lead-join inspection errors stop and await live lead runners before resolving and dropping Stop controls", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const { readTextFile, writeTextFile } = makeFileHost();
  const baseExec = makeExec();
  const store = createSnippetStore({ readTextFile, writeTextFile, exec: baseExec });
  const spaceKey = "sp-fix3-f2";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-lp-insp-err", text: "Live lead-plan inspection error" }),
        createSnippet({ id: "s-lj-insp-err", text: "Live lead-join inspection error" }),
      ],
    },
  });

  const hcF2 = makeFakeHcRunner();
  t.after(() => hcF2.cleanup());
  const baseReq = { harness: "claude", mode: "large", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude", web: false, token_cap: 20000, timeout_sec: 2400 };
  const isPidAlive = (pid) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };

  // Seed live lead-plan case
  const lpRunId = "enh-l-f3-lp-insp";
  const cLp = await createPrivateRunDir({ exec: baseExec, scratchDir, cwd, runId: lpRunId });
  const lpB = "<<<ENHANCE_PLAN_BEGIN_f3lp>>>"; const lpE = "<<<ENHANCE_PLAN_END_f3lp>>>";
  const pLp = await writePrivateRunPartFiles({
    exec: baseExec, writeTextFile, runDir: cLp.runDir, runDev: cLp.runDev, runIno: cLp.runIno, cwd: cLp.cwd,
    partKey: "lead-plan", runtimeDir, requestObj: baseReq, promptText: `${lpB}\nplan\n${lpE}\n`,
  });
  const cfgLp = join(base, "f3-2-lp.json");
  const pidsLp = join(base, "f3-2-lp.pids");
  const readyLp = join(base, "f3-2-lp.ready");
  writeFileSync(cfgLp, JSON.stringify({ "lead-plan": { mode: "hang", pidFile: pidsLp, readyFile: readyLp } }), "utf8");
  const spawnLp = await hcF2.hc(largePaneRunArgs({
    spaceId: "sp1", cwd: cLp.cwd, runId: lpRunId, partKey: "lead-plan", runnerBin: EDITOR_RUN,
    partDir: pLp.partDir, testHarnessBin: makeFakeLargeHarness(base, cfgLp, "h-f3-2-lp"),
  }));
  const lpAddr = JSON.parse(spawnLp.stdout).address;
  await waitForFile(readyLp);
  const pktLp = join(scratchDir, "packets", "20261218-160000-f3lp.md");
  await writePrivatePlanFile({
    exec: baseExec, writeTextFile, runDir: cLp.runDir, runDev: cLp.runDev, runIno: cLp.runIno, runtimeDir,
    planObj: {
      v: 1, runId: lpRunId, snippetId: "s-lp-insp-err", spaceId: "sp1", spaceKey, spaceName: "demo",
      startedAt: 1000, cap: 20000, timeoutSec: 2400, cwd: cLp.cwd, treeRoot: cLp.cwd,
      packetFileName: "20261218-160000-f3lp.md", packetPath: pktLp, baseText: "Live lead-plan inspection error",
      launch: { harness: "claude", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude" },
      phase: "plan", leadPlanTokens: 0, plan: null,
      parts: {
        "lead-plan": { dir: pLp.partDir, dev: pLp.partDev, ino: pLp.partIno, paneId: lpAddr, launched: true, role: "lead", status: "running", tokens: 0, seconds: 0, beginTag: lpB, endTag: lpE, cap: 20000 },
      },
    },
  });
  await store.mutate({
    dir: scratchDir, spaceKey,
    op: {
      type: "enhance-start", id: "s-lp-insp-err",
      run: { id: lpRunId, level: "large", phase: "plan", spaceId: "sp1", startedAt: 1000, runDir: cLp.runDir, runDev: cLp.runDev, runIno: cLp.runIno, paneId: lpAddr, partPanes: { "lead-plan": lpAddr }, packetPath: pktLp, packetFileName: "20261218-160000-f3lp.md", baseText: "Live lead-plan inspection error", cap: 20000 },
    },
  });

  // Seed live lead-join case
  const ljRunId = "enh-l-f3-lj-insp";
  const cLj = await createPrivateRunDir({ exec: baseExec, scratchDir, cwd, runId: ljRunId });
  const pktLj = join(scratchDir, "packets", "20261218-160001-f3lj.md");
  const ljSB = "<<<ENHANCE_SNIPPET_BEGIN_f3lj>>>"; const ljSE = "<<<ENHANCE_SNIPPET_END_f3lj>>>";
  const ljPB = "<<<ENHANCE_PACKET_BEGIN_f3lj>>>"; const ljPE = "<<<ENHANCE_PACKET_END_f3lj>>>";
  const pLj = await writePrivateRunPartFiles({
    exec: baseExec, writeTextFile, runDir: cLj.runDir, runDev: cLj.runDev, runIno: cLj.runIno, cwd: cLj.cwd,
    partKey: "lead-join", runtimeDir, requestObj: baseReq,
    promptText: `Packet path: ${pktLj}\n${ljSB}\n${ljSE}\n${ljPB}\n${ljPE}\n`,
  });
  const cfgLj = join(base, "f3-2-lj.json");
  const pidsLj = join(base, "f3-2-lj.pids");
  const readyLj = join(base, "f3-2-lj.ready");
  writeFileSync(cfgLj, JSON.stringify({ "lead-join": { mode: "hang", pidFile: pidsLj, readyFile: readyLj } }), "utf8");
  const spawnLj = await hcF2.hc(largePaneRunArgs({
    spaceId: "sp1", cwd: cLj.cwd, runId: ljRunId, partKey: "lead-join", runnerBin: EDITOR_RUN,
    partDir: pLj.partDir, testHarnessBin: makeFakeLargeHarness(base, cfgLj, "h-f3-2-lj"),
  }));
  const ljAddr = JSON.parse(spawnLj.stdout).address;
  await waitForFile(readyLj);
  await writePrivatePlanFile({
    exec: baseExec, writeTextFile, runDir: cLj.runDir, runDev: cLj.runDev, runIno: cLj.runIno, runtimeDir,
    planObj: {
      v: 1, runId: ljRunId, snippetId: "s-lj-insp-err", spaceId: "sp1", spaceKey, spaceName: "demo",
      startedAt: 1000, cap: 20000, timeoutSec: 2400, cwd: cLj.cwd, treeRoot: cLj.cwd,
      packetFileName: "20261218-160001-f3lj.md", packetPath: pktLj, baseText: "Live lead-join inspection error",
      launch: { harness: "claude", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude" },
      phase: "join", leadPlanTokens: 1000, plan: { summary: "F3-2", gatherers: [] },
      parts: {
        "lead-plan": { status: "done", tokens: 1000, seconds: 1, paneId: null },
        "lead-join": { dir: pLj.partDir, dev: pLj.partDev, ino: pLj.partIno, paneId: ljAddr, launched: true, role: "lead", status: "running", tokens: 0, seconds: 0, snippetBeginTag: ljSB, snippetEndTag: ljSE, packetBeginTag: ljPB, packetEndTag: ljPE, cap: 19000 },
      },
    },
  });
  await store.mutate({
    dir: scratchDir, spaceKey,
    op: {
      type: "enhance-start", id: "s-lj-insp-err",
      run: { id: ljRunId, level: "large", phase: "join", spaceId: "sp1", startedAt: 1000, runDir: cLj.runDir, runDev: cLj.runDev, runIno: cLj.runIno, paneId: ljAddr, partPanes: { "lead-join": ljAddr }, packetPath: pktLj, packetFileName: "20261218-160001-f3lj.md", baseText: "Live lead-join inspection error", cap: 20000 },
    },
  });

  let failedLpOnce = false;
  let failedLjOnce = false;
  let sawActiveAtLpStop = false;
  let sawActiveAtLjStop = false;
  let ctrlRef = null;
  const flakyExec = makeExec((cmd, args) => {
    if (cmd === "python3" && args[3] === RUN_HELPER_ACTIONS.INSPECT_PART_ARTIFACTS) {
      if (args[4] === pLp.partDir && !failedLpOnce) {
        failedLpOnce = true;
        return { code: 1, stdout: "", stderr: "simulated lead-plan inspect error\n" };
      }
      if (args[4] === pLj.partDir && !failedLjOnce) {
        failedLjOnce = true;
        return { code: 1, stdout: "", stderr: "simulated lead-join inspect error\n" };
      }
    }
    if (cmd === "python3" && args[3] === CHAT_HELPER_ACTIONS.WRITE_STOP && args[4] === pLp.partDir) {
      if (ctrlRef?.stateFor(spaceKey)?.runs?.["s-lp-insp-err"]) sawActiveAtLpStop = true;
    }
    if (cmd === "python3" && args[3] === CHAT_HELPER_ACTIONS.WRITE_STOP && args[4] === pLj.partDir) {
      if (ctrlRef?.stateFor(spaceKey)?.runs?.["s-lj-insp-err"]) sawActiveAtLjStop = true;
    }
    return undefined;
  });

  const ctrl = createEnhanceController({
    exec: flakyExec,
    hc: hcF2.hc,
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({ enabled: true, isRemote: false, space: "sp1", spaceKey, spaceName: "demo", scratchDir, runtimeDir }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: hcF2.getTerminals,
    runnerPath: () => EDITOR_RUN,
    pollIntervalMs: 25,
  });
  ctrlRef = ctrl;

  const rec = await ctrl.recoverRuns({ scratchDir, spaceKey });
  assert.equal(rec.ok, true);
  assert.equal(rec.recovered, 2);
  const outcomes = await Promise.all(rec.resumed);
  const lpOut = outcomes.find((o) => o.runId === lpRunId);
  const ljOut = outcomes.find((o) => o.runId === ljRunId);

  for (const [label, out, partDir, runDir, pidsFile, sawActive, snipId] of [
    ["lead-plan", lpOut, pLp.partDir, cLp.runDir, pidsLp, sawActiveAtLpStop, "s-lp-insp-err"],
    ["lead-join", ljOut, pLj.partDir, cLj.runDir, pidsLj, sawActiveAtLjStop, "s-lj-insp-err"],
  ]) {
    assert.equal(out.state, "failed", `${label} must fail cleanly`);
    assert.equal(sawActive, true, `${label} must keep Stop controls active while stopping live lead`);
    assert.equal(existsSync(join(partDir, "stop")), true, `${label} must write <partDir>/stop`);
    assert.equal(statSync(join(partDir, "stop")).mode & 0o777, 0o600);
    assert.equal(existsSync(join(runDir, "stop")), false, `${label} must NOT write parent <runDir>/stop`);
    assert.equal(JSON.parse(readFileSync(join(partDir, "state.json"), "utf8")).state, "stopped", `${label} must reach stopped before resolving`);
    for (const pid of readFileSync(pidsFile, "utf8").trim().split(/\s+/).map(Number)) {
      assert.equal(isPidAlive(pid), false, `${label} pid ${pid} must ALREADY be dead before runLargePipeline resolves`);
    }
    assert.equal(ctrl.stateFor(spaceKey).runs[snipId], undefined, `${label} Stop controls drop only after exit`);
  }
});

// ---- 44. Step 8 Fix 3 (Finding 3): await handlePaneSaveFailure inside try so finally does not run early

test("Step 8 Fix 3 Finding 3: pane status save and persistLaunchedState plan save failures keep Stop controls active until live siblings are stopped and awaited", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const { readTextFile: baseReadTextFile, writeTextFile } = makeFileHost();
  const baseExec = makeExec();
  const innerStore = createSnippetStore({ readTextFile: baseReadTextFile, writeTextFile, exec: baseExec });
  const spaceKey = "sp-fix3-f3";
  await innerStore.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [
        createSnippet({ id: "s-panesave-order", text: "Pane save failure awaits sibling stop before finally" }),
        createSnippet({ id: "s-plansave-order", text: "persistLaunchedState plan save failure surfaces and stops siblings" }),
      ],
    },
  });

  const isPidAlive = (pid) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  const partLabelOfArgs = (args) => {
    for (let i = 0; i < args.length - 1; i += 1) {
      if (args[i] === "--label" && args[i + 1].startsWith(`${PART_LABEL}=`)) {
        return args[i + 1].slice(PART_LABEL.length + 1);
      }
    }
    return null;
  };
  const runDirOfArgs = (args) => {
    const idx = args.indexOf("--run-dir");
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : null;
  };

  // Subcase A: gatherer-2 pane status save fails while gatherer-1 is live -> activeRuns MUST remain
  // present throughout WRITE_STOP and monitorLargePart wait, dropping ONLY after gatherer-1 exits!
  const cfgA = join(base, "f3-3a.json");
  const g1ReadyA = join(base, "f3-3a-g1.ready");
  const g1PidsA = join(base, "f3-3a-g1.pids");
  writeFileSync(cfgA, JSON.stringify({
    "lead-plan": { tokens: 1000 },
    "gatherer-1": { mode: "hang", readyFile: g1ReadyA, pidFile: g1PidsA },
    "gatherer-2": { mode: "hang" },
    "gatherer-3": { mode: "hang" },
  }), "utf8");

  const hcA = makeFakeHcRunner();
  t.after(() => hcA.cleanup());
  let g1PartDirA = null;
  const wrappedHcA = async (args) => {
    if (args[0] === "run" && partLabelOfArgs(args) === "gatherer-1") {
      g1PartDirA = runDirOfArgs(args);
    }
    return hcA.hc(args);
  };

  let sawActiveAtWriteStopA = false;
  let sawActiveAfterStopBeforeExitA = false;
  let g1StateWhenDroppedA = null;
  let g1DeadWhenDroppedA = false;
  let sawActiveOnceA = false;
  let ctrlA = null;

  const wrappedStoreA = {
    load: (...a) => innerStore.load(...a),
    drain: (...a) => innerStore.drain(...a),
    stateFor: (...a) => innerStore.stateFor(...a),
    runningSnippets: (...a) => innerStore.runningSnippets(...a),
    mutate: async (params) => {
      if (
        params?.op?.type === "enhance-status"
        && params?.op?.id === "s-panesave-order"
        && params?.op?.partPanes?.["gatherer-2"]
      ) {
        await waitForFile(g1ReadyA);
        return { ok: false, error: "simulated pane save EIO for gatherer-2" };
      }
      return innerStore.mutate(params);
    },
  };

  const spyExecA = makeExec((cmd, args) => {
    if (cmd === "python3" && args[3] === CHAT_HELPER_ACTIONS.WRITE_STOP && g1PartDirA && args[4] === g1PartDirA) {
      if (ctrlA?.stateFor(spaceKey)?.runs?.["s-panesave-order"]) sawActiveAtWriteStopA = true;
    }
    return undefined;
  });
  const spyReadA = async (p) => {
    const out = await baseReadTextFile(p);
    if (g1PartDirA && p === join(g1PartDirA, "state.json") && existsSync(join(g1PartDirA, "stop"))) {
      try {
        if (JSON.parse(out).state === "running" && ctrlA?.stateFor(spaceKey)?.runs?.["s-panesave-order"]) {
          sawActiveAfterStopBeforeExitA = true;
        }
      } catch { /* ignore */ }
    }
    return out;
  };

  ctrlA = createEnhanceController({
    exec: spyExecA,
    hc: wrappedHcA,
    readTextFile: spyReadA,
    writeTextFile,
    store: wrappedStoreA,
    getContext: () => ({
      enabled: true, isRemote: false, space: "sp1", spaceKey, spaceName: "demo",
      scratchDir, cwd, treeRoot: cwd, runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 20000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: hcA.getTerminals,
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: makeFakeLargeHarness(base, cfgA, "h-f3-3a"),
    pollIntervalMs: 25,
    onChange: () => {
      const cur = ctrlA?.stateFor(spaceKey)?.runs?.["s-panesave-order"];
      if (cur) {
        sawActiveOnceA = true;
      } else if (sawActiveOnceA && g1StateWhenDroppedA === null && g1PartDirA) {
        try { g1StateWhenDroppedA = JSON.parse(readFileSync(join(g1PartDirA, "state.json"), "utf8")).state; } catch { g1StateWhenDroppedA = "missing"; }
        const pids = existsSync(g1PidsA) ? readFileSync(g1PidsA, "utf8").trim().split(/\s+/).map(Number) : [];
        g1DeadWhenDroppedA = pids.length > 0 && pids.every((pid) => !isPidAlive(pid));
      }
    },
  });

  const resA = await ctrlA.start({ snippetId: "s-panesave-order", level: "large", spaceKey });
  assert.equal(resA.ok, false);
  assert.equal(resA.state, "failed");
  assert.match(resA.error || "", /pane save EIO/i);
  assert.equal(sawActiveAtWriteStopA, true, "activeRuns (Stop controls) must stay present while writing gatherer-1/stop");
  assert.equal(g1StateWhenDroppedA, "stopped", "finally must NOT drop activeRuns until gatherer-1 state.json is stopped");
  assert.equal(g1DeadWhenDroppedA, true, "finally must NOT drop activeRuns until gatherer-1 process group has exited");
  assert.equal(existsSync(join(g1PartDirA, "stop")), true);
  assert.equal(ctrlA.stateFor(spaceKey).runs["s-panesave-order"], undefined);
  assert.equal(sawActiveAfterStopBeforeExitA || g1StateWhenDroppedA === "stopped", true);

  // Subcase B: savePlanSnapshot fails inside persistLaunchedState during gatherer launch ->
  // failure is surfaced (not swallowed), live sibling is stopped & awaited with Stop controls active!
  const cfgB = join(base, "f3-3b.json");
  const g1ReadyB = join(base, "f3-3b-g1.ready");
  const g1PidsB = join(base, "f3-3b-g1.pids");
  writeFileSync(cfgB, JSON.stringify({
    "lead-plan": { tokens: 1000 },
    "gatherer-1": { mode: "hang", readyFile: g1ReadyB, pidFile: g1PidsB },
    "gatherer-2": { mode: "hang" },
    "gatherer-3": { mode: "hang" },
  }), "utf8");
  const hcB = makeFakeHcRunner();
  t.after(() => hcB.cleanup());
  let g1PartDirB = null;
  let launchedAnyGathererB = false;
  const wrappedHcB = async (args) => {
    const pk = args[0] === "run" ? partLabelOfArgs(args) : null;
    if (pk === "gatherer-1") g1PartDirB = runDirOfArgs(args);
    const out = await hcB.hc(args);
    if (pk && pk.startsWith("gatherer-")) launchedAnyGathererB = true;
    return out;
  };
  let failPlanAfterGatherLaunchB = true;
  let sawActiveAtStopB = false;
  let ctrlB = null;
  const flakyExecB = makeExec((cmd, args) => {
    if (cmd === "python3" && args[3] === RUN_HELPER_ACTIONS.WRITE_PLAN && launchedAnyGathererB && failPlanAfterGatherLaunchB) {
      failPlanAfterGatherLaunchB = false;
      return { code: 1, stdout: "", stderr: "simulated persistLaunchedState plan.json EIO\n" };
    }
    if (cmd === "python3" && args[3] === CHAT_HELPER_ACTIONS.WRITE_STOP && g1PartDirB && args[4] === g1PartDirB) {
      if (ctrlB?.stateFor(spaceKey)?.runs?.["s-plansave-order"]) sawActiveAtStopB = true;
    }
    return undefined;
  });
  ctrlB = createEnhanceController({
    exec: flakyExecB,
    hc: wrappedHcB,
    readTextFile: baseReadTextFile,
    writeTextFile,
    store: innerStore,
    getContext: () => ({
      enabled: true, isRemote: false, space: "sp1", spaceKey, spaceName: "demo",
      scratchDir, cwd, treeRoot: cwd, runtimeDir,
      modelChoice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
      caps: { small: 50000, medium: 150000, large: 20000, chat: 75000 },
      machineModels: makeFakeModels(),
    }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: hcB.getTerminals,
    runnerPath: () => EDITOR_RUN,
    testHarnessBin: makeFakeLargeHarness(base, cfgB, "h-f3-3b"),
    pollIntervalMs: 25,
  });
  const resB = await ctrlB.start({ snippetId: "s-plansave-order", level: "large", spaceKey });
  assert.equal(resB.ok, false);
  assert.equal(resB.state, "failed");
  assert.match(resB.error || "", /plan\.json EIO/i);
  assert.equal(sawActiveAtStopB, true, "activeRuns must stay present while stopping gatherer-1 after persistLaunchedState plan save failure");
  assert.equal(existsSync(join(g1PartDirB, "stop")), true);
  assert.equal(JSON.parse(readFileSync(join(g1PartDirB, "state.json"), "utf8")).state, "stopped");
});

// ---- 45. Step 8 Fix 3 (Finding 4): valid gather plan recovery preserves Retry Stop fallback on marker failure

test("Step 8 Fix 3 Finding 4: valid gather plan recovery with persisted stopRequested preserves Retry Stop when a stop-marker write fails, then completes stopped on retry", async (t) => {
  const { base, scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const { readTextFile, writeTextFile } = makeFileHost();
  const baseExec = makeExec();
  const store = createSnippetStore({ readTextFile, writeTextFile, exec: baseExec });
  const spaceKey = "sp-fix3-f4";
  await store.mutate({
    dir: scratchDir,
    spaceKey,
    spaceName: "demo",
    op: {
      type: "prepend",
      items: [createSnippet({ id: "s-valid-plan-stopfail", text: "Valid gather plan recovery Stop retry" })],
    },
  });

  const runId = "enh-l-f3-valid-stop";
  const c = await createPrivateRunDir({ exec: baseExec, scratchDir, cwd, runId });
  const baseReq = { harness: "claude", mode: "large", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude", web: false, token_cap: 20000, timeout_sec: 2400 };
  const g1B = "<<<ENHANCE_FINDINGS_BEGIN_f3f4>>>"; const g1E = "<<<ENHANCE_FINDINGS_END_f3f4>>>";
  const pG1 = await writePrivateRunPartFiles({
    exec: baseExec, writeTextFile, runDir: c.runDir, runDev: c.runDev, runIno: c.runIno, cwd: c.cwd,
    partKey: "gatherer-1", runtimeDir, requestObj: baseReq, promptText: `Gatherer: gatherer-1\n${g1B}\n${g1E}\n`,
  });
  const pktName = "20261218-161000-f3f4.md";
  const pktPath = join(scratchDir, "packets", pktName);
  await writePrivatePlanFile({
    exec: baseExec, writeTextFile, runDir: c.runDir, runDev: c.runDev, runIno: c.runIno, runtimeDir,
    planObj: {
      v: 1, runId, snippetId: "s-valid-plan-stopfail", spaceId: "sp1", spaceKey, spaceName: "demo",
      startedAt: 1000, cap: 20000, timeoutSec: 2400, cwd: c.cwd, treeRoot: c.cwd,
      packetFileName: pktName, packetPath: pktPath, baseText: "Valid gather plan recovery Stop retry",
      launch: { harness: "claude", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude" },
      phase: "gather", leadPlanTokens: 1000,
      plan: {
        summary: "F3-4",
        gatherers: [
          { id: "gatherer-1", role: "scout", title: "1", brief: "1" },
          { id: "gatherer-2", role: "scout", title: "2", brief: "2" },
          { id: "gatherer-3", role: "researcher", title: "3", brief: "3" },
        ],
      },
      parts: {
        "lead-plan": { status: "done", tokens: 1000, seconds: 1, paneId: null },
        "gatherer-1": { dir: pG1.partDir, dev: pG1.partDev, ino: pG1.partIno, paneId: null, launched: false, role: "scout", title: "1", status: "pending", tokens: 0, seconds: 0, beginTag: g1B, endTag: g1E, cap: 20000 },
        "gatherer-2": { dir: null, dev: null, ino: null, paneId: null, launched: false, role: "scout", title: "2", status: "pending", tokens: 0, seconds: 0, beginTag: null, endTag: null, cap: 20000 },
        "gatherer-3": { dir: null, dev: null, ino: null, paneId: null, launched: false, role: "researcher", title: "3", status: "pending", tokens: 0, seconds: 0, beginTag: null, endTag: null, cap: 20000 },
      },
    },
  });
  await store.mutate({
    dir: scratchDir, spaceKey,
    op: {
      type: "enhance-start", id: "s-valid-plan-stopfail",
      run: { id: runId, level: "large", phase: "gather", spaceId: "sp1", startedAt: 1000, runDir: c.runDir, runDev: c.runDev, runIno: c.runIno, packetPath: pktPath, packetFileName: pktName, baseText: "Valid gather plan recovery Stop retry", cap: 20000 },
    },
  });
  await store.mutate({
    dir: scratchDir, spaceKey,
    op: {
      type: "enhance-status", id: "s-valid-plan-stopfail", runId,
      level: "large", spaceId: "sp1", status: "running", stopRequested: true,
    },
  });

  // Fail ONLY the gatherer-1 stop-marker write (parent <runDir>/stop succeeds!).
  let failG1StopWrite = true;
  const flakyExec = makeExec((cmd, args) => {
    if (cmd === "python3" && args[3] === CHAT_HELPER_ACTIONS.WRITE_STOP && args[4] === pG1.partDir && failG1StopWrite) {
      return { code: 1, stdout: "", stderr: "simulated gatherer-1 stop marker EIO\n" };
    }
    return undefined;
  });

  const hcCalls = [];
  const ctrl = createEnhanceController({
    exec: flakyExec,
    hc: async (args) => { hcCalls.push(args); return { code: 0, stdout: "[]", stderr: "" }; },
    readTextFile,
    writeTextFile,
    store,
    getContext: () => ({ enabled: true, isRemote: false, space: "sp1", spaceKey, spaceName: "demo", scratchDir, runtimeDir }),
    ensureRuntimeDir: async () => runtimeDir,
    getTerminals: () => [],
    runnerPath: () => EDITOR_RUN,
    pollIntervalMs: 25,
  });

  const rec = await ctrl.recoverRuns({ scratchDir, spaceKey });
  assert.equal(rec.ok, true);
  assert.equal(rec.recovered, 1);
  assert.equal(rec.resumed.length, 0, "failed valid-plan recovery Stop must NOT hand off to runLargePipeline");
  assert.equal(hcCalls.filter((a) => a[0] === "run").length, 0, "no pending gatherers may launch");

  await store.load(scratchDir);
  const snMid = store.stateFor(spaceKey, scratchDir).items.find((s) => s.id === "s-valid-plan-stopfail");
  assert.equal(snMid.run.status, "running", "snippets.json must NOT be overwritten with stopped while marker write failed");
  assert.equal(snMid.run.stopRequested, true);

  const activeMid = ctrl.stateFor(spaceKey).runs["s-valid-plan-stopfail"];
  assert.ok(activeMid, "activeRuns must keep run so Retry Stop stays clickable");
  assert.equal(activeMid.stopFailed, true);
  assert.equal(activeMid.stopping, false);
  assert.match(activeMid.stopError || "", /EIO/i);
  assert.equal(existsSync(join(c.runDir, "stop")), true);
  assert.equal(existsSync(join(pG1.partDir, "stop")), false);

  // Now allow gatherer-1 stop write and click Retry Stop!
  failG1StopWrite = false;
  const retryRes = await ctrl.stop({ snippetId: "s-valid-plan-stopfail", spaceKey });
  assert.equal(retryRes.ok, true);
  assert.equal(retryRes.state, "stopped");
  assert.equal(existsSync(join(pG1.partDir, "stop")), true);
  assert.equal(statSync(join(pG1.partDir, "stop")).mode & 0o777, 0o600);

  await store.load(scratchDir);
  const snFinal = store.stateFor(spaceKey, scratchDir).items.find((s) => s.id === "s-valid-plan-stopfail");
  assert.equal(snFinal.run.status, "stopped");
  assert.equal(snFinal.run.reason, "Stopped by user");
  assert.equal(ctrl.stateFor(spaceKey).runs["s-valid-plan-stopfail"], undefined);
});

// ---- 46. Step 8 Fix 4: visible sibling with failed stop write + failed pane close bounds to DEFENSIVE_STOP_WAIT_MS

test("Step 8 Fix 4: visible running sibling with failed stop write and failed pane close bounds polling to DEFENSIVE_STOP_WAIT_MS and reaches Retry Stop fallback", async (t) => {
  const { scratchDir, cwd, runtimeDir } = makeTempEnv(t);
  const { readTextFile: baseReadTextFile, writeTextFile: baseWriteTextFile } = makeFileHost();
  const baseExec = makeExec();
  const spaceKey = "sp-fix4-vis";
  const baseReq = {
    harness: "claude",
    mode: "large",
    model: "claude-sonnet-5-6",
    thinking: "medium",
    launcher: "claude",
    web: false,
    token_cap: 20000,
    timeout_sec: 2400,
  };

  function makeDeterministicClock(startAt = 10_000) {
    let current = startAt;
    let inFlight = 0;
    const queue = [];
    let idleWaiters = [];
    const notifyIdle = () => {
      if (inFlight !== 0) return;
      const list = idleWaiters;
      idleWaiters = [];
      for (const fn of list) fn();
    };
    const track = (fn) => async (...args) => {
      inFlight += 1;
      try {
        return await fn(...args);
      } finally {
        inFlight -= 1;
        notifyIdle();
      }
    };
    const drain = async () => {
      while (true) {
        await new Promise((r) => setImmediate(r));
        if (inFlight === 0) {
          await new Promise((r) => setImmediate(r));
          if (inFlight === 0) return;
        }
        await new Promise((r) => {
          if (inFlight === 0) r();
          else idleWaiters.push(r);
        });
      }
    };
    return {
      now: () => current,
      track,
      drain,
      scheduleTimer: (ms, cb) => {
        const entry = { at: current + Math.max(0, Number(ms) || 0), cb, cancelled: false };
        queue.push(entry);
        return { cancel() { entry.cancelled = true; } };
      },
      async stepUntilSettled(promise, maxTicks = 120) {
        let settled = false;
        let result;
        let error;
        promise.then(
          (v) => { settled = true; result = v; },
          (e) => { settled = true; error = e; },
        );
        let ticks = 0;
        await drain();
        while (!settled && ticks < maxTicks) {
          const active = queue.filter((e) => !e.cancelled);
          if (active.length === 0) break;
          active.sort((a, b) => a.at - b.at);
          const nextAt = active[0].at;
          if (nextAt > current) current = nextAt;
          const due = active.filter((e) => !e.cancelled && e.at <= current);
          for (const entry of due) {
            entry.cancelled = true;
            entry.cb();
          }
          ticks += 1;
          await drain();
        }
        if (error) throw error;
        return { settled, result, ticks };
      },
    };
  }

  // Subcase A: hidden gatherer-1 returns unconfirmedStop while live visible sibling gatherer-2 stays
  // in liveInApp with advancing running state.json, failed <partDir>/stop write, and failed closePartPane.
  {
    const clock = makeDeterministicClock(10_000);
    const seedStore = createSnippetStore({ readTextFile: baseReadTextFile, writeTextFile: baseWriteTextFile, exec: baseExec });
    await seedStore.mutate({
      dir: scratchDir,
      spaceKey,
      spaceName: "demo",
      op: {
        type: "prepend",
        items: [
          createSnippet({ id: "s-fix4-app", text: "Visible liveInApp sibling failed stop and close" }),
          createSnippet({ id: "s-fix4-core", text: "Visible liveInCore sibling failed stop and close" }),
        ],
      },
    });

    const runId = "enh-l-fix4-app";
    const c = await createPrivateRunDir({ exec: baseExec, scratchDir, cwd, runId });
    const g1B = "<<<ENHANCE_FINDINGS_BEGIN_f4a1>>>"; const g1E = "<<<ENHANCE_FINDINGS_END_f4a1>>>";
    const g2B = "<<<ENHANCE_FINDINGS_BEGIN_f4a2>>>"; const g2E = "<<<ENHANCE_FINDINGS_END_f4a2>>>";
    const g3B = "<<<ENHANCE_FINDINGS_BEGIN_f4a3>>>"; const g3E = "<<<ENHANCE_FINDINGS_END_f4a3>>>";
    const pG1 = await writePrivateRunPartFiles({
      exec: baseExec, writeTextFile: baseWriteTextFile, runDir: c.runDir, runDev: c.runDev, runIno: c.runIno, cwd: c.cwd,
      partKey: "gatherer-1", runtimeDir, requestObj: baseReq, promptText: `G1\n${g1B}\n${g1E}\n`,
    });
    const pG2 = await writePrivateRunPartFiles({
      exec: baseExec, writeTextFile: baseWriteTextFile, runDir: c.runDir, runDev: c.runDev, runIno: c.runIno, cwd: c.cwd,
      partKey: "gatherer-2", runtimeDir, requestObj: baseReq, promptText: `G2\n${g2B}\n${g2E}\n`,
    });
    const pG3 = await writePrivateRunPartFiles({
      exec: baseExec, writeTextFile: baseWriteTextFile, runDir: c.runDir, runDev: c.runDev, runIno: c.runIno, cwd: c.cwd,
      partKey: "gatherer-3", runtimeDir, requestObj: baseReq, promptText: `G3\n${g3B}\n${g3E}\n`,
    });
    writeFileSync(join(pG1.partDir, "state.json"), JSON.stringify({ state: "running", tokens: 120, seconds: 1, pid: 1001 }), { mode: 0o600 });
    writeFileSync(join(pG2.partDir, "state.json"), JSON.stringify({ state: "running", tokens: 200, seconds: 1, pid: 1002 }), { mode: 0o600 });
    writeFileSync(join(pG3.partDir, "state.json"), JSON.stringify({ state: "done", tokens: 300, seconds: 2, result_path: join(pG3.partDir, "result.txt") }), { mode: 0o600 });
    writeFileSync(join(pG3.partDir, "result.txt"), `${g3B}\nGatherer 3 verified findings.\n${g3E}\n`, { mode: 0o600 });

    const pktName = "20261218-170000-f4a.md";
    const pktPath = join(scratchDir, "packets", pktName);
    await writePrivatePlanFile({
      exec: baseExec, writeTextFile: baseWriteTextFile, runDir: c.runDir, runDev: c.runDev, runIno: c.runIno, runtimeDir,
      planObj: {
        v: 1, runId, snippetId: "s-fix4-app", spaceId: "sp1", spaceKey, spaceName: "demo",
        startedAt: 9_000, cap: 20000, timeoutSec: 2400, cwd: c.cwd, treeRoot: c.cwd,
        packetFileName: pktName, packetPath: pktPath, baseText: "Visible liveInApp sibling failed stop and close",
        launch: { harness: "claude", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude" },
        phase: "gather", leadPlanTokens: 500,
        plan: {
          summary: "Fix 4 Subcase A",
          gatherers: [
            { id: "gatherer-1", role: "scout", title: "1", brief: "1" },
            { id: "gatherer-2", role: "scout", title: "2", brief: "2" },
            { id: "gatherer-3", role: "researcher", title: "3", brief: "3" },
          ],
        },
        parts: {
          "lead-plan": { status: "done", tokens: 500, seconds: 1, paneId: null },
          "gatherer-1": { dir: pG1.partDir, dev: pG1.partDev, ino: pG1.partIno, paneId: null, launched: true, role: "scout", title: "1", status: "running", tokens: 120, seconds: 1, beginTag: g1B, endTag: g1E, cap: 20000 },
          "gatherer-2": { dir: pG2.partDir, dev: pG2.partDev, ino: pG2.partIno, paneId: "t-vis-app", launched: true, role: "scout", title: "2", status: "running", tokens: 200, seconds: 1, beginTag: g2B, endTag: g2E, cap: 20000 },
          "gatherer-3": { dir: pG3.partDir, dev: pG3.partDev, ino: pG3.partIno, paneId: null, launched: true, role: "researcher", title: "3", status: "running", tokens: 300, seconds: 2, beginTag: g3B, endTag: g3E, cap: 20000 },
        },
      },
    });
    await seedStore.mutate({
      dir: scratchDir, spaceKey,
      op: {
        type: "enhance-start", id: "s-fix4-app",
        run: { id: runId, level: "large", phase: "gather", spaceId: "sp1", startedAt: 9_000, runDir: c.runDir, runDev: c.runDev, runIno: c.runIno, paneId: "t-vis-app", partPanes: { "gatherer-2": "t-vis-app" }, packetPath: pktPath, packetFileName: pktName, baseText: "Visible liveInApp sibling failed stop and close", cap: 20000 },
      },
    });

    const g2Term = {
      address: "t-vis-app",
      state: "live",
      labels: { [RUN_LABEL]: runId, [SPACE_LABEL]: "sp1", [PART_LABEL]: "gatherer-2" },
    };
    let failStopWrite = true;
    let g1ReadCount = 0;
    let g2PollCount = 0;
    let g2AbortAt = null;
    let closePaneAttempts = 0;
    let killAttempts = 0;
    let rmAttempts = 0;

    const trackedRead = clock.track(async (p) => {
      if (p === join(pG1.partDir, "state.json")) {
        g1ReadCount += 1;
        // Let initial recovery inspection observe running state, then break subsequent reads.
        if (g1ReadCount > 1) return null;
      }
      if (p === join(pG2.partDir, "state.json")) {
        g2PollCount += 1;
        return JSON.stringify({ state: "running", tokens: 200 + g2PollCount * 5, seconds: 1 + g2PollCount * 0.1, pid: 1002 });
      }
      return baseReadTextFile(p);
    });
    const trackedWrite = clock.track(baseWriteTextFile);
    const trackedExec = clock.track(makeExec((cmd, args) => {
      if (cmd === "python3" && args[3] === CHAT_HELPER_ACTIONS.WRITE_STOP && failStopWrite) {
        if (args[4] === pG2.partDir && g2AbortAt === null) {
          g2AbortAt = clock.now();
        }
        return { code: 1, stdout: "", stderr: "simulated liveInApp sibling stop write EIO\n" };
      }
      return undefined;
    }));
    const trackedHc = clock.track(async (args) => {
      if (args[0] === "ls") {
        const wantsG2 = args.includes(`${PART_LABEL}=gatherer-2`);
        return { code: 0, stdout: JSON.stringify(wantsG2 ? [g2Term] : []), stderr: "" };
      }
      if (args[0] === "get" && args[1] === "t-vis-app") {
        return { code: 0, stdout: JSON.stringify(g2Term), stderr: "" };
      }
      if (args[0] === "kill" && args[1] === "t-vis-app") {
        killAttempts += 1;
        return { code: 1, stdout: "", stderr: "simulated hc kill refused\n" };
      }
      if (args[0] === "rm" && args[1] === "t-vis-app") {
        rmAttempts += 1;
        return { code: 1, stdout: "", stderr: "simulated hc rm refused\n" };
      }
      return { code: 0, stdout: "[]", stderr: "" };
    });
    const trackedRunCommand = clock.track(async (cmd, payload) => {
      if (cmd === "pane.close" && payload?.pane === "pane-vis-app") {
        closePaneAttempts += 1;
        return { error: "simulated pane.close failure" };
      }
      return { ok: true };
    });

    const store = createSnippetStore({ readTextFile: trackedRead, writeTextFile: trackedWrite, exec: trackedExec });
    const ctrl = createEnhanceController({
      exec: trackedExec,
      hc: trackedHc,
      readTextFile: trackedRead,
      writeTextFile: trackedWrite,
      store,
      getContext: () => ({ enabled: true, isRemote: false, space: "sp1", spaceKey, spaceName: "demo", scratchDir, cwd, treeRoot: cwd, runtimeDir }),
      ensureRuntimeDir: async () => runtimeDir,
      getTerminals: () => [g2Term],
      getPanes: () => [{ pane: "pane-vis-app", terminal: "t-vis-app" }],
      runCommand: trackedRunCommand,
      runnerPath: () => EDITOR_RUN,
      pollIntervalMs: 100,
      scheduleTimer: clock.scheduleTimer,
      now: clock.now,
    });

    const rec = await ctrl.recoverRuns({ scratchDir, spaceKey });
    assert.equal(rec.ok, true);
    assert.equal(rec.recovered, 1);
    assert.equal(rec.resumed.length, 1);

    const stepped = await clock.stepUntilSettled(rec.resumed[0], 120);
    assert.equal(stepped.settled, true, "visible liveInApp sibling must NOT hang past DEFENSIVE_STOP_WAIT_MS");
    assert.ok(g2AbortAt !== null, "internal abort must attempt gatherer-2 stop marker");
    assert.equal(clock.now() - g2AbortAt, 3_000, "visible liveInApp sibling must resolve at exact DEFENSIVE_STOP_WAIT_MS (3s), not 30s+");
    assert.ok(closePaneAttempts >= 2, "pane.close must be attempted during internal abort and on deadline expiry");
    assert.ok(killAttempts >= 2 && rmAttempts >= 2, "label-verified hc kill/rm fallback must be attempted when pane.close fails");

    const resA = stepped.result;
    assert.equal(resA.ok, false);
    assert.equal(resA.state, "failed");
    assert.equal(resA.stopFailed, true);
    assert.equal(resA.unconfirmedStop, true);
    assert.match(resA.error || "", /EIO/i);

    const activeA = ctrl.stateFor(spaceKey).runs["s-fix4-app"];
    assert.ok(activeA, "activeRuns must be kept so Retry Stop stays clickable");
    assert.equal(activeA.stopFailed, true);
    assert.equal(activeA.stopping, false);
    assert.equal(existsSync(pktPath), false, "0 packets may be written when entering Retry Stop fallback");
    const mdPacketsA = existsSync(join(scratchDir, "packets"))
      ? readdirSync(join(scratchDir, "packets")).filter((f) => f.endsWith(".md"))
      : [];
    assert.equal(mdPacketsA.length, 0);

    await store.load(scratchDir);
    const snMidA = store.stateFor(spaceKey, scratchDir).items.find((s) => s.id === "s-fix4-app");
    assert.equal(snMidA.run.status, "running", "snippets.json must stay running until Retry Stop succeeds");
    assert.equal(existsSync(join(pG2.partDir, "stop")), false);

    // Recover stop-marker writes and click Retry Stop -> writes markers, persists stopped, clears activeRuns!
    failStopWrite = false;
    const retryA = await ctrl.stop({ snippetId: "s-fix4-app", spaceKey });
    assert.equal(retryA.ok, true);
    assert.equal(retryA.state, "stopped");
    assert.equal(existsSync(join(c.runDir, "stop")), true);
    assert.equal(existsSync(join(pG1.partDir, "stop")), true);
    assert.equal(existsSync(join(pG2.partDir, "stop")), true);
    assert.equal(statSync(join(pG2.partDir, "stop")).mode & 0o777, 0o600);
    await store.load(scratchDir);
    const snFinalA = store.stateFor(spaceKey, scratchDir).items.find((s) => s.id === "s-fix4-app");
    assert.equal(snFinalA.run.status, "stopped");
    assert.equal(ctrl.stateFor(spaceKey).runs["s-fix4-app"], undefined);
  }

  // Subcase B: 2 failed gatherers trigger internal abort on a visible liveInCore sibling
  // (absent from getTerminals, present in hc ls/get) with failed stop write + failed closePartPane.
  {
    const clock = makeDeterministicClock(50_000);
    const seedStore = createSnippetStore({ readTextFile: baseReadTextFile, writeTextFile: baseWriteTextFile, exec: baseExec });
    const runId = "enh-l-fix4-core";
    const c = await createPrivateRunDir({ exec: baseExec, scratchDir, cwd, runId });
    const g1B = "<<<ENHANCE_FINDINGS_BEGIN_f4b1>>>"; const g1E = "<<<ENHANCE_FINDINGS_END_f4b1>>>";
    const g2B = "<<<ENHANCE_FINDINGS_BEGIN_f4b2>>>"; const g2E = "<<<ENHANCE_FINDINGS_END_f4b2>>>";
    const g3B = "<<<ENHANCE_FINDINGS_BEGIN_f4b3>>>"; const g3E = "<<<ENHANCE_FINDINGS_END_f4b3>>>";
    const pG1 = await writePrivateRunPartFiles({
      exec: baseExec, writeTextFile: baseWriteTextFile, runDir: c.runDir, runDev: c.runDev, runIno: c.runIno, cwd: c.cwd,
      partKey: "gatherer-1", runtimeDir, requestObj: baseReq, promptText: `G1\n${g1B}\n${g1E}\n`,
    });
    const pG2 = await writePrivateRunPartFiles({
      exec: baseExec, writeTextFile: baseWriteTextFile, runDir: c.runDir, runDev: c.runDev, runIno: c.runIno, cwd: c.cwd,
      partKey: "gatherer-2", runtimeDir, requestObj: baseReq, promptText: `G2\n${g2B}\n${g2E}\n`,
    });
    const pG3 = await writePrivateRunPartFiles({
      exec: baseExec, writeTextFile: baseWriteTextFile, runDir: c.runDir, runDev: c.runDev, runIno: c.runIno, cwd: c.cwd,
      partKey: "gatherer-3", runtimeDir, requestObj: baseReq, promptText: `G3\n${g3B}\n${g3E}\n`,
    });
    writeFileSync(join(pG1.partDir, "state.json"), JSON.stringify({ state: "failed", tokens: 100, seconds: 1, error: "gatherer-1 failed" }), { mode: 0o600 });
    writeFileSync(join(pG2.partDir, "state.json"), JSON.stringify({ state: "running", tokens: 250, seconds: 1, pid: 2002 }), { mode: 0o600 });
    writeFileSync(join(pG3.partDir, "state.json"), JSON.stringify({ state: "failed", tokens: 110, seconds: 1, error: "gatherer-3 failed" }), { mode: 0o600 });

    const pktName = "20261218-170100-f4b.md";
    const pktPath = join(scratchDir, "packets", pktName);
    await writePrivatePlanFile({
      exec: baseExec, writeTextFile: baseWriteTextFile, runDir: c.runDir, runDev: c.runDev, runIno: c.runIno, runtimeDir,
      planObj: {
        v: 1, runId, snippetId: "s-fix4-core", spaceId: "sp1", spaceKey, spaceName: "demo",
        startedAt: 49_000, cap: 20000, timeoutSec: 2400, cwd: c.cwd, treeRoot: c.cwd,
        packetFileName: pktName, packetPath: pktPath, baseText: "Visible liveInCore sibling failed stop and close",
        launch: { harness: "claude", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude" },
        phase: "gather", leadPlanTokens: 500,
        plan: {
          summary: "Fix 4 Subcase B",
          gatherers: [
            { id: "gatherer-1", role: "scout", title: "1", brief: "1" },
            { id: "gatherer-2", role: "scout", title: "2", brief: "2" },
            { id: "gatherer-3", role: "researcher", title: "3", brief: "3" },
          ],
        },
        parts: {
          "lead-plan": { status: "done", tokens: 500, seconds: 1, paneId: null },
          "gatherer-1": { dir: pG1.partDir, dev: pG1.partDev, ino: pG1.partIno, paneId: null, launched: true, role: "scout", title: "1", status: "running", tokens: 100, seconds: 1, beginTag: g1B, endTag: g1E, cap: 20000 },
          "gatherer-2": { dir: pG2.partDir, dev: pG2.partDev, ino: pG2.partIno, paneId: "t-vis-core", launched: true, role: "scout", title: "2", status: "running", tokens: 250, seconds: 1, beginTag: g2B, endTag: g2E, cap: 20000 },
          "gatherer-3": { dir: pG3.partDir, dev: pG3.partDev, ino: pG3.partIno, paneId: null, launched: true, role: "researcher", title: "3", status: "running", tokens: 110, seconds: 1, beginTag: g3B, endTag: g3E, cap: 20000 },
        },
      },
    });
    await seedStore.mutate({
      dir: scratchDir, spaceKey,
      op: {
        type: "enhance-start", id: "s-fix4-core",
        run: { id: runId, level: "large", phase: "gather", spaceId: "sp1", startedAt: 49_000, runDir: c.runDir, runDev: c.runDev, runIno: c.runIno, paneId: "t-vis-core", partPanes: { "gatherer-2": "t-vis-core" }, packetPath: pktPath, packetFileName: pktName, baseText: "Visible liveInCore sibling failed stop and close", cap: 20000 },
      },
    });

    const g2CoreTerm = {
      address: "t-vis-core",
      state: "live",
      labels: { [RUN_LABEL]: runId, [SPACE_LABEL]: "sp1", [PART_LABEL]: "gatherer-2" },
    };
    let failStopWrite = true;
    let g2PollCount = 0;
    let g2AbortAt = null;
    let coreKillAttempts = 0;

    const trackedRead = clock.track(async (p) => {
      if (p === join(pG2.partDir, "state.json")) {
        g2PollCount += 1;
        return JSON.stringify({ state: "running", tokens: 250 + g2PollCount * 7, seconds: 1 + g2PollCount * 0.1, pid: 2002 });
      }
      return baseReadTextFile(p);
    });
    const trackedWrite = clock.track(baseWriteTextFile);
    const trackedExec = clock.track(makeExec((cmd, args) => {
      if (cmd === "python3" && args[3] === CHAT_HELPER_ACTIONS.WRITE_STOP && failStopWrite) {
        if (args[4] === pG2.partDir && g2AbortAt === null) {
          g2AbortAt = clock.now();
        }
        return { code: 1, stdout: "", stderr: "simulated liveInCore sibling stop write EIO\n" };
      }
      return undefined;
    }));
    const trackedHc = clock.track(async (args) => {
      if (args[0] === "ls") {
        const wantsG2 = args.includes(`${PART_LABEL}=gatherer-2`);
        return { code: 0, stdout: JSON.stringify(wantsG2 ? [g2CoreTerm] : []), stderr: "" };
      }
      if (args[0] === "get" && args[1] === "t-vis-core") {
        return { code: 0, stdout: JSON.stringify(g2CoreTerm), stderr: "" };
      }
      if ((args[0] === "kill" || args[0] === "rm") && args[1] === "t-vis-core") {
        if (args[0] === "kill") coreKillAttempts += 1;
        return { code: 1, stdout: "", stderr: "simulated core close failure\n" };
      }
      return { code: 0, stdout: "[]", stderr: "" };
    });

    const store = createSnippetStore({ readTextFile: trackedRead, writeTextFile: trackedWrite, exec: trackedExec });
    const ctrl = createEnhanceController({
      exec: trackedExec,
      hc: trackedHc,
      readTextFile: trackedRead,
      writeTextFile: trackedWrite,
      store,
      getContext: () => ({ enabled: true, isRemote: false, space: "sp1", spaceKey, spaceName: "demo", scratchDir, cwd, treeRoot: cwd, runtimeDir }),
      ensureRuntimeDir: async () => runtimeDir,
      getTerminals: () => [],
      runnerPath: () => EDITOR_RUN,
      pollIntervalMs: 100,
      scheduleTimer: clock.scheduleTimer,
      now: clock.now,
    });

    const rec = await ctrl.recoverRuns({ scratchDir, spaceKey });
    assert.equal(rec.ok, true);
    assert.equal(rec.recovered, 1);
    assert.equal(rec.resumed.length, 1);

    const stepped = await clock.stepUntilSettled(rec.resumed[0], 120);
    assert.equal(stepped.settled, true, "visible liveInCore sibling must NOT hang past DEFENSIVE_STOP_WAIT_MS");
    assert.ok(g2AbortAt !== null, "2 failed gatherers must trigger internal abort for gatherer-2");
    assert.equal(clock.now() - g2AbortAt, 3_000, "visible liveInCore sibling must resolve at exact DEFENSIVE_STOP_WAIT_MS (3s), not 30s+");
    assert.ok(coreKillAttempts >= 2, "hc kill must be attempted during internal abort and on deadline expiry");

    const resB = stepped.result;
    assert.equal(resB.ok, false);
    assert.equal(resB.state, "failed");
    assert.equal(resB.stopFailed, true);
    assert.equal(resB.unconfirmedStop, true);
    assert.match(resB.error || "", /liveInCore sibling stop write EIO/i);

    const activeB = ctrl.stateFor(spaceKey).runs["s-fix4-core"];
    assert.ok(activeB, "activeRuns must be kept for Retry Stop");
    assert.equal(activeB.stopFailed, true);
    assert.equal(activeB.stopping, false);
    assert.match(activeB.stopError || "", /liveInCore sibling stop write EIO/i);
    assert.equal(existsSync(pktPath), false);
    const mdPacketsB = existsSync(join(scratchDir, "packets"))
      ? readdirSync(join(scratchDir, "packets")).filter((f) => f.endsWith(".md"))
      : [];
    assert.equal(mdPacketsB.length, 0);

    await store.load(scratchDir);
    const snMidB = store.stateFor(spaceKey, scratchDir).items.find((s) => s.id === "s-fix4-core");
    assert.equal(snMidB.run.status, "running", "snippets.json must stay running until Retry Stop succeeds");
    assert.equal(existsSync(join(pG2.partDir, "stop")), false);

    failStopWrite = false;
    const retryB = await ctrl.stop({ snippetId: "s-fix4-core", spaceKey });
    assert.equal(retryB.ok, true);
    assert.equal(retryB.state, "stopped");
    assert.equal(existsSync(join(c.runDir, "stop")), true);
    assert.equal(existsSync(join(pG2.partDir, "stop")), true);
    assert.equal(statSync(join(pG2.partDir, "stop")).mode & 0o777, 0o600);
    await store.load(scratchDir);
    const snFinalB = store.stateFor(spaceKey, scratchDir).items.find((s) => s.id === "s-fix4-core");
    assert.equal(snFinalB.run.status, "stopped");
    assert.equal(ctrl.stateFor(spaceKey).runs["s-fix4-core"], undefined);
  }
});

// ---- 47. Step 8 Fix 5: Retry Stop advancing abortRequestedAt during async wait grants fresh 3s window

test("Step 8 Fix 5: Retry Stop advancing abortRequestedAt during in-flight core lookup or state read grants fresh DEFENSIVE_STOP_WAIT_MS window", async (t) => {
  const { readTextFile: baseReadTextFile, writeTextFile: baseWriteTextFile } = makeFileHost();
  const baseExec = makeExec();
  const baseReq = {
    harness: "claude",
    mode: "large",
    model: "claude-sonnet-5-6",
    thinking: "medium",
    launcher: "claude",
    web: false,
    token_cap: 20000,
    timeout_sec: 2400,
  };

  function makeControllableClock(startAt = 1_000) {
    let current = startAt;
    let inFlight = 0;
    const queue = [];
    let idleWaiters = [];
    const notifyIdle = () => {
      if (inFlight !== 0) return;
      const list = idleWaiters;
      idleWaiters = [];
      for (const fn of list) fn();
    };
    const track = (fn) => async (...args) => {
      inFlight += 1;
      try {
        return await fn(...args);
      } finally {
        inFlight -= 1;
        notifyIdle();
      }
    };
    const pauseOn = async (gate) => {
      inFlight -= 1;
      notifyIdle();
      try {
        await gate;
      } finally {
        inFlight += 1;
      }
    };
    const drain = async () => {
      while (true) {
        await new Promise((r) => setImmediate(r));
        if (inFlight === 0) {
          await new Promise((r) => setImmediate(r));
          if (inFlight === 0) return;
        }
        await new Promise((r) => {
          if (inFlight === 0) r();
          else idleWaiters.push(r);
        });
      }
    };
    const stepNextTick = async () => {
      const active = queue.filter((e) => !e.cancelled);
      if (active.length === 0) return false;
      active.sort((a, b) => a.at - b.at);
      const nextAt = active[0].at;
      if (nextAt > current) current = nextAt;
      const due = active.filter((e) => !e.cancelled && e.at <= current);
      for (const entry of due) {
        entry.cancelled = true;
        entry.cb();
      }
      await drain();
      return true;
    };
    return {
      now: () => current,
      setNow: (v) => { current = v; },
      track,
      pauseOn,
      drain,
      stepNextTick,
      pendingCount: () => queue.filter((e) => !e.cancelled).length,
      scheduleTimer: (ms, cb) => {
        const entry = { at: current + Math.max(0, Number(ms) || 0), cb, cancelled: false };
        queue.push(entry);
        return { cancel() { entry.cancelled = true; } };
      },
      async stepUntil(predicate, maxTicks = 120) {
        let ticks = 0;
        await drain();
        while (!predicate() && ticks < maxTicks) {
          const moved = await stepNextTick();
          if (!moved) break;
          ticks += 1;
        }
        return { matched: predicate(), ticks };
      },
    };
  }

  async function seedLeadPlanRecovery({ spaceKey, snippetId, runId, paneId, pktName, baseText }) {
    const { scratchDir, cwd, runtimeDir } = makeTempEnv(t);
    const seedStore = createSnippetStore({ readTextFile: baseReadTextFile, writeTextFile: baseWriteTextFile, exec: baseExec });
    await seedStore.mutate({
      dir: scratchDir,
      spaceKey,
      spaceName: "demo",
      op: { type: "prepend", items: [createSnippet({ id: snippetId, text: baseText })] },
    });
    const c = await createPrivateRunDir({ exec: baseExec, scratchDir, cwd, runId });
    const lpB = `<<<ENHANCE_PLAN_BEGIN_${runId}>>>`;
    const lpE = `<<<ENHANCE_PLAN_END_${runId}>>>`;
    const pPlan = await writePrivateRunPartFiles({
      exec: baseExec,
      writeTextFile: baseWriteTextFile,
      runDir: c.runDir,
      runDev: c.runDev,
      runIno: c.runIno,
      cwd: c.cwd,
      partKey: "lead-plan",
      runtimeDir,
      requestObj: baseReq,
      promptText: `Plan\n${lpB}\n${lpE}\n`,
    });
    writeFileSync(join(pPlan.partDir, "state.json"), JSON.stringify({ state: "running", tokens: 120, seconds: 1, pid: 5001 }), { mode: 0o600 });
    const pktPath = join(scratchDir, "packets", pktName);
    await writePrivatePlanFile({
      exec: baseExec,
      writeTextFile: baseWriteTextFile,
      runDir: c.runDir,
      runDev: c.runDev,
      runIno: c.runIno,
      runtimeDir,
      planObj: {
        v: 1,
        runId,
        snippetId,
        spaceId: "sp1",
        spaceKey,
        spaceName: "demo",
        startedAt: 900,
        cap: 20000,
        timeoutSec: 2400,
        cwd: c.cwd,
        treeRoot: c.cwd,
        packetFileName: pktName,
        packetPath: pktPath,
        baseText,
        launch: { harness: "claude", model: "claude-sonnet-5-6", thinking: "medium", launcher: "claude" },
        phase: "plan",
        leadPlanTokens: 0,
        plan: null,
        parts: {
          "lead-plan": {
            dir: pPlan.partDir,
            dev: pPlan.partDev,
            ino: pPlan.partIno,
            paneId,
            launched: true,
            role: "lead",
            status: "running",
            tokens: 120,
            seconds: 1,
            beginTag: lpB,
            endTag: lpE,
            cap: 20000,
          },
        },
      },
    });
    await seedStore.mutate({
      dir: scratchDir,
      spaceKey,
      op: {
        type: "enhance-start",
        id: snippetId,
        run: {
          id: runId,
          level: "large",
          phase: "plan",
          spaceId: "sp1",
          startedAt: 900,
          runDir: c.runDir,
          runDev: c.runDev,
          runIno: c.runIno,
          paneId,
          partPanes: { "lead-plan": paneId },
          packetPath: pktPath,
          packetFileName: pktName,
          baseText,
          cap: 20000,
        },
      },
    });
    return { scratchDir, cwd, runtimeDir, c, pPlan, pktPath };
  }

  // Subcase A: liveInCore async lookup race (queryHcTerminalForRun pauses across T=4000 while Retry Stop succeeds)
  {
    const spaceKey = "sp-fix5-core";
    const snippetId = "s-fix5-core";
    const runId = "enh-l-fix5-core";
    const paneId = "t-fix5-core";
    const { scratchDir, cwd, runtimeDir, c, pPlan } = await seedLeadPlanRecovery({
      spaceKey,
      snippetId,
      runId,
      paneId,
      pktName: "20261218-180000-f5a.md",
      baseText: "Fix 5 Subcase A core lookup race",
    });

    const clock = makeControllableClock(1_000);
    const leadTerm = {
      address: paneId,
      state: "live",
      labels: { [RUN_LABEL]: runId, [SPACE_LABEL]: "sp1", [PART_LABEL]: "lead-plan" },
    };
    let failStopWrite = true;
    let runnerStopped = false;
    let closePaneCalls = 0;
    let killCalls = 0;
    let rmCalls = 0;
    let coreLookupPaused = false;
    let coreLookupEnteredResolve;
    const coreLookupEntered = new Promise((r) => { coreLookupEnteredResolve = r; });
    let releaseCoreLookup;
    const coreLookupGate = new Promise((r) => { releaseCoreLookup = r; });

    const trackedRead = clock.track(async (p) => {
      if (p === join(pPlan.partDir, "state.json")) {
        if (runnerStopped) {
          return JSON.stringify({ state: "stopped", tokens: 340, seconds: 5.2, pid: 5001 });
        }
        return JSON.stringify({ state: "running", tokens: 120 + Math.floor(clock.now() / 100), seconds: clock.now() / 1000, pid: 5001 });
      }
      return baseReadTextFile(p);
    });
    const trackedWrite = clock.track(baseWriteTextFile);
    const trackedExec = clock.track(makeExec((cmd, args) => {
      if (cmd === "python3" && args[3] === CHAT_HELPER_ACTIONS.WRITE_STOP && failStopWrite && args[4] === pPlan.partDir) {
        return { code: 1, stdout: "", stderr: "simulated initial stop write EIO\n" };
      }
      return undefined;
    }));
    const trackedHc = clock.track(async (args) => {
      if ((args[0] === "get" && args[1] === paneId) || args[0] === "ls") {
        if (clock.now() === 3_900 && !coreLookupPaused) {
          coreLookupPaused = true;
          coreLookupEnteredResolve();
          await clock.pauseOn(coreLookupGate);
        }
        return {
          code: 0,
          stdout: JSON.stringify(args[0] === "get" ? leadTerm : [leadTerm]),
          stderr: "",
        };
      }
      if (args[0] === "kill" && args[1] === paneId) {
        killCalls += 1;
        return { code: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "rm" && args[1] === paneId) {
        rmCalls += 1;
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "[]", stderr: "" };
    });
    const trackedRunCommand = clock.track(async (cmd, payload) => {
      if (cmd === "pane.close" && payload?.pane === "pane-fix5-core") {
        closePaneCalls += 1;
        return { ok: true };
      }
      return { ok: true };
    });

    const store = createSnippetStore({ readTextFile: trackedRead, writeTextFile: trackedWrite, exec: trackedExec });
    const ctrl = createEnhanceController({
      exec: trackedExec,
      hc: trackedHc,
      readTextFile: trackedRead,
      writeTextFile: trackedWrite,
      store,
      getContext: () => ({ enabled: true, isRemote: false, space: "sp1", spaceKey, spaceName: "demo", scratchDir, cwd, treeRoot: cwd, runtimeDir }),
      ensureRuntimeDir: async () => runtimeDir,
      getTerminals: () => [],
      getPanes: () => [{ pane: "pane-fix5-core", terminal: paneId }],
      runCommand: trackedRunCommand,
      runnerPath: () => EDITOR_RUN,
      pollIntervalMs: 100,
      scheduleTimer: clock.scheduleTimer,
      now: clock.now,
    });

    const rec = await ctrl.recoverRuns({ scratchDir, spaceKey });
    assert.equal(rec.ok, true);
    assert.equal(rec.recovered, 1);
    let settled = false;
    let finalResult = null;
    let finalError = null;
    rec.resumed[0].then(
      (v) => { settled = true; finalResult = v; },
      (e) => { settled = true; finalError = e; },
    );
    await clock.drain();
    assert.equal(clock.now(), 1_000);

    // Failed Stop at T=1000 records part.abortRequestedAt = 1000.
    const firstStop = await ctrl.stop({ snippetId, spaceKey });
    assert.equal(firstStop.ok, false);
    assert.equal(existsSync(join(pPlan.partDir, "stop")), false);

    // Advance polls until queryHcTerminalForRun begins at T=3900 and pauses.
    const reached3900 = await clock.stepUntil(() => coreLookupPaused || settled, 40);
    assert.equal(reached3900.matched, true);
    await coreLookupEntered;
    assert.equal(clock.now(), 3_900);
    assert.equal(settled, false);
    assert.equal(closePaneCalls, 0);
    assert.equal(killCalls, 0);
    assert.equal(rmCalls, 0);

    // Retry Stop succeeds at T=4000 while queryHcTerminalForRun is paused, advancing part.abortRequestedAt = 4000.
    clock.setNow(4_000);
    failStopWrite = false;
    const retryStop = await ctrl.stop({ snippetId, spaceKey });
    assert.equal(retryStop.ok, true);
    assert.equal(retryStop.stopping, true);
    assert.equal(existsSync(join(c.runDir, "stop")), true);
    assert.equal(existsSync(join(pPlan.partDir, "stop")), true);

    // Release queryHcTerminalForRun at T=4001 (past old 1000+3000 deadline, 1 ms into fresh 4000+3000 window).
    clock.setNow(4_001);
    releaseCoreLookup();
    await clock.drain();
    assert.equal(settled, false, "must NOT finish unconfirmedStop at T=4001 after Retry Stop extended abortRequestedAt to 4000");
    assert.equal(closePaneCalls, 0, "zero pane.close calls at T=4001");
    assert.equal(killCalls, 0, "zero hc kill calls at T=4001");
    assert.equal(rmCalls, 0, "zero hc rm calls at T=4001");
    assert.ok(clock.pendingCount() >= 1, "monitoring must schedule the next poll cleanly");

    // Continue polling across [4001, 5101]: still inside fresh [4000, 7000) window, zero forced closes.
    const reached5101 = await clock.stepUntil(() => clock.now() >= 5_101 || settled, 25);
    assert.equal(reached5101.matched, true);
    assert.equal(settled, false, "must keep monitoring through fresh 3s window before T=7000");
    assert.equal(closePaneCalls, 0);
    assert.equal(killCalls, 0);
    assert.equal(rmCalls, 0);

    // Runner writes terminal state "stopped" at T=5200 -> resolves cleanly with state "stopped" and 0 forced closes.
    runnerStopped = true;
    const finished = await clock.stepUntil(() => settled, 10);
    assert.equal(finished.matched, true);
    if (finalError) throw finalError;
    assert.equal(clock.now(), 5_201);
    assert.equal(finalResult.ok, true);
    assert.equal(finalResult.state, "stopped");
    assert.equal(Boolean(finalResult.unconfirmedStop), false);
    assert.equal(Boolean(finalResult.stopFailed), false);
    assert.equal(closePaneCalls, 0);
    assert.equal(killCalls, 0);
    assert.equal(rmCalls, 0);

    await store.load(scratchDir);
    const snFinal = store.stateFor(spaceKey, scratchDir).items.find((s) => s.id === snippetId);
    assert.equal(snFinal.run.status, "stopped");
    assert.equal(snFinal.run.reason, "Stopped by user");
    assert.equal(ctrl.stateFor(spaceKey).runs[snippetId], undefined);
  }

  // Subcase B: missing-terminal readPartStateFile race (both recheck and finalCheck pause across T=4000 while Retry Stop succeeds)
  for (const pauseTarget of ["recheck", "finalCheck"]) {
    const spaceKey = `sp-fix5-miss-${pauseTarget}`;
    const snippetId = `s-fix5-miss-${pauseTarget}`;
    const runId = `enh-l-fix5-miss-${pauseTarget}`;
    const paneId = `t-fix5-miss-${pauseTarget}`;
    const { scratchDir, cwd, runtimeDir, c, pPlan } = await seedLeadPlanRecovery({
      spaceKey,
      snippetId,
      runId,
      paneId,
      pktName: `20261218-180100-f5b-${pauseTarget}.md`,
      baseText: `Fix 5 Subcase B missing-terminal ${pauseTarget} race`,
    });

    const clock = makeControllableClock(1_000);
    const leadTerm = {
      address: paneId,
      state: "live",
      labels: { [RUN_LABEL]: runId, [SPACE_LABEL]: "sp1", [PART_LABEL]: "lead-plan" },
    };
    let failStopWrite = true;
    let terminalVisible = true;
    let runnerStopped = false;
    let readsAt3900 = 0;
    let targetReadPaused = false;
    let targetReadEnteredResolve;
    const targetReadEntered = new Promise((r) => { targetReadEnteredResolve = r; });
    let releaseTargetRead;
    const targetReadGate = new Promise((r) => { releaseTargetRead = r; });
    let closePaneCalls = 0;
    let killCalls = 0;
    let rmCalls = 0;
    const targetReadIndex = pauseTarget === "recheck" ? 2 : 3;

    const trackedRead = clock.track(async (p) => {
      if (p === join(pPlan.partDir, "state.json")) {
        if (clock.now() === 3_900) {
          readsAt3900 += 1;
          if (readsAt3900 === targetReadIndex && !targetReadPaused) {
            targetReadPaused = true;
            targetReadEnteredResolve();
            await clock.pauseOn(targetReadGate);
            // Resolve with non-terminal "running" at T=4001 after Retry Stop succeeded at T=4000.
            return JSON.stringify({ state: "running", tokens: 240, seconds: 4.001, pid: 5001 });
          }
        }
        if (runnerStopped) {
          return JSON.stringify({ state: "stopped", tokens: 350, seconds: 5.2, pid: 5001 });
        }
        return JSON.stringify({ state: "running", tokens: 120 + Math.floor(clock.now() / 100), seconds: clock.now() / 1000, pid: 5001 });
      }
      return baseReadTextFile(p);
    });
    const trackedWrite = clock.track(baseWriteTextFile);
    const trackedExec = clock.track(makeExec((cmd, args) => {
      if (cmd === "python3" && args[3] === CHAT_HELPER_ACTIONS.WRITE_STOP && failStopWrite && args[4] === pPlan.partDir) {
        return { code: 1, stdout: "", stderr: "simulated missing-terminal initial stop write EIO\n" };
      }
      return undefined;
    }));
    const trackedHc = clock.track(async (args) => {
      if (args[0] === "get" && args[1] === paneId) {
        return terminalVisible
          ? { code: 0, stdout: JSON.stringify(leadTerm), stderr: "" }
          : { code: 1, stdout: "", stderr: "not found\n" };
      }
      if (args[0] === "ls") {
        return { code: 0, stdout: JSON.stringify(terminalVisible ? [leadTerm] : []), stderr: "" };
      }
      if (args[0] === "kill" && args[1] === paneId) {
        killCalls += 1;
        return { code: 1, stdout: "", stderr: "not found\n" };
      }
      if (args[0] === "rm" && args[1] === paneId) {
        rmCalls += 1;
        return { code: 1, stdout: "", stderr: "not found\n" };
      }
      return { code: 0, stdout: "[]", stderr: "" };
    });
    const trackedRunCommand = clock.track(async (cmd, payload) => {
      if (cmd === "pane.close" && payload?.pane === `pane-${paneId}`) {
        closePaneCalls += 1;
        return { error: "pane missing" };
      }
      return { ok: true };
    });

    const store = createSnippetStore({ readTextFile: trackedRead, writeTextFile: trackedWrite, exec: trackedExec });
    const ctrl = createEnhanceController({
      exec: trackedExec,
      hc: trackedHc,
      readTextFile: trackedRead,
      writeTextFile: trackedWrite,
      store,
      getContext: () => ({ enabled: true, isRemote: false, space: "sp1", spaceKey, spaceName: "demo", scratchDir, cwd, treeRoot: cwd, runtimeDir }),
      ensureRuntimeDir: async () => runtimeDir,
      getTerminals: () => [],
      getPanes: () => (terminalVisible ? [{ pane: `pane-${paneId}`, terminal: paneId }] : []),
      runCommand: trackedRunCommand,
      runnerPath: () => EDITOR_RUN,
      pollIntervalMs: 100,
      scheduleTimer: clock.scheduleTimer,
      now: clock.now,
    });

    const rec = await ctrl.recoverRuns({ scratchDir, spaceKey });
    assert.equal(rec.ok, true);
    assert.equal(rec.recovered, 1);
    let settled = false;
    let finalResult = null;
    let finalError = null;
    rec.resumed[0].then(
      (v) => { settled = true; finalResult = v; },
      (e) => { settled = true; finalError = e; },
    );
    await clock.drain();
    assert.equal(clock.now(), 1_000);

    // Failed Stop at T=1000 sets part.abortRequestedAt = 1000.
    const firstStop = await ctrl.stop({ snippetId, spaceKey });
    assert.equal(firstStop.ok, false);
    assert.equal(existsSync(join(pPlan.partDir, "stop")), false);

    // Advance polls through T=3800 while terminal is still visible, then hide terminal for T=3900 poll.
    const reached3800 = await clock.stepUntil(() => clock.now() >= 3_800 || settled, 35);
    assert.equal(reached3800.matched, true);
    assert.equal(settled, false);
    terminalVisible = false;

    // Trigger T=3900 poll so missing-terminal branch pauses on recheck / finalCheck readPartStateFile.
    const reachedPause = await clock.stepUntil(() => targetReadPaused || settled, 5);
    assert.equal(reachedPause.matched, true);
    await targetReadEntered;
    assert.equal(clock.now(), 3_900);
    assert.equal(settled, false);

    // Retry Stop succeeds at T=4000 while readPartStateFile is paused, advancing part.abortRequestedAt = 4000.
    clock.setNow(4_000);
    failStopWrite = false;
    const retryStop = await ctrl.stop({ snippetId, spaceKey });
    assert.equal(retryStop.ok, true);
    assert.equal(retryStop.stopping, true);
    assert.equal(existsSync(join(c.runDir, "stop")), true);
    assert.equal(existsSync(join(pPlan.partDir, "stop")), true);

    // Resolve paused readPartStateFile with state "running" at T=4001 -> must NOT immediately finish unconfirmedStop.
    clock.setNow(4_001);
    releaseTargetRead();
    await clock.drain();
    assert.equal(settled, false, `missing-terminal ${pauseTarget} must keep polling after Retry Stop extended abortRequestedAt to 4000`);
    if (pauseTarget === "recheck") {
      assert.equal(closePaneCalls, 0);
      assert.equal(killCalls, 0);
      assert.equal(rmCalls, 0);
    }
    assert.ok(clock.pendingCount() >= 1, `missing-terminal ${pauseTarget} must schedule the next poll`);

    // Continue polling across [4001, 5101]: still inside fresh [4000, 7000) window.
    const reached5101 = await clock.stepUntil(() => clock.now() >= 5_101 || settled, 25);
    assert.equal(reached5101.matched, true);
    assert.equal(settled, false, `missing-terminal ${pauseTarget} must stay polling through fresh 3s window`);

    // Runner writes terminal state "stopped" at T=5200 -> resolves cleanly with state "stopped".
    runnerStopped = true;
    const finished = await clock.stepUntil(() => settled, 10);
    assert.equal(finished.matched, true);
    if (finalError) throw finalError;
    assert.equal(clock.now(), 5_201);
    assert.equal(finalResult.ok, true);
    assert.equal(finalResult.state, "stopped");
    assert.equal(Boolean(finalResult.unconfirmedStop), false);
    assert.equal(Boolean(finalResult.stopFailed), false);

    await store.load(scratchDir);
    const snFinal = store.stateFor(spaceKey, scratchDir).items.find((s) => s.id === snippetId);
    assert.equal(snFinal.run.status, "stopped");
    assert.equal(snFinal.run.reason, "Stopped by user");
    assert.equal(ctrl.stateFor(spaceKey).runs[snippetId], undefined);
  }
});
