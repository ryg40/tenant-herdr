import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HOOK = fileURLToPath(new URL("../permission-request.py", import.meta.url));
const HELPER = fileURLToPath(new URL("../request-answer.py", import.meta.url));
const HELPER_SRC = readFileSync(HELPER, "utf8");
const SESSION = "b1210fec-e2e4-49f1-9c5b-f4414b70f835";
const OTHER_SESSION = "22222222-2222-4222-8222-222222222222";
const BLOCKED = JSON.stringify({ address: "t7", state: "live", status: { state: "blocked", kind: "permission" } });
const payload = (over = {}) => JSON.stringify({
  hook_event_name: "PermissionRequest", session_id: SESSION, tool_name: "Bash", tool_input: { command: "git status" }, ...over,
});

function fakeHcPath(base, stateFile) {
  const bin = path.join(base, "bin");
  mkdirSync(bin, { recursive: true });
  // Print the state first, then log the call: a log line proves the hook has read the state.
  writeFileSync(path.join(bin, "hc"), `#!/bin/sh\ncat "${stateFile}"\necho call >> "${stateFile}.calls"\n`, { mode: 0o755 });
  return `${bin}:${process.env.PATH || ""}`;
}

async function waitStateRead(stateFile) {
  for (let end = Date.now() + 4000; Date.now() < end;) {
    if (existsSync(`${stateFile}.calls`) && readFileSync(`${stateFile}.calls`, "utf8").length > 0) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("timed out waiting for the first state read");
}

function spawnHook(input, envOver = {}) {
  const env = { ...process.env, ...envOver };
  if (!("HC_TERMINAL_ID" in envOver)) delete env.HC_TERMINAL_ID;
  if (!("HERDR_CHAT_REQUESTS_DIR" in envOver)) delete env.HERDR_CHAT_REQUESTS_DIR;
  const child = spawn("python3", ["-I", HOOK], { env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
  const done = new Promise((resolve) => child.on("exit", (code) => resolve({ code, stdout })));
  child.stdin.end(input);
  return { child, done };
}

async function waitRecord(spool) {
  for (let end = Date.now() + 4000; Date.now() < end;) {
    const name = existsSync(spool) && readdirSync(spool).find((f) => /^req_[0-9a-f]{32}\.json$/.test(f));
    if (name) return { id: name.slice(0, -5), file: path.join(spool, name) };
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("timed out waiting for permission record");
}

const runHelper = (body, envOver = {}, inline = false) => {
  const res = spawnSync("python3", inline ? ["-I", "-c", HELPER_SRC] : ["-I", HELPER], {
    input: JSON.stringify(body), encoding: "utf8", env: { ...process.env, ...envOver },
  });
  return { code: res.status, json: JSON.parse(res.stdout.trim()) };
};

function runHook(input, envOver = {}) {
  const env = { ...process.env };
  delete env.HC_TERMINAL_ID;
  delete env.HERDR_CHAT_REQUESTS_DIR;
  return spawnSync("python3", ["-I", HOOK], { input, encoding: "utf8", env: { ...env, ...envOver } });
}

test("permission-request hook never blocks and writes nothing on missing terminal, bad JSON, or unwritable/symlinked spool", () => {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "perm-hook-")));
  try {
    const clean = path.join(base, "clean");
    for (const [label, input, env] of [
      ["no HC_TERMINAL_ID", payload(), { HERDR_CHAT_REQUESTS_DIR: clean }],
      ["bad JSON", "{not json", { HC_TERMINAL_ID: "t7", HERDR_CHAT_REQUESTS_DIR: clean }],
    ]) {
      const res = runHook(input, env);
      assert.equal(res.status, 0, label);
      assert.equal(res.stdout, "", label);
      assert.equal(existsSync(clean), false, label);
    }
    const ro = path.join(base, "readonly");
    mkdirSync(ro, { mode: 0o700 });
    chmodSync(ro, 0o500);
    try {
      const res = runHook(payload(), { HC_TERMINAL_ID: "t7", HERDR_CHAT_REQUESTS_DIR: ro });
      assert.equal(res.status, 0);
      assert.equal(res.stdout, "");
      assert.deepEqual(readdirSync(ro), []);
    } finally { chmodSync(ro, 0o700); }

    const target = path.join(base, "target");
    mkdirSync(target, { mode: 0o700 });
    const link = path.join(base, "link-spool");
    symlinkSync(target, link);
    for (const dir of [link, path.join(link, "nested")]) {
      const res = runHook(payload(), { HC_TERMINAL_ID: "t7", HERDR_CHAT_REQUESTS_DIR: dir });
      assert.equal(res.status, 0, dir);
      assert.equal(res.stdout, "", dir);
      assert.deepEqual(readdirSync(target), [], dir);
    }
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("permission-request hook writes a 0600 record in a 0700 spool with bounded arg and no extra tool input fields", () => {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "perm-hook-")));
  try {
    const spool = path.join(base, "spool");
    const secret = "SECRET_TOKEN_DO_NOT_WRITE_9f8e7d";
    const res = runHook(payload({ tool_input: { command: `echo ${"a".repeat(2100)}`, secret_token: secret, env_dump: secret } }),
      { HC_TERMINAL_ID: "t7", HERDR_CHAT_REQUESTS_DIR: spool });
    assert.equal(res.status, 0);
    assert.equal(res.stdout, "");
    assert.equal(statSync(spool).mode & 0o777, 0o700);
    const files = readdirSync(spool);
    assert.equal(files.length, 1);
    const file = path.join(spool, files[0]);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const raw = readFileSync(file, "utf8");
    assert.equal(raw.includes(secret), false);
    assert.equal(raw.includes("secret_token"), false);
    const rec = JSON.parse(raw);
    assert.equal(rec.session, SESSION);
    assert.equal(rec.terminal, "t7");
    assert.ok(rec.arg.length <= 2000);
    assert.equal(rec.arg_truncated, true);

    const mlSpool = path.join(base, "spool-ml");
    const mlCmd = "# comment\nrm -rf /tmp/demo";
    const mlRes = runHook(payload({ tool_input: { command: mlCmd } }),
      { HC_TERMINAL_ID: "t7", HERDR_CHAT_REQUESTS_DIR: mlSpool });
    assert.equal(mlRes.status, 0);
    assert.equal(mlRes.stdout, "");
    const mlFiles = readdirSync(mlSpool);
    assert.equal(mlFiles.length, 1);
    const mlRec = JSON.parse(readFileSync(path.join(mlSpool, mlFiles[0]), "utf8"));
    assert.equal(mlRec.session, SESSION);
    assert.equal(mlRec.terminal, "t7");
    assert.equal(mlRec.arg, mlCmd);
    assert.equal(mlRec.arg_truncated, false);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("request-answer confirms accept/decline once and refuses replay with no second decision", async () => {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "perm-ans-")));
  try {
    const stateFile = path.join(base, "state.json");
    writeFileSync(stateFile, BLOCKED);
    const PATH = fakeHcPath(base, stateFile);
    for (const [decision, behavior, inline] of [["accept", "allow", false], ["decline", "deny", true]]) {
      const spool = path.join(base, `spool-${decision}`);
      const env = { PATH, HC_TERMINAL_ID: "t7", HERDR_CHAT_REQUESTS_DIR: spool };
      const { done } = spawnHook(payload(), env);
      const { id, file } = await waitRecord(spool);
      const first = runHelper({ v: 1, id, session: SESSION, terminal: "t7", decision }, env, inline);
      const out = await done;
      assert.deepEqual(first.json, { ok: true, result: "accepted", confirmed: true });
      assert.equal(out.code, 0);
      assert.equal(JSON.parse(out.stdout).hookSpecificOutput.decision.behavior, behavior);
      assert.equal(JSON.parse(readFileSync(file, "utf8")).status, "closed");
      assert.deepEqual(runHelper({ v: 1, id, session: SESSION, terminal: "t7", decision }, env, inline).json, { ok: false, result: "replayed" });
    }
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("an answer with wrong session/terminal, or for a closed or expired record, gives no decision", async () => {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "perm-refuse-")));
  try {
    const stateFile = path.join(base, "state.json");
    writeFileSync(stateFile, BLOCKED);
    const spool = path.join(base, "spool");
    const env = { PATH: fakeHcPath(base, stateFile), HC_TERMINAL_ID: "t7", HERDR_CHAT_REQUESTS_DIR: spool };
    const { done } = spawnHook(payload(), env);
    const { id } = await waitRecord(spool);
    assert.equal(runHelper({ v: 1, id, session: OTHER_SESSION, terminal: "t7", decision: "accept" }, env).json.ok, false);
    assert.equal(runHelper({ v: 1, id, session: SESSION, terminal: "t9", decision: "accept" }, env).json.ok, false);
    writeFileSync(stateFile, JSON.stringify({ address: "t7", state: "live", status: { state: "working" } }));
    await done;
    assert.deepEqual(runHelper({ v: 1, id, session: SESSION, terminal: "t7", decision: "accept" }, env).json, { ok: false, result: "stale" });

    const expId = "req_11111111111111111111111111111111";
    const past = new Date(Date.now() - 10_000).toISOString();
    writeFileSync(path.join(spool, `${expId}.json`), JSON.stringify({
      v: 1, type: "request.open", id: expId, session: SESSION, terminal: "t7", kind: "permission",
      status: "pending", method: "terminal", tool: "Bash", arg: "ls", arg_truncated: false, created_at: past, expires_at: past,
    }), { mode: 0o600 });
    assert.deepEqual(runHelper({ v: 1, id: expId, session: SESSION, terminal: "t7", decision: "accept" }, env).json, { ok: false, result: "stale" });
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("SIGTERM, deadline, and state change each leave the record closed and print no decision", async () => {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "perm-exit-")));
  try {
    const working = JSON.stringify({ address: "t7", state: "live", status: { state: "working" } });
    for (const kind of ["sigterm", "deadline", "state_change"]) {
      const stateFile = path.join(base, `state-${kind}.json`);
      writeFileSync(stateFile, BLOCKED);
      const spool = path.join(base, `spool-${kind}`);
      const env = {
        PATH: fakeHcPath(base, stateFile), HC_TERMINAL_ID: "t7", HERDR_CHAT_REQUESTS_DIR: spool,
        ...(kind === "deadline" ? { HERDR_CHAT_REQUEST_DEADLINE_S: "0.35" } : {}),
      };
      const { child, done } = spawnHook(payload(), env);
      const { file } = await waitRecord(spool);
      if (kind === "sigterm") child.kill("SIGTERM");
      if (kind === "state_change") {
        await waitStateRead(stateFile); // the hook must see "blocked" once, else it waits the start grace
        writeFileSync(stateFile, working);
      }
      const t0 = Date.now();
      const out = await done;
      assert.equal(out.code, 0, kind);
      assert.equal(out.stdout, "", kind);
      assert.equal(JSON.parse(readFileSync(file, "utf8")).status, "closed", kind);
      if (kind === "state_change") assert.ok(Date.now() - t0 < 1000, "state_change must exit within 1 s");
    }
  } finally { rmSync(base, { recursive: true, force: true }); }
});
