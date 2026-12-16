// node --test mods-local/chat-pane/test/ops-footer-resilience.test.js
// Verifies that damaged ops-footer settings files or damaged quota/session cache files
// never break the chat view.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_OPS_FOOTER_SETTINGS,
  buildContextBarModel,
  mergeOpsFooterSettings,
  claudeSessionIdFromPath,
  parseAgySessionMeta,
  selectFooterQuotaRows,
} from "../../_lib/ops-footer.js";
import { READER, buildRows, readerFiles } from "../../_lib/quota-sources.js";
import { contextStageForPercent } from "../folded-history.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const READER_PATH = path.resolve(HERE, "../../_lib", READER);

test("damaged ops-footer settings and damaged cache files do not break the chat view", (t) => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "chat-ops-footer-damaged-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const globalPath = path.join(scratch, ".pi/agent/ops-footer/settings.json");
  const profilePath = path.join(scratch, ".pi/profiles/tenant-pi/ops-footer/settings.json");
  const cacheDir = path.join(scratch, ".cache/claude-pi-footer");
  mkdirSync(path.dirname(globalPath), { recursive: true });
  mkdirSync(path.dirname(profilePath), { recursive: true });
  mkdirSync(cacheDir, { recursive: true });

  // Write damaged settings files: truncated JSON in global, non-object JSON in profile.
  writeFileSync(globalPath, '{"maximumRows": ');
  writeFileSync(profilePath, '["not", "an", "object"]');

  const mergedBad = mergeOpsFooterSettings(
    readFileSync(globalPath, "utf8"),
    readFileSync(profilePath, "utf8"),
  );
  assert.deepEqual(mergedBad, DEFAULT_OPS_FOOTER_SETTINGS);

  // Wrong field types inside a valid JSON object fall back to defaults without throwing.
  writeFileSync(profilePath, JSON.stringify({ maximumRows: "nine", antigravityUsage: 42 }));
  const mergedWrongTypes = mergeOpsFooterSettings(null, readFileSync(profilePath, "utf8"));
  assert.deepEqual(mergedWrongTypes, DEFAULT_OPS_FOOTER_SETTINGS);

  // Write damaged quota cache files beside one intact cache file, plus a damaged agy session cache.
  const now = Date.UTC(2026, 10, 28, 12, 0, 0);
  writeFileSync(path.join(cacheDir, "codex-usage.json"), "{truncated json");
  writeFileSync(path.join(cacheDir, "copilot-usage.json"), '{"snapshot": "broken"}');
  writeFileSync(path.join(cacheDir, "antigravity-usage.json"), "not json at all\0\xff");
  writeFileSync(path.join(cacheDir, "usage.json"), JSON.stringify({
    at: now - 60_000,
    limits: [{ kind: "weekly_all", percent: 25, resets_at: new Date(now + 3_600_000).toISOString() }],
  }));
  const agyBadPath = path.join(cacheDir, "agy-session-conv1.json");
  writeFileSync(agyBadPath, '{"context_window_size": NaN, "broken');

  assert.equal(parseAgySessionMeta(readFileSync(agyBadPath, "utf8")), null);
  // The real cache files keep the status line input: the window size is under input.context_window.
  assert.equal(parseAgySessionMeta({ version: 1, input: { context_window: { context_window_size: 200000 } } }).contextWindow, 200000);
  assert.equal(parseAgySessionMeta({ version: 1, input: { context_window: { context_window_size: "200000" } } }), null);
  // The session ID becomes a file name on the machine of the terminal: no dot and no path part passes.
  assert.equal(claudeSessionIdFromPath("/c/projects/-p/abc-123_XYZ.jsonl"), "abc-123_XYZ");
  for (const bad of ["/c/projects/-p/..jsonl", "/c/projects/-p/a..b.jsonl", "/c/projects/-p/a.b.jsonl", "a b.jsonl", "/c/x.json"]) {
    assert.equal(claudeSessionIdFromPath(bad), null, bad);
  }

  const stdout = execFileSync("python3", ["-I", READER_PATH], {
    encoding: "utf8",
    env: { ...process.env, HOME: scratch },
  });
  const files = readerFiles(stdout);
  assert.ok(files && typeof files === "object");
  const rows = buildRows(files, now);
  assert.equal(rows.some((r) => r.provider === "claude"), true);
  assert.equal(rows.some((r) => r.provider === "codex"), false);

  const budgeted = selectFooterQuotaRows(rows, mergedBad);
  assert.ok(Array.isArray(budgeted.rows));

  // Unknown context window never invents a window or percent.
  const bar = buildContextBarModel({ used: 12_500, window: null, estimates: null, widthPx: 500 });
  assert.equal(bar.knownWindow, false);
  assert.equal(bar.rightPercent, "");
});

test("chat footer reads Claude slot 3 with active 3 and survives damaged slot 3 files", (t) => {
  // The preferences reader hides the numbered meters if HOME contains a link such as /var on macOS.
  const scratch = mkdtempSync(path.join(realpathSync(os.tmpdir()), "chat-ops-footer-claude3-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const storeDir = path.join(scratch, ".local/state/claude-accounts");
  const cacheDir = path.join(scratch, ".cache/claude-pi-footer");
  mkdirSync(storeDir, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });

  const now = Date.UTC(2026, 10, 28, 12, 0, 0);
  const resetIso = new Date(now + 3_600_000).toISOString();
  const resetSec = Math.floor((now + 3_600_000) / 1000);
  writeFileSync(path.join(storeDir, "state.json"), JSON.stringify({ active: "3" }));
  writeFileSync(path.join(cacheDir, "usage-1.json"), JSON.stringify({
    at: now - 120_000,
    limits: [{ kind: "weekly_all", percent: 10, resets_at: resetIso }],
  }));
  writeFileSync(path.join(cacheDir, "usage-2.json"), JSON.stringify({
    at: now - 120_000,
    limits: [{ kind: "weekly_all", percent: 20, resets_at: resetIso }],
  }));
  writeFileSync(path.join(cacheDir, "usage-3.json"), JSON.stringify({
    at: now - 120_000,
    limits: [{ kind: "weekly_all", percent: 30, resets_at: resetIso }],
  }));
  writeFileSync(path.join(cacheDir, "rate-limits-3.json"), JSON.stringify({
    at: now - 30_000,
    limits: { seven_day: { used_percentage: 35, resets_at: resetSec } },
  }));

  const stdout = execFileSync("python3", ["-I", READER_PATH], {
    encoding: "utf8",
    env: { ...process.env, HOME: scratch },
  });
  const files = readerFiles(stdout);
  assert.ok(files && typeof files === "object");
  const rows = buildRows(files, now);
  assert.deepEqual(rows.map((r) => [r.label, r.active]), [["Claude1", false], ["Claude2", false], ["Claude3", true]]);
  assert.equal(rows[2].windows[0].remaining, 65);
  const budgeted = selectFooterQuotaRows(rows, DEFAULT_OPS_FOOTER_SETTINGS);
  assert.deepEqual(budgeted.rows.map((r) => r.label), ["Claude1", "Claude2", "Claude3"]);

  // Damaged slot 3 cache files do not break Claude1 and Claude2.
  writeFileSync(path.join(cacheDir, "usage-3.json"), "{truncated");
  writeFileSync(path.join(cacheDir, "rate-limits-3.json"), "not json");
  const damagedOut = execFileSync("python3", ["-I", READER_PATH], {
    encoding: "utf8",
    env: { ...process.env, HOME: scratch },
  });
  const damagedFiles = readerFiles(damagedOut);
  assert.ok(damagedFiles && typeof damagedFiles === "object");
  const damagedRows = buildRows(damagedFiles, now);
  assert.deepEqual(damagedRows.map((r) => r.label), ["Claude1", "Claude2"]);
  assert.deepEqual(selectFooterQuotaRows(damagedRows, DEFAULT_OPS_FOOTER_SETTINGS).rows, budgeted.rows.slice(0, 2));
});

test("contextStageForPercent switches stage word and mark states together at 60, 75, and 90 percent", () => {
  const pastPercents = (used, window) => contextStageForPercent(used, window).marks.filter((m) => m.past).map((m) => m.percent);

  for (const window of [null, undefined, Number.NaN, 0, -1, Number.POSITIVE_INFINITY]) {
    const res = contextStageForPercent(59_600, window);
    assert.equal(res.percent, null, `unknown window (${window})`);
    assert.equal(res.stageWord, null, `unknown window stage (${window})`);
    assert.deepEqual(pastPercents(59_600, window), [], `unknown window marks (${window})`);
  }
  for (const [used, window, want] of [
    [-1, 100_000, 0],
    [0, 100_000, 0],
    [59_600, 100_000, 59],
    [59_900, 100_000, 59],
  ]) {
    const res = contextStageForPercent(used, window);
    assert.equal(res.percent, want, `below 60 (${used}/${window})`);
    assert.equal(res.stageWord, null, `below 60 stage (${used}/${window})`);
    assert.deepEqual(pastPercents(used, window), [], `marks below 60 (${used}/${window})`);
  }
  for (const [used, window, want] of [
    [60_000, 100_000, 60],
    [64_000, 100_000, 64],
    [74_600, 100_000, 74],
    [74_900, 100_000, 74],
  ]) {
    const res = contextStageForPercent(used, window);
    assert.equal(res.percent, want, `at 60..74 (${used}/${window})`);
    assert.equal(res.stageWord, "PLAN", `at 60..74 stage (${used}/${window})`);
    assert.deepEqual(pastPercents(used, window), [60], `marks at 60..74 (${used}/${window})`);
  }
  for (const [used, window, want] of [
    [75_000, 100_000, 75],
    [82_000, 100_000, 82],
    [89_600, 100_000, 89],
    [89_900, 100_000, 89],
  ]) {
    const res = contextStageForPercent(used, window);
    assert.equal(res.percent, want, `at 75..89 (${used}/${window})`);
    assert.equal(res.stageWord, "WARN", `at 75..89 stage (${used}/${window})`);
    assert.deepEqual(pastPercents(used, window), [60, 75], `marks at 75..89 (${used}/${window})`);
  }
  for (const [used, window, want] of [
    [90_000, 100_000, 90],
    [95_000, 100_000, 95],
    [100_000, 100_000, 100],
    [125_000, 100_000, 100],
    [1, Number.MIN_VALUE, 100],
  ]) {
    const res = contextStageForPercent(used, window);
    assert.equal(res.percent, want, `at 90+ (${used}/${window})`);
    assert.equal(res.stageWord, "CRIT", `at 90+ stage (${used}/${window})`);
    assert.deepEqual(pastPercents(used, window), [60, 75, 90], `marks at 90+ (${used}/${window})`);
  }
});
