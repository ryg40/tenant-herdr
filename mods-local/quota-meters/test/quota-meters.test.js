// node --test mods-local/quota-meters/
// Every fixture here is made up: no real account, percent or time of a person.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ANTIGRAVITY_LIFETIME_MS, CODEX_FLOOR_MS, FILE_KEYS, FLOOR_MS, READER, REFRESH_MS,
  buildRows, chipOf, claudeRows, codexRows, copilotRows, antigravityRows, details, fillOf,
  formatDay, formatRelative, formatWhen, layoutColumns, parseJson, periodState, readerFiles, rowLines, rowMeta, snapshotLifetime,
  sourceNotes, textWidth, withAlpha, zonedTime,
} from "../sources.js";

process.env.TZ = "UTC";
const MOD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LIB = path.resolve(MOD, "..", "_lib");
const READER_PATH = path.join(LIB, READER);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// Wed 2026-11-25 18:00 UTC.
const NOW = Date.UTC(2026, 10, 25, 18, 0, 0);
const iso = (ms) => new Date(ms).toISOString();

const limit = (kind, percent, resetsIn, model) => ({ kind, percent, resets_at: iso(NOW + resetsIn), scope: { model: model ? { display_name: model } : {} } });
const usage = (age, limits) => ({ attemptAt: NOW - age, at: NOW - age, limits });
const session = (age, five, seven) => ({
  at: NOW - age,
  limits: {
    ...(five ? { five_hour: { used_percentage: five[0], resets_at: Math.floor((NOW + five[1]) / 1000) } } : {}),
    ...(seven ? { seven_day: { used_percentage: seven[0], resets_at: Math.floor((NOW + seven[1]) / 1000) } } : {}),
  },
});
/** `codex-usage.json` of the status line: `{ attemptAt, at, goodAt, snapshot }`. */
const codexFile = (accounts, age = MIN, goodAt = {}) => ({ attemptAt: NOW - age, at: NOW - age, goodAt, snapshot: { checkedAt: NOW - age, staleAfter: 120_000, accounts } });
const codexAccount = (provider, windows, extra = {}) => ({ provider, label: "ignored", state: "ok", windows, ...extra });
const codexWindow = (label, remainingPercent, resetsIn) => ({ label, remainingPercent, resetsAt: iso(NOW + resetsIn) });
/** `copilot-usage.json` of the status line: `{ attemptAt, at, snapshot }`. */
const copilotFile = (state, windows, age = MIN) => ({ attemptAt: NOW - age, at: NOW - age, snapshot: { checkedAt: NOW - age, staleAfter: 600_000, state, source: "gh", plan: "individual", windows } });
const antigravity = (age, windows, extra = {}) => ({ attemptAt: NOW - age, at: NOW - age, windows, other: [], ...extra });

/** A made-up home with the given files (relative path to text), removed after the test. */
function madeUpHome(t, files) {
  // On a Mac, TMPDIR can start with the /var link. The preferences reader refuses a linked HOME.
  const home = mkdtempSync(path.join(realpathSync(os.tmpdir()), "quota-meters-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
    writeFileSync(path.join(home, rel), text);
  }
  return home;
}
/** The output of quota_read.py with HOME at a made-up home. */
const runReader = (home, env = {}) =>
  execFileSync("python3", ["-I", READER_PATH], { encoding: "utf8", env: { ...process.env, ...env, HOME: home } });
const PREFS = ".local/state/tenant-pi/quota-meters";
/** The key and path of each reading. Preferences never add keys to the answer. */
const PERMITTED = [
  ["store", ".local/state/claude-accounts/state.json"],
  ["usage", ".cache/claude-pi-footer/usage.json"],
  ["usage-1", ".cache/claude-pi-footer/usage-1.json"],
  ["usage-2", ".cache/claude-pi-footer/usage-2.json"],
  ["usage-3", ".cache/claude-pi-footer/usage-3.json"],
  ["rate-limits", ".cache/claude-pi-footer/rate-limits.json"],
  ["rate-limits-1", ".cache/claude-pi-footer/rate-limits-1.json"],
  ["rate-limits-2", ".cache/claude-pi-footer/rate-limits-2.json"],
  ["rate-limits-3", ".cache/claude-pi-footer/rate-limits-3.json"],
  ["codex", ".cache/claude-pi-footer/codex-usage.json"],
  ["copilot", ".cache/claude-pi-footer/copilot-usage.json"],
  ["antigravity", ".cache/claude-pi-footer/antigravity-usage.json"],
  ["openrouter", ".cache/claude-pi-footer/openrouter-usage.json"],
];

/** Every source at once: three Codex accounts out of order, three Claude slots, Copilot and Antigravity. */
function allFiles() {
  return {
    codex: codexFile([
      codexAccount("openai-codex-3", [codexWindow("7d", 100, 6 * DAY)]),
      codexAccount("openai-codex", [codexWindow("5h", 72, 2 * HOUR), codexWindow("7d", 19, 5 * DAY)]),
      codexAccount("openai-codex-2", [codexWindow("7d", 94, 6 * DAY)]),
    ]),
    store: { active: "2", switchedAt: NOW - 2 * DAY },
    "usage-1": usage(4 * MIN, [limit("weekly_all", 50, 3 * DAY), limit("weekly_scoped", 0, 3 * DAY, "fable")]),
    "usage-2": usage(3 * MIN, [limit("session", 3, 4 * HOUR), limit("weekly_all", 66, 2 * DAY), limit("weekly_scoped", 99, 2 * DAY, "fable")]),
    "rate-limits-2": session(10_000, [4, 4 * HOUR], [67, 2 * DAY]),
    "usage-3": usage(2 * MIN, [limit("session", 12, 4 * HOUR), limit("weekly_all", 25, 4 * DAY), limit("weekly_scoped", 40, 4 * DAY, "fable")]),
    "rate-limits-3": session(30_000, [15, 4 * HOUR], [26, 4 * DAY]),
    copilot: copilotFile("ok", [{ label: "premium", remainingPercent: 40, remaining: 120, entitlement: 300, resetsAt: iso(NOW + 6 * DAY) }]),
    antigravity: antigravity(2 * MIN, [{ name: "7d", percent: 61, resetsAt: NOW + 4 * DAY }, { name: "5h", percent: 88, resetsAt: NOW + 3 * HOUR }]),
  };
}

test("rows come in identity order: Codex, Claude, Copilot, Antigravity", () => {
  const rows = buildRows(allFiles(), NOW);
  assert.deepEqual(rows.map((r) => r.label), ["Codex1", "Codex2", "Codex3", "Claude1", "Claude2", "Claude3", "Copilot", "Antigravity"]);
  assert.deepEqual(rows.filter((r) => r.active).map((r) => r.label), ["Claude2"]);
  // A low window changes the chip, never the order.
  assert.equal(rows[0].windows[0].level, "low");
  assert.deepEqual(rows.find((r) => r.id === "antigravity").windows.map((w) => w.label), ["7d"]);
});

test("chip states and texts follow the footer", () => {
  const chip = (remaining, extra = {}) => chipOf({ label: "7d", remaining, resetsAt: NOW + HOUR, ...extra }, NOW);
  assert.deepEqual([chip(80).level, chip(80).text], ["normal", "7d 80%"]);
  assert.deepEqual([chip(25).level, chip(25).text], ["low", "⚠ 7d 25%"]);
  assert.deepEqual([chip(20).level, chip(20).text], ["low", "⚠ 7d 20%"]);
  assert.deepEqual([chip(10.5).level, chip(10).level], ["low", "exhausted"]);
  assert.deepEqual([chip(2).level, chip(2).text], ["exhausted", "✗ 7d 2%"]);
  const missing = chipOf({ label: "7d", unavailable: true }, NOW);
  assert.deepEqual([missing.level, missing.text], ["unavailable", "7d n/a"]);
  // A reading of a window that has reset says nothing about the new window.
  assert.equal(chip(80, { resetsAt: NOW - MIN }).level, "unavailable");
});

test("a 5-hour reading of Claude, Codex or Antigravity gives no chip, no state, no reset and no age", () => {
  // Each 5-hour window is used up and resets first; the 7d window is normal.
  const rows = buildRows({
    usage: usage(20 * MIN, [limit("session", 100, HOUR), limit("weekly_all", 40, 3 * DAY)]),
    "rate-limits": session(MIN, [100, HOUR]),
    codex: codexFile([
      codexAccount("openai-codex", [codexWindow("5h", 0, HOUR), codexWindow("7d", 80, 3 * DAY)]),
      codexAccount("openai-codex-2", [codexWindow("5H", 0, HOUR), { label: "5h", unavailable: true }]),
    ]),
    antigravity: antigravity(MIN, [{ name: "5h", percent: 0, resetsAt: NOW + HOUR }, { name: "7d", percent: 61, resetsAt: NOW + 3 * DAY }]),
  }, NOW);
  // An account with only a 5-hour window takes no row.
  assert.deepEqual(rows.map((r) => [r.label, r.windows.map((w) => `${w.label} ${w.level}`).join(" ")]), [
    ["Codex1", "7d normal"], ["Claude", "7d normal"], ["Antigravity", "7d normal"],
  ]);
  // The reset after the chips is that of the 7d window, not the earlier 5-hour reset.
  assert.deepEqual(rows.map((r) => rowMeta(r, NOW).text), ["↺ 3d", "stale", "↺ 3d"]);
  // The fresh session reading gives only a 5-hour window: its age and its name do not count, so the Claude row is stale.
  const claude = rows.find((r) => r.id === "claude");
  assert.deepEqual([claude.checkedAt, claude.stale, claude.sources], [NOW - 20 * MIN, true, ["usage.json"]]);
  assert.deepEqual(antigravityRows(antigravity(MIN, [{ name: "5h", percent: 50, resetsAt: NOW + HOUR }]), NOW), []);
  // `openai-codex` and `openai-codex-1` are both Codex1: the id with only a 5-hour window does not take the place.
  const fiveHourOnly = codexAccount("openai-codex", [codexWindow("5h", 40, HOUR)]);
  const weekly = codexAccount("openai-codex-1", [codexWindow("7d", 80, 3 * DAY)]);
  for (const accounts of [[fiveHourOnly, weekly], [{ ...weekly, provider: "openai-codex" }, { ...fiveHourOnly, provider: "openai-codex-1" }]]) {
    assert.deepEqual(buildRows({ codex: codexFile(accounts) }, NOW).map((r) => [r.label, r.windows.map((w) => `${w.label} ${w.remaining}`).join(" ")]), [
      ["Codex1", "7d 80"],
    ]);
  }
});

test("Claude: a newer session reading gives 7d; the model windows come from the usage reading", () => {
  const [row] = claudeRows({
    usage: usage(3 * MIN, [limit("session", 10, 4 * HOUR), limit("weekly_all", 40, 2 * DAY), limit("weekly_scoped", 70, 2 * DAY, "Fable")]),
    "rate-limits": session(MIN, [20, 4 * HOUR], [45, 2 * DAY]),
  }, NOW);
  assert.equal(row.label, "Claude");
  assert.deepEqual(row.windows.map((w) => [w.label, w.remaining]), [["7d", 55], ["fable", 30]]);
  // The age of the row is the age of its oldest reading in use.
  assert.equal(row.checkedAt, NOW - 3 * MIN);
  assert.deepEqual(row.sources, ["usage.json", "rate-limits.json"]);
});

test("Claude: an idle session that writes an old percent of the same window does not hide the higher use", () => {
  const [row] = claudeRows({
    usage: usage(3 * MIN, [limit("weekly_all", 63, 2 * DAY)]),
    "rate-limits": session(MIN, null, [34, 2 * DAY]),
  }, NOW);
  assert.deepEqual(row.windows.map((w) => [w.label, w.remaining]), [["7d", 37]]);
  // A new window (another reset) starts low again: there the newest reading wins.
  const [next] = claudeRows({
    usage: usage(3 * MIN, [limit("weekly_all", 63, 2 * DAY)]),
    "rate-limits": session(MIN, null, [2, 9 * DAY]),
  }, NOW);
  assert.deepEqual(next.windows.map((w) => [w.label, w.remaining]), [["7d", 98]]);
});

test("Claude: an older session reading is not used, and a missing slot takes no row", () => {
  const rows = claudeRows({
    store: { active: "1", switchedAt: NOW - DAY },
    "usage-1": usage(MIN, [limit("weekly_all", 50, 3 * DAY)]),
    "rate-limits-1": session(2 * DAY - HOUR, [1, HOUR], [99, DAY]),
  }, NOW);
  assert.deepEqual(rows.map((r) => [r.label, r.active]), [["Claude1", true]]);
  assert.deepEqual(rows[0].windows.map((w) => [w.label, w.remaining]), [["7d", 50]]);
  // Without a known store slot in state.json, the one login has one row.
  assert.deepEqual(claudeRows({ store: { active: "4" }, usage: usage(MIN, [limit("weekly_all", 1, DAY)]) }, NOW).map((r) => r.label), ["Claude"]);
});

test("Claude: with active 3, rows are Claude1, Claude2 and Claude3 and only Claude3 is active", () => {
  const rows = buildRows({
    store: { active: "3", switchedAt: NOW - MIN },
    "usage-1": usage(4 * MIN, [limit("weekly_all", 50, 3 * DAY)]),
    "usage-2": usage(3 * MIN, [limit("weekly_all", 60, 2 * DAY)]),
    "usage-3": usage(2 * MIN, [limit("session", 10, 4 * HOUR), limit("weekly_all", 20, 4 * DAY), limit("weekly_scoped", 35, 4 * DAY, "fable")]),
    "rate-limits-3": session(MIN, [15, 4 * HOUR], [25, 4 * DAY]),
  }, NOW);
  assert.deepEqual(rows.map((r) => [r.id, r.label, r.order, r.active]), [
    ["claude1", "Claude1", 901, false],
    ["claude2", "Claude2", 902, false],
    ["claude3", "Claude3", 903, true],
  ]);
  assert.deepEqual(rows[2].windows.map((w) => [w.label, w.remaining]), [["7d", 75], ["fable", 65]]);
  assert.deepEqual(rows[2].sources, ["usage-3.json", "rate-limits-3.json"]);
  assert.equal(sourceNotes(rows).find((n) => n.name === "Claude")?.text, "usage and rate-limits files");
});

test("Claude: a fresh session that replaces the only window of an hour-old usage reading is not stale", () => {
  const [row] = buildRows({ usage: usage(HOUR, [limit("weekly_all", 30, 4 * DAY)]), "rate-limits": session(MIN, null, [40, 4 * DAY]) }, NOW);
  assert.deepEqual(row.windows.map((w) => [w.label, w.remaining]), [["7d", 60]]);
  // The usage reading gives no window, so its age and its name do not count.
  assert.deepEqual([row.checkedAt, row.stale, row.sources], [NOW - MIN, false, ["rate-limits.json"]]);
});

test("Claude: a newer usage reading with no valid window does not hide a one-second-old session", () => {
  const rows = buildRows({ usage: usage(0, [limit("weekly_all", "50", DAY)]), "rate-limits": session(1000, [20, 4 * HOUR], [45, 2 * DAY]) }, NOW);
  assert.deepEqual(rows.map((r) => r.label), ["Claude"]);
  assert.deepEqual(rows[0].windows.map((w) => [w.label, w.remaining]), [["7d", 55]]);
  assert.deepEqual([rows[0].checkedAt, rows[0].stale, rows[0].sources], [NOW - 1000, false, ["rate-limits.json"]]);
});

test("Claude: readings with two different account hashes in one slot hide the slot", () => {
  const store = { active: "1", switchedAt: NOW - DAY };
  const before = { ...usage(4 * MIN, [limit("weekly_all", 50, 3 * DAY), limit("weekly_scoped", 10, 3 * DAY, "fable")]), account: "0a0a0a0a0a0a" };
  const after = { ...session(MIN, [20, 4 * HOUR], [45, 2 * DAY]), account: "0b0b0b0b0b0b" };
  // Slot 1 changed its login between its readings, and no permitted file names its account now: no Claude1 row.
  // Slot 2 still shows.
  const other = usage(MIN, [limit("weekly_all", 30, 2 * DAY)]);
  assert.deepEqual(buildRows({ store, "usage-1": before, "rate-limits-1": after, "usage-2": other }, NOW).map((r) => r.label), ["Claude2"]);
  // A newer time is no proof: a late usage poll of the old account after a session reading of the new one, equal
  // times, and the one Claude row without a store.
  assert.deepEqual(buildRows({ store, "usage-1": { ...before, at: NOW }, "rate-limits-1": after }, NOW), []);
  assert.deepEqual(buildRows({ store, "usage-1": { ...before, at: NOW - MIN }, "rate-limits-1": after }, NOW), []);
  assert.deepEqual(buildRows({ usage: before, "rate-limits": after }, NOW), []);
  // The age cutoff only selects windows: a reading of another account older than one day still hides the slot.
  assert.deepEqual(buildRows({ store, "usage-1": { ...before, at: NOW }, "rate-limits-1": { ...after, at: NOW - DAY - 1 } }, NOW), []);
  // The same hash combines. Without a hash on both readings nothing proves two accounts: the documented limit.
  for (const account of ["0a0a0a0a0a0a", undefined, "not a hash"]) {
    const [both] = buildRows({ store, "usage-1": before, "rate-limits-1": { ...after, account } }, NOW);
    // The 7d window comes from the newer session reading (55), not from the usage reading (50).
    assert.deepEqual(both.windows.map((w) => [w.label, w.remaining]), [["7d", 55], ["fable", 90]]);
    // The hash is compared only: it never reaches the rows or the details.
    assert.equal(/0a0a|0b0b/.test(JSON.stringify([both, details(both, NOW, "UTC")])), false);
  }
});

test("window labels pass an allow-list", () => {
  const [claude] = claudeRows({ usage: usage(MIN, [
    limit("weekly_scoped", 10, DAY, "Haiku"), limit("weekly_scoped", 10, DAY, "5h"), limit("__proto__", 10, DAY),
    limit("weekly_scoped", 30, DAY, " Opus "), limit("weekly_all", 5, DAY), limit("weekly_all", 50, DAY),
  ]) }, NOW);
  assert.deepEqual(claude.windows.map((w) => [w.label, w.remaining]), [["7d", 95], ["opus", 70]]);
  const [codex] = codexRows(codexFile([codexAccount("openai-codex", ["primary", "weekly", "daily", "90m", "1000h", "7D"].map((l) => codexWindow(l, 50, DAY)))]), NOW);
  assert.deepEqual(codex.windows.map((w) => w.label), ["window", "week", "24h", "90m", "window", "7d"]);
  // Unknown providers give no row: an account label always comes from its provider id.
  assert.deepEqual(codexRows(codexFile([...["openai-codex-0", "other", "openai-codex-999"].map((id) => codexAccount(id, [codexWindow("7d", 50, DAY)]))]), NOW), []);
  const [copilot] = copilotRows(copilotFile("ok", [{ label: "premium", remainingPercent: 50 }, { label: "Premium", remainingPercent: 50 }, { label: "other", remainingPercent: 1 }]), NOW);
  assert.deepEqual(copilot.windows.map((w) => w.label), ["premium"]);
});

test("percents must be numbers in 0..100", () => {
  const [claude] = claudeRows({ usage: usage(MIN, [
    limit("weekly_all", -1, DAY), limit("weekly_all", 101, DAY), limit("weekly_all", "50", DAY), limit("weekly_all", null, DAY), limit("weekly_all", 100, DAY),
  ]) }, NOW);
  assert.deepEqual(claude.windows.map((w) => [w.label, w.remaining]), [["7d", 0]]);
  const [codex] = codexRows(codexFile([codexAccount("openai-codex", [codexWindow("24h", "80", HOUR), codexWindow("7d", Number.NaN, DAY), { label: "7d", remainingPercent: 50, unavailable: true }])]), NOW);
  assert.deepEqual(codex.windows.map((w) => w.unavailable === true), [true, true, true]);
  assert.equal(claudeRows({ usage: usage(MIN, [limit("weekly_all", "5", DAY)]) }, NOW).length, 0);
});

test("reset times are strict: a real date with a zone, in range", (t) => {
  assert.equal(zonedTime("2026-02-30T00:00:00Z"), undefined);
  assert.equal(zonedTime("2026-11-28T24:00:00Z"), undefined);
  assert.equal(zonedTime("2026-11-28T22:00:00"), undefined);
  assert.equal(zonedTime("tomorrow"), undefined);
  assert.equal(zonedTime(1795903200), undefined);
  assert.equal(zonedTime("2026-11-28T22:00:00.765123Z"), Date.UTC(2026, 10, 28, 22, 0, 0, 765));
  assert.equal(zonedTime("2026-11-28T22:00:00+05:30"), Date.UTC(2026, 10, 28, 16, 30, 0));
  const [row] = claudeRows({ usage: usage(MIN, [
    { kind: "weekly_all", percent: 10, resets_at: "2099-01-01T00:00:00Z" }, { kind: "weekly_scoped", percent: 10, resets_at: "soon", scope: { model: { display_name: "opus" } } },
  ]) }, NOW);
  assert.deepEqual(row.windows.map((w) => w.resetsAt), [undefined, undefined]);
  // The reader applies the same checks: an impossible date, clock or zone never leaves it; a real one does.
  const impossible = ["2026-02-31T12:00:00Z", "2026-11-28T24:00:00Z", "2026-11-28T22:60:00Z", "2026-11-28T22:00:00+24:00", "1999-12-31T23:00:00Z"];
  const real = "2026-11-28T22:00:00+05:30";
  const limits = [...impossible, real].map((resets_at) => ({ kind: "session", percent: 10, resets_at }));
  const stdout = runReader(madeUpHome(t, { ".cache/claude-pi-footer/usage.json": JSON.stringify(usage(MIN, limits)) }));
  assert.deepEqual(JSON.parse(stdout).files.usage.limits.map((l) => l.resets_at), [...impossible.map(() => undefined), real]);
});

test("no free text of a provider reaches the reader's answer, the rows or the details", (t) => {
  const secret = "sk-made-up-0000";
  const files = allFiles();
  files.codex.snapshot.routing = { state: "ok", summary: `Bearer ${secret}` };
  files.codex.snapshot.accounts[1] = { ...files.codex.snapshot.accounts[1], label: `Codex ${secret}`, plan: `pro ${secret}`, error: `HTTP 401 ${secret}`, token: secret };
  files.codex.snapshot.accounts[1].windows.push({ label: secret, remainingPercent: 50 });
  files.codex.goodAt = { [secret]: NOW - MIN, "openai-codex-2": secret };
  files.copilot.snapshot = { ...files.copilot.snapshot, error: `token ${secret}`, plan: secret, source: secret };
  files["usage-2"].limits.push({ kind: "weekly_scoped", percent: 1, resets_at: iso(NOW + DAY), scope: { model: { display_name: secret } } });
  files["usage-2"].account = secret;
  files["rate-limits-2"].model = { display_name: secret };
  files["usage-3"].limits.push({ kind: "weekly_scoped", percent: 1, resets_at: iso(NOW + DAY), scope: { model: { display_name: secret } } });
  files["usage-3"].account = secret;
  files["rate-limits-3"].model = { display_name: secret };
  files.store.note = secret;
  files.antigravity.other = [{ name: `${secret} models`, windows: [{ name: "5h", percent: 1 }] }];
  const rows = buildRows(files, NOW);
  const text = JSON.stringify([rows, rows.map((r) => details(r, NOW)), sourceNotes(rows)]);
  assert.equal(text.includes(secret), false);
  assert.equal(text.includes("Bearer"), false);
  // The reader writes only checked fields: the marker and the other texts of the files never leave its process,
  // and the rows of its answer are the rows of the files.
  const home = madeUpHome(t, Object.fromEntries(PERMITTED.filter(([key]) => files[key]).map(([key, rel]) => [rel, JSON.stringify(files[key])])));
  const stdout = runReader(home);
  assert.equal(stdout.includes(secret), false);
  assert.deepEqual(buildRows(readerFiles(stdout), NOW), rows);
});

test("an old reading is stale, and a reading older than a day gives no row", () => {
  const lifetime = 600_000 + REFRESH_MS;
  const at = (age) => claudeRows({ usage: usage(age, [limit("weekly_all", 50, 3 * DAY)]) }, NOW);
  assert.equal(buildRows({ usage: usage(lifetime - MIN, [limit("weekly_all", 50, 3 * DAY)]) }, NOW)[0].stale, false);
  assert.equal(buildRows({ usage: usage(lifetime, [limit("weekly_all", 50, 3 * DAY)]) }, NOW)[0].stale, true);
  assert.equal(at(DAY + MIN).length, 0);
  assert.equal(snapshotLifetime(10), FLOOR_MS + REFRESH_MS);
  assert.equal(snapshotLifetime(10 * HOUR), 2 * HOUR + REFRESH_MS);
  // A reading from the future beyond the clock skew is no reading.
  assert.equal(at(-10 * MIN).length, 0);
});

test("Antigravity: a back-off or an API-key sign-in gives no row", () => {
  const windows = [{ name: "7d", percent: 20, resetsAt: NOW + DAY }];
  assert.equal(antigravityRows(antigravity(MIN, windows), NOW).length, 1);
  assert.equal(antigravityRows({ attemptAt: NOW - MIN, backoffAt: NOW - MIN, backoffUntil: NOW + 6 * HOUR - MIN }, NOW).length, 0);
  assert.equal(antigravityRows(antigravity(MIN, windows, { backoffAt: NOW - MIN, backoffUntil: NOW + HOUR }), NOW).length, 0);
  // A back-off longer than the footer's does not hold.
  assert.equal(antigravityRows(antigravity(MIN, windows, { backoffAt: NOW - MIN, backoffUntil: NOW + 7 * HOUR }), NOW).length, 1);
  assert.equal(antigravityRows(antigravity(MIN, []), NOW).length, 0);
  assert.equal(antigravityRows(antigravity(MIN, [{ name: "weekly", percent: 50 }, { name: "7d", percent: 150 }]), NOW).length, 0);
  assert.equal(buildRows({ antigravity: antigravity(ANTIGRAVITY_LIFETIME_MS, windows) }, NOW)[0].stale, true);
});

test("Codex: a signed-out account takes no row; an error and the saved period end do", () => {
  const rows = buildRows({ codex: codexFile([
    codexAccount("openai-codex", [codexWindow("7d", 60, 5 * DAY)], {
      plan: "pro",
      subscription: { source: "token-file", state: "cached", periodEndsAt: "2026-12-05T10:00:00Z", providerCheckedAt: iso(NOW - HOUR), collectedAt: iso(NOW) },
    }),
    codexAccount("openai-codex-2", [codexWindow("7d", 60, 5 * DAY)], { state: "error" }),
    { provider: "openai-codex-3", label: "x", state: "unknown", login: false, windows: [codexWindow("7d", 1, DAY)] },
  ]) }, NOW);
  // Codex3 has no login: no reading and no error, so no row. Codex2 failed: a real collection error keeps its row.
  assert.deepEqual(rows.map((r) => [r.label, r.state, r.windows.length]), [["Codex1", "ok", 1], ["Codex2", "error", 0]]);
  assert.deepEqual(rowLines(rows[1], NOW)[0].items.map((i) => [i.kind, i.text]), [["error", "✗ error"]]);
  const d = details(rows[0], NOW, "UTC");
  assert.equal(d.period, "period end 2026-12-05 (cached)");
  assert.equal(d.plan, "plan pro");
  assert.equal(periodState({ endsAt: NOW + DAY, checkedAt: NOW - 2 * DAY }, NOW), "stale");
  assert.equal(periodState({ endsAt: NOW + DAY }, NOW), "stale");
  assert.equal(periodState({ endsAt: NOW - MIN, checkedAt: NOW - MIN }, NOW), "past");
  // A provider check after the clock contradicts the reading: no date.
  const [future] = codexRows(codexFile([codexAccount("openai-codex", [codexWindow("7d", 60, 5 * DAY)], {
    subscription: { source: "token-file", state: "cached", periodEndsAt: "2026-12-05T10:00:00Z", providerCheckedAt: iso(NOW + HOUR) },
  })]), NOW);
  assert.equal(future.period, undefined);
});

test("Copilot: absent gives no row, ok with no window gives unlimited, an error gives an error row, counts go to the details", () => {
  assert.equal(copilotRows(copilotFile("absent", []), NOW).length, 0);
  const [unlimited] = buildRows({ copilot: copilotFile("ok", []) }, NOW);
  assert.deepEqual([unlimited.windows[0].level, unlimited.windows[0].remaining], ["normal", 100]);
  const [error] = copilotRows(copilotFile("error", [{ label: "premium", remainingPercent: 50 }]), NOW);
  assert.deepEqual([error.state, error.windows.length], ["error", 0]);
  const [row] = buildRows({ copilot: copilotFile("ok", [{ label: "premium", remainingPercent: 40, remaining: 120, entitlement: 300, resetsAt: iso(NOW + 6 * DAY) }]) }, NOW);
  const d = details(row, NOW, "UTC");
  assert.deepEqual([d.lines[0].value, d.lines[0].count], ["40% left", "120 of 300"]);
});

test("OpenRouter: the reader drops the key field", (t) => {
  const key = "0123456789abcdef";
  const reading = { attemptAt: NOW - MIN, at: NOW - MIN, key, limit: 50, spent: 10, interval: "monthly", resetsAt: NOW + 5 * DAY, balance: 25 };
  const stdout = runReader(madeUpHome(t, { ".cache/claude-pi-footer/openrouter-usage.json": JSON.stringify(reading) }));
  const out = JSON.parse(stdout);
  assert.equal(Object.hasOwn(out.files.openrouter, "key"), false);
  assert.equal(stdout.includes(key), false);
});

test("OpenRouter: the chip fills with the money left on the $25 scale: full at $25 or more, empty at $0", () => {
  for (const [name, reading, wantFill, wantLevel] of [
    ["balance over $25", { limit: 200, spent: 1.92, balance: 31.2, interval: "monthly" }, 1, "normal"],
    ["balance $0", { limit: 200, spent: 5, balance: 0, interval: "monthly" }, 0, "exhausted"],
  ]) {
    const [row] = buildRows({ openrouter: { at: NOW - MIN, ...reading } }, NOW);
    assert.ok(row, name);
    assert.deepEqual([row.windows[0].fill, fillOf(row.windows[0]), row.windows[0].level], [wantFill, wantFill, wantLevel], name);
  }
  const [limitRow] = buildRows({ openrouter: { at: NOW - MIN, limit: 20, spent: 7.5, interval: "weekly" } }, NOW);
  assert.equal(limitRow?.windows[0].fill, 0.5, "no balance: the limit left");
  for (const [name, w, want] of [
    ["money window", { dollars: 12.4, fill: 12.4 / 25 }, 12.4 / 25],
    ["percent window", { remaining: 72 }, 0.72],
  ]) {
    assert.equal(fillOf(w), want, name);
  }
});

test("the reader reads made-up files named codex-usage.json, copilot-usage.json and antigravity-usage.json", (t) => {
  const shared = ".cache/claude-pi-footer";
  const home = madeUpHome(t, {
    // Codex1 read 5 minutes ago: fresh for the 300 s poll of the status line, not stale after its 120 s staleAfter.
    // Codex2 is the last good reading of a credential failure (`unknown`), two hours old. Codex3 has no login.
    [`${shared}/codex-usage.json`]: JSON.stringify(codexFile([
      codexAccount("openai-codex", [codexWindow("5h", 72, 2 * HOUR), codexWindow("7d", 19, 5 * DAY)]),
      codexAccount("openai-codex-2", [codexWindow("7d", 94, 6 * DAY)], { state: "unknown" }),
      { provider: "openai-codex-3", label: "x", state: "unknown", login: false, windows: [] },
    ], 5 * MIN, { "openai-codex": NOW - 5 * MIN, "openai-codex-2": NOW - 2 * HOUR })),
    [`${shared}/copilot-usage.json`]: JSON.stringify(copilotFile("ok", [{ label: "premium", remainingPercent: 40, remaining: 120, entitlement: 300, resetsAt: iso(NOW + 6 * DAY) }])),
    [`${shared}/antigravity-usage.json`]: JSON.stringify(antigravity(2 * MIN, [{ name: "7d", percent: 88, resetsAt: NOW + 3 * DAY }])),
    // The names that the first version proposed: no program writes them, and the mod reads them no more.
    [`${shared}/codex-status.json`]: JSON.stringify(codexFile([codexAccount("openai-codex-4", [codexWindow("5h", 50, HOUR)])]).snapshot),
  });
  const rows = buildRows(readerFiles(runReader(home)), NOW);
  assert.deepEqual(rows.map((r) => [r.label, r.stale, r.windows.map((w) => w.text).join(" ")]), [
    ["Codex1", false, "⚠ 7d 19%"], ["Codex2", true, "7d 94%"], ["Copilot", false, "premium 40%"], ["Antigravity", false, "7d 88%"],
  ]);
  assert.equal(rows[0].lifetime, CODEX_FLOOR_MS + REFRESH_MS);
  assert.deepEqual(rows.map((r) => r.sources[0]), ["codex-usage.json", "codex-usage.json", "copilot-usage.json", "antigravity-usage.json"]);
});

test("the time text works without Intl, as in the app's script engine", () => {
  const at = Date.UTC(2026, 10, 28, 17, 0);
  assert.equal(typeof formatWhen(at, undefined, false), "string");
  assert.equal(formatDay(at, undefined, false), "2026-11-28");
});

test("the reader reads usage-3.json and rate-limits-3.json with active slot 3", (t) => {
  const shared = ".cache/claude-pi-footer";
  const home = madeUpHome(t, {
    ".local/state/claude-accounts/state.json": JSON.stringify({ active: "3", switchedAt: NOW - MIN }),
    [`${shared}/usage-1.json`]: JSON.stringify(usage(4 * MIN, [limit("weekly_all", 50, 3 * DAY)])),
    [`${shared}/usage-2.json`]: JSON.stringify(usage(3 * MIN, [limit("weekly_all", 60, 2 * DAY)])),
    [`${shared}/usage-3.json`]: JSON.stringify(usage(2 * MIN, [limit("session", 10, 4 * HOUR), limit("weekly_all", 20, 4 * DAY), limit("weekly_scoped", 30, 4 * DAY, "fable")])),
    [`${shared}/rate-limits-3.json`]: JSON.stringify(session(MIN, [12, 4 * HOUR], [22, 4 * DAY])),
  });
  const stdout = runReader(home);
  const out = JSON.parse(stdout);
  assert.equal(out.ok, true);
  assert.deepEqual(out.refused, {});
  assert.deepEqual(out.files.store, { active: "3" });
  assert.equal(out.files["usage-3"].at, NOW - 2 * MIN);
  assert.equal(out.files["rate-limits-3"].at, NOW - MIN);
  const rows = buildRows(readerFiles(stdout), NOW);
  assert.deepEqual(rows.map((r) => [r.label, r.active]), [["Claude1", false], ["Claude2", false], ["Claude3", true]]);
  assert.deepEqual(rows[2].windows.map((w) => [w.label, w.remaining]), [["7d", 78], ["fable", 70]]);
  assert.deepEqual(rows[2].sources, ["usage-3.json", "rate-limits-3.json"]);
});

test("the reader drops an unknown active slot in state.json and rows fall back to Claude", (t) => {
  const shared = ".cache/claude-pi-footer";
  const home = madeUpHome(t, {
    ".local/state/claude-accounts/state.json": JSON.stringify({ active: "4" }),
    [`${shared}/usage.json`]: JSON.stringify(usage(2 * MIN, [limit("weekly_all", 15, 4 * DAY)])),
    [`${shared}/usage-1.json`]: JSON.stringify(usage(4 * MIN, [limit("weekly_all", 50, 3 * DAY)])),
    [`${shared}/usage-2.json`]: JSON.stringify(usage(3 * MIN, [limit("weekly_all", 60, 2 * DAY)])),
    [`${shared}/usage-3.json`]: JSON.stringify(usage(2 * MIN, [limit("weekly_all", 70, 4 * DAY)])),
  });
  const stdout = runReader(home);
  const out = JSON.parse(stdout);
  assert.equal(out.ok, true);
  assert.deepEqual(out.files.store, {});
  const rows = buildRows(readerFiles(stdout), NOW);
  assert.deepEqual(rows.map((r) => r.label), ["Claude"]);
});

function meterHome(t, files) {
  const entries = PERMITTED.filter(([key]) => files[key]).map(([key, rel]) => [rel, JSON.stringify(files[key])]);
  const home = madeUpHome(t, Object.fromEntries(entries));
  const dir = path.join(home, PREFS);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const set = (name, text) => writeFileSync(path.join(dir, name + ".json"), text, { mode: 0o600 });
  return { home, dir, set };
}

test("meter changes remove and restore stale rows on the next read without changing other rows", (t) => {
  const files = allFiles();
  files.codex.snapshot.accounts.find((a) => a.provider === "openai-codex-2").state = "unknown";
  files.codex.goodAt = { "openai-codex-2": NOW - 2 * HOUR, "openai-codex": NOW - MIN };
  const { home, set } = meterHome(t, files);
  const read = () => readerFiles(runReader(home));
  const rows = (data) => buildRows(data, NOW + HOUR);
  const before = rows(read());
  const affected = (r) => r.id === "codex2" || r.id === "claude2";
  assert.deepEqual(before.filter(affected).map((r) => [r.id, r.stale]), [["codex2", true], ["claude2", true]]);
  set("codex-2", '{"enabled":false}');
  set("claude-2", '{"enabled":false}');
  const after = read();
  assert.deepEqual(rows(after), before.filter((r) => !affected(r)));
  assert.deepEqual(after.codex.goodAt, { "openai-codex": NOW - MIN });
  assert.equal(after.store.active, "2");
  set("codex-2", '{"enabled":true}');
  set("claude-2", '{"enabled":true}');
  assert.deepEqual(rows(read()), before);
});

test("both Codex 1 ids obey the same preference; other ids and the unnumbered Claude fallback stay intact", (t) => {
  const account = (id) => codexAccount(id, [codexWindow("7d", 40, DAY)]);
  const { home, set } = meterHome(t, {
    codex: codexFile([account("openai-codex"), account("openai-codex-1"), account("openai-codex-4"),
      { ...account("openai-codex-3"), login: false }]),
    usage: usage(MIN, [limit("weekly_all", 20, DAY)]),
  });
  set("codex-1", '{"enabled":false}');
  set("codex-2", '{"enabled":true}');
  set("codex-3", '{"enabled":true}');
  set("claude-1", '{"enabled":false}');
  assert.deepEqual(buildRows(readerFiles(runReader(home)), NOW).map((r) => r.label), ["Codex4", "Claude"]);
});

test("invalid or unsafe preferences hide only their own slots", (t) => {
  const { home, dir, set } = meterHome(t, allFiles());
  set("codex-1", '{"enabled":1}');
  set("codex-3", '{"enabled":false,"enabled":true}');
  set("claude-1", '{"enabled":"not-a-boolean"}');
  set("claude-3", '{"enabled":true}');
  linkSync(path.join(dir, "claude-3.json"), path.join(home, "second-name"));
  set("codex-2", '{"enabled":true}');
  symlinkSync("codex-2.json", path.join(dir, "claude-2.json"));
  const stdout = runReader(home);
  assert.equal(stdout.includes("not-a-boolean"), false);
  assert.deepEqual(buildRows(readerFiles(stdout), NOW).map((r) => r.label), ["Codex2", "Copilot", "Antigravity"]);
});

test("a preference that others can read hides only its own slot", (t) => {
  // The case above uses all six slots, so the 0644 mode gets its own home.
  const { home, dir, set } = meterHome(t, allFiles());
  set("claude-3", '{"enabled":true}');
  const rows = () => buildRows(readerFiles(runReader(home)), NOW);
  const before = rows();
  assert.equal(before.some((r) => r.label === "Claude3"), true);
  chmodSync(path.join(dir, "claude-3.json"), 0o644);
  assert.deepEqual(rows(), before.filter((r) => r.label !== "Claude3"));
});

test("a world-writable preference folder hides all controlled meters but leaves other providers visible", (t) => {
  const { home, dir, set } = meterHome(t, allFiles());
  set("codex-2", '{"enabled":true}');
  chmodSync(dir, 0o777);
  assert.deepEqual(buildRows(readerFiles(runReader(home)), NOW).map((r) => r.label), ["Copilot", "Antigravity"]);
});

test("only the exact permitted paths are read", (t) => {
  // The fixed list of quota_read.py: no setting and no folder from the environment.
  // -B: the import writes no bytecode cache into the mod folder.
  const listing = execFileSync("python3", ["-I", "-B", "-c", [
    "import importlib.util, json, sys",
    "spec = importlib.util.spec_from_file_location('quota_read', sys.argv[1])",
    "reader = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(reader)",
    "readings = [[key, '/'.join(folder + (name,))] for key, folder, name in reader.FILES]",
    "preferences = ['/'.join(reader.PREFERENCES + (name,)) for name in reader.METERS.values()]",
    "print(json.dumps([readings, preferences]))",
  ].join("\n"), READER_PATH], { encoding: "utf8" });
  // The set of the paths counts, not their order.
  const sorted = (pairs) => pairs.map((pair) => pair.join(" ")).sort();
  const [readings, preferences] = JSON.parse(listing);
  assert.deepEqual(sorted(readings), sorted(PERMITTED));
  assert.deepEqual(preferences.sort(), ["claude", "codex"].flatMap((p) => [1, 2, 3].map((n) => `${PREFS}/${p}-${n}.json`)));
  // "google" has no fixed path: the Pi profile names its file (the test of the Google reading below).
  assert.deepEqual([...FILE_KEYS].sort(), [...PERMITTED.map(([key]) => key), "google"].sort());
  // Each permitted file holds its own time in each time field that the reader writes, and the store its slot, so the
  // answer names the file that each key read. Decoys hold other times and the other slot. They stand where the first
  // version read or could read: the Pi settings, the folders of XDG_CACHE_HOME, XDG_STATE_HOME and PI_CODING_AGENT_DIR,
  // and other names in the two folders.
  const decoys = [
    ".pi/agent/anthropic-usage/settings.json", "elsewhere/cache/claude-pi-footer/usage.json", "elsewhere/state/claude-accounts/state.json",
    "elsewhere/pi/anthropic-usage/settings.json", ".cache/claude-pi-footer/health.json", ".cache/claude-pi-footer/usage-4.json",
    ".cache/claude-pi-footer/rate-limits-4.json", ".cache/claude-pi-footer/codex-status.json", ".cache/claude-pi-footer/copilot-status.json",
    ".cache/usage.json", ".local/state/state.json",
  ];
  const marked = (i, active) => ({ at: NOW - i * 1000, snapshot: { checkedAt: NOW - i * 1000 }, active });
  const home = madeUpHome(t, Object.fromEntries([
    ...PERMITTED.map(([, rel], i) => [rel, JSON.stringify(marked(i, "1"))]),
    ...decoys.map((rel, i) => [rel, JSON.stringify({ decoy: rel, pollSeconds: 900, ...marked(100 + i, "2") })]),
  ]));
  const out = JSON.parse(runReader(home, {
    XDG_CACHE_HOME: path.join(home, "elsewhere/cache"), XDG_STATE_HOME: path.join(home, "elsewhere/state"), PI_CODING_AGENT_DIR: path.join(home, "elsewhere/pi"),
  }));
  const fieldsOf = (key, i) => (key === "store" ? { active: "1" }
    : key === "codex" || key === "copilot" ? { snapshot: { checkedAt: NOW - i * 1000 } } : { at: NOW - i * 1000 });
  assert.deepEqual(out, { ok: true, files: { ...Object.fromEntries(PERMITTED.map(([key], i) => [key, fieldsOf(key, i)])), google: null }, refused: {} });
});

test("a symbolic link to a harmless made-up file is refused", (t) => {
  const reading = JSON.stringify(session(MIN, null, [20, 4 * DAY]));
  const home = madeUpHome(t, {
    "harmless.json": JSON.stringify({ harmless: true, ...usage(MIN, [limit("session", 1, HOUR)]) }),
    ".cache/claude-pi-footer/rate-limits.json": reading,
    "elsewhere/claude-accounts/state.json": JSON.stringify({ active: "1", harmless: true }),
  });
  // A linked file, and a linked folder on the way to state.json. Both links lead to harmless made-up files.
  symlinkSync(path.join(home, "harmless.json"), path.join(home, ".cache/claude-pi-footer/usage.json"));
  mkdirSync(path.join(home, ".local"));
  symlinkSync(path.join(home, "elsewhere"), path.join(home, ".local/state"));
  const stdout = runReader(home);
  const out = JSON.parse(stdout);
  // Both are refused: no reading and a refusal for each. The code of the refusal is not part of the rule.
  assert.deepEqual([out.ok, out.files.usage, out.files.store], [true, null, null]);
  assert.equal(typeof out.refused.usage, "string");
  assert.equal(typeof out.refused.store, "string");
  assert.equal(stdout.includes("harmless"), false);
  // A plain file beside the link still reads and gives its row.
  assert.deepEqual(buildRows(readerFiles(stdout), NOW).map((r) => [r.label, r.sources]), [["Claude", ["rate-limits.json"]]]);
});

test("Google: only the reading of the login of the Pi profile shows a row", (t) => {
  // The made-up public keys of two logins, and the file name of each as `sharedReadingPath` of google-ultra-usage makes it.
  const key = (n) => ({ kty: "EC", crv: "P-256", x: `made-up-x-${n}`, y: `made-up-y-${n}` });
  const file = (k) => `.cache/claude-pi-footer/google-ultra-${createHash("sha256").update(JSON.stringify([k.x, k.y])).digest("hex").slice(0, 24)}.json`;
  const auth = (login) => JSON.stringify({ "google-ai-ultra": { type: "oauth", ...login } });
  const reading = JSON.stringify({ checkedAt: NOW - MIN, remaining: 80, resetsAt: NOW + 10 * DAY });
  const google = (home) => buildRows(readerFiles(runReader(home)), NOW).filter((r) => r.label === "Google");

  const own = madeUpHome(t, { ".pi/profiles/tenant-pi/auth.json": auth({ dpopKey: key(1) }), [file(key(1))]: reading });
  assert.equal(google(own).length, 1);

  const other = madeUpHome(t, { ".pi/profiles/tenant-pi/auth.json": auth({ dpopKey: key(1) }), [file(key(2))]: reading });
  assert.equal(google(other).length, 0);

  // The exact path is a link to the reading of the other login.
  const link = madeUpHome(t, { ".pi/profiles/tenant-pi/auth.json": auth({ dpopKey: key(1) }), [file(key(2))]: reading });
  symlinkSync(path.join(link, file(key(2))), path.join(link, file(key(1))));
  assert.equal(google(link).length, 0);

  const noKey = madeUpHome(t, { ".pi/profiles/tenant-pi/auth.json": auth({}), [file(key(1))]: reading });
  assert.equal(google(noKey).length, 0);
});

test("parseJson takes only a JSON object", () => {
  assert.equal(parseJson(null), undefined);
  assert.equal(parseJson(""), undefined);
  assert.equal(parseJson("{"), undefined);
  assert.equal(parseJson("[1]"), undefined);
  assert.deepEqual(parseJson('{"at":1}'), { at: 1 });
});

test("withAlpha adds an alpha to a theme color and leaves other colors", () => {
  assert.equal(withAlpha("#39AEA2", 0.5), "#39AEA280");
  assert.equal(withAlpha("#abc", 1), "#aabbccff");
  assert.equal(withAlpha("#7aa2f780", 0.5), "#7aa2f740");
  assert.equal(withAlpha("rgb(1, 2, 3)", 0.5), "rgb(1, 2, 3)");
  assert.equal(withAlpha(undefined, 0.5), undefined);
});

test("the mod writes no color, writes no file, and render reads nothing", () => {
  const main = readFileSync(path.join(MOD, "main.js"), "utf8");
  const sources = readFileSync(path.join(MOD, "sources.js"), "utf8");
  const libSources = readFileSync(path.join(LIB, "quota-sources.js"), "utf8");
  for (const text of [main, sources, libSources]) assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(text), false);
  const imports = /import \{([^}]*)\} from "herdr"/.exec(main)[1].split(",").map((s) => s.trim());
  assert.deepEqual(imports.sort(), ["appHome", "checking", "exec", "settings", "theme"]);
  // The one program is the reader, in refresh(); render() comes after it.
  const run = main.indexOf("exec(");
  assert.equal(main.indexOf("exec(", run + 1), -1);
  assert.ok(main.indexOf("refresh(cx) {") < run && run < main.indexOf("render() {"));
  // render() and the parts it draws read no file and run no program (the look comes from settings()).
  const drawing = main.slice(main.indexOf("render() {"));
  for (const call of ["exec(", "themes(", "readTextFile("]) assert.equal(drawing.includes(call), false, call);
  // The reader opens files for reading only.
  const reader = readFileSync(READER_PATH, "utf8");
  assert.equal(/O_WRONLY|O_RDWR|O_CREAT|O_TRUNC|O_APPEND|\bopen\(|unlink|rename|mkdir|write_text|write_bytes|shutil|subprocess|socket|urllib/.test(reader.replaceAll("os.open(", "")), false);
});
