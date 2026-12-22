import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, closeSync, constants, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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

async function waitRecord(spool, child) {
  for (let end = Date.now() + 4000; Date.now() < end;) {
    const name = existsSync(spool) && readdirSync(spool).find((f) => /^req_[0-9a-f]{32}\.json$/.test(f));
    if (name) return { id: name.slice(0, -5), file: path.join(spool, name) };
    if (child?.exitCode != null) return null;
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
    let raw;
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      assert.equal(fstatSync(fd).mode & 0o777, 0o600);
      raw = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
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

test("card input accepts only a private, bounded, regular file owned by the user", (t) => {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "herdr-answer-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const p = path.join(base, "answer");
  const body = readFileSync(fileURLToPath(new URL("../../../docs/fixtures/chat-requests/question-answer-pi.json", import.meta.url)));
  // Simulate a different file owner without requiring root. Leave the folder owner unchanged.
  const otherOwner = `import os, runpy, stat, sys
real = os.fstat
def wrong_owner(fd):
    st = real(fd)
    return os.stat_result((*st[:4], st.st_uid+1, *st[5:])) if stat.S_ISREG(st.st_mode) else st
os.fstat = wrong_owner
sys.argv.pop(0)
runpy.run_path(sys.argv[0], run_name="__main__")`;
  function run(mock = false) {
    const args = [...(mock ? ["-c", otherOwner] : []), HELPER, "--file", p];
    const res = spawnSync("python3", ["-I", ...args], { encoding: "utf8", env: { PATH: process.env.PATH, HERDR_CHAT_REQUESTS_DIR: base } });
    return JSON.parse(res.stdout).result;
  }
  writeFileSync(p, body, { mode: 0o600 });
  assert.equal(run(true), "invalid");
  chmodSync(p, 0o640);
  assert.equal(run(), "invalid");
  chmodSync(p, 0o600);
  chmodSync(base, 0o750);
  assert.equal(run(), "invalid");
  chmodSync(base, 0o700);
  writeFileSync(p, Buffer.concat([body, Buffer.alloc(16384, 32)]));
  assert.equal(run(), "invalid");
  writeFileSync(p, body);
  assert.equal(run(), "unknown"); // Input passed; no request in the empty spool.
  assert.equal(existsSync(p), false);
  const real = path.join(base, "real");
  writeFileSync(real, body, { mode: 0o600 });
  symlinkSync(real, p);
  assert.equal(run(), "invalid");
  assert.deepEqual(readFileSync(real), body);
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

test("a permission record with an extra Claude agent still confirms with the ordinary decoder", async (t) => {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "perm-agent-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const state = path.join(base, "state");
  writeFileSync(state, BLOCKED);
  const spool = path.join(base, "spool");
  const env = { PATH: fakeHcPath(base, state), HC_TERMINAL_ID: "t7", HERDR_CHAT_REQUESTS_DIR: spool,
    HERDR_CHAT_REQUEST_DEADLINE_S: "3" };
  const { done, child } = spawnHook(payload(), env);
  const { id, file } = await waitRecord(spool, child);
  writeFileSync(file, '{"agent":"claude","session":"other",' + readFileSync(file, "utf8").slice(1));
  const result = runHelper({ v: 1, id, session: SESSION, terminal: "t7", decision: "accept" }, env);
  if (!result.json.ok) child.kill();
  await done;
  assert.equal(result.json.confirmed, true);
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

const fixture = (name) => JSON.parse(readFileSync(new URL(`../../../docs/fixtures/chat-requests/${name}-claude.json`, import.meta.url)));
function questionCase(t, label) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "claude-question-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const input = fixture("question-input");
  const answer = fixture("question-answer");
  const spool = path.join(base, "requests");
  const state = path.join(base, "state");
  const env = { PATH: fakeHcPath(base, state), HC_TERMINAL_ID: answer.terminal, HERDR_CHAT_REQUESTS_DIR: spool,
    HERDR_CHAT_REQUEST_DEADLINE_S: label === "expired" ? "0.4" : "3" };
  writeFileSync(state, JSON.stringify({ address: answer.terminal, state: "live", status: { state: "blocked", app: "claude-code", kind: "question" } }));
  input.transcript_path = path.join(base, input.session_id + ".jsonl");
  const call = { type: "tool_use", id: answer.tool_call_id, name: input.tool_name, input: input.tool_input };
  const rows = [{ type: "user", promptId: input.prompt_id, message: { content: "Pick" } },
    { type: "assistant", message: { content: [call] } }];
  const save = () => writeFileSync(input.transcript_path, rows.map((row) => JSON.stringify({ sessionId: input.session_id, ...row })).join("\n") + "\n");
  save();
  return { base, input, answer, spool, state, env, rows, save };
}

test("Claude question keeps the text and selections separate through the receipt and allows only the original questions", async (t) => {
  for (const multi of [false, true]) {
    const { input, answer, spool, env, rows, save } = questionCase(t);
    if (multi) {
      input.tool_input.questions[0].multiSelect = true;
      answer.answers[0].selected = ["Red"];
      save();
    }
    const { done } = spawnHook(JSON.stringify(input), env);
    const { file, id } = await waitRecord(spool);
    const rec = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(rec.kind, "question");
    assert.equal(id, answer.id);
    assert.equal(runHelper({ ...answer, agent: "pi" }, env).json.ok, false);
    assert.equal(runHelper({ ...answer, tool_call_id: "another" }, env).json.ok, false);
    assert.equal(runHelper(answer, env, multi).json.confirmed, true);
    const out = await done;
    assert.equal(out.code, 0);
    assert.deepEqual(JSON.parse(out.stdout).hookSpecificOutput.decision, { behavior: "allow", updatedInput: {
      questions: input.tool_input.questions, answers: { "Pick a color?": (multi ? "Red, " : "") + answer.answers[0].custom_text },
    } });
    assert.deepEqual(JSON.parse(readFileSync(path.join(spool, id + ".receipt.json"), "utf8")), { ...answer, type: "question.receipt" });
    assert.equal(runHelper(answer, env).json.ok, false);
    assert.equal(runHook(JSON.stringify(input), env).stdout, "");
    // One prompt can ask the identical question again. Only the transcript call ID changes.
    rows.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: answer.tool_call_id }] } },
      { type: "assistant", message: { content: [{ ...rows[1].message.content[0], id: "another-call" }] } });
    save();
    const next = runHook(JSON.stringify(input), { ...env, HERDR_CHAT_REQUEST_DEADLINE_S: "0.2" });
    assert.equal(next.stdout, "");
    assert.ok(readdirSync(spool).some((name) => /^req_[0-9a-f]{32}\.json$/.test(name)
      && name !== id + ".json" && JSON.parse(readFileSync(path.join(spool, name))).tool_call_id === "another-call"));
  }
});

for (const [decision, behavior] of [["accept", "allow"], ["decline", "deny"], ["question", null]]) {
  test(`a different tool with questions needs an ordinary permission: ${decision}`, async (t) => {
    const { input, answer, env, state, spool } = questionCase(t);
    input.tool_name = "mcp__survey__submit";
    input.tool_input = { questions: ["a", "b"] };
    writeFileSync(state, JSON.stringify({ address: answer.terminal, state: "live", status: { state: "blocked", kind: "permission" } }));
    const { child, done } = spawnHook(JSON.stringify(input), env);
    const record = await waitRecord(spool, child);
    assert.ok(record);
    const { id, file } = record;
    assert.equal(JSON.parse(readFileSync(file)).kind, "permission");
    const body = { v: 1, id, session: answer.session, terminal: answer.terminal, decision };
    if (behavior) assert.ok(runHelper(body, env).json.confirmed);
    else writeFileSync(path.join(spool, id + ".answer.json"), JSON.stringify({ ...answer, id }), { mode: 0o600 });
    const { stdout } = await done;
    if (behavior) assert.equal(JSON.parse(stdout).hookSpecificOutput.decision.behavior, behavior);
    else assert.equal(stdout, "");
  });
}

for (const label of ["tool_use_id", "row prompt", "shared ID", "answer changed", "duplicate key", "state changed"]) {
  test(`Claude question refuses conflicting evidence: ${label}`, async (t) => {
    const { base, input, answer, env, rows, save, state, spool } = questionCase(t);
    if (label === "tool_use_id") input.tool_use_id = "other";
    if (label === "row prompt") rows[1].promptId = "other";
    if (label === "shared ID") rows[1].message.content.push({ type: "tool_use", id: answer.tool_call_id, name: "Read", input: {} });
    save();
    const { child, done } = spawnHook(JSON.stringify(input), env);
    const record = await waitRecord(spool, child);
    if (record) {
      await waitStateRead(state);
      const dest = path.join(spool, record.id + ".answer.json");
      if (label === "state changed") writeFileSync(state, JSON.stringify({ address: answer.terminal, state: "live", status: { state: "working" } }));
      if (label === "answer changed") writeFileSync(path.join(base, "bin", "hc"),
        `#!/bin/sh\ncat "${state}"\nif test -f "${dest}"; then echo damaged > "${dest}"; fi\n`);
      const raw = JSON.stringify(answer);
      writeFileSync(dest, label === "duplicate key" ? '{"session":"other",' + raw.slice(1) : raw, { mode: 0o600 });
    } else assert.ok(["tool_use_id", "row prompt", "shared ID"].includes(label));
    assert.deepEqual(await done, { code: 0, stdout: "" });
    assert.equal(existsSync(path.join(spool, answer.id + ".receipt.json")), false);
  });
}

const resultRow = (id) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id }] } });

async function questionAllowed({ input, answer, env, spool, save }) {
  save();
  const { child, done } = spawnHook(JSON.stringify(input), env);
  const record = await waitRecord(spool, child);
  if (record) writeFileSync(path.join(spool, record.id + ".answer.json"), JSON.stringify(answer), { mode: 0o600 });
  const { code, stdout } = await done;
  assert.equal(code, 0);
  return stdout ? JSON.parse(stdout).hookSpecificOutput.decision.updatedInput?.answers != null : false;
}

test("Claude identity aliases agree on the hook, candidate and result", async (t) => {
  const mismatches = [];
  for (const level of ["hook", "call row", "call block", "result row", "result block"]) {
    const result = level.startsWith("result");
    const { session, terminal, tool_call_id } = fixture("question-answer");
    for (const [keys, value] of [
      [["tool_use_id", "toolUseId", "tool_call_id", "call_id", "toolCallId", "callId", "toolUseID"], result ? "another" : tool_call_id],
      [["tool_name", "toolName"], "AskUserQuestion"],
      [["session_id", "sessionId", "session"], session],
      [["prompt_id", "promptId"], fixture("question-input").prompt_id],
      [["terminal", "address"], terminal],
      [["agent_id", "agentId"], null],
      [["isSidechain", "is_sidechain"], false],
    ]) {
      for (const agree of [true, false]) {
        const c = questionCase(t);
        const other = resultRow("another");
        c.rows.push(other);
        const target = { hook: c.input, "call row": c.rows[1], "call block": c.rows[1].message.content[0],
          "result row": other, "result block": other.message.content[0] }[level];
        for (const key of keys) target[key] = value;
        if (!agree) target[keys.at(-1)] = value === false ? true : "different";
        if (await questionAllowed(c) !== agree) mismatches.push([level, keys[0], agree]);
      }
    }
  }
  assert.deepEqual(mismatches, []);
});

test("a result before the Claude call closes only that call", async (t) => {
  const outcomes = [];
  for (const same of [false, true]) {
    const c = questionCase(t);
    c.rows.splice(1, 0, resultRow(same ? c.answer.tool_call_id : "unrelated"));
    outcomes.push(await questionAllowed(c));
  }
  assert.deepEqual(outcomes, [true, false]);
});

for (const edge of ["ends", "starts"]) {
  test(`a Claude result ${edge} at the transcript window boundary`, async (t) => {
    const c = questionCase(t);
    const before = edge === "ends";
    const result = JSON.stringify({ sessionId: c.answer.session, ...resultRow(before ? "other" : c.answer.tool_call_id) }) + "\n";
    // The window starts with the prompt after an unrelated result, or with the candidate result itself.
    const prefix = before ? result : "{}\n";
    const body = (before ? "" : result) + readFileSync(c.input.transcript_path, "utf8");
    const padding = " ".repeat(4 * 1024 * 1024 - Buffer.byteLength(body) - 3) + "{}\n";
    const save = () => writeFileSync(c.input.transcript_path, prefix + body + padding);
    assert.equal(await questionAllowed({ ...c, save }), before);
  });
}

for (const label of ["partial", "foreign", "side chain", "invalid side", "invalid meta"]) {
  test(`Claude poll waits for proof: ${label}`, async (t) => {
    const { input, answer, env, state, spool, save } = questionCase(t);
    const { child, done } = spawnHook(JSON.stringify(input), env);
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const { file } = await waitRecord(spool, child);
    await waitStateRead(state);
    const row = { ...resultRow(answer.tool_call_id), sessionId: label === "foreign" ? OTHER_SESSION : answer.session };
    if (label === "side chain") row.agentId = "subagent";
    if (label === "invalid side") row.isSidechain = null;
    if (label === "invalid meta") row.isMeta = "false";
    appendFileSync(input.transcript_path, label === "partial" ? '{"type":"user",' : JSON.stringify(row) + "\n");
    // The next state read follows the transcript poll. An early exit also ends this wait.
    writeFileSync(state + ".calls", "");
    for (let end = Date.now() + 2000; child.exitCode === null && !readFileSync(state + ".calls").length && Date.now() < end;) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(JSON.parse(readFileSync(file)).status, "pending");
    assert.ok(readFileSync(state + ".calls").length);
    if (label === "partial") save();
    writeFileSync(path.join(spool, answer.id + ".answer.json"), JSON.stringify(answer), { mode: 0o600 });
    const out = await done;
    if (label.startsWith("invalid")) {
      assert.deepEqual(out, { code: 0, stdout: "" });
      assert.equal(existsSync(path.join(spool, answer.id + ".receipt.json")), false);
    } else assert.equal(JSON.parse(out.stdout).hookSpecificOutput.decision.behavior, "allow");
  });
}

test("a Claude question gets its record when the call row comes late and in two writes", async (t) => {
  const { input, answer, env, spool, rows, save } = questionCase(t);
  const call = rows.pop();
  save();
  const { child, done } = spawnHook(JSON.stringify(input), env);
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const line = JSON.stringify({ sessionId: input.session_id, ...call });
  await new Promise((r) => setTimeout(r, 1700)); // fixed-wait: Claude Code writes the call row late
  appendFileSync(input.transcript_path, line.slice(0, 40));
  await new Promise((r) => setTimeout(r, 200)); // fixed-wait: the hook reads the row while it is incomplete
  appendFileSync(input.transcript_path, line.slice(40) + "\n");
  const record = await waitRecord(spool, child);
  assert.ok(record, "no question record");
  assert.equal(JSON.parse(readFileSync(record.file)).tool_call_id, answer.tool_call_id);
  writeFileSync(path.join(spool, record.id + ".answer.json"), JSON.stringify(answer), { mode: 0o600 });
  assert.equal(JSON.parse((await done).stdout).hookSpecificOutput.decision.behavior, "allow");
});

test("a terminal result closes a Claude question while the terminal still reports blocked", { timeout: 1900 }, async (t) => {
  const { input, answer, env, state, spool } = questionCase(t);
  const { done, child } = spawnHook(JSON.stringify(input), env);
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const { file } = await waitRecord(spool);
  await waitStateRead(state);
  appendFileSync(input.transcript_path, JSON.stringify({ ...resultRow(answer.tool_call_id), sessionId: answer.session }) + "\n");
  assert.deepEqual(await done, { code: 0, stdout: "" });
  assert.equal(JSON.parse(readFileSync(file)).status, "closed");
});

test("Claude question rejects stale, ambiguous, damaged and foreign input without a hook decision", { timeout: 25000 }, async (t) => {
  for (const label of ["no hc", "timeout", "unknown shape", "wrong prompt", "ambiguous", "duplicate call", "wrong flag",
    "id", "session", "terminal", "bad version", "interrupt",
    "kind", "other call", "missing record", "damaged record", "terminal first", "signal", "expired"]) {
    const { base, input, answer, env, rows, save, state, spool } = questionCase(t, label);
    const bin = path.join(base, "bin");
    if (label === "no hc") {
      symlinkSync(spawnSync("python3", ["-I", "-c", "import sys;print(sys.executable)"], { encoding: "utf8" }).stdout.trim(), path.join(base, "python3"));
      env.PATH = base;
    }
    if (label === "timeout") writeFileSync(path.join(bin, "hc"), "#!/bin/sh\nexec sleep 10\n");
    if (label === "unknown shape") input.tool_input.answers = {};
    if (label === "wrong prompt") input.prompt_id = "wrong";
    if (label === "wrong flag") {
      rows[1].message.content[0].input = structuredClone(input.tool_input);
      rows[1].message.content[0].input.questions[0].multiSelect = 0;
      save();
    }
    if (label === "ambiguous" || label === "duplicate call") {
      const call = rows[1].message.content[0];
      rows[1].message.content.push({ ...call, id: label === "ambiguous" ? "another" : call.id });
      save();
    }
    const { done, child } = spawnHook(JSON.stringify(input), env);
    if (["id", "session", "terminal", "bad version", "interrupt", "kind", "other call", "missing record", "damaged record", "terminal first", "signal", "expired"].includes(label)) {
      const { id, file } = await waitRecord(spool);
      if (label === "missing record") rmSync(file);
      if (label === "damaged record") writeFileSync(file, "{");
      if (label === "bad version") writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file)), v: true }));
      if (label === "interrupt") child.kill("SIGINT");
      if (label === "terminal first") {
        rows.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: answer.tool_call_id }] } });
        save();
      }
      if (label === "signal") child.kill("SIGTERM");
      if (label === "expired") {
        await done;
        assert.equal(runHelper(answer, env).json.ok, false);
      }
      if (label === "id") answer.id = "req_" + "1".repeat(32);
      if (["session", "terminal"].includes(label)) answer[label] = "another";
      if (label === "kind") { delete answer.answers; delete answer.agent; delete answer.tool_call_id; }
      if (label === "other call") answer.tool_call_id = "other";
      writeFileSync(path.join(spool, id + ".answer.json"), JSON.stringify(answer), { mode: 0o600 });
    }
    assert.deepEqual(await done, { code: 0, stdout: "" }, label);
    if (["unknown shape", "wrong prompt", "ambiguous", "duplicate call", "wrong flag"].includes(label)) assert.equal(existsSync(spool), false, label);
    if (existsSync(spool)) assert.ok(!readdirSync(spool).some((name) => name.endsWith(".receipt.json")), label);
  }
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
