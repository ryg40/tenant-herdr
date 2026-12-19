// node --test mods-local/walkr/
// The reader runs as a child process with a scratch home as HOME, as the
// panel runs it, against a stand-in Walkr server on 127.0.0.1. The page lookup
// runs with fake I/O, and the view runs with stand-ins of gpui-kit and herdr.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import http from "node:http";
import { registerHooks } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ENTRY_LIMIT, FEEDBACK_ENTRY_LIMIT, KEPT, READER, RECORD_LIMIT, detailOf, isSessionId, listOf, mergeLists, openPlan, pageOf, readMachines, readerReply, sessionsRoot, visibleSessions, waitingCountToPublish } from "../sessions.js";
import { Lookup, lookupPage } from "../page.js";

const execFileAsync = promisify(execFile);
// `node --test mods-local/walkr/` runs this file only (package.json, main): it loads the other one.
import "./site.test.js";
import "./open.test.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, "fixtures");
const reader = path.join(here, "..", READER);
// The interpreter itself: a launcher such as pyenv may look under HOME, which the tests replace.
const python = spawnSync("python3", ["-I", "-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).stdout.trim();

/** Each fixture under a fixed valid session ID. */
const FIXTURES = [
  { file: "waiting.json", id: "20260102T030405Z-aaaaaaaaaaaa" },
  { file: "finished.json", id: "20260101T010101Z-bbbbbbbbbbbb" },
  { file: "broken.json", id: "20260103T000000Z-cccccccccccc" },
  { file: "version2.json", id: "20260104T000000Z-dddddddddddd" },
];
const WAITING = FIXTURES[0].id;
const FINISHED = FIXTURES[1].id;

function spawn(args, home) {
  const out = spawnSync(python, args, { env: { HOME: home, PATH: process.env.PATH ?? "" }, encoding: "utf8", timeout: 5000, maxBuffer: 16 << 20 });
  assert.equal(out.error, undefined, "the reader ends in time");
  return out;
}

/** One run of the reader, as `readerReply` takes it. */
function run(home, ...args) {
  const out = spawn(["-I", reader, ...args], home);
  return readerReply({ code: out.status, stdout: out.stdout });
}

async function scratch(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "walkr-mod-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function fixture(file) {
  return fs.readFile(path.join(fixtures, file), "utf8");
}

/** Writes `text` as the record of session `id` under `home`. */
async function put(home, id, text) {
  assert.ok(isSessionId(id));
  const dir = path.join(sessionsRoot(home), id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "session.json"), text);
}

function ids(read) {
  return [...read.waiting, ...read.history].map((row) => row.id);
}

/**
 * A waiting Feedback record of session `id` with the fields of one that `walkr-feedback create` wrote
 * (feedback-store.js `create`, `#commit`). `change` replaces fields; an undefined one is left out.
 */
async function putFeedback(home, id, { checksum, ...change } = {}) {
  const at = "2026-01-05T00:00:00.000Z", sha = "0".repeat(64);
  const item = { itemId: "banner", kind: "component", title: "Banner", status: "open", actions: "accept-revise", summary: "s", preview: { format: "html", content: "<div></div>", contentSha256: sha }, response: null };
  const doc = { schema: "walkr-feedback-session", version: 1, sessionId: id, createdAt: at, updatedAt: at, revision: 1, status: "open", createAction: { actionId: "a", requestSha256: sha, at }, workflow: "component-review", title: "f", brief: "b", repo: { name: "r" }, clarifications: [], items: [item], layout: "single", expandRequests: [], expandActions: [], patchActions: [], responseActions: [], lastResponseAt: null, lastResponseRevision: 0, note: null, receivedAt: null, receivedRevision: 0, outcome: null, ...change };
  const dir = path.join(home, ".local", ".walkr", "feedback", "sessions", id);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const sum = checksum ?? createHash("sha256").update(JSON.stringify(doc)).digest("hex");
  await fs.writeFile(path.join(dir, "session.json"), `${JSON.stringify({ ...doc, checksum: sum })}\n`, { mode: 0o600 });
}

test("the reader keeps a waiting and a finished session and skips broken, unknown and oversized records", async (t) => {
  const home = await scratch(t);
  for (const { file, id } of FIXTURES) await put(home, id, await fixture(file));
  // Valid but for its size: a waiting record with blanks after it, one byte over the bound.
  const big = "20260105T000000Z-eeeeeeeeeeee";
  const text = JSON.stringify({ ...JSON.parse(await fixture("waiting.json")), sessionId: big });
  await put(home, big, text + " ".repeat(RECORD_LIMIT + 1 - Buffer.byteLength(text)));

  const read = listOf(run(home, "list"));

  assert.deepEqual(read.waiting.map((row) => row.id), [WAITING]);
  assert.deepEqual(read.history.map((row) => row.id), [FINISHED]);
});

test("with more waiting sessions than the list keeps, the oldest of all opens; an older reader answer falls back to the listed rows", async (t) => {
  const home = await scratch(t);
  // KEPT + 1 waiting sessions, one second apart: the oldest is not one of the KEPT listed rows.
  const ids = Array.from({ length: KEPT + 1 }, (_, i) => `20260101T00${String(Math.floor(i / 60)).padStart(2, "0")}${String(i % 60).padStart(2, "0")}Z-${i.toString(16).padStart(12, "0")}`);
  for (const id of ids) await put(home, id, JSON.stringify({ schema: "walkr-compare-session", version: 1, sessionId: id, status: "open", title: "t", repo: { name: "r" } }));
  const read = listOf(run(home, "list"));
  assert.equal(read.state, "ok");
  assert.equal(read.count, KEPT + 1);
  assert.equal(read.waiting.length, KEPT, "the display keeps its cap");
  assert.ok(!read.waiting.some((row) => row.id === ids[0]));
  const merged = await readMachines({ names: [null, "vps"], readMachine: (machine) => (machine === null ? read : { state: "absent" }) });
  assert.equal(openPlan({ ...merged, opening: null }).target.id, ids[0]);
  // A reader from before the field `oldest`: the oldest of the listed rows.
  const { oldest: _, ...older } = read;
  assert.equal(openPlan({ ...older, opening: null }).target.id, ids[1]);
});

test("no more entries than the limit are taken from the folder", async (t) => {
  const home = await scratch(t);
  const root = sessionsRoot(home);
  await fs.mkdir(root, { recursive: true });
  // Sessions and other entries, more than the limit together: every entry counts.
  const half = ENTRY_LIMIT * 0.6;
  const writes = [];
  for (let i = 0; i < half; i++) {
    const id = `20260101T000000Z-${i.toString(16).padStart(12, "0")}`;
    const record = JSON.stringify({ schema: "walkr-compare-session", version: 1, sessionId: id, status: "open", title: "t", repo: { name: "r" } });
    writes.push(fs.mkdir(path.join(root, id)).then(() => fs.writeFile(path.join(root, id, "session.json"), record)));
    writes.push(fs.writeFile(path.join(root, `note-${i}`), ""));
  }
  await Promise.all(writes);

  const out = spawn(["-I", "-B", path.join(here, "count_entries.py"), reader], home);
  const counted = JSON.parse(out.stdout);

  assert.ok(counted.taken <= ENTRY_LIMIT, `${counted.taken} entries taken`);
  assert.ok(counted.records > 0, `${counted.records} records read`);
});

test("a linked sessions folder, a linked or FIFO record and a linked server record are refused, and give no token", { timeout: 30_000 }, async (t) => {
  const base = await scratch(t);
  const outside = path.join(base, "outside");
  await fs.mkdir(outside);
  const waiting = await fixture("waiting.json");

  // The sessions folder is a link to a folder with a valid session.
  const linked = path.join(base, "linked");
  await put(outside, WAITING, waiting);
  await fs.mkdir(path.dirname(sessionsRoot(linked)), { recursive: true });
  await fs.symlink(sessionsRoot(outside), sessionsRoot(linked));
  assert.equal(listOf(run(linked, "list")).state, "refused");
  assert.equal(detailOf(run(linked, "detail", WAITING), WAITING).error, "refused");

  // A record that is a link, one that is a FIFO, and a plain one beside them.
  const home = path.join(base, "home");
  const link = "20260106T000000Z-111111111111", fifo = "20260107T000000Z-222222222222";
  await put(home, WAITING, waiting);
  await fs.writeFile(path.join(outside, "record.json"), JSON.stringify({ ...JSON.parse(waiting), sessionId: link }));
  await fs.mkdir(path.join(sessionsRoot(home), link));
  await fs.symlink(path.join(outside, "record.json"), path.join(sessionsRoot(home), link, "session.json"));
  await fs.mkdir(path.join(sessionsRoot(home), fifo));
  assert.equal(spawnSync("mkfifo", [path.join(sessionsRoot(home), fifo, "session.json")]).status, 0);
  assert.deepEqual(ids(listOf(run(home, "list"))), [WAITING]);
  assert.equal(detailOf(run(home, "detail", link), link).error, "refused");
  assert.equal(detailOf(run(home, "detail", fifo), fifo).error, "refused");

  // The server record is a link to a record with a fake token.
  const state = path.join(home, ".human-review");
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const closedPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const server = JSON.stringify({ port: closedPort, token: "fixture-token-not-real", pid: 7, protocol: 10 });
  await fs.mkdir(state);
  await fs.writeFile(path.join(outside, "server.json"), server);
  await fs.symlink(path.join(outside, "server.json"), path.join(state, "server.json"));
  const io = { readPage: async () => pageOf(run(home, "page")) };
  // Refused, not "not running": no connection goes out, so no token.
  assert.deepEqual(await lookupPage(io, WAITING, new Lookup(5000)), { error: "record-refused" });
  // The same record as a plain file is read (and fails to connect to the closed port): the check above can fail.
  await fs.rm(path.join(state, "server.json"));
  await fs.writeFile(path.join(state, "server.json"), server);
  assert.deepEqual(await lookupPage(io, WAITING, new Lookup(5000)), { error: "not-running" });
});

test("after the deadline no lookup runs or returns a page", async () => {
  let now = 0;
  let calls = 0;
  const io = {
    readPage: async () => {
      calls += 1;
      now = 2000;
      return { port: 4321, path: "/_walkr/compare/g/abcdef" };
    },
  };
  // Expires while readPage is running: no URL is returned.
  assert.deepEqual(await lookupPage(io, WAITING, new Lookup(1000, () => now)), { error: "timed-out" });
  assert.equal(calls, 1);
  // Already expired before readPage: readPage does not start.
  assert.deepEqual(await lookupPage(io, WAITING, new Lookup(0, () => now)), { error: "timed-out" });
  assert.equal(calls, 1);
});

/** A stand-in of the Walkr server (tenant-pi packages/walkr/src/server.js and compare-server.js): each request is seen. */
async function standIn(t, answer) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push({ url: req.url, token: req.headers["x-human-review-token"] ?? null });
    answer(req, res);
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { srv.close(resolve); srv.closeAllConnections(); }));
  return { port: srv.address().port, seen };
}

const TOKEN = "fixture-token-not-real";
// The protocol of the present Walkr server (tenant-pi packages/walkr/src/paths.js, SERVER_PROTOCOL).
const PROTOCOL = 14;
// The real server gives 64 hex digits (compare-server.js, pagePath).
const PAGE = `/_walkr/compare/g/${"0123456789abcdef".repeat(4)}`;
const CAPABILITIES = "/_walkr/compare/api/capabilities";
const FEEDBACK_CAPABILITIES = "/_walkr/feedback/api/capabilities";
const PAGE_API = "/_walkr/compare/api/page";

// `page` with every open of a /proc path refused: the lookup must not need one.
const NO_PROC = `
import builtins, importlib.util, os, sys
def guard(open_):
    def guarded(path, *args, **kwargs):
        if isinstance(path, (str, bytes)) and os.fsdecode(path).startswith("/proc"):
            raise PermissionError(13, "no /proc in this test")
        return open_(path, *args, **kwargs)
    return guarded
os.open = guard(os.open)
os.supports_dir_fd.add(os.open)
builtins.open = guard(builtins.open)
spec = importlib.util.spec_from_file_location("walkr_read", sys.argv[1])
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)
sys.argv = [sys.argv[1], "page"]
sys.exit(r.main())
`;

/**
 * A scratch home with the record of a stand-in server. `record` changes server.json; `change[path]`
 * answers that path instead of the Walkr answer; `rootId` and `feedbackRootId` replace the roots.
 */
async function serve(t, { record = {}, health = {}, rootId = null, feedbackRootId = null, change = {} } = {}) {
  const home = await scratch(t);
  const real = await fs.realpath(home);
  const sha = (mode) => createHash("sha256").update(`${real}/.local/.walkr/${mode}`).digest("hex");
  const root = rootId ?? sha("compare");
  const json = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body));
  };
  const overrides = new Map(Object.entries(change));
  const server = await standIn(t, (req, res) => {
    const answer = overrides.get(req.url);
    if (typeof answer === "function") return answer(res);
    if (req.url === "/health") return json(res, 200, { ok: true, pid: process.pid, protocol: PROTOCOL, ...health });
    if (req.headers["x-human-review-token"] !== TOKEN) return json(res, 401, { error: { code: "UNAUTHORIZED" } });
    if (req.url === CAPABILITIES) return json(res, 200, { compare: 1, rootId: root, schema: "walkr-compare-session", version: 1 });
    if (req.url === FEEDBACK_CAPABILITIES) return json(res, 200, { feedback: 1, rootId: feedbackRootId ?? sha("feedback"), schema: "walkr-feedback-session", version: 1 });
    if (req.url === PAGE_API) return json(res, 200, { path: PAGE });
    return json(res, 404, { error: { code: "NOT_FOUND" } });
  });
  const state = path.join(home, ".human-review");
  await fs.mkdir(state);
  await fs.writeFile(path.join(state, "server.json"), JSON.stringify({ port: server.port, token: TOKEN, pid: process.pid, protocol: PROTOCOL, ...record }));
  return { home, port: server.port, seen: server.seen };
}

/** One `page` run against a stand-in server (`serve`). */
async function lookup(t, options = {}) {
  const { home, port, seen } = await serve(t, options);
  const env = { HOME: home, PATH: process.env.PATH ?? "" };
  const out = await execFileAsync(python, ["-I", "-B", "-c", NO_PROC, reader], { env, encoding: "utf8", timeout: 15_000 });
  return { port, seen, stdout: out.stdout, reply: pageOf(readerReply({ code: 0, stdout: out.stdout })) };
}

test("page finds the page of a loopback Walkr server without reading /proc, and never prints the token", async (t) => {
  const found = await lookup(t);
  assert.deepEqual(found.reply, { port: found.port, path: PAGE });
  assert.ok(!found.stdout.includes(TOKEN));
  // The token goes with the two agent requests, not with /health.
  assert.deepEqual(found.seen.map((request) => [request.url, request.token]), [["/health", null], [CAPABILITIES, TOKEN], [PAGE_API, TOKEN]]);
});

test("page refuses a record of another protocol, and a server of another pid, protocol or Compare root", async (t) => {
  // The record names another protocol: nothing is asked.
  const record = await lookup(t, { record: { protocol: 9 } });
  assert.equal(record.reply.none, "invalid");
  assert.deepEqual(record.seen, []);
  // /health names another pid or protocol: the token is not sent.
  for (const health of [{ pid: process.pid + 1 }, { protocol: 9 }]) {
    const other = await lookup(t, { health });
    assert.equal(other.reply.none, "server");
    assert.ok(other.seen.every((request) => request.token === null), "no request carries the token");
  }
  // /health names the pid of the record and closes the connection; the listener after it names
  // another pid. No request carries the token: none goes over a connection that /health did not answer.
  let answered = false;
  const closed = await lookup(t, {
    change: {
      "/health": (res) => {
        const pid = answered ? process.pid + 1 : process.pid;
        answered = true;
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", connection: "close" });
        res.end(JSON.stringify({ ok: true, pid, protocol: PROTOCOL }));
      },
    },
  });
  assert.ok(closed.seen.every((request) => request.token === null), "no request carries the token");
  assert.equal(closed.reply.none, "server");
  // Another Compare root: no page is asked.
  const root = await lookup(t, { rootId: "0".repeat(64) });
  assert.equal(root.reply.none, "server");
  assert.ok(!root.seen.some((request) => request.url === PAGE_API));
});

test("page accepts a server of protocol 10, 11, 12, 13 or 14 and refuses an unknown one before the token", async (t) => {
  for (const protocol of [10, 11, 12, 13, 14]) {
    const found = await lookup(t, { record: { protocol }, health: { protocol } });
    assert.deepEqual(found.reply, { port: found.port, path: PAGE });
  }
  // The record names an unknown or non-integer protocol: refused, and nothing is asked.
  for (const protocol of [15, "14"]) {
    const record = await lookup(t, { record: { protocol }, health: { protocol: 14 } });
    assert.equal(record.reply.none, "invalid");
    assert.deepEqual(record.seen, []);
  }
  // /health names another protocol than its record, unknown or known: refused, and the token is not sent.
  for (const [of, answered] of [[14, 15], [13, 14]]) {
    const health = await lookup(t, { record: { protocol: of }, health: { protocol: answered } });
    assert.equal(health.reply.none, "server");
    assert.ok(health.seen.length > 0 && health.seen.every((request) => request.token === null), "no request carries the token");
  }
});

test("page follows no redirect and refuses an answer that is too long, shorter than its length or not JSON", async (t) => {
  const redirect = await lookup(t, { change: { "/health": (res) => { res.writeHead(302, { location: PAGE_API }); res.end(); } } });
  assert.equal(redirect.reply.none, "server");
  assert.equal(redirect.seen.length, 1, "the redirect is not followed");
  // A valid page answer with blanks after it, over 16 KiB, sent in chunks without a length: only its size refuses it.
  const long = await lookup(t, {
    change: {
      [PAGE_API]: (res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.write(JSON.stringify({ path: PAGE }));
        res.end(" ".repeat(20_000));
      },
    },
  });
  assert.equal(long.reply.none, "server");
  // A whole page answer, but shorter than its Content-Length, and then the connection ends.
  const short = await lookup(t, {
    change: {
      [PAGE_API]: (res) => {
        const body = JSON.stringify({ path: PAGE });
        res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) + 10, connection: "close" });
        res.end(body);
      },
    },
  });
  assert.equal(short.reply.none, "server");
  const html = await lookup(t, { change: { [PAGE_API]: (res) => { res.writeHead(200, { "content-type": "text/html" }); res.end(JSON.stringify({ path: PAGE })); } } });
  assert.equal(html.reply.none, "server");
});

/** Waiting row `n` (a valid session ID), and the list of a machine with these rows, as `listOf` gives it. */
const waitingRow = (n, created = n) => ({ id: `20260101T000000Z-${n.toString(16).padStart(12, "0")}`, created, updated: null, status: "open", title: "t", repo: null });
const listWith = (...rows) => ({ state: "ok", count: rows.length, waiting: rows, history: [], limited: false });
const waitingIds = (read) => read.waiting.map((item) => item.id);

test("a waiting session of this computer stays when other machines hold KEPT newer ones, and the other machines keep KEPT together", () => {
  const local = waitingRow(1);
  // Two machines with more newer rows together than KEPT.
  const a = Array.from({ length: KEPT - 10 }, (_, i) => waitingRow(1000 + i));
  const b = Array.from({ length: KEPT - 10 }, (_, i) => waitingRow(2000 + i));
  const merged = mergeLists([
    { machine: null, read: listWith(local) },
    { machine: "a", read: listWith(...a) },
    { machine: "b", read: listWith(...b) },
  ]);
  assert.ok(merged.waiting.some((item) => item.id === local.id && item.machine === null));
  assert.equal(merged.waiting.filter((item) => item.machine !== null).length, KEPT);
});

test("a list read that was replaced and ends last leaves the rows that the newer read keeps", async () => {
  const prior = new Map(), inFlight = new Map();
  let run = 1, endOld = null;
  // The older run reads this computer and machine "old"; "old" answers after the newer run ended.
  const older = readMachines({
    names: [null, "old"], prior, inFlight, current: () => run === 1,
    readMachine: (machine) => (machine === null ? listWith(waitingRow(1)) : new Promise((done) => { endOld = done; })),
  });
  run = 2;
  // The newer run reads this computer and machine "new".
  await readMachines({
    names: [null, "new"], prior, inFlight, current: () => run === 2,
    readMachine: (machine) => listWith(waitingRow(machine === null ? 1 : 2)),
  });
  endOld(listWith(waitingRow(3)));
  await older;
  assert.deepEqual(prior.get("new")?.waiting.map((item) => item.id), [waitingRow(2).id], "the rows of the newer read stay");
  assert.equal(prior.has("old"), false, "the replaced read writes nothing");
});

test("a refresh while the read of a machine runs starts no second read of that machine", async () => {
  const inFlight = new Map();
  let starts = 0, end = null;
  const readMachine = (machine) => {
    if (machine === null) return listWith(waitingRow(1));
    starts += 1;
    return new Promise((done) => { end = done; });
  };
  const first = readMachines({ names: [null, "slow"], inFlight, readMachine });
  const second = readMachines({ names: [null, "slow"], inFlight, readMachine });
  assert.equal(starts, 1, "the second refresh waits for the read that runs");
  end(listWith(waitingRow(2)));
  assert.ok(waitingIds(await second).includes(waitingRow(2).id), "the second refresh gets the rows of that read");
  await first;
  // Once that read ended, the next refresh reads the machine again.
  await readMachines({ names: [null, "slow"], inFlight, readMachine: (machine) => (machine === null ? listWith(waitingRow(1)) : (starts += 1, listWith(waitingRow(2)))) });
  assert.equal(starts, 2);
});

// Stand-ins of the modules of the app, so that the view loads under Node. The reader runs of the
// view go to `globalThis.__walkrExec`; each answers with a page of the local server. The shared
// values are `globalThis.__walkrShared`, and the layout is `globalThis.__walkrLayout`.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (["gpui-kit", "gpui-base", "herdr"].includes(specifier)) return { url: `stub:${specifier}`, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    const sources = {
      "stub:gpui-kit": "export class View {}\nexport const div = () => null;\n",
      "stub:gpui-base": "export const v_flex = () => null, h_flex = () => null, v_virtual_list = () => null;\nexport const Scrollbar = {}, TextView = {};\n",
      "stub:herdr": `
        export const checking = () => true;
        export const layout = () => globalThis.__walkrLayout ?? null, props = () => globalThis.__walkrProps ?? null, settings = () => ({}), theme = () => ({});
        export const shared = (key) => globalThis.__walkrShared?.[key] ?? null;
        export const setShared = (key, value) => { (globalThis.__walkrShared ??= {})[key] = value; };
        export const run = (name, args) => { globalThis.__walkrRuns?.push([name, args]); };
        export const notify = (note) => { globalThis.__walkrToasts?.push(note); return "t1"; };
        export const appHome = () => "/nonexistent-app-home", home = () => "/nonexistent-home";
        export const machines = () => [];
        export const readTextFile = async (p) => (globalThis.__walkrReadTextFile ? globalThis.__walkrReadTextFile(p) : "");
        export async function exec(program, args, options) {
          globalThis.__walkrExec.push([program, ...args]);
          if (globalThis.__walkrReader) return globalThis.__walkrReader(args, program, options);
          return { code: 0, stdout: JSON.stringify({ port: 4321, path: "/_walkr/compare/g/abcdef" }) };
        }
      `,
    };
    if (sources[url]) return { format: "module", shortCircuit: true, source: sources[url] };
    return nextLoad(url, context);
  },
});

test("a page lookup of a closed panel runs no reader and opens no page", async () => {
  const runs = (globalThis.__walkrExec = []);
  const { default: Walkr } = await import("../main.js");
  const spawned = [], opened = [];
  const cx = {
    notify() {},
    spawn(work) { spawned.push(work); },
    timer: { after: () => ({ cancel() {} }), every: () => ({ cancel() {} }) },
    open_url(url) { opened.push(url); },
  };
  const view = new Walkr();
  // checking() is true in the stand-in: no read starts.
  view.init({}, cx);
  view.openPage(WAITING, cx);
  view.close();
  for (const work of spawned) await work(cx);
  assert.deepEqual(runs, [], "no reader run");
  assert.deepEqual(opened, [], "no page opened");
});

test("readMachines reports a waiting session that came or went, and not a first read or a machine that failed and came back", async () => {
  const id = "20261128T000000Z-aaaaaaaaaaaa";
  const row = { id, feedback: true };
  const ok = (waiting) => ({ state: "ok", count: waiting.length, waiting, history: [], limited: false });
  const prior = new Map();
  const changes = async (local, remote) => {
    let seen = 0;
    await readMachines({ names: [null, "box"], prior, onChange: () => { seen += 1; }, readMachine: (machine) => (machine === null ? local : remote) });
    return seen;
  };
  // The first good read of each machine is no change.
  assert.equal(await changes(ok([row]), ok([{ id }])), 0);
  assert.equal(await changes(ok([{ ...row, updated: 5 }]), ok([{ id }])), 0);
  // The owner answers the only Feedback session of a home with no Compare folder, then its next round arrives.
  assert.equal(await changes({ state: "absent" }, ok([{ id }])), 1);
  assert.equal(await changes(ok([row]), ok([{ id }])), 1);
  // A Feedback session in place of a Compare one of the same ID.
  assert.equal(await changes(ok([row]), ok([row])), 1);
  // A machine that fails and comes back with the same rows.
  assert.equal(await changes(ok([row]), { state: "failed" }), 0);
  assert.equal(await changes(ok([row]), ok([row])), 0);
});

test("waitingCountToPublish skips failed reads, also a failed read of this computer beside other machines, and publishes succeeded counts", async () => {
  assert.equal(waitingCountToPublish({ state: "ok", count: 3 }), 3);
  assert.equal(waitingCountToPublish({ state: "absent" }), 0);
  assert.equal(waitingCountToPublish({ state: "failed" }), null);
  // The read of this computer fails: the list shows its prior rows beside the other machine, and publishes nothing.
  const other = listWith(waitingRow(2));
  const failedHere = await readMachines({
    names: [null, "other"],
    prior: new Map([[null, listWith(waitingRow(1))]]),
    readMachine: (machine) => (machine === null ? { state: "failed" } : other),
  });
  assert.equal(failedHere.state, "ok");
  assert.equal(waitingCountToPublish(failedHere), null);
  // Both reads end well: the count of both machines is published.
  const good = await readMachines({ names: [null, "other"], readMachine: (machine) => (machine === null ? listWith(waitingRow(1)) : other) });
  assert.equal(waitingCountToPublish(good), 2);
});

// A view of the right rail, out of the check mode, with the rows of a good read; its own reads do not run.
async function railView(cx, waiting) {
  const { default: Walkr } = await import("../main.js");
  globalThis.__walkrLayout = { id: "root", type: "row", children: [{ id: "right", type: "column", children: [{ id: "walkr", type: "block", content: { mod: "walkr" } }] }] };
  const view = new Walkr();
  view.init({}, cx);
  view.isCheck = false;
  view.refresh = () => {};
  view.state = "ok";
  view.waiting = waiting;
  return view;
}

test("the rail copy opens the page of the oldest waiting session of this computer one time per request", async () => {
  const runs = (globalThis.__walkrExec = []);
  const spawned = [], opened = [];
  const cx = {
    notify() {},
    spawn(work) { spawned.push(work); },
    timer: { after: () => ({ cancel() {} }), every: () => ({ cancel() {} }) },
    open_url(url) { opened.push(url); },
  };
  const newer = "20260103T000000Z-cccccccccccc", older = "20260102T000000Z-bbbbbbbbbbbb", remote = "20251201T000000Z-dddddddddddd";
  const at = (id, created, machine = null) => ({ id, created, updated: null, status: "open", title: null, repo: null, machine });
  const view = await railView(cx, [at(newer, 3000), at(older, 2000), at(remote, 10, "vps")]);
  try {
    // A request at the start time of the copy is stale (rail-open.js): this one comes after it.
    const now = view.startedAt + 1;
    globalThis.__walkrShared = { "walkr.open-request": { id: "abc-1", at: now, block: "walkr" } };
    view.serveOpen(cx, now + 100);
    assert.equal(globalThis.__walkrShared["walkr.open-request"], null, "the request is cleared when taken");
    for (const work of spawned.splice(0)) await work(cx);
    assert.deepEqual(opened, [`http://127.0.0.1:4321/_walkr/compare/g/abcdef#${older}`]);
    assert.equal(runs.length, 1, "one page lookup");
    // Nothing is left: a later turn opens nothing.
    view.serveOpen(cx, now + 600);
    for (const work of spawned.splice(0)) await work(cx);
    assert.equal(opened.length, 1);
    // A request from before the copy started (a reload, a new start) is dropped, not opened.
    globalThis.__walkrShared["walkr.open-request"] = { id: "abc-2", at: view.startedAt - 1, block: "walkr" };
    view.serveOpen(cx, view.startedAt + 100);
    assert.equal(globalThis.__walkrShared["walkr.open-request"], null);
    assert.equal(spawned.length, 0);
    assert.equal(opened.length, 1);
  } finally {
    view.close();
    globalThis.__walkrShared = undefined;
    globalThis.__walkrLayout = undefined;
  }
});

test("an id that one copy took is refused by another copy of the mod, also by one that replaces it", async () => {
  globalThis.__walkrExec = [];
  const spawned = [], opened = [];
  const cx = {
    notify() {},
    spawn(work) { spawned.push(work); },
    timer: { after: () => ({ cancel() {} }), every: () => ({ cancel() {} }) },
    open_url(url) { opened.push(url); },
  };
  const older = "20260102T000000Z-bbbbbbbbbbbb";
  const rows = [{ id: older, created: 2000, updated: null, status: "open", title: null, repo: null, machine: null }];
  const page = `http://127.0.0.1:4321/_walkr/compare/g/abcdef#${older}`;
  const first = await railView(cx, rows);
  let second = null;
  try {
    // A request 5 s ahead of the clock: the copy that replaces the first one starts before its
    // time, as after a clock change, so its time alone does not refuse it.
    const request = { id: "receipt-1", at: Date.now() + 5000, block: "walkr" };
    globalThis.__walkrShared = { "walkr.open-request": request };
    first.serveOpen(cx, request.at + 100);
    for (const work of spawned.splice(0)) await work(cx);
    assert.deepEqual(opened, [page]);
    first.close();
    second = await railView(cx, rows);
    globalThis.__walkrShared["walkr.open-request"] = { ...request };
    second.serveOpen(cx, request.at + 200);
    for (const work of spawned.splice(0)) await work(cx);
    assert.equal(globalThis.__walkrShared["walkr.open-request"], null, "the same value again is cleared");
    assert.deepEqual(opened, [page], "and opens nothing");
  } finally {
    first.close();
    second?.close();
    globalThis.__walkrShared = undefined;
    globalThis.__walkrLayout = undefined;
  }
});

test("with two live copies that pass ownBlock, no page opens and the request is cleared", async () => {
  globalThis.__walkrExec = [];
  const spawned = [], opened = [];
  const cx = {
    notify() {},
    spawn(work) { spawned.push(work); },
    timer: { after: () => ({ cancel() {} }), every: () => ({ cancel() {} }) },
    open_url(url) { opened.push(url); },
  };
  const older = "20260102T000000Z-bbbbbbbbbbbb";
  const rows = [{ id: older, created: 2000, updated: null, status: "open", title: null, repo: null, machine: null }];
  // The rail copy, and a copy with the same mod and props that layout() does not show (a pane in a tab).
  const rail = await railView(cx, rows);
  const pane = await railView(cx, rows);
  try {
    const request = { id: "twin-1", at: Date.now() + 5, block: "walkr" };
    globalThis.__walkrShared = { "walkr.open-request": request };
    rail.serveOpen(cx, request.at + 100);
    pane.serveOpen(cx, request.at + 100);
    for (const work of spawned.splice(0)) await work(cx);
    assert.equal(globalThis.__walkrShared["walkr.open-request"], null, "the request is cleared");
    assert.deepEqual(opened, [], "no copy opens a page");
    // When the second copy has closed, the rail copy serves a new click alone.
    pane.close();
    const next = { id: "twin-2", at: Date.now() + 5, block: "walkr" };
    globalThis.__walkrShared["walkr.open-request"] = next;
    rail.serveOpen(cx, next.at + 100);
    for (const work of spawned.splice(0)) await work(cx);
    assert.deepEqual(opened, [`http://127.0.0.1:4321/_walkr/compare/g/abcdef#${older}`]);
  } finally {
    rail.close();
    pane.close();
    globalThis.__walkrShared = undefined;
    globalThis.__walkrLayout = undefined;
  }
});

test("a waiting Feedback record that the Walkr server reads is a waiting row; one it refuses (wrong checksum) or the page cannot draw (no clarifications) is none", async (t) => {
  const home = await scratch(t);
  await put(home, WAITING, await fixture("waiting.json"));
  const good = "20260105T000000Z-feedbacc0001", bad = "20260105T000000Z-feedbacc0002", undrawn = "20260105T000000Z-feedbacc0003";
  await putFeedback(home, good);
  await putFeedback(home, bad, { checksum: "0".repeat(64) });
  await putFeedback(home, undrawn, { clarifications: undefined });
  const read = listOf(run(home, "list"));
  assert.ok(waitingIds(read).includes(good) && waitingIds(read).includes(WAITING));
  assert.ok(!ids(read).includes(bad) && !ids(read).includes(undrawn));
  assert.equal(read.count, 2);
});

/** What the panel shows of a list: the rows, the count, the cut and the oldest. */
const shown = ({ waiting, history, count, limited, oldest }) => ({ waiting, history, count, limited, oldest });

test("a Feedback folder with more entries than its budget leaves the Compare rows, limited and oldest as without it", async (t) => {
  const home = await scratch(t);
  await put(home, WAITING, await fixture("waiting.json"));
  await put(home, FINISHED, await fixture("finished.json"));
  const before = listOf(run(home, "list"));
  assert.deepEqual(waitingIds(before), [WAITING]);
  // A good Feedback session among the junk: a cut scan shows none of its rows.
  await putFeedback(home, "20260105T000000Z-feedbacc0001");
  const junk = path.join(home, ".local", ".walkr", "feedback", "sessions");
  await Promise.all(Array.from({ length: FEEDBACK_ENTRY_LIMIT + 1 }, (_, i) => fs.writeFile(path.join(junk, `junk-${i}`), "")));
  assert.deepEqual(shown(listOf(run(home, "list"))), shown(before));
});

// `list` with a Feedback time of 0.3 s, and a whole Feedback record read that leaves a mark and then
// waits 30 s with the alarm signal blocked: no timer of the reader can end that wait.
const SLOW_FEEDBACK = `
import importlib.util, signal, sys, time
spec = importlib.util.spec_from_file_location("walkr_read", sys.argv[1])
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)
r.FEEDBACK_SECONDS = 0.3
mark = sys.argv[2]
read_file = r.read_file
def slow(name, folder, limit, prefix, private=False):
    if private and prefix > limit:
        open(mark, "w").close()
        signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGALRM})
        time.sleep(30)
    return read_file(name, folder, limit, prefix, private=private)
r.read_file = slow
sys.argv = [sys.argv[1], "list"]
sys.exit(r.main())
`;

test("a Feedback read past its time gives the Compare answer, exit 0", async (t) => {
  const home = await scratch(t);
  await put(home, WAITING, await fixture("waiting.json"));
  const before = listOf(run(home, "list"));
  await putFeedback(home, "20260105T000000Z-feedbacc0001");
  // `spawn` fails the test when the reader does not end within 5 s.
  const mark = path.join(home, "slow-read-reached");
  const out = spawn(["-I", "-B", "-c", SLOW_FEEDBACK, reader, mark], home);
  await fs.access(mark);
  assert.deepEqual(shown(listOf(readerReply({ code: out.status, stdout: out.stdout }))), shown(before));
});

test("a click on a waiting Feedback row opens its page only when the server proves the Compare and the Feedback folder of this home", async (t) => {
  const id = "20260105T000000Z-feedbacc0001";
  const row = { id, created: 1, updated: null, status: "open", title: null, repo: null, machine: null, feedback: true };
  // Proven on protocol 14, 12 and 11; another Feedback root; another Compare root; a server of protocol 10.
  const other = "0".repeat(64);
  for (const [options, proven] of [
    [{}, true],
    [{ record: { protocol: 12 }, health: { protocol: 12 } }, true],
    [{ record: { protocol: 11 }, health: { protocol: 11 } }, true],
    [{ feedbackRootId: other }, false],
    [{ rootId: other }, false],
    [{ record: { protocol: 10 }, health: { protocol: 10 } }, false],
  ]) {
    const { home, port } = await serve(t, options);
    globalThis.__walkrExec = [];
    // The view runs the reader of this checkout with the scratch home.
    globalThis.__walkrReader = async (args) => {
      const { stdout } = await execFileAsync(python, [args[0], reader, ...args.slice(2)], { env: { HOME: home, PATH: process.env.PATH ?? "" }, encoding: "utf8", timeout: 15_000 });
      return { code: 0, stdout };
    };
    const spawned = [], opened = [];
    const cx = {
      notify() {},
      spawn(work) { spawned.push(work); },
      timer: { after: () => ({ cancel() {} }), every: () => ({ cancel() {} }) },
      open_url(url) { opened.push(url); },
    };
    const view = await railView(cx, [row]);
    try {
      view.pick(row, true, cx);
      for (const work of spawned.splice(0)) await work(cx);
      assert.deepEqual(opened, proven ? [`http://127.0.0.1:${port}${PAGE}#${id}`] : []);
    } finally {
      view.close();
      globalThis.__walkrReader = undefined;
      globalThis.__walkrLayout = undefined;
    }
  }
});

test("site and startServer run servr, never artifacts", async () => {
  const runs = (globalThis.__walkrExec = []);
  const statusJson = JSON.stringify({
    state: "running", schema: 2, host: "127.0.0.1", port: 6790, modules: ["artifactr", "walkr"],
    pages: { root: "http://127.0.0.1:6790/", artifactr: "http://127.0.0.1:6790/artifactr", walkr: "http://127.0.0.1:6790/walkr" },
    walkr: { socket: "open" },
  });
  globalThis.__walkrReader = async (args, program) => {
    if (program === "servr") throw new Error("cannot run servr: No such file or directory (os error 2)");
    if (args[1] === "status") return { code: 0, stdout: statusJson, stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  try {
    const host = await import("../host.js");
    const found = await host.site();
    assert.deepEqual(found, { state: "running", url: "http://127.0.0.1:6790/walkr", label: "127.0.0.1:6790/walkr", live: true });
    assert.equal(await host.startServer(), null);
    assert.ok(runs.length >= 2 && runs.every(([program]) => /(^|\/)servr$/.test(program)));
  } finally {
    globalThis.__walkrReader = undefined;
  }
});

test("the slim default form omits non-waiting sessions and keeps local waiting sessions; props.full shows history", async () => {
  const cx = {
    notify() {},
    spawn() {},
    timer: { after: () => ({ cancel() {} }), every: () => ({ cancel() {} }) },
    open_url() {},
  };
  const localWaiting = waitingRow(1, 100);
  const feedbackWaiting = { ...waitingRow(2, 200), feedback: true };
  const submitted = { id: FINISHED, created: 500, updated: 600, status: "submitted", title: "Done", repo: "r", machine: null };
  const other = { id: "20260105T000000Z-ffffffffffff", created: 400, updated: 450, status: "other", title: "Other", repo: "r", machine: null };
  // A waiting session of this computer stays even when another machine holds KEPT newer waiting sessions.
  const remoteNewer = Array.from({ length: KEPT }, (_, i) => waitingRow(1000 + i, 1000 + i));
  const merged = mergeLists([
    { machine: null, read: { state: "ok", count: 2, waiting: [feedbackWaiting, localWaiting], history: [submitted, other], limited: false } },
    { machine: "vps", read: { state: "ok", count: KEPT, waiting: remoteNewer, history: [], limited: false } },
  ]);
  const slim = visibleSessions(merged);
  assert.deepEqual(slim.history, []);
  assert.equal(slim.historyMore, false);
  assert.ok(slim.waiting.some((item) => item.id === localWaiting.id && item.machine === null));
  assert.ok(slim.waiting.some((item) => item.id === feedbackWaiting.id && item.feedback === true));
  assert.ok(slim.waiting.every((item) => item.status === "open"));
  assert.ok(!slim.waiting.some((item) => item.id === submitted.id || item.id === other.id));

  // Through the view: default form hides history and omits empty fillers when nothing waits; full: true restores history.
  const view = await railView(cx, [feedbackWaiting, localWaiting]);
  view.history = [submitted, other];
  view.count = 2;
  view.site = { state: "running", url: "http://127.0.0.1:6790/walkr", label: "127.0.0.1:6790/walkr", live: true };
  try {
    globalThis.__walkrProps = null;
    const withWaiting = view.items(true);
    assert.deepEqual(withWaiting.filter((item) => item.row).map((item) => item.row.id), [feedbackWaiting.id, localWaiting.id]);

    view.waiting = [];
    view.count = 0;
    const noneWaiting = view.items(true);
    assert.equal(noneWaiting.some((item) => item.row || item.head || item.line !== undefined), false);
    assert.ok(noneWaiting.some((item) => item.site));

    globalThis.__walkrProps = { full: true };
    const fullItems = view.items(true);
    assert.deepEqual(fullItems.filter((item) => item.row).map((item) => item.row.id), [submitted.id, other.id]);
  } finally {
    view.close();
    globalThis.__walkrProps = undefined;
    globalThis.__walkrLayout = undefined;
  }
});

test("old records with ratings and Pickr rating/meaning still read without showing ratings, and non-list Feedback ratings stay refused", async (t) => {
  const home = await scratch(t);
  const sha = "0".repeat(64);
  // Existing Compare fixture with stored ratings reads cleanly without returning a ratings key.
  await put(home, FINISHED, await fixture("finished.json"));
  const oldCompare = detailOf(run(home, "detail", FINISHED), FINISHED);
  assert.ok(oldCompare.detail);
  assert.equal(Object.hasOwn(oldCompare.detail, "ratings"), false);

  // Old Feedback record with ratings list and Pickr marks holding rating/meaning still lists; non-list ratings are refused.
  const oldFb = "20260105T000000Z-feedbacc0010";
  const badRatingsNull = "20260105T000000Z-feedbacc0011";
  const badRatingsObj = "20260105T000000Z-feedbacc0012";
  const answeredItem = {
    itemId: "banner", kind: "component", title: "Banner", status: "open", actions: "accept-revise", summary: "s",
    preview: { format: "html", content: "<div></div>", contentSha256: sha },
    response: {
      decision: "another-round",
      pickr: [{ component: "Header", path: "div > h1", comment: "Tighten", rating: 3, meaning: "Almost" }],
      submittedAt: "2026-01-05T00:01:00.000Z",
    },
  };
  const openItem = {
    itemId: "footer", kind: "component", title: "Footer", status: "open", actions: "accept-revise", summary: "s",
    preview: { format: "html", content: "<footer></footer>", contentSha256: sha }, response: null,
  };
  await putFeedback(home, oldFb, { status: "partial", items: [answeredItem, openItem], ratings: [{ actionId: "r1", value: 4, scale: 4 }] });
  await putFeedback(home, badRatingsNull, { ratings: null });
  await putFeedback(home, badRatingsObj, { ratings: {} });

  const read = listOf(run(home, "list"));
  assert.ok(waitingIds(read).includes(oldFb));
  assert.ok(!ids(read).includes(badRatingsNull) && !ids(read).includes(badRatingsObj));
});

/** Stand-in servr `/healthz` listener on 127.0.0.1. */
async function standInServr(t, { pid, uid = process.getuid(), portOverride = null, modules = null, walkr = true } = {}) {
  let port = 0;
  const srv = await standIn(t, (req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        status: "ok",
        service: "tenant-servr",
        pid,
        uid,
        schema: 2,
        port: portOverride ?? port,
        modules: modules ?? (walkr ? ["artifactr", "walkr"] : ["artifactr"]),
        pages: walkr ? { root: "/", walkr: "/walkr" } : { root: "/" },
      }));
      return;
    }
    res.writeHead(303, { location: "/login?next=" + encodeURIComponent(req.url) });
    res.end();
  });
  port = srv.port;
  return srv;
}

/** Runs `view.pick` on a remote waiting row using the real `walkr_read.py` for both remote and local probe runs. */
async function pickRemote({ remoteHome, localHome, xdg = null, props = null, machine = "otherhost", id = WAITING, feedback = false }) {
  const readerSrc = await fs.readFile(reader, "utf8");
  globalThis.__walkrExec = [];
  globalThis.__walkrReadTextFile = async () => readerSrc;
  globalThis.__walkrProps = props;
  globalThis.__walkrReader = async (args, _program, options) => {
    const onRemote = options?.on === machine;
    const env = { HOME: onRemote ? remoteHome : localHome, PATH: process.env.PATH ?? "" };
    if (onRemote && xdg !== null) env.XDG_CONFIG_HOME = xdg;
    const pyArgs = onRemote ? args : [args[0], reader, ...args.slice(2)];
    const { stdout } = await execFileAsync(python, pyArgs, { env, encoding: "utf8", timeout: 15_000 });
    return { code: 0, stdout };
  };
  const spawned = [], opened = [];
  const cx = {
    notify() {},
    spawn(work) { spawned.push(work); },
    timer: { after: () => ({ cancel() {} }), every: () => ({ cancel() {} }) },
    open_url(url) { opened.push(url); },
  };
  const row = { id, created: 1, updated: null, status: "open", title: "Remote", repo: "r", machine, ...(feedback ? { feedback: true } : {}) };
  const view = await railView(cx, [row]);
  try {
    view.pick(row, true, cx);
    for (const work of spawned.splice(0)) await work(cx);
    return { opened };
  } finally {
    view.close();
    globalThis.__walkrReadTextFile = undefined;
    globalThis.__walkrReader = undefined;
    globalThis.__walkrProps = undefined;
  }
}

test("remote waiting row opens through a proven forward; other facts, no answer, or a non-loopback forward open nothing", async (t) => {
  const localHome = await scratch(t);
  const remote = await serve(t);
  const remoteServr = await standInServr(t, { pid: 4001 });
  const otherServr = await standInServr(t, { pid: 9999, portOverride: remoteServr.port });
  // Configure remote servr port so `route` sees the stand-in servr.
  const cfgDir = path.join(remote.home, ".config", "tenant-servr");
  await fs.mkdir(cfgDir, { recursive: true });
  await fs.writeFile(path.join(cfgDir, "config.json"), JSON.stringify({ port: remoteServr.port }));

  // Closed loopback port for the "no answer" check.
  const closed = net.createServer();
  await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const closedPort = closed.address().port;
  await new Promise((resolve) => closed.close(resolve));

  // Proven forward opens the remote page path on the forward origin.
  const proven = await pickRemote({
    remoteHome: remote.home,
    localHome,
    props: { forwards: { otherhost: `http://127.0.0.1:${remoteServr.port}` } },
  });
  assert.deepEqual(proven.opened, [`http://127.0.0.1:${remoteServr.port}${PAGE}#${WAITING}`]);

  // Forward reaching another server (other pid) opens nothing and mints no grant.
  remote.seen.length = 0;
  const wrongServer = await pickRemote({
    remoteHome: remote.home,
    localHome,
    props: { forwards: { otherhost: `http://127.0.0.1:${otherServr.port}` } },
  });
  assert.deepEqual(wrongServer.opened, []);
  assert.equal(remote.seen.some((req) => req.url === PAGE_API), false);

  // Forward with no answer opens nothing and mints no grant.
  remote.seen.length = 0;
  const noAnswer = await pickRemote({
    remoteHome: remote.home,
    localHome,
    props: { forwards: { otherhost: `http://127.0.0.1:${closedPort}` } },
  });
  assert.deepEqual(noAnswer.opened, []);
  assert.equal(remote.seen.some((req) => req.url === PAGE_API), false);

  // Non-loopback or non-http or path-bearing forward settings open nothing and mint no grant.
  for (const bad of [
    "https://127.0.0.1:16790",
    "http://example.test:16790",
    "http://127.0.0.1:16790/walkr",
  ]) {
    remote.seen.length = 0;
    const refused = await pickRemote({
      remoteHome: remote.home,
      localHome,
      props: { forwards: { otherhost: bad } },
    });
    assert.deepEqual(refused.opened, [], String(bad));
    assert.equal(remote.seen.some((req) => req.url === PAGE_API), false, String(bad));
  }
});

test("a Mac accepts a forward only with the user's own listener at each exact address", async (t) => {
  const home = await scratch(t);
  const checkScript = `
import importlib.util, json, os, subprocess, sys
from unittest.mock import patch
spec = importlib.util.spec_from_file_location("walkr_read", sys.argv[1])
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)
reply = dict(status="ok", service="tenant-servr", schema=2, port=6790, pid=10, uid=50,
             modules=["walkr"], pages=dict(walkr="/walkr"))
def lsof(uid, *ips):
    return f"p123\\nu{uid}\\n" + "".join(f"f{5 + i}\\nn{ip}:16790\\n" for i, ip in enumerate(ips))
me = os.getuid()
def probe(host, data):
    found = subprocess.CompletedProcess([], 0, data, "")
    with patch.object(sys, "platform", "darwin"), patch.object(r, "read_proc_file", side_effect=FileNotFoundError), \
         patch.object(subprocess, "run", return_value=found), patch.object(r, "ask_health", return_value=(200, reply, None)):
        return r.probe_forward(f"http://{host}:16790", "6790")
print(json.dumps({
    "own4": probe("127.0.0.1", lsof(me, "127.0.0.1")),
    "own6": probe("[::1]", lsof(me, "[::1]")),
    "ownBoth": probe("localhost", lsof(me, "127.0.0.1", "[::1]")),
    "localhostOnly4": probe("localhost", lsof(me, "127.0.0.1")),
    "wildcard": probe("127.0.0.1", lsof(me, "*")),
    "otherUser": probe("127.0.0.1", lsof(me, "127.0.0.1") + lsof(me + 1, "127.0.0.1")),
    "noUser": probe("127.0.0.1", "p123\\nf5\\nn127.0.0.1:16790\\n"),
}))
`;
  const out = spawn(["-I", "-B", "-c", checkScript, reader], home);
  assert.equal(out.status, 0, out.stderr);
  const got = JSON.parse(out.stdout);
  for (const ok of ["own4", "own6", "ownBoth"]) assert.ok(got[ok].identity, ok);
  for (const no of ["localhostOnly4", "wildcard", "otherUser", "noUser"]) assert.deepEqual(got[no], { none: "refused" }, no);
});

test("forward listener ownership rejects another user or malformed /proc/net/tcp, and differing servr modules reject the match", async (t) => {
  const home = await scratch(t);
  const checkScript = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("walkr_read", sys.argv[1])
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)
h4 = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode"
h6 = "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode"
lo4, any4 = r.ipv4_hex("127.0.0.1"), r.ipv4_hex("0.0.0.0")
lo6, any6 = r.ipv6_hex("::1"), r.ipv6_hex("::")
row4 = lambda ip, port, uid: f"   0: {ip}:{port:04X} 00000000:0000 0A 00000000:00000000 00:00000000 00000000 {uid} 0 1"
row6 = lambda ip, port, uid: f"   0: {ip}:{port:04X} 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000 {uid} 0 1"
print(json.dumps({
    "own": r.check_listener_tables(h4 + "\\n" + row4(lo4, 16790, 1000), h6, "127.0.0.1", 16790, 1000),
    "other": r.check_listener_tables(h4 + "\\n" + row4(lo4, 16790, 2000), h6, "127.0.0.1", 16790, 1000),
    "dualOther": r.check_listener_tables(h4 + "\\n" + row4(lo4, 16790, 1000), h6 + "\\n" + row6(any6, 16790, 2000), "127.0.0.1", 16790, 1000),
    "localhostOther6": r.check_listener_tables(h4 + "\\n" + row4(lo4, 16790, 1000), h6 + "\\n" + row6(lo6, 16790, 2000), "localhost", 16790, 1000),
    "none": r.check_listener_tables(h4 + "\\n" + row4(any4, 6790, 1000), h6, "127.0.0.1", 16790, 1000),
    "bad": r.check_listener_tables("broken header", h6, "127.0.0.1", 16790, 1000),
}))
`;
  const out = spawn(["-I", "-B", "-c", checkScript, reader], home);
  assert.equal(out.status, 0);
  assert.deepEqual(JSON.parse(out.stdout), {
    own: "ok",
    other: "refused",
    dualOther: "refused",
    localhostOther6: "refused",
    none: "none",
    bad: "refused",
  });

  // Same pid/uid/port/schema with different sorted `modules` opens nothing and mints no grant.
  const remote = await serve(t);
  const remoteServr = await standInServr(t, { pid: 4003, modules: ["walkr", "artifactr"] });
  const otherModules = await standInServr(t, { pid: 4003, portOverride: remoteServr.port, modules: ["walkr"] });
  const cfgDir = path.join(remote.home, ".config", "tenant-servr");
  await fs.mkdir(cfgDir, { recursive: true });
  await fs.writeFile(path.join(cfgDir, "config.json"), JSON.stringify({ port: remoteServr.port }));
  remote.seen.length = 0;
  const mismatch = await pickRemote({
    remoteHome: remote.home,
    localHome: home,
    props: { forwards: { otherhost: `http://127.0.0.1:${otherModules.port}` } },
  });
  assert.deepEqual(mismatch.opened, []);
  assert.equal(remote.seen.some((req) => req.url === PAGE_API), false);
});

test("publicOrigin wins over walkrPublicOrigin; an invalid publicOrigin opens nothing with no fallback to old key or forward", async (t) => {
  const localHome = await scratch(t);
  const remote = await serve(t);
  const remoteServr = await standInServr(t, { pid: 4002 });
  const cfgDir = path.join(remote.home, ".config", "tenant-servr");
  const cfgPath = path.join(cfgDir, "config.json");
  await fs.mkdir(cfgDir, { recursive: true });
  const props = { forwards: { otherhost: `http://127.0.0.1:${remoteServr.port}` } };

  // publicOrigin wins over walkrPublicOrigin and over a configured forward.
  await fs.writeFile(cfgPath, JSON.stringify({
    port: remoteServr.port,
    publicOrigin: "https://New.Example.Test",
    walkrPublicOrigin: "https://old.example.test",
  }));
  const both = await pickRemote({ remoteHome: remote.home, localHome, props });
  assert.deepEqual(both.opened, [`https://new.example.test${PAGE}#${WAITING}`]);

  // walkrPublicOrigin applies when publicOrigin is absent.
  await fs.writeFile(cfgPath, JSON.stringify({
    port: remoteServr.port,
    walkrPublicOrigin: "https://Old.Example.Test:8443",
  }));
  const oldOnly = await pickRemote({ remoteHome: remote.home, localHome, props });
  assert.deepEqual(oldOnly.opened, [`https://old.example.test:8443${PAGE}#${WAITING}`]);

  // Invalid publicOrigin opens nothing: no fallback to walkrPublicOrigin or to the proven forward.
  for (const bad of [
    "http://bad.example.test",
    "https://localhost",
    "https://bad.example.test/walkr",
  ]) {
    remote.seen.length = 0;
    await fs.writeFile(cfgPath, JSON.stringify({
      port: remoteServr.port,
      publicOrigin: bad,
      walkrPublicOrigin: "https://old.example.test",
    }));
    const rejected = await pickRemote({ remoteHome: remote.home, localHome, props });
    assert.deepEqual(rejected.opened, [], String(bad));
    assert.equal(remote.seen.some((req) => req.url === PAGE_API), false, String(bad));
  }

  // Explicit null publicOrigin wins over walkrPublicOrigin (no public page) and lets the proven forward run.
  await fs.writeFile(cfgPath, JSON.stringify({
    port: remoteServr.port,
    publicOrigin: null,
    walkrPublicOrigin: "https://old.example.test",
  }));
  const nullPublic = await pickRemote({ remoteHome: remote.home, localHome, props });
  assert.deepEqual(nullPublic.opened, [`http://127.0.0.1:${remoteServr.port}${PAGE}#${WAITING}`]);

  // $XDG_CONFIG_HOME overrides ~/.config, and a symlinked config.json is refused with no fallback to forward.
  const xdg = path.join(remote.home, "xdg-cfg");
  const xdgDir = path.join(xdg, "tenant-servr");
  await fs.mkdir(xdgDir, { recursive: true });
  await fs.writeFile(path.join(xdgDir, "config.json"), JSON.stringify({ publicOrigin: "https://xdg.example.test" }));
  const fromXdg = await pickRemote({ remoteHome: remote.home, localHome, xdg, props });
  assert.deepEqual(fromXdg.opened, [`https://xdg.example.test${PAGE}#${WAITING}`]);

  remote.seen.length = 0;
  const target = path.join(remote.home, "outside-config.json");
  await fs.writeFile(target, JSON.stringify({ publicOrigin: "https://evil.example.test" }));
  await fs.rm(path.join(xdgDir, "config.json"));
  await fs.symlink(target, path.join(xdgDir, "config.json"));
  const linked = await pickRemote({ remoteHome: remote.home, localHome, xdg, props });
  assert.deepEqual(linked.opened, []);
  assert.equal(remote.seen.some((req) => req.url === PAGE_API), false);
});

test("new waiting Walkr session fires toast and rail peek once, skips startup and repeat polls, and skips when panel is already open", async () => {
  const { default: Walkr } = await import("../main.js");
  const { MIN_PEEK_BLOCK_PX, PEEK_KEY } = await import("../../_lib/rail-signal.js");
  const apply = (tree, commands) => {
    const find = (n, id) => (n?.id === id ? n : (n?.children ?? []).map((c) => find(c, id)).find(Boolean) ?? null);
    for (const [name, args] of commands) {
      if (name === "layout.show" || name === "layout.hide") find(tree, args.id).hidden = name === "layout.hide";
      else if (name === "layout.select") find(tree, args.stack).active = args.child;
      else if (name === "layout.resize") find(tree, args.id).size = args.weight ? { weight: args.weight } : { px: args.px };
    }
  };
  const tree = {
    id: "root",
    type: "row",
    children: [
      { id: "work-main", type: "column", children: [{ id: "main", type: "block", content: { tab: "active" } }] },
      {
        id: "right",
        type: "stack",
        active: "right-strip",
        size: { px: 44 },
        children: [
          { id: "right-panels", type: "column", children: [{ id: "walkr", type: "block", content: { mod: "walkr" }, size: { px: 112 } }] },
          { id: "right-strip", type: "column", children: [{ id: "rail-strip", type: "block", content: { mod: "rail-resize", props: { view: "strip" } } }] },
        ],
      },
    ],
  };
  const before = JSON.parse(JSON.stringify(tree));
  const S1 = "20261218T150000Z-111111111111";
  const S2 = "20261218T150100Z-222222222222";
  const S3 = "20261218T150200Z-333333333333";
  let currentWaiting = [{ id: S1, created: 1000, updated: null, status: "open", title: "Startup session", repo: "demo" }];
  const runs = (globalThis.__walkrRuns = []);
  const toasts = (globalThis.__walkrToasts = []);
  globalThis.__walkrExec = [];
  globalThis.__walkrLayout = tree;
  globalThis.__walkrShared = { layout: "tenant-hairline" };
  globalThis.__walkrReader = () => ({
    code: 0,
    stdout: JSON.stringify({
      state: "ok",
      count: currentWaiting.length,
      waiting: currentWaiting,
      history: [],
      limited: false,
      oldest: currentWaiting[currentWaiting.length - 1] ?? null,
    }),
  });
  const cx = {
    notify() {},
    spawn() {},
    timer: { after: () => ({ cancel() {} }), every: () => ({ cancel() {} }) },
    open_url() {},
  };
  const view = new Walkr();
  view.init({}, cx);
  view.isCheck = false;
  try {
    const t0 = Date.now();
    // 1. Startup list with S1 fires nothing.
    await view.readList(cx, () => true);
    assert.equal(toasts.length, 0);
    assert.equal(runs.length, 0);

    // 2. Second poll with S1 fires nothing.
    await view.readList(cx, () => true);
    assert.equal(toasts.length, 0);
    assert.equal(runs.length, 0);

    // 3. New waiting session S2 arrives -> fires 1 toast + starts rail peek.
    currentWaiting = [
      { id: S2, created: 2000, updated: null, status: "open", title: "Review auth fix", repo: "demo" },
      ...currentWaiting,
    ];
    await view.readList(cx, () => true);
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0].action.name, `flat-tabs.signal-open/walkr/compare/_/${S2}`);
    assert.ok(globalThis.__walkrShared[PEEK_KEY]);
    apply(tree, runs.splice(0));
    assert.equal(tree.children[1].active, "right-panels");
    assert.equal(tree.children[1].children[0].children[0].size.px, MIN_PEEK_BLOCK_PX);

    // 4. Repeat poll with [S2, S1] fires nothing.
    await view.readList(cx, () => true);
    assert.equal(toasts.length, 1);

    // 5. After timeout with no owner change, rail restores to exact prior state.
    view.stepPeek(cx, t0 + 100);
    assert.equal(globalThis.__walkrShared[PEEK_KEY].confirmed, true);
    view.stepPeek(cx, t0 + 10_000);
    assert.equal(globalThis.__walkrShared[PEEK_KEY], null);
    apply(tree, runs.splice(0));
    assert.deepEqual(tree, before);

    // 6. When owner already has Walkr open, new waiting session S3 fires nothing.
    tree.children[1].active = "right-panels";
    tree.children[1].size = { px: 340 };
    currentWaiting = [
      { id: S3, created: 3000, updated: null, status: "open", title: "Already looking", repo: "demo" },
      ...currentWaiting,
    ];
    await view.readList(cx, () => true);
    assert.equal(toasts.length, 1, "no toast while owner already looks at panel");
    assert.equal(runs.length, 0, "no rail peek while owner already looks at panel");

    // 7. openPlan honors requestedItem from a toast click (local and remote).
    const plan = openPlan({
      state: "ok",
      waiting: [
        { id: S2, created: 2000, updated: null, status: "open", title: "Review auth fix", repo: "demo", machine: null },
        { id: S1, created: 1000, updated: null, status: "open", title: "Startup", repo: "demo", machine: null },
      ],
      oldest: { id: S1, created: 1000, updated: null, status: "open", title: "Startup", repo: "demo", machine: null },
      opening: null,
      requestedItem: { id: S2, feedback: false, machine: null },
    });
    assert.equal(plan.target?.id, S2);
  } finally {
    view.close();
    globalThis.__walkrToasts = undefined;
    globalThis.__walkrRuns = undefined;
    globalThis.__walkrReader = undefined;
    globalThis.__walkrShared = undefined;
    globalThis.__walkrLayout = undefined;
  }
});
