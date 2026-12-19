// enhance.js: Enhance Small, Medium, and Large runner controller (spec section 8).
// Orchestrates private 0700/0600 run files (via ./run-files.js), ticket pre-fetch,
// hidden Small runs (`exec`), visible Medium runs (`hc run --bg --json` in tab `Editor`
// without stealing focus), 3-phase Large runs (lead-plan -> 3 concurrent gatherers -> lead-join
// with combined lead cap, partial 2/3 gatherer tolerance, and private plan.json),
// live role/stage detection, safe packet writes, concurrency caps (1/snippet, 3/space),
// Stop handling, and idempotent app-restart recovery across all phases.
// No direct import of "herdr" or "gpui-kit": all host dependencies are injected for Node tests.
import {
  EDITOR_TAB_NAME,
  LARGE_GATHERER_IDS,
  LARGE_PART_KEYS,
  LARGE_TIMEOUT_SEC,
  MAX_ENHANCE_TREE_ENTRIES,
  MAX_SPACE_ENHANCE_RUNS,
  MEDIUM_TIMEOUT_SEC,
  SMALL_TIMEOUT_SEC,
  buildLargeGathererRequest,
  buildLargeJoinRequest,
  buildLargePlanRequest,
  buildMediumEnhanceRequest,
  buildPacketFileName,
  buildPacketPath,
  buildSmallEnhanceRequest,
  detectEnhanceRole,
  editorTabId,
  ensureFinalPacketLine,
  extractTicketRefs,
  formatCompactCap,
  formatLargeStageLabel,
  formatTailPreview,
  parseGitRemote,
  parseLargeGathererAnswer,
  parseLargePlanAnswer,
  parseMediumAnswer,
  parseSmallAnswer,
} from "../_lib/editor/enhance.js";
import {
  DEFAULT_CAPS,
  DEFAULT_MODEL_CHOICE,
  normalizeCaps,
  resolveModelLaunch,
  usableTable,
} from "../_lib/editor/model-choice.js";
import { MAX_SNIPPET_CHARS, fingerprintSnippetText } from "../_lib/editor/snippets.js";
import {
  createPrivateRunDir,
  discoverPrivateRunParts,
  firstLine,
  hasPrivateStopFile,
  inspectPrivatePartArtifacts,
  listRailTree,
  makeRunId,
  parseJsonSafe,
  readResultText,
  writePrivatePacketFile,
  writePrivatePlanFile,
  writePrivateRunFiles,
  writePrivateRunPartFiles,
  writePrivateStopFile,
} from "./run-files.js";

export const DEFAULT_ENHANCE_POLL_MS = 500;
export const DEFAULT_SMALL_EXEC_TIMEOUT_MS = 320_000;
const GIT_REMOTE_TIMEOUT_MS = 5_000;
const GH_VIEW_TIMEOUT_MS = 8_000;
const PANE_GRACE_MS = 4_000;
const DEFENSIVE_STOP_WAIT_MS = 3_000;
export const RUN_LABEL = "tenant.editor.run";
export const PART_LABEL = "tenant.editor.part";
export const SPACE_LABEL = "herdr.space";
const LARGE_PART_SET = new Set(LARGE_PART_KEYS);

function defaultScheduleTimer(ms, fn) {
  if (typeof globalThis.setTimeout === "function") {
    const id = globalThis.setTimeout(fn, ms);
    return { cancel: () => globalThis.clearTimeout(id) };
  }
  return { cancel: () => {} };
}

function parseJsonAny(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function extractTagsFromPrompt(promptText, kind) {
  if (typeof promptText !== "string" || !promptText) return {};
  if (kind === "plan") {
    const b = /^<<<ENHANCE_PLAN_BEGIN_([A-Za-z0-9_-]+)>>>$/m.exec(promptText);
    const e = /^<<<ENHANCE_PLAN_END_([A-Za-z0-9_-]+)>>>$/m.exec(promptText);
    if (b && e && b[1] === e[1]) {
      return { beginTag: b[0], endTag: e[0] };
    }
    return {};
  }
  if (kind === "gatherer") {
    const b = /^<<<ENHANCE_FINDINGS_BEGIN_([A-Za-z0-9_-]+)>>>$/m.exec(promptText);
    const e = /^<<<ENHANCE_FINDINGS_END_([A-Za-z0-9_-]+)>>>$/m.exec(promptText);
    if (b && e && b[1] === e[1]) {
      return { beginTag: b[0], endTag: e[0] };
    }
    return {};
  }
  if (kind === "join") {
    const sb = /^<<<ENHANCE_SNIPPET_BEGIN_([A-Za-z0-9_-]+)>>>$/m.exec(promptText);
    const se = /^<<<ENHANCE_SNIPPET_END_([A-Za-z0-9_-]+)>>>$/m.exec(promptText);
    const pb = /^<<<ENHANCE_PACKET_BEGIN_([A-Za-z0-9_-]+)>>>$/m.exec(promptText);
    const pe = /^<<<ENHANCE_PACKET_END_([A-Za-z0-9_-]+)>>>$/m.exec(promptText);
    const out = {};
    if (sb && se && sb[1] === se[1]) {
      out.snippetBeginTag = sb[0];
      out.snippetEndTag = se[0];
    }
    if (pb && pe && pb[1] === pe[1]) {
      out.packetBeginTag = pb[0];
      out.packetEndTag = pe[0];
    }
    return out;
  }
  return {};
}

/** Builds the exact argv array passed to `hc` for a Medium Enhance pane (zero shell interpolation). */
export function mediumPaneRunArgs({
  spaceId,
  cwd,
  runId,
  runnerBin,
  runDir,
  testHarnessBin = null,
}) {
  const tabId = editorTabId(spaceId);
  if (!tabId) {
    throw new Error("Invalid space id for Editor tab");
  }
  const args = [
    "run",
    "--bg",
    "--json",
    "--no-parent",
    "--no-notify",
    "--cwd",
    cwd,
    "--label",
    `herdr.space=${spaceId}`,
    "--label",
    `herdr.tab=${tabId}`,
    "--label",
    `herdr.tab.name=${EDITOR_TAB_NAME}`,
    "--label",
    "herdr.split=auto",
    "--label",
    `${RUN_LABEL}=${runId}`,
    "--",
    runnerBin,
    "--run-dir",
    runDir,
    "--pane",
  ];
  if (typeof testHarnessBin === "string" && testHarnessBin) {
    args.push("--test-harness-bin", testHarnessBin);
  }
  return args;
}

/** Builds the exact argv array passed to `hc` for one Large Enhance part pane (zero shell interpolation). */
export function largePaneRunArgs({
  spaceId,
  cwd,
  runId,
  partKey,
  runnerBin,
  partDir,
  testHarnessBin = null,
}) {
  const tabId = editorTabId(spaceId);
  if (!tabId) {
    throw new Error("Invalid space id for Editor tab");
  }
  if (typeof partKey !== "string" || !LARGE_PART_SET.has(partKey)) {
    throw new Error(`Invalid Large part key: ${String(partKey)}`);
  }
  const args = [
    "run",
    "--bg",
    "--json",
    "--no-parent",
    "--no-notify",
    "--cwd",
    cwd,
    "--label",
    `herdr.space=${spaceId}`,
    "--label",
    `herdr.tab=${tabId}`,
    "--label",
    `herdr.tab.name=${EDITOR_TAB_NAME}`,
    "--label",
    "herdr.split=auto",
    "--label",
    `${RUN_LABEL}=${runId}`,
    "--label",
    `${PART_LABEL}=${partKey}`,
    "--",
    runnerBin,
    "--run-dir",
    partDir,
    "--pane",
  ];
  if (typeof testHarnessBin === "string" && testHarnessBin) {
    args.push("--test-harness-bin", testHarnessBin);
  }
  return args;
}

/**
 * Best-effort ticket pre-fetch for explicit numeric ticket references in `snippetText`.
 * Detects `origin` remote via `git`, uses `gh issue view` for GitHub remotes, and degrades
 * gracefully with a concise note when `gh` is missing, logged out, times out, or on other forges.
 */
export async function prefetchTickets({ exec, cwd, snippetText }) {
  if (typeof exec !== "function" || typeof cwd !== "string" || !cwd.startsWith("/")) {
    return { tickets: [], note: null, remoteUrl: "" };
  }

  let remoteUrl = "";
  try {
    const remoteRes = await exec("git", ["-C", cwd, "remote", "get-url", "origin"], {
      timeout: GIT_REMOTE_TIMEOUT_MS,
    });
    if (remoteRes?.code === 0 && typeof remoteRes.stdout === "string") {
      remoteUrl = firstLine(remoteRes.stdout);
    }
  } catch {
    remoteUrl = "";
  }

  const refs = extractTicketRefs(snippetText, remoteUrl);
  if (refs.length === 0) {
    return { tickets: [], note: null, remoteUrl };
  }

  const remote = parseGitRemote(remoteUrl);
  if (!remote) {
    return {
      tickets: [],
      note: "Ticket lookup unavailable (no git origin remote).",
      remoteUrl,
    };
  }
  if (!remote.isGitHub) {
    return {
      tickets: [],
      note: `No forge CLI configured for ${remote.host}; ticket lookup skipped.`,
      remoteUrl,
    };
  }

  const tickets = [];
  let unavailableNote = null;
  let partialFailures = 0;

  for (const num of refs) {
    if (!Number.isSafeInteger(num) || num <= 0) continue;
    let res;
    try {
      res = await exec(
        "gh",
        ["issue", "view", String(num), "--json", "number,title,state,url,body"],
        { cwd, timeout: GH_VIEW_TIMEOUT_MS },
      );
    } catch (error) {
      const msg = String(error?.message ?? error);
      if (/ENOENT|not found|No such file/i.test(msg)) {
        unavailableNote = "Ticket lookup unavailable (gh CLI not installed).";
        break;
      }
      if (/timed? out|ETIMEDOUT/i.test(msg)) {
        partialFailures += 1;
        continue;
      }
      unavailableNote = "Ticket lookup unavailable (could not run gh).";
      break;
    }

    if (res?.code === 0) {
      const parsed = parseJsonSafe(res.stdout);
      if (parsed && Number.isSafeInteger(parsed.number)) {
        tickets.push({
          number: parsed.number,
          title: typeof parsed.title === "string" ? parsed.title : "",
          state: typeof parsed.state === "string" ? parsed.state : "",
          url: typeof parsed.url === "string" ? parsed.url : "",
          body: typeof parsed.body === "string" ? parsed.body : "",
        });
      }
      continue;
    }

    const stderr = firstLine(res?.stderr || res?.stdout || "");
    if (/not logged|gh auth login|authentication|HTTP 401|bad credentials/i.test(stderr)) {
      unavailableNote = "Ticket lookup unavailable (gh is not logged in).";
      break;
    }
    if (/command not found|not found|ENOENT/i.test(stderr)) {
      unavailableNote = "Ticket lookup unavailable (gh CLI not installed).";
      break;
    }
    partialFailures += 1;
  }

  let note = unavailableNote;
  if (!note && partialFailures > 0) {
    note = tickets.length === 0
      ? "Ticket lookup unavailable (could not fetch referenced tickets via gh)."
      : `${partialFailures} referenced ${partialFailures === 1 ? "ticket" : "tickets"} could not be fetched via gh.`;
  }
  return { tickets, note, remoteUrl };
}

/**
 * Creates the Enhance Small, Medium, and Large controller with injectable host dependencies.
 */
export function createEnhanceController({
  exec,
  hc,
  readTextFile,
  writeTextFile,
  store,
  getContext,
  ensureRuntimeDir = null,
  refreshModels = null,
  flushSnippetDrafts = null,
  hasLiveDraft = null,
  readScratchSummary = null,
  getTerminals = () => [],
  getPanes = () => [],
  resolveSpaceId = null,
  runCommand = null,
  runnerPath,
  testHarnessBin = null,
  pollIntervalMs = DEFAULT_ENHANCE_POLL_MS,
  smallTimeoutSec = SMALL_TIMEOUT_SEC,
  mediumTimeoutSec = MEDIUM_TIMEOUT_SEC,
  largeTimeoutSec = LARGE_TIMEOUT_SEC,
  smallExecTimeoutMs = DEFAULT_SMALL_EXEC_TIMEOUT_MS,
  scheduleTimer = defaultScheduleTimer,
  onChange = () => {},
  now = () => Date.now(),
  stateMap = null,
}) {
  const spaces = stateMap instanceof Map ? stateMap : new Map();
  const recoveringRunIds = new Set();
  const globalRecoveries = new Map();
  const resolveStore = () => (typeof store === "function" ? store() : store);

  function runtimeOf(spaceKey) {
    if (!spaces.has(spaceKey)) {
      spaces.set(spaceKey, {
        activeRuns: new Map(),
        tailOpen: new Set(),
        pendingRecoveries: new Set(),
        error: null,
      });
    }
    const rt = spaces.get(spaceKey);
    if (!(rt.activeRuns instanceof Map)) rt.activeRuns = new Map();
    if (!(rt.tailOpen instanceof Set)) rt.tailOpen = new Set();
    if (!(rt.pendingRecoveries instanceof Set)) rt.pendingRecoveries = new Set();
    if (rt.error === undefined) rt.error = null;
    return rt;
  }

  function normalizeDirKey(dir) {
    return typeof dir === "string" && dir ? (dir.replace(/\/+$/, "") || "/") : "";
  }

  function hasPendingRecovery(scratchDir, spaceKey) {
    const rt = spaces.get(spaceKey);
    if (rt?.pendingRecoveries?.size > 0) return true;
    const dirKey = normalizeDirKey(scratchDir);
    if (dirKey && globalRecoveries.get(dirKey)?.size > 0) return true;
    return false;
  }

  async function waitForInitialRecovery(scratchDir, spaceKey) {
    const dirKey = normalizeDirKey(scratchDir);
    while (true) {
      const pending = [];
      const rt = spaces.get(spaceKey);
      if (rt?.pendingRecoveries?.size > 0) {
        for (const p of rt.pendingRecoveries) pending.push(p);
      }
      const gSet = dirKey ? globalRecoveries.get(dirKey) : null;
      if (gSet?.size > 0) {
        for (const p of gSet) pending.push(p);
      }
      if (pending.length === 0) break;
      await Promise.allSettled(pending);
    }
  }

  function spaceIdFor(spaceKey, runSpaceId = null) {
    if (typeof runSpaceId === "string" && runSpaceId) return runSpaceId;
    if (typeof resolveSpaceId === "function") {
      try {
        const resolved = resolveSpaceId(spaceKey);
        if (typeof resolved === "string" && resolved) return resolved;
      } catch { /* ignore */ }
    }
    const ctx = typeof getContext === "function" ? getContext() : null;
    if (ctx && !ctx.isRemote && ctx.spaceKey === spaceKey && typeof ctx.space === "string" && ctx.space) {
      return ctx.space;
    }
    return null;
  }

  function requireActiveLocalSpace(requestedKey) {
    const ctx = typeof getContext === "function" ? getContext() : null;
    if (!ctx || ctx.isRemote || !ctx.spaceKey || !ctx.space) {
      return { ok: false, error: "Available on local spaces only." };
    }
    if (ctx.enabled === false) {
      return { ok: false, error: "The editor is off." };
    }
    if (
      requestedKey !== null
      && requestedKey !== undefined
      && requestedKey !== ""
      && requestedKey !== ctx.spaceKey
    ) {
      return { ok: false, error: "Space changed" };
    }
    return { ok: true, ctx, spaceKey: ctx.spaceKey };
  }

  function stateFor(spaceKey) {
    if (!spaceKey) {
      return { activeCount: 0, runs: {}, error: null };
    }
    const rt = spaces.get(spaceKey) ? runtimeOf(spaceKey) : null;
    const runs = {};
    if (rt) {
      for (const [snippetId, rec] of rt.activeRuns.entries()) {
        runs[snippetId] = {
          runId: rec.runId,
          snippetId,
          level: rec.level,
          role: rec.role,
          phase: rec.phase,
          stageLabel: rec.stageLabel ?? null,
          applying: Boolean(rec.applying),
          stopping: Boolean(rec.stopping),
          stopRequested: Boolean(rec.stopRequested),
          stopFailed: Boolean(rec.stopFailed),
          stopError: rec.stopError ?? null,
          state: rec.state,
          seconds: rec.seconds,
          tokens: rec.tokens,
          tokenCap: rec.tokenCap,
          lastTool: rec.lastTool,
          paneId: rec.paneId ?? null,
          packetPath: rec.packetPath ?? null,
          tailOpen: rt.tailOpen.has(snippetId),
          tail: rec.tail ?? "",
          harness: rec.harness,
          model: rec.model,
          thinking: rec.thinking,
        };
      }
    }
    return {
      activeCount: rt ? rt.activeRuns.size : 0,
      runs,
      error: rt?.error ?? null,
    };
  }

  async function resolveRuntimeDirectory(initialDir) {
    if (typeof ensureRuntimeDir === "function") {
      try {
        const dir = await ensureRuntimeDir();
        if (typeof dir === "string" && dir.startsWith("/")) return dir;
      } catch { /* fall through */ }
    }
    if (typeof initialDir === "string" && initialDir.startsWith("/")) {
      return initialDir;
    }
    return null;
  }

  function terminalMatchesRun(term, { runId, spaceId = null, partKey = null, requireLive = true } = {}) {
    if (!term || typeof term !== "object") return false;
    if (typeof term.address !== "string" || !term.address) return false;
    if (requireLive && term.state !== "live") return false;
    if (typeof runId !== "string" || !runId) return false;
    // Fail closed when spaceId cannot be resolved: never match on tenant.editor.run alone.
    if (typeof spaceId !== "string" || !spaceId) return false;
    const labels = term.labels;
    if (!labels || typeof labels !== "object") return false;
    if (labels[RUN_LABEL] !== runId) return false;
    if (labels[SPACE_LABEL] !== spaceId) return false;
    if (partKey !== null && partKey !== undefined) {
      if (typeof partKey !== "string" || !partKey || labels[PART_LABEL] !== partKey) {
        return false;
      }
    }
    return true;
  }

  function findTerminalByRun({ runId, spaceId = null, partKey = null, paneId = null, requireLive = true } = {}) {
    if (typeof runId !== "string" || !runId || typeof spaceId !== "string" || !spaceId) return null;
    let list;
    try {
      list = typeof getTerminals === "function" ? getTerminals() : [];
    } catch {
      list = [];
    }
    if (!Array.isArray(list)) return null;
    let hintedFallback = null;
    let firstLive = null;
    let fallbackMatch = null;
    for (const term of list) {
      if (!terminalMatchesRun(term, { runId, spaceId, partKey, requireLive })) continue;
      if (typeof paneId === "string" && paneId && term.address === paneId) {
        if (term.state === "live") return term;
        if (!hintedFallback) hintedFallback = term;
      }
      if (term.state === "live" && !firstLive) firstLive = term;
      if (!fallbackMatch) fallbackMatch = term;
    }
    return firstLive || hintedFallback || fallbackMatch;
  }

  async function queryHcTerminalForRun({ runId, spaceId = null, partKey = null, paneId = null, requireLive = true } = {}) {
    if (typeof hc !== "function" || typeof runId !== "string" || !runId || typeof spaceId !== "string" || !spaceId) {
      return null;
    }
    const verifiedChecked = new Set();
    try {
      const lsArgs = ["ls"];
      if (!requireLive) lsArgs.push("--all");
      lsArgs.push("--json", "--label", `${RUN_LABEL}=${runId}`, "--label", `${SPACE_LABEL}=${spaceId}`);
      if (typeof partKey === "string" && partKey) {
        lsArgs.push("--label", `${PART_LABEL}=${partKey}`);
      }
      const res = await hc(lsArgs);
      if (res?.code === 0) {
        const parsed = parseJsonAny(res.stdout);
        const list = Array.isArray(parsed)
          ? parsed
          : (Array.isArray(parsed?.terminals) ? parsed.terminals : []);
        const match = (typeof paneId === "string" && paneId
          ? list.find((t) => t?.address === paneId && terminalMatchesRun(t, { runId, spaceId, partKey, requireLive }))
          : null) || list.find((t) => terminalMatchesRun(t, { runId, spaceId, partKey, requireLive }));
        if (match) return match;
        // Real `hc ls --json` omits `labels` on summary rows; verify each candidate via `hc get <addr> --json`.
        for (const cand of list) {
          const addr = typeof cand?.address === "string" ? cand.address : "";
          if (!addr || verifiedChecked.has(addr)) continue;
          if (cand.labels && typeof cand.labels === "object") continue;
          if (requireLive && cand.state && cand.state !== "live") continue;
          verifiedChecked.add(addr);
          try {
            const getRes = await hc(["get", addr, "--json"]);
            if (getRes?.code === 0) {
              const rec = parseJsonSafe(getRes.stdout);
              if (terminalMatchesRun(rec, { runId, spaceId, partKey, requireLive })) return rec;
            }
          } catch { /* try next candidate */ }
        }
      }
    } catch { /* fallback to hc get */ }
    if (typeof paneId === "string" && paneId && !verifiedChecked.has(paneId)) {
      try {
        const res = await hc(["get", paneId, "--json"]);
        if (res?.code === 0) {
          const rec = parseJsonSafe(res.stdout);
          if (terminalMatchesRun(rec, { runId, spaceId, partKey, requireLive })) return rec;
        }
      } catch { /* not live or not matching */ }
    }
    return null;
  }

  async function verifyTerminalForRun({
    runId,
    spaceId = null,
    partKey = null,
    paneId = null,
    requireLive = true,
    preferCore = false,
  } = {}) {
    if (typeof runId !== "string" || !runId || typeof spaceId !== "string" || !spaceId) return null;
    if (preferCore && typeof hc === "function") {
      return queryHcTerminalForRun({ runId, spaceId, partKey, paneId, requireLive });
    }
    const fromApp = findTerminalByRun({ runId, spaceId, partKey, paneId, requireLive });
    if (fromApp) return fromApp;
    return queryHcTerminalForRun({ runId, spaceId, partKey, paneId, requireLive });
  }

  async function closePartPane({ runId, spaceId = null, partKey = null, paneId = null } = {}) {
    if (typeof runId !== "string" || !runId || typeof spaceId !== "string" || !spaceId) return false;
    // Re-verify terminal labels (run + space + optional part) immediately before closing/killing.
    // Never close, kill, or remove a terminal by saved paneId address alone.
    const verified = await verifyTerminalForRun({
      runId,
      spaceId,
      partKey,
      paneId,
      requireLive: false,
    });
    if (!verified || !verified.address) return false;
    const targetAddress = verified.address;

    let closedViaPane = false;
    if (typeof runCommand === "function") {
      try {
        const paneList = typeof getPanes === "function" ? getPanes() : [];
        const match = Array.isArray(paneList) ? paneList.find((p) => p?.terminal === targetAddress) : null;
        if (match?.pane) {
          const reply = await runCommand("pane.close", { pane: match.pane });
          if (reply && !reply.error) closedViaPane = true;
        }
      } catch { /* fallback below */ }
    }
    if (!closedViaPane && typeof hc === "function") {
      try {
        // Re-verify labels from herdr-core immediately before issuing hc kill/rm.
        const verifiedAgain = await verifyTerminalForRun({
          runId,
          spaceId,
          partKey,
          paneId: targetAddress,
          requireLive: false,
          preferCore: true,
        });
        if (!verifiedAgain || verifiedAgain.address !== targetAddress) return false;
        if (verifiedAgain.state === "live") {
          const killed = await hc(["kill", targetAddress]);
          if (killed?.code !== 0) {
            // Re-verify labels and exact address after an async hc kill failure before calling hc rm.
            const reverified = await verifyTerminalForRun({
              runId,
              spaceId,
              partKey,
              paneId: targetAddress,
              requireLive: false,
              preferCore: true,
            });
            if (!reverified || reverified.address !== targetAddress) return false;
            const removed = await hc(["rm", targetAddress]);
            return removed?.code === 0;
          }
          return true;
        }
        const removed = await hc(["rm", targetAddress]);
        return removed?.code === 0;
      } catch { /* already gone */ }
    }
    return closedViaPane;
  }

  async function closeMediumPane({ runId, spaceId = null, paneId = null } = {}) {
    return closePartPane({ runId, spaceId, partKey: null, paneId });
  }

  async function persistStatus(origin, snippetId, runId, patch) {
    const activeStore = resolveStore();
    if (!activeStore || typeof activeStore.mutate !== "function") return { ok: true };
    return activeStore.mutate({
      dir: origin.scratchDir,
      spaceKey: origin.spaceKey,
      spaceName: origin.spaceName,
      op: {
        type: "enhance-status",
        id: snippetId,
        runId,
        ...patch,
      },
    });
  }

  async function applyStopPersistenceAndMarker({ origin, snippetId, runRec }) {
    const rt = runtimeOf(origin.spaceKey);
    const targetRunId = runRec.runId;
    let persistErr = null;
    const alreadyPersisted = runRec.localStopRequested ? runRec.localStopPersisted : runRec.stopPersisted;
    if (runRec.persistedStart && !alreadyPersisted) {
      const pRes = await persistStatus(origin, snippetId, targetRunId, {
        level: runRec.level,
        spaceId: origin.spaceId ?? null,
        status: "running",
        stopRequested: true,
      });
      if (pRes && pRes.ok === false) {
        persistErr = pRes.error || "Could not persist stop request";
      } else {
        runRec.stopPersisted = true;
        if (runRec.localStopRequested) runRec.localStopPersisted = true;
      }
    }

    let discoveryErr = null;
    if (runRec.level === "large") {
      if (!runRec.runDir) {
        if (runRec.recovering || runRec.phase === "recovering" || runRec.persistedStart) {
          discoveryErr = "Large run directory is unavailable for Stop.";
        }
      } else {
        const disc = await discoverPrivateRunParts({
          exec,
          runDir: runRec.runDir,
          runDev: runRec.runDev,
          runIno: runRec.runIno,
        });
        if (!disc.ok) {
          discoveryErr = disc.error || "Could not discover Large part directories";
        } else {
          if (!runRec.parts || typeof runRec.parts !== "object") {
            runRec.parts = {};
          }
          for (const [partKey, pInfo] of Object.entries(disc.parts)) {
            if (!LARGE_PART_SET.has(partKey)) continue;
            const existing = runRec.parts[partKey];
            if (!existing || typeof existing !== "object") {
              runRec.parts[partKey] = {
                dir: pInfo.dir,
                dev: pInfo.dev,
                ino: pInfo.ino,
                stopFileWritten: false,
              };
            } else {
              if (!existing.dir) existing.dir = pInfo.dir;
              if (!Number.isSafeInteger(existing.dev)) existing.dev = pInfo.dev;
              if (!Number.isSafeInteger(existing.ino)) existing.ino = pInfo.ino;
            }
          }
        }
      }
    }

    let markerErr = null;
    if (runRec.runDir && !runRec.stopFileWritten) {
      const wRes = await writePrivateStopFile({
        exec,
        runDir: runRec.runDir,
        runDev: runRec.runDev,
        runIno: runRec.runIno,
      });
      if (!wRes.ok) {
        markerErr = wRes.error || "Could not write stop marker";
      } else {
        runRec.stopFileWritten = true;
      }
    }
    if (runRec.level === "large" && runRec.parts && typeof runRec.parts === "object") {
      for (const part of Object.values(runRec.parts)) {
        if (!part || typeof part.dir !== "string" || !part.dir || part.stopFileWritten) continue;
        const pRes = await writePrivateStopFile({
          exec,
          runDir: part.dir,
          runDev: part.dev ?? null,
          runIno: part.ino ?? null,
        });
        if (!pRes.ok) {
          part.stopWriteFailed = true;
          part.stopWriteError = pRes.error || "Could not write part stop marker";
          if (typeof part.abortRequestedAt !== "number") {
            part.abortRequestedAt = now();
          }
          if (!markerErr) markerErr = part.stopWriteError;
        } else {
          part.stopFileWritten = true;
          part.stopWriteFailed = false;
          part.stopWriteError = null;
          part.abortRequestedAt = now();
        }
      }
    }

    const err = discoveryErr || markerErr || persistErr;
    if (err) {
      if (rt.activeRuns.get(snippetId)?.runId === targetRunId) {
        runRec.stopping = false;
        runRec.stopFailed = true;
        runRec.stopError = err;
      }
      rt.error = err;
      onChange();
      return { ok: false, error: err };
    }
    if (rt.activeRuns.get(snippetId)?.runId === targetRunId) {
      runRec.stopFailed = false;
      runRec.stopError = null;
    }
    onChange();
    return { ok: true, stopping: true };
  }

  function safeRunSuffix(runId) {
    const cleaned = String(runId || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!cleaned) return "run";
    return cleaned.slice(-8);
  }

  async function writePacketWithRetry({
    scratchDir,
    runtimeDir,
    preferredFileName,
    runId,
    content,
    allowExisting = false,
  }) {
    return writePrivatePacketFile({
      exec,
      writeTextFile,
      scratchDir,
      runtimeDir,
      fileName: preferredFileName,
      content,
      allowExisting,
      runSuffix: safeRunSuffix(runId),
      now,
    });
  }

  async function loadFreshStore(activeStore, dir, { maxAttempts = 4 } = {}) {
    const attempts = Math.max(1, Number.isInteger(maxAttempts) ? maxAttempts : 4);
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (typeof activeStore.drain === "function") {
        await activeStore.drain();
      }
      const res = await activeStore.load(dir);
      if (res?.ok && res.stale !== true) {
        return { ok: true, stale: false, res };
      }
      if (!res || !res.ok) {
        if (res?.stale === true && attempt + 1 < attempts) {
          continue;
        }
        return {
          ok: false,
          stale: Boolean(res?.stale),
          error: res?.error || "Could not load snippets.json.",
        };
      }
      if (res.stale === true) {
        if (attempt + 1 < attempts) {
          continue;
        }
        return {
          ok: false,
          stale: true,
          error: "Could not confirm fresh snippets.json state after concurrent reloads.",
        };
      }
    }
    return {
      ok: false,
      stale: true,
      error: "Could not confirm fresh snippets.json state after concurrent reloads.",
    };
  }

  async function inspectFreshRunState(origin, snippetId, runId, { persistedStart = false } = {}) {
    const activeStore = resolveStore();
    if (!activeStore || typeof activeStore.load !== "function" || typeof activeStore.stateFor !== "function") {
      return { ok: true, action: "apply" };
    }
    const loaded = await loadFreshStore(activeStore, origin.scratchDir);
    if (!loaded.ok) {
      return { ok: false, action: "error", stale: loaded.stale, error: loaded.error };
    }
    const st = activeStore.stateFor(origin.spaceKey, origin.scratchDir);
    if (!st || !st.loaded || st.error) {
      return { ok: false, action: "error", stale: false, error: st?.error || "Could not load snippets.json." };
    }
    // Preserve idempotent already-delivered check across all snippets (in-place or inserted-below).
    const deliveredSnippet = st.items.find((s) => s.run?.id === runId && s.run?.delivered === true) ?? null;
    if (deliveredSnippet) {
      return {
        ok: true,
        action: "already-delivered",
        packetPath: deliveredSnippet.run?.packetPath ?? null,
      };
    }
    const target = st.items.find((s) => s.id === snippetId) ?? null;
    if (!target) {
      // Preserve deleted-snippet insert-at-top when deleted while running without being stopped.
      return { ok: true, action: "apply" };
    }
    const diskRun = target.run && typeof target.run === "object" ? target.run : null;
    if (!diskRun) {
      if (persistedStart) {
        return {
          ok: true,
          action: "not-running",
          status: "stopped",
          reason: "Enhance run is no longer active",
        };
      }
      return { ok: true, action: "apply" };
    }
    if (diskRun.id && diskRun.id !== runId) {
      return {
        ok: true,
        action: "superseded",
        error: "Enhance run was superseded by another run",
      };
    }
    if (diskRun.id === runId) {
      if (diskRun.stopRequested === true || diskRun.status === "stopped") {
        return {
          ok: true,
          action: "stopped",
          alreadyTerminal: diskRun.status === "stopped",
          reason: diskRun.reason || "Stopped by user",
        };
      }
      if (diskRun.status !== "running") {
        return {
          ok: true,
          action: "not-running",
          status: diskRun.status,
          reason: diskRun.reason || "Enhance run is no longer running",
        };
      }
    }
    return { ok: true, action: "apply" };
  }

  async function finalizeMediumRun({
    origin,
    snippetId,
    runRec,
    allowExistingPacket = false,
    forcedState = null,
    forcedError = null,
  }) {
    if (runRec.finalizing) return runRec.finalPromise;
    runRec.finalizing = true;

    const doFinalize = async () => {
      try {
        const finalStateRaw = runRec.runDir
          ? await readTextFile(`${runRec.runDir}/state.json`).catch(() => null)
          : null;
        const finalState = parseJsonSafe(finalStateRaw);
        const finalTokens = typeof finalState?.tokens === "number" && Number.isFinite(finalState.tokens)
          ? finalState.tokens
          : (runRec.tokens ?? 0);
        const finalSeconds = typeof finalState?.seconds === "number" && Number.isFinite(finalState.seconds)
          ? finalState.seconds
          : Math.round(((now() - runRec.startedAt) / 1000) * 100) / 100;
        const resultPath = typeof finalState?.result_path === "string" && finalState.result_path
          ? finalState.result_path
          : (runRec.runDir ? `${runRec.runDir}/result.txt` : "");
        const rawResult = resultPath
          ? await readResultText({ readTextFile, exec, resultPath })
          : "";

        const liveRole = detectEnhanceRole(rawResult) || runRec.role;
        if (liveRole) runRec.role = liveRole;

        const stopCheck = runRec.runDir
          ? await hasPrivateStopFile({
              exec,
              runDir: runRec.runDir,
              runDev: runRec.runDev,
              runIno: runRec.runIno,
            })
          : { ok: true, present: false };
        if (stopCheck.present) {
          runRec.stopRequested = true;
          runRec.stopFileWritten = true;
        }
        const stopCheckError = stopCheck.ok === false
          ? (stopCheck.error || "Could not verify run stop marker.")
          : null;

        const stopAfterReads = Boolean(runRec.stopRequested);
        const rawStateName = stopCheckError
          ? "failed"
          : (forcedState
            || (typeof finalState?.state === "string" ? finalState.state : (stopAfterReads ? "stopped" : "failed")));
        const stateName = stopAfterReads && rawStateName === "done" ? "stopped" : rawStateName;
        const stateError = stopCheckError
          || forcedError
          || (stopAfterReads && rawStateName === "done"
            ? "Stopped by user"
            : (typeof finalState?.error === "string" && finalState.error.trim() ? finalState.error.trim() : null));

        const parsed = parseMediumAnswer(rawResult, {
          runState: stateName,
          snippetBeginTag: runRec.snippetBeginTag,
          snippetEndTag: runRec.snippetEndTag,
          packetBeginTag: runRec.packetBeginTag,
          packetEndTag: runRec.packetEndTag,
          packetPath: runRec.packetPath,
          fallbackRole: runRec.role,
        });

        if (!runRec.stopRequested && !stopCheckError && stateName === "done" && parsed.ok) {
          // Verify fresh on-disk state right BEFORE publishing the packet file or applying enhance-finish.
          const fresh = await inspectFreshRunState(origin, snippetId, runRec.runId, {
            persistedStart: runRec.persistedStart,
          });
          if (fresh.action === "already-delivered") {
            await closeMediumPane({
              runId: runRec.runId,
              spaceId: origin.spaceId ?? null,
              paneId: runRec.paneId,
            });
            return {
              ok: true,
              state: "done",
              runId: runRec.runId,
              level: "medium",
              role: parsed.role || runRec.role,
              packetPath: fresh.packetPath || runRec.packetPath,
              paneId: runRec.paneId,
              mode: null,
              createdId: null,
              alreadyDelivered: true,
            };
          }
          if (fresh.action === "stopped" || runRec.stopRequested) {
            runRec.stopRequested = true;
            if (!fresh.alreadyTerminal) {
              await persistStatus(origin, snippetId, runRec.runId, {
                level: "medium",
                role: parsed.role || runRec.role,
                spaceId: origin.spaceId ?? null,
                status: "stopped",
                reason: "Stopped by user",
                tokens: finalTokens,
                seconds: finalSeconds,
                cap: runRec.tokenCap,
                paneId: runRec.paneId,
                finishedAt: now(),
                requireRunningMatch: true,
              });
            }
            return {
              ok: true,
              state: "stopped",
              runId: runRec.runId,
              level: "medium",
              role: parsed.role || runRec.role,
              paneId: runRec.paneId,
              error: fresh.reason || "Stopped by user",
            };
          }
          if (fresh.action === "superseded") {
            return {
              ok: false,
              state: "superseded",
              runId: runRec.runId,
              level: "medium",
              role: parsed.role || runRec.role,
              paneId: runRec.paneId,
              error: fresh.error,
            };
          }
          if (fresh.action === "not-running") {
            return {
              ok: fresh.status === "capped",
              state: fresh.status || "failed",
              runId: runRec.runId,
              level: "medium",
              role: parsed.role || runRec.role,
              paneId: runRec.paneId,
              error: fresh.reason,
            };
          }
          if (fresh.action === "error") {
            return {
              ok: false,
              state: "failed",
              stale: Boolean(fresh.stale),
              runId: runRec.runId,
              level: "medium",
              role: parsed.role || runRec.role,
              paneId: runRec.paneId,
              error: fresh.error,
            };
          }

          runRec.applying = true;
          runRec.phase = "applying";
          onChange();

          const rDir = await resolveRuntimeDirectory(runRec.runtimeDir || origin.runtimeDir);
          if (!rDir) {
            const err = "Private runtime folder is unavailable for writing packet.";
            await persistStatus(origin, snippetId, runRec.runId, {
              level: "medium",
              role: parsed.role,
              spaceId: origin.spaceId ?? null,
              status: "failed",
              reason: err,
              tokens: finalTokens,
              seconds: finalSeconds,
              cap: runRec.tokenCap,
              paneId: runRec.paneId,
              finishedAt: now(),
              requireRunningMatch: true,
            });
            return { ok: false, state: "failed", error: err };
          }

          const preferredFileName = runRec.packetFileName
            || buildPacketFileName(runRec.baseText || snippetId, runRec.startedAt);
          const packetRes = await writePacketWithRetry({
            scratchDir: origin.scratchDir,
            runtimeDir: rDir,
            preferredFileName,
            runId: runRec.runId,
            content: parsed.packetMarkdown,
            allowExisting: allowExistingPacket,
          });
          if (!packetRes.ok) {
            const err = packetRes.error || "Could not write Medium packet file.";
            await persistStatus(origin, snippetId, runRec.runId, {
              level: "medium",
              role: parsed.role,
              spaceId: origin.spaceId ?? null,
              status: "failed",
              reason: err,
              tokens: finalTokens,
              seconds: finalSeconds,
              cap: runRec.tokenCap,
              paneId: runRec.paneId,
              finishedAt: now(),
              requireRunningMatch: true,
            });
            return { ok: false, state: "failed", error: err };
          }

          const finalPacketPath = packetRes.packetPath;
          const finalSnippetText = ensureFinalPacketLine(parsed.snippetText, finalPacketPath, {
            plannedPacketPath: runRec.packetPath || "",
            maxSnippetChars: MAX_SNIPPET_CHARS,
          });

          const checkLiveDraft = () => (typeof hasLiveDraft === "function"
            ? Boolean(hasLiveDraft({ dir: origin.scratchDir, spaceKey: origin.spaceKey, snippetId }))
            : false);

          const activeStore = resolveStore();
          const finishRes = activeStore && typeof activeStore.mutate === "function"
            ? await activeStore.mutate({
                dir: origin.scratchDir,
                spaceKey: origin.spaceKey,
                spaceName: origin.spaceName,
                op: {
                  type: "enhance-finish",
                  id: snippetId,
                  runId: runRec.runId,
                  level: "medium",
                  role: parsed.role,
                  enhancedText: finalSnippetText,
                  ...(typeof runRec.baseText === "string" ? { baseText: runRec.baseText } : {}),
                  ...(runRec.baseHash ? { baseHash: runRec.baseHash, baseLen: runRec.baseLen } : {}),
                  editedLocally: checkLiveDraft(),
                  tokens: finalTokens,
                  seconds: finalSeconds,
                  cap: runRec.tokenCap,
                  packetPath: finalPacketPath,
                  finishedAt: now(),
                },
                prepareOp: (baseOp) => ({
                  ...baseOp,
                  editedLocally: baseOp.editedLocally === true || checkLiveDraft(),
                }),
              })
            : { ok: true, mode: "replaced" };

          if (!finishRes.ok) {
            if (finishRes.code === "stopped") {
              await persistStatus(origin, snippetId, runRec.runId, {
                level: "medium",
                role: parsed.role || runRec.role,
                spaceId: origin.spaceId ?? null,
                status: "stopped",
                reason: "Stopped by user",
                tokens: finalTokens,
                seconds: finalSeconds,
                cap: runRec.tokenCap,
                paneId: runRec.paneId,
                finishedAt: now(),
                requireRunningMatch: true,
              });
              return {
                ok: true,
                state: "stopped",
                runId: runRec.runId,
                level: "medium",
                role: parsed.role || runRec.role,
                paneId: runRec.paneId,
                error: "Stopped by user",
              };
            }
            if (finishRes.code === "superseded" || finishRes.code === "not-running") {
              return {
                ok: false,
                state: finishRes.code === "superseded" ? "superseded" : "failed",
                runId: runRec.runId,
                level: "medium",
                role: parsed.role || runRec.role,
                paneId: runRec.paneId,
                error: finishRes.error,
              };
            }
            const err = finishRes.error || "Could not save Enhance Medium result.";
            await persistStatus(origin, snippetId, runRec.runId, {
              level: "medium",
              role: parsed.role,
              spaceId: origin.spaceId ?? null,
              status: "failed",
              reason: err,
              tokens: finalTokens,
              seconds: finalSeconds,
              cap: runRec.tokenCap,
              paneId: runRec.paneId,
              finishedAt: now(),
              requireRunningMatch: true,
            });
            return { ok: false, state: "failed", error: err };
          }

          // Close the finished pane on `done` only after re-verifying run + space labels!
          await closeMediumPane({
            runId: runRec.runId,
            spaceId: origin.spaceId ?? null,
            paneId: runRec.paneId,
          });

          return {
            ok: true,
            state: "done",
            runId: runRec.runId,
            level: "medium",
            role: parsed.role,
            packetPath: finalPacketPath,
            paneId: runRec.paneId,
            mode: finishRes.mode ?? null,
            createdId: finishRes.createdId ?? null,
            alreadyDelivered: finishRes.alreadyDelivered === true,
          };
        }

        const terminalStatus = stateName === "capped" || stateName === "stopped" ? stateName : "failed";
        const reason = stateName === "done"
          ? (parsed.refusalReason || "Medium response was invalid; snippet was not changed.")
          : (stateError || parsed.refusalReason || `Enhance Medium ended with ${terminalStatus}.`);

        // Keep the pane open on capped/stopped/failed so the user can inspect it!
        await persistStatus(origin, snippetId, runRec.runId, {
          level: "medium",
          role: parsed.role || runRec.role,
          spaceId: origin.spaceId ?? null,
          status: terminalStatus,
          reason,
          tokens: finalTokens,
          seconds: finalSeconds,
          cap: runRec.tokenCap,
          paneId: runRec.paneId,
          finishedAt: now(),
          requireRunningMatch: true,
        });

        return {
          ok: terminalStatus === "stopped" || terminalStatus === "capped",
          state: terminalStatus,
          runId: runRec.runId,
          level: "medium",
          role: parsed.role || runRec.role,
          paneId: runRec.paneId,
          error: reason,
        };
      } finally {
        const rt = runtimeOf(origin.spaceKey);
        if (rt.activeRuns.get(snippetId) === runRec) {
          rt.activeRuns.delete(snippetId);
        }
        recoveringRunIds.delete(runRec.runId);
        onChange({ reloadDir: origin.scratchDir });
      }
    };

    runRec.finalPromise = doFinalize();
    return runRec.finalPromise;
  }

  function monitorMediumRun({ origin, snippetId, runRec }) {
    return new Promise((resolve) => {
      let pollHandle = null;
      let done = false;
      let seenLive = false;

      const finish = (promise) => {
        if (done) return;
        done = true;
        try { pollHandle?.cancel?.(); } catch { /* ignore */ }
        pollHandle = null;
        Promise.resolve(promise).then(resolve, (err) => {
          resolve({ ok: false, state: "failed", error: firstLine(err?.message ?? err) || "Enhance Medium failed" });
        });
      };

      const pollOnce = async () => {
        if (done) return;
        const elapsed = Math.round(((now() - runRec.startedAt) / 1000) * 10) / 10;
        let dirty = elapsed !== runRec.seconds;
        if (dirty) runRec.seconds = elapsed;

        const rawState = runRec.runDir
          ? await readTextFile(`${runRec.runDir}/state.json`).catch(() => null)
          : null;
        const st = parseJsonSafe(rawState);
        if (st) {
          if (typeof st.seconds === "number" && Number.isFinite(st.seconds) && st.seconds !== runRec.seconds) {
            runRec.seconds = st.seconds;
            dirty = true;
          }
          if (typeof st.tokens === "number" && Number.isFinite(st.tokens) && st.tokens !== runRec.tokens) {
            runRec.tokens = st.tokens;
            dirty = true;
          }
          const nextTool = typeof st.last_tool === "string" && st.last_tool ? st.last_tool : null;
          if (nextTool !== runRec.lastTool) {
            runRec.lastTool = nextTool;
            dirty = true;
          }
        }

        // Poll partial result.txt for live ROLE: scout / ROLE: researcher detection.
        if (runRec.runDir && !runRec.role) {
          const resultPath = typeof st?.result_path === "string" && st.result_path
            ? st.result_path
            : `${runRec.runDir}/result.txt`;
          const partial = await readTextFile(resultPath).catch(() => null);
          const detected = detectEnhanceRole(partial);
          if (detected && detected !== runRec.role) {
            runRec.role = detected;
            dirty = true;
          }
        }

        const stName = typeof st?.state === "string" ? st.state : null;
        if (stName === "done" || stName === "capped" || stName === "stopped" || stName === "failed") {
          finish(finalizeMediumRun({ origin, snippetId, runRec }));
          return;
        }

        // Check whether the pane terminal is still alive (strictly matching run + space labels).
        const liveInApp = findTerminalByRun({
          runId: runRec.runId,
          spaceId: origin.spaceId ?? null,
          requireLive: true,
        });
        if (liveInApp) {
          seenLive = true;
          if (liveInApp.address && liveInApp.address !== runRec.paneId) {
            runRec.paneId = liveInApp.address;
          }
        } else if (seenLive || (now() - runRec.startedAt) >= PANE_GRACE_MS) {
          const liveInCore = await queryHcTerminalForRun({
            runId: runRec.runId,
            spaceId: origin.spaceId ?? null,
            paneId: runRec.paneId,
            requireLive: true,
          });
          if (liveInCore) {
            seenLive = true;
            if (liveInCore.address && liveInCore.address !== runRec.paneId) {
              runRec.paneId = liveInCore.address;
            }
          } else {
            // Re-read state.json once more in case editor-run finished right as the terminal exited.
            const recheckRaw = runRec.runDir
              ? await readTextFile(`${runRec.runDir}/state.json`).catch(() => null)
              : null;
            const recheck = parseJsonSafe(recheckRaw);
            const rName = typeof recheck?.state === "string" ? recheck.state : null;
            if (rName === "done" || rName === "capped" || rName === "stopped" || rName === "failed") {
              finish(finalizeMediumRun({ origin, snippetId, runRec }));
              return;
            }
            const missingState = runRec.stopRequested ? "stopped" : "failed";
            const missingErr = runRec.stopRequested ? "Stopped by user" : "Run ended before completion";
            finish(finalizeMediumRun({
              origin,
              snippetId,
              runRec,
              forcedState: missingState,
              forcedError: missingErr,
            }));
            return;
          }
        }

        if (dirty) onChange();
        if (!done) {
          pollHandle = scheduleTimer(pollIntervalMs, () => { pollOnce(); });
        }
      };

      pollHandle = scheduleTimer(pollIntervalMs, () => { pollOnce(); });
    });
  }

  function hasUnstoppedPartDir(runRec) {
    if (!runRec || runRec.level !== "large" || !runRec.parts) return false;
    for (const part of Object.values(runRec.parts)) {
      if (part && typeof part.dir === "string" && part.dir && !part.stopFileWritten) return true;
    }
    return false;
  }

  function openPartPanesMap(runRec) {
    const out = {};
    if (!runRec?.parts || typeof runRec.parts !== "object") return out;
    for (const key of LARGE_PART_KEYS) {
      const paneId = runRec.parts[key]?.paneId;
      if (typeof paneId === "string" && paneId) out[key] = paneId;
    }
    return out;
  }

  function firstOpenPaneId(runRec) {
    if (!runRec?.parts || typeof runRec.parts !== "object") return runRec?.paneId ?? null;
    for (const key of ["lead-join", "gatherer-1", "gatherer-2", "gatherer-3", "lead-plan"]) {
      const paneId = runRec.parts[key]?.paneId;
      if (typeof paneId === "string" && paneId) return paneId;
    }
    return null;
  }

  function syncLargeProgress(runRec) {
    if (!runRec || runRec.level !== "large") return;
    let totalTokens = 0;
    let gatherersDone = 0;
    const parts = runRec.parts || {};
    for (const key of LARGE_PART_KEYS) {
      const p = parts[key];
      if (!p) continue;
      if (typeof p.tokens === "number" && Number.isFinite(p.tokens) && p.tokens > 0) {
        totalTokens += Math.floor(p.tokens);
      }
      if (key !== "lead-plan" && key !== "lead-join") {
        if (p.status === "done" || p.status === "capped" || p.status === "stopped" || p.status === "failed") {
          gatherersDone += 1;
        }
      }
    }
    runRec.tokens = totalTokens;
    runRec.seconds = Math.round(((now() - runRec.startedAt) / 1000) * 10) / 10;
    runRec.stageLabel = formatLargeStageLabel({
      phase: runRec.phase,
      gatherersDone,
      gatherersTotal: LARGE_GATHERER_IDS.length,
    });
    runRec.paneId = firstOpenPaneId(runRec);
  }

  async function checkLargeStopFiles(runRec, partKeys = []) {
    if (runRec.runDir) {
      const parentCheck = await hasPrivateStopFile({
        exec,
        runDir: runRec.runDir,
        runDev: runRec.runDev,
        runIno: runRec.runIno,
      });
      if (parentCheck.ok === false) {
        return { ok: false, present: false, error: parentCheck.error || "Could not verify run stop marker." };
      }
      if (parentCheck.present) {
        runRec.stopRequested = true;
        runRec.stopFileWritten = true;
      }
    }
    // Inspect per-part stop markers for tamper verification only; never promote a sibling
    // `<partDir>/stop` written by internal early-abort into a user-level `runRec.stopRequested`.
    for (const key of partKeys) {
      const part = runRec.parts?.[key];
      if (!part?.dir) continue;
      const pCheck = await hasPrivateStopFile({
        exec,
        runDir: part.dir,
        runDev: part.dev ?? null,
        runIno: part.ino ?? null,
      });
      if (pCheck.ok === false) {
        return { ok: false, present: false, error: pCheck.error || `Could not verify stop marker for ${key}.` };
      }
      if (pCheck.present) {
        part.stopFileWritten = true;
      }
    }
    return { ok: true, present: Boolean(runRec.stopRequested) };
  }

  async function readPartStateFile(partDir) {
    if (!partDir) return null;
    const raw = await readTextFile(`${partDir}/state.json`).catch(() => null);
    return parseJsonSafe(raw);
  }

  function monitorLargePart({ origin, runRec, partKey, seenLiveInitially = false, seenRunningInitially = false }) {
    const part = runRec.parts[partKey];
    const partStartedAt = now();
    return new Promise((resolve) => {
      let pollHandle = null;
      let done = false;
      let seenLive = Boolean(seenLiveInitially);
      let everObservedRunning = Boolean(seenLiveInitially || seenRunningInitially);
      let lastStateSignature = null;
      let lastStateHeartbeatAt = partStartedAt;
      let lastCoreLookupAt = 0;
      let defensiveStopRequestedAt = null;
      let initiatedDefensiveStop = false;

      const isTerminalState = (stName) =>
        stName === "done" || stName === "capped" || stName === "stopped" || stName === "failed";

      const noteRunningHeartbeat = (stObj) => {
        if (!stObj || stObj.state !== "running") return;
        everObservedRunning = true;
        const sig = `${stObj.seconds ?? ""}|${stObj.tokens ?? ""}|${stObj.last_tool ?? ""}|${stObj.pid ?? ""}`;
        if (sig !== lastStateSignature) {
          lastStateSignature = sig;
          lastStateHeartbeatAt = now();
        }
      };

      const finish = (outcome) => {
        if (done) return;
        done = true;
        try { pollHandle?.cancel?.(); } catch { /* ignore */ }
        pollHandle = null;
        resolve(outcome);
      };

      const terminalOutcomeFromState = (stObj, stName) => {
        const mappedDefensiveStop = initiatedDefensiveStop && stName === "stopped" && !runRec.stopRequested && !part.internalAbort;
        return {
          state: mappedDefensiveStop ? "failed" : stName,
          tokens: typeof stObj.tokens === "number" && Number.isFinite(stObj.tokens) ? Math.floor(stObj.tokens) : (part.tokens ?? 0),
          seconds: typeof stObj.seconds === "number" && Number.isFinite(stObj.seconds) ? stObj.seconds : (part.seconds ?? 0),
          error: mappedDefensiveStop
            ? `${partKey} lost pane/state visibility and was stopped defensively`
            : (typeof stObj.error === "string" && stObj.error.trim() ? stObj.error.trim() : null),
          resultPath: typeof stObj.result_path === "string" && stObj.result_path ? stObj.result_path : (part.dir ? `${part.dir}/result.txt` : ""),
          ...(initiatedDefensiveStop ? { defensiveStopped: true } : {}),
        };
      };

      const syncStopDeadline = () => {
        if (typeof part.abortRequestedAt === "number" && Number.isFinite(part.abortRequestedAt)) {
          if (defensiveStopRequestedAt === null || part.abortRequestedAt > defensiveStopRequestedAt) {
            defensiveStopRequestedAt = part.abortRequestedAt;
          }
        } else if (defensiveStopRequestedAt === null && (part.internalAbort || part.stopWriteFailed || runRec.stopRequested)) {
          defensiveStopRequestedAt = now();
        }
        return defensiveStopRequestedAt;
      };

      const isStopDeadlineExpired = () => {
        const startedAt = syncStopDeadline();
        return startedAt !== null && (now() - startedAt) >= DEFENSIVE_STOP_WAIT_MS;
      };

      const handleStopDeadlineExpired = async () => {
        if (!isStopDeadlineExpired()) return false;
        if (part.dir && !part.stopFileWritten && !part.stopWriteFailed) {
          const retryStop = await writePrivateStopFile({
            exec,
            runDir: part.dir,
            runDev: part.dev ?? null,
            runIno: part.ino ?? null,
          }).catch((err) => ({
            ok: false,
            error: firstLine(err?.message ?? err) || `Could not write stop marker for ${partKey}.`,
          }));
          if (retryStop?.ok) {
            part.stopFileWritten = true;
            part.stopWriteFailed = false;
            part.stopWriteError = null;
          } else if (!part.stopFileWritten) {
            part.stopWriteFailed = true;
            part.stopWriteError = retryStop?.error || `Could not write stop marker for ${partKey}.`;
          }
        }
        if (!isStopDeadlineExpired()) return false;
        await closePartPane({
          runId: runRec.runId,
          spaceId: origin.spaceId ?? null,
          partKey,
          paneId: part.paneId,
        }).catch(() => false);
        const afterClose = await readPartStateFile(part.dir);
        const aName = typeof afterClose?.state === "string" ? afterClose.state : null;
        if (isTerminalState(aName)) {
          if (typeof afterClose.tokens === "number" && Number.isFinite(afterClose.tokens)) {
            part.tokens = Math.floor(afterClose.tokens);
          }
          syncLargeProgress(runRec);
          onChange();
          finish(terminalOutcomeFromState(afterClose, aName));
          return true;
        }
        if (!isStopDeadlineExpired()) return false;
        const err = (part.stopWriteFailed && part.stopWriteError)
          ? part.stopWriteError
          : (initiatedDefensiveStop
            ? `Could not confirm ${partKey} stopped after defensive stop.`
            : `Could not confirm ${partKey} stopped.`);
        finish({
          state: "failed",
          tokens: part.tokens ?? 0,
          seconds: part.seconds ?? 0,
          error: err,
          resultPath: part.dir ? `${part.dir}/result.txt` : "",
          stopWriteFailed: Boolean(part.stopWriteFailed || !part.dir),
          unconfirmedStop: true,
        });
        return true;
      };

      const pollOnce = async () => {
        if (done) return;
        const prevTokens = runRec.tokens;
        const prevSec = runRec.seconds;
        const prevTool = runRec.lastTool;
        const st = await readPartStateFile(part.dir);
        if (st) {
          if (typeof st.tokens === "number" && Number.isFinite(st.tokens) && st.tokens >= 0) {
            part.tokens = Math.floor(st.tokens);
          }
          if (typeof st.seconds === "number" && Number.isFinite(st.seconds) && st.seconds >= 0) {
            part.seconds = st.seconds;
          }
          if (typeof st.last_tool === "string" && st.last_tool) {
            runRec.lastTool = st.last_tool;
          }
        }
        syncLargeProgress(runRec);
        const dirty = runRec.tokens !== prevTokens || runRec.seconds !== prevSec || runRec.lastTool !== prevTool;

        const stName = typeof st?.state === "string" ? st.state : null;
        if (isTerminalState(stName)) {
          if (dirty) onChange();
          finish(terminalOutcomeFromState(st, stName));
          return;
        }
        noteRunningHeartbeat(st);

        syncStopDeadline();

        const liveInApp = findTerminalByRun({
          runId: runRec.runId,
          spaceId: origin.spaceId ?? null,
          partKey,
          requireLive: true,
        });
        if (liveInApp) {
          seenLive = true;
          everObservedRunning = true;
          if (liveInApp.address && liveInApp.address !== part.paneId) {
            part.paneId = liveInApp.address;
            if (runRec.planState?.parts?.[partKey]) {
              runRec.planState.parts[partKey].paneId = liveInApp.address;
            }
            syncLargeProgress(runRec);
          }
          if (isStopDeadlineExpired()) {
            if (await handleStopDeadlineExpired()) return;
          }
        } else {
          const pastGrace = (now() - partStartedAt) >= PANE_GRACE_MS;
          const shouldDiscoverPane = !part.paneId && (stName === "running" || everObservedRunning) && (now() - lastCoreLookupAt) >= 500;
          if (seenLive || pastGrace || shouldDiscoverPane || part.stopWriteFailed || syncStopDeadline() !== null) {
            lastCoreLookupAt = now();
            const liveInCore = await queryHcTerminalForRun({
              runId: runRec.runId,
              spaceId: origin.spaceId ?? null,
              partKey,
              paneId: part.paneId,
              requireLive: true,
            });
            if (liveInCore) {
              seenLive = true;
              everObservedRunning = true;
              if (liveInCore.address && liveInCore.address !== part.paneId) {
                part.paneId = liveInCore.address;
                if (runRec.planState?.parts?.[partKey]) {
                  runRec.planState.parts[partKey].paneId = liveInCore.address;
                }
                syncLargeProgress(runRec);
              }
              if (isStopDeadlineExpired()) {
                if (await handleStopDeadlineExpired()) return;
              }
            } else if (seenLive || pastGrace || part.stopWriteFailed || syncStopDeadline() !== null) {
              const recheck = await readPartStateFile(part.dir);
              const rName = typeof recheck?.state === "string" ? recheck.state : null;
              if (isTerminalState(rName)) {
                if (typeof recheck.tokens === "number" && Number.isFinite(recheck.tokens)) {
                  part.tokens = Math.floor(recheck.tokens);
                }
                syncLargeProgress(runRec);
                onChange();
                finish(terminalOutcomeFromState(recheck, rName));
                return;
              }
              noteRunningHeartbeat(recheck);
              const stopDeadlineAt = syncStopDeadline();
              const runningHeartbeatFresh = rName === "running"
                && !part.stopWriteFailed
                && stopDeadlineAt === null
                && (now() - lastStateHeartbeatAt) < PANE_GRACE_MS;
              if (!runningHeartbeatFresh) {
                if (rName === "running" || everObservedRunning || part.stopWriteFailed) {
                  // Preserve running evidence across state.json read errors: ALWAYS execute
                  // defensive stop and confirm terminal exit before allowing continuation.
                  if (part.dir && !part.stopFileWritten && !part.stopWriteFailed) {
                    const defStop = await writePrivateStopFile({
                      exec,
                      runDir: part.dir,
                      runDev: part.dev ?? null,
                      runIno: part.ino ?? null,
                    }).catch((err) => ({
                      ok: false,
                      error: firstLine(err?.message ?? err) || `Could not write stop marker for ${partKey}.`,
                    }));
                    if (defStop?.ok) {
                      part.stopFileWritten = true;
                      part.stopWriteFailed = false;
                      part.stopWriteError = null;
                      if (!runRec.stopRequested && !part.internalAbort) {
                        initiatedDefensiveStop = true;
                      }
                      if (syncStopDeadline() === null) {
                        defensiveStopRequestedAt = now();
                      }
                    } else if (!part.stopFileWritten) {
                      part.stopWriteFailed = true;
                      part.stopWriteError = defStop?.error || `Could not write stop marker for ${partKey}.`;
                    }
                  } else if (part.stopFileWritten && syncStopDeadline() === null) {
                    defensiveStopRequestedAt = now();
                  }

                  if (part.stopWriteFailed || !part.dir) {
                    await closePartPane({
                      runId: runRec.runId,
                      spaceId: origin.spaceId ?? null,
                      partKey,
                      paneId: part.paneId,
                    }).catch(() => false);
                  }

                  const finalCheck = await readPartStateFile(part.dir);
                  const fName = typeof finalCheck?.state === "string" ? finalCheck.state : null;
                  if (isTerminalState(fName)) {
                    if (typeof finalCheck.tokens === "number" && Number.isFinite(finalCheck.tokens)) {
                      part.tokens = Math.floor(finalCheck.tokens);
                    }
                    syncLargeProgress(runRec);
                    onChange();
                    finish(terminalOutcomeFromState(finalCheck, fName));
                    return;
                  }

                  if (part.stopWriteFailed || !part.dir) {
                    finish({
                      state: "failed",
                      tokens: part.tokens ?? 0,
                      seconds: part.seconds ?? 0,
                      error: part.stopWriteError || `Could not stop ${partKey} after losing visibility.`,
                      resultPath: part.dir ? `${part.dir}/result.txt` : "",
                      stopWriteFailed: true,
                      unconfirmedStop: true,
                    });
                    return;
                  }

                  const finalStopDeadlineAt = syncStopDeadline();
                  if (finalStopDeadlineAt !== null && (now() - finalStopDeadlineAt) < DEFENSIVE_STOP_WAIT_MS) {
                    if (dirty) onChange();
                    if (!done) {
                      pollHandle = scheduleTimer(pollIntervalMs, () => { pollOnce(); });
                    }
                    return;
                  }

                  finish({
                    state: "failed",
                    tokens: part.tokens ?? 0,
                    seconds: part.seconds ?? 0,
                    error: `Could not confirm ${partKey} stopped after losing visibility.`,
                    resultPath: part.dir ? `${part.dir}/result.txt` : "",
                    stopWriteFailed: false,
                    unconfirmedStop: true,
                  });
                  return;
                }

                const missingState = (runRec.stopRequested || part.internalAbort) ? "stopped" : "failed";
                const missingErr = runRec.stopRequested
                  ? "Stopped by user"
                  : (part.internalAbort ? "Stopped early after sibling gatherer failures" : `${partKey} pane ended before completion`);
                finish({
                  state: missingState,
                  tokens: part.tokens ?? 0,
                  seconds: part.seconds ?? 0,
                  error: missingErr,
                  resultPath: part.dir ? `${part.dir}/result.txt` : "",
                });
                return;
              }
            }
          }
        }

        if (dirty) onChange();
        if (!done) {
          pollHandle = scheduleTimer(pollIntervalMs, () => { pollOnce(); });
        }
      };

      pollHandle = scheduleTimer(pollIntervalMs, () => { pollOnce(); });
    });
  }

  async function runLargePipeline({
    origin,
    snippetId,
    runRec,
    planState,
    allowExistingPacket = false,
    recovered = false,
  }) {
    if (runRec.finalizing) return runRec.finalPromise;
    runRec.finalizing = true;

    let planWriteChain = Promise.resolve({ ok: true });
    const savePlanSnapshot = () => {
      const snapshot = JSON.parse(JSON.stringify(planState));
      const next = planWriteChain.catch(() => {}).then(async () => {
        const rDir = await resolveRuntimeDirectory(runRec.runtimeDir || origin.runtimeDir);
        if (!rDir) return { ok: false, error: "Private runtime folder is unavailable for writing plan.json." };
        runRec.runtimeDir = rDir;
        origin.runtimeDir = rDir;
        return writePrivatePlanFile({
          exec,
          writeTextFile,
          runDir: runRec.runDir,
          runDev: runRec.runDev,
          runIno: runRec.runIno,
          runtimeDir: rDir,
          planObj: snapshot,
          now,
        });
      });
      planWriteChain = next;
      return next;
    };

    let statusWriteChain = Promise.resolve({ ok: true });
    const persistRunStatus = (patch) => {
      const next = statusWriteChain.catch(() => {}).then(() =>
        persistStatus(origin, snippetId, runRec.runId, patch));
      statusWriteChain = next;
      return next;
    };

    const persistTerminal = async (status, reason, { alreadyTerminal = false } = {}) => {
      await statusWriteChain.catch(() => {});
      syncLargeProgress(runRec);
      const openPanes = openPartPanesMap(runRec);
      const openPaneId = firstOpenPaneId(runRec);
      if (!alreadyTerminal) {
        await persistRunStatus({
          level: "large",
          role: null,
          spaceId: origin.spaceId ?? null,
          status,
          reason,
          tokens: runRec.tokens ?? 0,
          seconds: runRec.seconds ?? 0,
          cap: planState.cap,
          paneId: openPaneId,
          partPanes: openPanes,
          replacePartPanes: true,
          finishedAt: now(),
          requireRunningMatch: true,
        }).catch(() => {});
      }
      return {
        ok: status === "stopped" || status === "capped",
        state: status,
        runId: runRec.runId,
        runDir: runRec.runDir,
        level: "large",
        paneId: openPaneId,
        partPanes: openPanes,
        tokens: runRec.tokens ?? 0,
        seconds: runRec.seconds ?? 0,
        error: reason,
      };
    };

    const isTerminalPartStatus = (status) =>
      status === "done" || status === "capped" || status === "stopped" || status === "failed";

    const enterStopOnlyFallback = (reason, fallbackReason = "Stopped by user") => {
      const rt = runtimeOf(origin.spaceKey);
      const err = reason || "Could not stop Large run.";
      runRec.recovering = false;
      runRec.stopping = false;
      runRec.stopFailed = true;
      runRec.stopError = err;
      runRec.stopOnlyFallback = true;
      runRec.stopFallbackReason = fallbackReason;
      rt.error = err;
      onChange();
      return {
        ok: false,
        state: "failed",
        runId: runRec.runId,
        runDir: runRec.runDir,
        level: "large",
        stopFailed: true,
        unconfirmedStop: true,
        error: err,
      };
    };

    const inspectExistingPartState = async ({ partKey, part, pState }) => {
      if (!part?.dir) return { kind: "unlaunched" };
      const art = await inspectPrivatePartArtifacts({
        exec,
        partDir: part.dir,
        partDev: part.dev ?? null,
        partIno: part.ino ?? null,
      });
      if (!art.ok) {
        return { kind: "error", error: art.error || `Could not inspect ${partKey} directory.` };
      }
      if (art.exists) {
        if (!Number.isSafeInteger(part.dev) && Number.isSafeInteger(art.dev)) part.dev = art.dev;
        if (!Number.isSafeInteger(part.ino) && Number.isSafeInteger(art.ino)) part.ino = art.ino;
        if (pState) {
          if (!Number.isSafeInteger(pState.dev) && Number.isSafeInteger(art.dev)) pState.dev = art.dev;
          if (!Number.isSafeInteger(pState.ino) && Number.isSafeInteger(art.ino)) pState.ino = art.ino;
        }
      }

      const terminalOutcome = async (stObj, stName) => {
        part.launched = true;
        part.tokens = typeof stObj.tokens === "number" && Number.isFinite(stObj.tokens) ? Math.floor(stObj.tokens) : (part.tokens ?? 0);
        part.seconds = typeof stObj.seconds === "number" && Number.isFinite(stObj.seconds) ? stObj.seconds : (part.seconds ?? 0);
        const verifiedTerm = await verifyTerminalForRun({
          runId: runRec.runId,
          spaceId: origin.spaceId ?? null,
          partKey,
          paneId: part.paneId,
          requireLive: false,
        });
        part.paneId = verifiedTerm?.address ?? null;
        if (pState) {
          pState.launched = true;
          pState.paneId = part.paneId;
          pState.tokens = part.tokens;
          pState.seconds = part.seconds;
        }
        return {
          kind: "terminal",
          outcome: {
            state: stName,
            tokens: part.tokens,
            seconds: part.seconds,
            error: typeof stObj.error === "string" && stObj.error.trim() ? stObj.error.trim() : null,
            resultPath: typeof stObj.result_path === "string" && stObj.result_path ? stObj.result_path : `${part.dir}/result.txt`,
          },
        };
      };

      const st = art.exists ? await readPartStateFile(part.dir) : null;
      const stName = typeof st?.state === "string" ? st.state : null;
      if (isTerminalPartStatus(stName)) {
        return terminalOutcome(st, stName);
      }

      const liveTerm = await verifyTerminalForRun({
        runId: runRec.runId,
        spaceId: origin.spaceId ?? null,
        partKey,
        paneId: part.paneId,
        requireLive: true,
      });

      if (stName === "running") {
        part.launched = true;
        part.status = "running";
        part.paneId = liveTerm?.address ?? null;
        if (typeof st.tokens === "number" && Number.isFinite(st.tokens) && st.tokens >= 0) {
          part.tokens = Math.floor(st.tokens);
        }
        if (typeof st.seconds === "number" && Number.isFinite(st.seconds) && st.seconds >= 0) {
          part.seconds = st.seconds;
        }
        if (pState) {
          pState.launched = true;
          pState.status = "running";
          pState.paneId = part.paneId;
          pState.tokens = part.tokens;
          pState.seconds = part.seconds;
        }
        return { kind: "live", paneId: part.paneId, seenLiveInitially: Boolean(liveTerm?.address), seenRunningInitially: true };
      }

      if (liveTerm?.address) {
        part.launched = true;
        part.status = "running";
        part.paneId = liveTerm.address;
        if (pState) {
          pState.launched = true;
          pState.status = "running";
          pState.paneId = liveTerm.address;
        }
        return { kind: "live", paneId: liveTerm.address, seenLiveInitially: true, seenRunningInitially: true };
      }

      if (art.hasLaunchedArtifact) {
        const recheck = await readPartStateFile(part.dir);
        const rName = typeof recheck?.state === "string" ? recheck.state : null;
        if (isTerminalPartStatus(rName)) {
          return terminalOutcome(recheck, rName);
        }
        if (rName === "running") {
          part.launched = true;
          part.status = "running";
          part.paneId = null;
          if (pState) {
            pState.launched = true;
            pState.status = "running";
            pState.paneId = null;
          }
          return { kind: "live", paneId: null, seenLiveInitially: false, seenRunningInitially: true };
        }
        part.launched = true;
        if (pState) pState.launched = true;
        let stopWriteFailed = false;
        let stopWriteError = null;
        if (!part.stopFileWritten) {
          const sRes = await writePrivateStopFile({
            exec,
            runDir: part.dir,
            runDev: part.dev ?? null,
            runIno: part.ino ?? null,
          }).catch((err) => ({ ok: false, error: firstLine(err?.message ?? err) || `Could not write stop marker for ${partKey}.` }));
          if (sRes?.ok) {
            part.stopFileWritten = true;
            part.stopWriteFailed = false;
            part.stopWriteError = null;
          } else {
            stopWriteFailed = true;
            stopWriteError = sRes?.error || `Could not write stop marker for ${partKey}.`;
            part.stopWriteFailed = true;
            part.stopWriteError = stopWriteError;
            await closePartPane({
              runId: runRec.runId,
              spaceId: origin.spaceId ?? null,
              partKey,
              paneId: part.paneId,
            }).catch(() => {});
          }
        }
        return {
          kind: "artifact-failed",
          outcome: {
            state: (runRec.stopRequested || part.internalAbort) ? "stopped" : "failed",
            tokens: part.tokens ?? 0,
            seconds: part.seconds ?? 0,
            error: stopWriteFailed
              ? stopWriteError
              : (runRec.stopRequested
                ? "Stopped by user"
                : `${partKey} already has launch artifacts without valid state.json`),
            resultPath: `${part.dir}/result.txt`,
            ...(stopWriteFailed ? { stopWriteFailed: true, unconfirmedStop: true } : {}),
          },
        };
      }

      if (part.launched === true) {
        return {
          kind: "vanished",
          outcome: {
            state: (runRec.stopRequested || part.internalAbort) ? "stopped" : "failed",
            tokens: part.tokens ?? 0,
            seconds: part.seconds ?? 0,
            error: runRec.stopRequested
              ? "Stopped by user"
              : (part.internalAbort ? "Stopped early after sibling gatherer failures" : `${partKey} pane ended before completion`),
            resultPath: `${part.dir}/result.txt`,
          },
        };
      }

      return { kind: "unlaunched" };
    };

    const abortAndAwaitLiveParts = async (entries = null, { userStop = false, closePanes = false } = {}) => {
      const targets = [];
      const seen = new Set();
      const panesToClose = [];
      const seenClose = new Set();
      const notePaneToClose = (partKey, paneId) => {
        if (!closePanes || !partKey || seenClose.has(partKey)) return;
        seenClose.add(partKey);
        panesToClose.push({ partKey, paneId: paneId ?? runRec.parts?.[partKey]?.paneId ?? null });
      };

      if (Array.isArray(entries)) {
        for (const item of entries) {
          const partKey = item?.partKey || item?.g?.id;
          if (!partKey || !LARGE_PART_SET.has(partKey)) continue;
          const part = runRec.parts?.[partKey];
          if (closePanes && (item?.paneId || part?.paneId)) {
            notePaneToClose(partKey, item?.paneId || part?.paneId);
          }
          if (seen.has(partKey) || !part || isTerminalPartStatus(part.status)) continue;
          seen.add(partKey);
          targets.push({
            partKey,
            part,
            paneId: item?.paneId ?? part.paneId ?? null,
            seenLiveInitially: Boolean(item?.seenLiveInitially || item?.paneId || part.paneId),
            seenRunningInitially: Boolean(item?.seenRunningInitially || part.status === "running"),
          });
        }
      }
      if (runRec.parts && typeof runRec.parts === "object") {
        for (const [partKey, part] of Object.entries(runRec.parts)) {
          if (!LARGE_PART_SET.has(partKey) || !part || seen.has(partKey)) continue;
          if (isTerminalPartStatus(part.status)) continue;
          let isLiveCandidate = part.status === "running" || Boolean(part.launched) || Boolean(part.paneId);
          let probedRunning = false;
          if (!isLiveCandidate && part.dir) {
            const stProbe = await readPartStateFile(part.dir);
            if (stProbe?.state === "running") {
              isLiveCandidate = true;
              probedRunning = true;
              part.launched = true;
              part.status = "running";
            }
          }
          if (!isLiveCandidate) continue;
          seen.add(partKey);
          if (closePanes && part.paneId) notePaneToClose(partKey, part.paneId);
          targets.push({
            partKey,
            part,
            paneId: part.paneId ?? null,
            seenLiveInitially: Boolean(part.paneId),
            seenRunningInitially: Boolean(probedRunning || part.status === "running"),
          });
        }
      }

      let abortFailed = false;
      let stopWriteFailed = false;
      let abortError = null;
      const toAwait = [];
      for (const target of targets) {
        const { partKey, part } = target;
        const pState = planState.parts?.[partKey];
        let stName = null;
        if (part.dir) {
          const st = await readPartStateFile(part.dir);
          stName = typeof st?.state === "string" ? st.state : null;
          if (isTerminalPartStatus(stName)) {
            part.status = stName;
            if (typeof st.tokens === "number" && Number.isFinite(st.tokens)) part.tokens = Math.floor(st.tokens);
            if (typeof st.seconds === "number" && Number.isFinite(st.seconds)) part.seconds = st.seconds;
            if (pState) {
              pState.status = stName;
              pState.tokens = part.tokens;
              pState.seconds = part.seconds;
            }
            continue;
          }
          if (stName === "running") {
            target.seenRunningInitially = true;
          }
        }
        if (!userStop) {
          part.internalAbort = true;
          if (pState) pState.internalAbort = true;
        }
        if (typeof part.abortRequestedAt !== "number") {
          part.abortRequestedAt = now();
        }
        let closedOnStopFail = false;
        if (!part.dir) {
          part.stopWriteFailed = true;
          part.stopWriteError = part.stopWriteError || `Missing run directory for ${partKey}; could not write stop marker.`;
          stopWriteFailed = true;
          abortFailed = true;
          if (!abortError) abortError = part.stopWriteError;
          closedOnStopFail = Boolean(await closePartPane({
            runId: runRec.runId,
            spaceId: origin.spaceId ?? null,
            partKey,
            paneId: target.paneId || part.paneId,
          }).catch(() => false));
        } else if (!part.stopFileWritten) {
          const sRes = await writePrivateStopFile({
            exec,
            runDir: part.dir,
            runDev: part.dev ?? null,
            runIno: part.ino ?? null,
          }).catch((err) => ({ ok: false, error: firstLine(err?.message ?? err) || `Could not write stop marker for ${partKey}.` }));
          if (sRes?.ok) {
            part.stopFileWritten = true;
            part.stopWriteFailed = false;
            part.stopWriteError = null;
            part.abortRequestedAt = now();
          } else {
            part.stopWriteFailed = true;
            part.stopWriteError = sRes?.error || `Could not write stop marker for ${partKey}.`;
            stopWriteFailed = true;
            abortFailed = true;
            if (!abortError) abortError = part.stopWriteError;
            closedOnStopFail = Boolean(await closePartPane({
              runId: runRec.runId,
              spaceId: origin.spaceId ?? null,
              partKey,
              paneId: target.paneId || part.paneId,
            }).catch(() => false));
          }
        }
        if (part.dir && (part.stopFileWritten || closedOnStopFail)) {
          if (!target.seenLiveInitially && !target.seenRunningInitially && !part.launched && part.status !== "running") {
            const liveTerm = await verifyTerminalForRun({
              runId: runRec.runId,
              spaceId: origin.spaceId ?? null,
              partKey,
              paneId: target.paneId || part.paneId,
              requireLive: true,
            });
            if (liveTerm?.address) {
              target.seenLiveInitially = true;
              target.seenRunningInitially = true;
              part.paneId = liveTerm.address;
              toAwait.push(target);
            }
          } else {
            toAwait.push(target);
          }
        }
      }

      if (toAwait.length > 0) {
        await Promise.all(
          toAwait.map(async ({ partKey, part, seenLiveInitially, seenRunningInitially }) => {
            const outcome = await monitorLargePart({
              origin,
              runRec,
              partKey,
              seenLiveInitially,
              seenRunningInitially,
            }).catch((err) => ({
              state: "failed",
              tokens: part.tokens ?? 0,
              seconds: part.seconds ?? 0,
              error: firstLine(err?.message ?? err) || `Could not monitor ${partKey} stop.`,
              unconfirmedStop: true,
            }));
            if (!outcome) return;
            if (outcome.stopWriteFailed || outcome.unconfirmedStop) {
              part.unconfirmedStop = true;
              if (outcome.stopWriteFailed) {
                part.stopWriteFailed = true;
                stopWriteFailed = true;
              }
              abortFailed = true;
              if (!abortError) abortError = outcome.error || `Could not confirm ${partKey} stopped.`;
            }
            const pState = planState.parts?.[partKey];
            const stName = isTerminalPartStatus(outcome.state) ? outcome.state : "stopped";
            part.status = stName;
            part.tokens = typeof outcome.tokens === "number" && Number.isFinite(outcome.tokens)
              ? Math.floor(outcome.tokens)
              : (part.tokens ?? 0);
            part.seconds = outcome.seconds ?? part.seconds ?? 0;
            part.reason = outcome.error || part.reason;
            if (pState) {
              pState.status = stName;
              pState.tokens = part.tokens;
              pState.seconds = part.seconds;
              pState.reason = part.reason;
            }
          }),
        );
      }

      if (closePanes && panesToClose.length > 0) {
        for (const { partKey, paneId } of panesToClose) {
          await closePartPane({
            runId: runRec.runId,
            spaceId: origin.spaceId ?? null,
            partKey,
            paneId,
          }).catch(() => {});
          const part = runRec.parts?.[partKey];
          if (part) part.paneId = null;
          if (planState.parts?.[partKey]) planState.parts[partKey].paneId = null;
        }
      }

      if (targets.length > 0 || panesToClose.length > 0) {
        syncLargeProgress(runRec);
        await savePlanSnapshot().catch(() => {});
      }
      return {
        ok: !abortFailed,
        stopWriteFailed,
        unconfirmedStop: abortFailed,
        error: abortError,
      };
    };

    const checkFreshBeforePhase = async (partKeysToCheck = [], { liveParts = [] } = {}) => {
      const cleanupLiveBeforeExit = async ({ userStop = false, alreadyTerminal = false } = {}) => {
        let stopRes = { ok: true };
        if (userStop) {
          const needsStopApply = !runRec.stopPersisted || !runRec.stopFileWritten || hasUnstoppedPartDir(runRec);
          if (runRec.stopFailed) {
            stopRes = { ok: false, error: runRec.stopError || "Could not stop Large run." };
          } else if (needsStopApply && (!alreadyTerminal || (Array.isArray(liveParts) && liveParts.length > 0))) {
            stopRes = await applyStopPersistenceAndMarker({ origin, snippetId, runRec });
          }
        }
        let abortRes = { ok: true };
        if (Array.isArray(liveParts) && liveParts.length > 0) {
          abortRes = await abortAndAwaitLiveParts(liveParts, { userStop });
        }
        if ((userStop && !alreadyTerminal && !stopRes?.ok) || abortRes?.ok === false) {
          return {
            ok: false,
            error: abortRes?.error || stopRes?.error || runRec.stopError || "Could not stop Large run.",
          };
        }
        return { ok: true };
      };

      const stopCheck = await checkLargeStopFiles(runRec, partKeysToCheck);
      if (!stopCheck.ok) {
        const clean = await cleanupLiveBeforeExit({ userStop: false });
        if (!clean.ok) return { proceed: false, result: enterStopOnlyFallback(clean.error, "Stopped by user") };
        return { proceed: false, result: await persistTerminal("failed", stopCheck.error) };
      }
      if (stopCheck.present || runRec.stopRequested) {
        const clean = await cleanupLiveBeforeExit({ userStop: true });
        if (!clean.ok) return { proceed: false, result: enterStopOnlyFallback(clean.error, "Stopped by user") };
        return { proceed: false, result: await persistTerminal("stopped", "Stopped by user") };
      }
      const fresh = await inspectFreshRunState(origin, snippetId, runRec.runId, {
        persistedStart: runRec.persistedStart,
      });
      if (fresh.action === "already-delivered") {
        const clean = await cleanupLiveBeforeExit({ userStop: false });
        if (!clean.ok) return { proceed: false, result: enterStopOnlyFallback(clean.error, "Stopped by user") };
        return {
          proceed: false,
          result: {
            ok: true,
            state: "done",
            runId: runRec.runId,
            runDir: runRec.runDir,
            level: "large",
            packetPath: fresh.packetPath || planState.packetPath,
            mode: null,
            createdId: null,
            alreadyDelivered: true,
          },
        };
      }
      if (fresh.action === "stopped" || runRec.stopRequested) {
        runRec.stopRequested = true;
        const clean = await cleanupLiveBeforeExit({
          userStop: true,
          alreadyTerminal: Boolean(fresh.alreadyTerminal),
        });
        if (!clean.ok) return { proceed: false, result: enterStopOnlyFallback(clean.error, "Stopped by user") };
        return {
          proceed: false,
          result: await persistTerminal("stopped", fresh.reason || "Stopped by user", {
            alreadyTerminal: Boolean(fresh.alreadyTerminal),
          }),
        };
      }
      if (fresh.action === "superseded") {
        const clean = await cleanupLiveBeforeExit({ userStop: false });
        if (!clean.ok) return { proceed: false, result: enterStopOnlyFallback(clean.error, "Stopped by user") };
        return {
          proceed: false,
          result: { ok: false, state: "superseded", runId: runRec.runId, level: "large", error: fresh.error },
        };
      }
      if (fresh.action === "not-running") {
        const clean = await cleanupLiveBeforeExit({ userStop: false });
        if (!clean.ok) return { proceed: false, result: enterStopOnlyFallback(clean.error, "Stopped by user") };
        return {
          proceed: false,
          result: {
            ok: fresh.status === "capped",
            state: fresh.status || "failed",
            runId: runRec.runId,
            level: "large",
            error: fresh.reason,
          },
        };
      }
      if (fresh.action === "error") {
        const clean = await cleanupLiveBeforeExit({ userStop: false });
        if (!clean.ok) return { proceed: false, result: enterStopOnlyFallback(clean.error, "Stopped by user") };
        return {
          proceed: false,
          result: {
            ok: false,
            state: "failed",
            stale: Boolean(fresh.stale),
            runId: runRec.runId,
            level: "large",
            error: fresh.error,
          },
        };
      }
      return { proceed: true };
    };

    const resolveRunnerBin = () => (typeof runnerPath === "function" ? runnerPath() : String(runnerPath || ""));

    const handlePaneSaveFailure = async (paneSave, launchedParts, { closePanes = true } = {}) => {
      const err = paneSave?.error || "Could not record Enhance Large pane in snippets.json.";
      const isUserStop = paneSave?.code === "stopped" || Boolean(runRec.stopRequested);
      let parentStopErr = null;
      if (isUserStop) {
        runRec.stopRequested = true;
        if (runRec.runDir && !runRec.stopFileWritten) {
          const wRes = await writePrivateStopFile({
            exec,
            runDir: runRec.runDir,
            runDev: runRec.runDev,
            runIno: runRec.runIno,
          }).catch((e) => ({ ok: false, error: firstLine(e?.message ?? e) || "Could not write stop marker." }));
          if (wRes?.ok) {
            runRec.stopFileWritten = true;
          } else {
            parentStopErr = wRes?.error || "Could not write stop marker.";
          }
        }
      }
      const abortRes = await abortAndAwaitLiveParts(launchedParts, {
        userStop: isUserStop,
        closePanes,
      });
      if (abortRes?.ok === false || (isUserStop && (parentStopErr || runRec.stopFailed))) {
        return enterStopOnlyFallback(abortRes?.error || parentStopErr || runRec.stopError || err, "Stopped by user");
      }
      if (isUserStop) {
        return await persistTerminal("stopped", "Stopped by user");
      }
      if (paneSave?.code === "superseded" || paneSave?.code === "not-running" || paneSave?.code === "missing") {
        return {
          ok: false,
          state: paneSave.code === "superseded" ? "superseded" : "failed",
          runId: runRec.runId,
          level: "large",
          error: err,
        };
      }
      return await persistTerminal("failed", err);
    };

    const launchLargePartPane = async ({ partKey, part, pState, bin, phase, preChecked = false }) => {
      const persistLaunchedState = async () => {
        syncLargeProgress(runRec);
        const planSave = await savePlanSnapshot().catch((err) => ({
          ok: false,
          error: firstLine(err?.message ?? err) || "Could not save Large plan.json.",
        }));
        const planSaveFailed = planSave && planSave.ok === false ? planSave : null;
        if (planSaveFailed) {
          part.planSaveError = planSaveFailed.error || "Could not save Large plan.json.";
          runRec.planSaveError = part.planSaveError;
        }
        let paneSaveFailed = null;
        if (part.paneId) {
          const paneSave = await persistRunStatus({
            level: "large",
            spaceId: origin.spaceId ?? null,
            status: "running",
            phase,
            paneId: firstOpenPaneId(runRec),
            partPanes: { [partKey]: part.paneId },
            requireRunningMatch: true,
            ...(runRec.stopRequested ? { stopRequested: true } : {}),
          });
          if (paneSave && paneSave.ok === false) {
            paneSaveFailed = paneSave;
            if (paneSave.code === "stopped") {
              runRec.stopRequested = true;
              if (runRec.runDir && !runRec.stopFileWritten) {
                const wRes = await writePrivateStopFile({
                  exec,
                  runDir: runRec.runDir,
                  runDev: runRec.runDev,
                  runIno: runRec.runIno,
                }).catch(() => ({ ok: false }));
                if (wRes?.ok) runRec.stopFileWritten = true;
              }
            }
            if (part.dir && !part.stopFileWritten) {
              const pRes = await writePrivateStopFile({
                exec,
                runDir: part.dir,
                runDev: part.dev ?? null,
                runIno: part.ino ?? null,
              }).catch(() => ({ ok: false }));
              if (pRes?.ok) part.stopFileWritten = true;
            }
          } else if (runRec.stopRequested) {
            runRec.stopPersisted = true;
            if (runRec.localStopRequested) runRec.localStopPersisted = true;
            if (!runRec.stopFailed && (!runRec.stopFileWritten || hasUnstoppedPartDir(runRec))) {
              await applyStopPersistenceAndMarker({ origin, snippetId, runRec });
            }
          }
        } else if (runRec.stopRequested && !runRec.stopFailed && (!runRec.stopFileWritten || hasUnstoppedPartDir(runRec))) {
          await applyStopPersistenceAndMarker({ origin, snippetId, runRec });
        }
        onChange({ reloadDir: origin.scratchDir });
        return { paneSaveFailed, planSaveFailed };
      };

      // Pre-flight descriptor-relative artifact check: NEVER launch a duplicate runner into a
      // prepared directory that already has state.json, events.jsonl, or result.txt!
      if (!preChecked) {
        const pre = await inspectExistingPartState({ partKey, part, pState });
        if (pre.kind === "error") {
          return { ok: false, launched: false, partKey, paneId: null, error: pre.error };
        }
        if (pre.kind === "terminal") {
          const { paneSaveFailed, planSaveFailed } = await persistLaunchedState();
          return {
            ok: true,
            state: "reconciled-terminal",
            partKey,
            paneId: part.paneId,
            outcome: pre.outcome,
            paneSaveFailed,
            planSaveFailed,
          };
        }
        if (pre.kind === "live") {
          const { paneSaveFailed, planSaveFailed } = await persistLaunchedState();
          return {
            ok: true,
            state: pre.seenLiveInitially ? "reconciled-live" : "reconciled-running-state",
            partKey,
            paneId: part.paneId,
            seenLiveInitially: pre.seenLiveInitially,
            seenRunningInitially: Boolean(pre.seenRunningInitially),
            paneSaveFailed,
            planSaveFailed,
          };
        }
        if (pre.kind === "artifact-failed" || pre.kind === "vanished") {
          syncLargeProgress(runRec);
          await savePlanSnapshot().catch(() => {});
          return {
            ok: false,
            launched: true,
            partKey,
            paneId: part.paneId,
            error: pre.outcome.error,
            ...(pre.outcome.stopWriteFailed ? { stopWriteFailed: true, unconfirmedStop: true } : {}),
          };
        }
      }

      let hcRes = null;
      let launchErr = null;
      try {
        const hcArgs = largePaneRunArgs({
          spaceId: origin.spaceId,
          cwd: planState.cwd,
          runId: runRec.runId,
          partKey,
          runnerBin: bin,
          partDir: part.dir,
          testHarnessBin,
        });
        hcRes = await hc(hcArgs);
      } catch (error) {
        launchErr = firstLine(error?.message ?? error) || `herdr-core threw while starting ${partKey} pane.`;
      }

      if (!launchErr) {
        const hcJson = parseJsonSafe(hcRes?.stdout) ?? parseJsonSafe(hcRes?.stderr) ?? {};
        const paneAddress = typeof hcJson.address === "string" && hcJson.address ? hcJson.address : null;
        if (hcRes?.code === 0 && paneAddress) {
          part.paneId = paneAddress;
          part.launched = true;
          part.status = "running";
          if (pState) {
            pState.paneId = paneAddress;
            pState.launched = true;
            pState.status = "running";
          }
          const { paneSaveFailed, planSaveFailed } = await persistLaunchedState();
          return {
            ok: true,
            state: "launched",
            partKey,
            paneId: paneAddress,
            seenLiveInitially: false,
            seenRunningInitially: false,
            paneSaveFailed,
            planSaveFailed,
          };
        }
        launchErr = hcJson?.error?.message || firstLine(hcRes?.stderr) || firstLine(hcRes?.stdout)
          || `herdr-core did not start ${partKey} pane.`;
      }

      // Reconcile uncertain/rejected launch against live core/app terminals, `<partDir>/state.json`,
      // and descriptor-relative launch artifacts in case `hc run` spawned before rejecting.
      const liveCore = await queryHcTerminalForRun({
        runId: runRec.runId,
        spaceId: origin.spaceId ?? null,
        partKey,
        requireLive: true,
      });
      const liveTerm = liveCore || findTerminalByRun({
        runId: runRec.runId,
        spaceId: origin.spaceId ?? null,
        partKey,
        requireLive: true,
      });
      if (liveTerm?.address) {
        part.paneId = liveTerm.address;
        part.launched = true;
        part.status = "running";
        if (pState) {
          pState.paneId = liveTerm.address;
          pState.launched = true;
          pState.status = "running";
        }
        const { paneSaveFailed, planSaveFailed } = await persistLaunchedState();
        return {
          ok: true,
          state: "reconciled-live",
          partKey,
          paneId: liveTerm.address,
          seenLiveInitially: true,
          seenRunningInitially: true,
          paneSaveFailed,
          planSaveFailed,
        };
      }

      const st = await readPartStateFile(part.dir);
      const stName = typeof st?.state === "string" ? st.state : null;
      const anyTerm = (await queryHcTerminalForRun({
        runId: runRec.runId,
        spaceId: origin.spaceId ?? null,
        partKey,
        requireLive: false,
      })) || findTerminalByRun({
        runId: runRec.runId,
        spaceId: origin.spaceId ?? null,
        partKey,
        requireLive: false,
      });

      const makeReconciledTerminal = async (stObj, name) => {
        part.launched = true;
        part.paneId = anyTerm?.address ?? null;
        part.tokens = typeof stObj.tokens === "number" && Number.isFinite(stObj.tokens) ? Math.floor(stObj.tokens) : (part.tokens ?? 0);
        part.seconds = typeof stObj.seconds === "number" && Number.isFinite(stObj.seconds) ? stObj.seconds : (part.seconds ?? 0);
        if (pState) {
          pState.launched = true;
          pState.paneId = part.paneId;
          pState.tokens = part.tokens;
          pState.seconds = part.seconds;
        }
        const { paneSaveFailed, planSaveFailed } = await persistLaunchedState();
        return {
          ok: true,
          state: "reconciled-terminal",
          partKey,
          paneId: part.paneId,
          outcome: {
            state: name,
            tokens: part.tokens,
            seconds: part.seconds,
            error: typeof stObj.error === "string" && stObj.error.trim() ? stObj.error.trim() : null,
            resultPath: typeof stObj.result_path === "string" && stObj.result_path ? stObj.result_path : `${part.dir}/result.txt`,
          },
          paneSaveFailed,
          planSaveFailed,
        };
      };

      const makeReconciledRunning = async (seenLive) => {
        part.launched = true;
        part.status = "running";
        part.paneId = anyTerm?.address ?? null;
        if (pState) {
          pState.launched = true;
          pState.status = "running";
          pState.paneId = part.paneId;
        }
        const { paneSaveFailed, planSaveFailed } = await persistLaunchedState();
        return {
          ok: true,
          state: seenLive ? "reconciled-live" : "reconciled-running-state",
          partKey,
          paneId: part.paneId,
          seenLiveInitially: Boolean(seenLive),
          seenRunningInitially: true,
          paneSaveFailed,
          planSaveFailed,
        };
      };

      if (isTerminalPartStatus(stName)) {
        return makeReconciledTerminal(st, stName);
      }

      if (stName === "running") {
        if (anyTerm?.state === "live" && anyTerm.address) {
          return makeReconciledRunning(true);
        }
        const recheck = await readPartStateFile(part.dir);
        const rName = typeof recheck?.state === "string" ? recheck.state : null;
        if (isTerminalPartStatus(rName)) {
          return makeReconciledTerminal(recheck, rName);
        }
        // Reconcile `running` state independently of pane visibility so an active runner is
        // ALWAYS monitored, stopped on Stop/early-abort, and never dropped into alreadyTerminal!
        return makeReconciledRunning(false);
      }

      // If state.json is absent/unreadable after an uncertain rejection, check for other launch
      // artifacts (`events.jsonl` or `result.txt`) or an observed terminal and stop defensively.
      const art = await inspectPrivatePartArtifacts({
        exec,
        partDir: part.dir,
        partDev: part.dev ?? null,
        partIno: part.ino ?? null,
      });
      if (art.ok && art.hasLaunchedArtifact) {
        const recheck = await readPartStateFile(part.dir);
        const rName = typeof recheck?.state === "string" ? recheck.state : null;
        if (isTerminalPartStatus(rName)) {
          return makeReconciledTerminal(recheck, rName);
        }
        if (rName === "running") {
          return makeReconciledRunning(Boolean(anyTerm?.state === "live" && anyTerm.address));
        }
        part.launched = true;
        part.paneId = anyTerm?.address ?? null;
        if (pState) {
          pState.launched = true;
          pState.paneId = part.paneId;
        }
        let stopWriteFailed = false;
        let stopWriteError = null;
        if (part.dir && !part.stopFileWritten) {
          const sRes = await writePrivateStopFile({
            exec,
            runDir: part.dir,
            runDev: part.dev ?? null,
            runIno: part.ino ?? null,
          }).catch((err) => ({ ok: false, error: firstLine(err?.message ?? err) || `Could not write stop marker for ${partKey}.` }));
          if (sRes?.ok) {
            part.stopFileWritten = true;
            part.stopWriteFailed = false;
            part.stopWriteError = null;
          } else {
            stopWriteFailed = true;
            stopWriteError = sRes?.error || `Could not write stop marker for ${partKey}.`;
            part.stopWriteFailed = true;
            part.stopWriteError = stopWriteError;
            if (anyTerm?.address) {
              await closePartPane({
                runId: runRec.runId,
                spaceId: origin.spaceId ?? null,
                partKey,
                paneId: anyTerm.address,
              }).catch(() => {});
            }
          }
        }
        syncLargeProgress(runRec);
        await savePlanSnapshot().catch(() => {});
        return {
          ok: false,
          launched: true,
          partKey,
          paneId: part.paneId,
          error: stopWriteFailed ? stopWriteError : launchErr,
          ...(stopWriteFailed ? { stopWriteFailed: true, unconfirmedStop: true } : {}),
        };
      }

      if (anyTerm?.address) {
        part.launched = true;
        part.paneId = anyTerm.address;
        if (pState) {
          pState.launched = true;
          pState.paneId = anyTerm.address;
        }
        let stopWriteFailed = false;
        let stopWriteError = null;
        if (part.dir && !part.stopFileWritten) {
          const sRes = await writePrivateStopFile({
            exec,
            runDir: part.dir,
            runDev: part.dev ?? null,
            runIno: part.ino ?? null,
          }).catch((err) => ({ ok: false, error: firstLine(err?.message ?? err) || `Could not write stop marker for ${partKey}.` }));
          if (sRes?.ok) {
            part.stopFileWritten = true;
            part.stopWriteFailed = false;
            part.stopWriteError = null;
          } else {
            stopWriteFailed = true;
            stopWriteError = sRes?.error || `Could not write stop marker for ${partKey}.`;
            part.stopWriteFailed = true;
            part.stopWriteError = stopWriteError;
            await closePartPane({
              runId: runRec.runId,
              spaceId: origin.spaceId ?? null,
              partKey,
              paneId: anyTerm.address,
            }).catch(() => {});
          }
        }
        syncLargeProgress(runRec);
        await savePlanSnapshot().catch(() => {});
        return {
          ok: false,
          launched: true,
          partKey,
          paneId: anyTerm.address,
          error: stopWriteFailed ? stopWriteError : launchErr,
          ...(stopWriteFailed ? { stopWriteFailed: true, unconfirmedStop: true } : {}),
        };
      }

      return {
        ok: false,
        launched: false,
        partKey,
        paneId: null,
        error: launchErr,
      };
    };

    const executePipeline = async () => {
      try {
        const bin = resolveRunnerBin();
        if (!bin) {
          const abortRes = await abortAndAwaitLiveParts();
          if (abortRes?.ok === false) return enterStopOnlyFallback(abortRes.error, "Stopped by user");
          return await persistTerminal("failed", "Runner executable path is unavailable.");
        }
        if (typeof hc !== "function") {
          const abortRes = await abortAndAwaitLiveParts();
          if (abortRes?.ok === false) return enterStopOnlyFallback(abortRes.error, "Stopped by user");
          return await persistTerminal("failed", "herdr-core (hc) is unavailable for Large Enhance.");
        }

        // ==================== PHASE 1: lead-plan ====================
        if (planState.phase === "plan") {
          runRec.phase = "plan";
          syncLargeProgress(runRec);
          onChange();

          const leadPlanPart = runRec.parts["lead-plan"] || planState.parts["lead-plan"];
          if (!leadPlanPart || !leadPlanPart.dir) {
            return await persistTerminal("failed", "Lead plan files were not prepared.");
          }
          runRec.parts["lead-plan"] = leadPlanPart;

          let planOutcome = null;
          const planInsp = await inspectExistingPartState({
            partKey: "lead-plan",
            part: leadPlanPart,
            pState: planState.parts["lead-plan"],
          });

          if (planInsp.kind === "error") {
            const abortRes = await abortAndAwaitLiveParts(
              [{ partKey: "lead-plan", seenLiveInitially: Boolean(leadPlanPart.paneId) }],
              { userStop: false },
            );
            if (abortRes?.ok === false) {
              return enterStopOnlyFallback(abortRes.error || planInsp.error, "Stopped by user");
            }
            return await persistTerminal("failed", planInsp.error);
          } else if (planInsp.kind === "terminal") {
            planOutcome = planInsp.outcome;
          } else if (planInsp.kind === "live") {
            syncLargeProgress(runRec);
            await savePlanSnapshot().catch(() => {});
            if (runRec.stopRequested && !runRec.stopFailed && (!runRec.stopPersisted || !runRec.stopFileWritten || hasUnstoppedPartDir(runRec))) {
              await applyStopPersistenceAndMarker({ origin, snippetId, runRec });
            }
            onChange();
            planOutcome = await monitorLargePart({
              origin,
              runRec,
              partKey: "lead-plan",
              seenLiveInitially: planInsp.seenLiveInitially,
              seenRunningInitially: Boolean(planInsp.seenRunningInitially),
            });
          } else if (planInsp.kind === "artifact-failed") {
            await savePlanSnapshot().catch(() => {});
            if (planInsp.outcome?.stopWriteFailed || planInsp.outcome?.unconfirmedStop) {
              return enterStopOnlyFallback(planInsp.outcome.error, "Stopped by user");
            }
            const stopCheck = await checkLargeStopFiles(runRec, ["lead-plan"]);
            if (!stopCheck.ok) return await persistTerminal("failed", stopCheck.error);
            const wasStopped = Boolean(runRec.stopRequested);
            return await persistTerminal(
              wasStopped ? "stopped" : "failed",
              wasStopped ? "Stopped by user" : planInsp.outcome.error,
            );
          } else if (planInsp.kind === "vanished" || recovered || leadPlanPart.launched === true) {
            const stopCheck = await checkLargeStopFiles(runRec, ["lead-plan"]);
            if (!stopCheck.ok) return await persistTerminal("failed", stopCheck.error);
            const wasStopped = Boolean(runRec.stopRequested);
            return await persistTerminal(
              wasStopped ? "stopped" : "failed",
              wasStopped ? "Stopped by user" : "Lead planning pane ended before completion",
            );
          } else {
            // Fresh launch of lead-plan.
            const gate = await checkFreshBeforePhase(["lead-plan"]);
            if (!gate.proceed) return gate.result;

            const launchRes = await launchLargePartPane({
              partKey: "lead-plan",
              part: leadPlanPart,
              pState: planState.parts["lead-plan"],
              bin,
              phase: "plan",
            });
            if (launchRes.paneSaveFailed || launchRes.planSaveFailed) {
              return await handlePaneSaveFailure(
                launchRes.paneSaveFailed || launchRes.planSaveFailed,
                [{
                  partKey: "lead-plan",
                  partDir: leadPlanPart.dir,
                  partDev: leadPlanPart.dev,
                  partIno: leadPlanPart.ino,
                  paneId: launchRes.paneId,
                  seenLiveInitially: Boolean(launchRes.seenLiveInitially || launchRes.paneId),
                  seenRunningInitially: Boolean(launchRes.seenRunningInitially),
                }],
                { closePanes: Boolean(launchRes.paneSaveFailed) },
              );
            }
            if (!launchRes.ok) {
              if (launchRes.stopWriteFailed || launchRes.unconfirmedStop) {
                return enterStopOnlyFallback(launchRes.error, "Stopped by user");
              }
              return await persistTerminal("failed", launchRes.error || "herdr-core did not start the Enhance Large lead-plan pane.");
            }

            runRec.launched = true;
            if (launchRes.state === "reconciled-terminal") {
              planOutcome = launchRes.outcome;
            } else {
              planOutcome = await monitorLargePart({
                origin,
                runRec,
                partKey: "lead-plan",
                seenLiveInitially: Boolean(launchRes.seenLiveInitially),
                seenRunningInitially: Boolean(launchRes.seenRunningInitially),
              });
            }
          }

          if (planOutcome?.stopWriteFailed || planOutcome?.unconfirmedStop) {
            leadPlanPart.status = "failed";
            leadPlanPart.reason = planOutcome.error || "Could not confirm lead-plan stopped.";
            planState.parts["lead-plan"].status = "failed";
            planState.parts["lead-plan"].reason = leadPlanPart.reason;
            await savePlanSnapshot().catch(() => {});
            return enterStopOnlyFallback(leadPlanPart.reason, "Stopped by user");
          }

          const stopAfterPlan = await checkLargeStopFiles(runRec, ["lead-plan"]);
          if (!stopAfterPlan.ok) {
            return await persistTerminal("failed", stopAfterPlan.error);
          }

          const leadPlanTokens = typeof planOutcome.tokens === "number" && Number.isFinite(planOutcome.tokens)
            ? Math.max(0, Math.floor(planOutcome.tokens))
            : (leadPlanPart.tokens ?? 0);
          leadPlanPart.tokens = leadPlanTokens;
          leadPlanPart.seconds = planOutcome.seconds ?? leadPlanPart.seconds ?? 0;
          planState.leadPlanTokens = leadPlanTokens;
          planState.parts["lead-plan"].tokens = leadPlanTokens;
          planState.parts["lead-plan"].seconds = leadPlanPart.seconds;

          const effectivePlanState = runRec.stopRequested && planOutcome.state === "done"
            ? "stopped"
            : planOutcome.state;
          if (effectivePlanState !== "done") {
            const termStatus = effectivePlanState === "capped" || effectivePlanState === "stopped"
              ? effectivePlanState
              : "failed";
            const reason = termStatus === "stopped"
              ? "Stopped by user"
              : (planOutcome.error || `Enhance Large lead planning ended with ${termStatus}.`);
            leadPlanPart.status = termStatus;
            leadPlanPart.reason = reason;
            planState.parts["lead-plan"].status = termStatus;
            planState.parts["lead-plan"].reason = reason;
            await savePlanSnapshot().catch(() => {});
            // Keep failed/capped/stopped lead-plan pane open for inspection.
            return await persistTerminal(termStatus, reason);
          }

          const rawPlanResult = await readResultText({
            readTextFile,
            exec,
            resultPath: planOutcome.resultPath || `${leadPlanPart.dir}/result.txt`,
          });
          const parsedPlan = parseLargePlanAnswer(rawPlanResult, {
            runState: "done",
            planBeginTag: leadPlanPart.beginTag,
            planEndTag: leadPlanPart.endTag,
          });
          if (!parsedPlan.ok) {
            leadPlanPart.status = "failed";
            leadPlanPart.reason = parsedPlan.refusalReason;
            planState.parts["lead-plan"].status = "failed";
            planState.parts["lead-plan"].reason = parsedPlan.refusalReason;
            await savePlanSnapshot().catch(() => {});
            // Keep lead-plan pane open when plan output was malformed.
            return await persistTerminal("failed", parsedPlan.refusalReason || "Large plan output was invalid.");
          }

          // Enforce combined lead token cap across Turn 1 (plan) + Turn 2 (join) BEFORE launching gatherers!
          const remainingLeadCap = planState.cap - leadPlanTokens;
          if (remainingLeadCap <= 0) {
            const reason = `Lead reached its ${formatCompactCap(planState.cap)} token cap during planning (${leadPlanTokens}/${planState.cap}); snippet was not changed.`;
            leadPlanPart.status = "capped";
            leadPlanPart.reason = reason;
            planState.parts["lead-plan"].status = "capped";
            planState.parts["lead-plan"].reason = reason;
            await savePlanSnapshot().catch(() => {});
            // Keep lead-plan pane open because it exhausted the lead cap.
            return await persistTerminal("capped", reason);
          }

          // Lead turn 1 succeeded with budget remaining: close lead-plan pane cleanly via verified labels.
          await closePartPane({
            runId: runRec.runId,
            spaceId: origin.spaceId ?? null,
            partKey: "lead-plan",
            paneId: leadPlanPart.paneId,
          });
          leadPlanPart.status = "done";
          leadPlanPart.paneId = null;
          planState.plan = parsedPlan.plan;
          planState.phase = "gather";
          planState.parts["lead-plan"] = {
            ...planState.parts["lead-plan"],
            status: "done",
            paneId: null,
            tokens: leadPlanTokens,
          };
          for (const g of parsedPlan.plan.gatherers) {
            if (!planState.parts[g.id]) {
              planState.parts[g.id] = {
                dir: null,
                dev: null,
                ino: null,
                paneId: null,
                launched: false,
                role: g.role,
                title: g.title,
                status: "pending",
                tokens: 0,
                seconds: 0,
                beginTag: null,
                endTag: null,
                cap: planState.cap,
                reason: null,
              };
            }
            runRec.parts[g.id] = { ...planState.parts[g.id], stopFileWritten: false, findingsText: null };
          }
          const savedPlanRes = await savePlanSnapshot();
          if (!savedPlanRes.ok) {
            return await persistTerminal("failed", savedPlanRes.error || "Could not save Large plan.json.");
          }

          const phaseSave = await persistRunStatus({
            level: "large",
            spaceId: origin.spaceId ?? null,
            status: "running",
            phase: "gather",
            paneId: null,
            partPanes: { "lead-plan": null },
            tokens: runRec.tokens ?? 0,
            seconds: runRec.seconds ?? 0,
            requireRunningMatch: true,
          });
          if (phaseSave && phaseSave.ok === false) {
            if (phaseSave.code === "stopped") return await persistTerminal("stopped", "Stopped by user");
            if (phaseSave.code === "superseded" || phaseSave.code === "not-running" || phaseSave.code === "missing") {
              return { ok: false, state: phaseSave.code === "superseded" ? "superseded" : "failed", runId: runRec.runId, level: "large", error: phaseSave.error };
            }
            return await persistTerminal("failed", phaseSave.error || "Could not persist Large gather phase.");
          }
        }

        // ==================== PHASE 2: 3 concurrent gatherers ====================
        if (planState.phase === "gather") {
          runRec.phase = "gather";
          syncLargeProgress(runRec);
          onChange();

          const gatherers = Array.isArray(planState.plan?.gatherers) ? planState.plan.gatherers : [];
          if (gatherers.length !== LARGE_GATHERER_IDS.length) {
            const abortRes = await abortAndAwaitLiveParts();
            if (abortRes?.ok === false) return enterStopOnlyFallback(abortRes.error, "Stopped by user");
            return await persistTerminal("failed", "Large plan is missing its 3 gatherer definitions.");
          }

          const toPrepareAndLaunch = [];
          const toAttachLive = [];
          const alreadyTerminal = [];
          let discoveredPartsCache = null;
          const ensureDiscoveredParts = async () => {
            if (discoveredPartsCache) return discoveredPartsCache;
            discoveredPartsCache = await discoverPrivateRunParts({
              exec,
              runDir: runRec.runDir,
              runDev: runRec.runDev,
              runIno: runRec.runIno,
            });
            return discoveredPartsCache;
          };

          for (const g of gatherers) {
            const pState = planState.parts[g.id] || {
              dir: null, dev: null, ino: null, paneId: null, launched: false,
              role: g.role, title: g.title, status: "pending", tokens: 0, seconds: 0,
              beginTag: null, endTag: null, cap: planState.cap, reason: null,
            };
            planState.parts[g.id] = pState;
            const part = runRec.parts[g.id] || { ...pState, stopFileWritten: false, findingsText: null };
            runRec.parts[g.id] = part;

            if (part.dir && part.status !== "preparing") {
              const insp = await inspectExistingPartState({ partKey: g.id, part, pState });
              if (insp.kind === "error") {
                const abortRes = await abortAndAwaitLiveParts([
                  ...toAttachLive,
                  { partKey: g.id, seenLiveInitially: Boolean(part.paneId) },
                ]);
                if (abortRes?.ok === false) return enterStopOnlyFallback(abortRes.error || insp.error, "Stopped by user");
                return await persistTerminal("failed", insp.error);
              }
              if (insp.kind === "terminal" || insp.kind === "artifact-failed" || insp.kind === "vanished") {
                alreadyTerminal.push({ g, outcome: insp.outcome });
                continue;
              }
              if (insp.kind === "live") {
                toAttachLive.push({ g, seenLiveInitially: insp.seenLiveInitially, seenRunningInitially: Boolean(insp.seenRunningInitially) });
                continue;
              }
              // Part dir prepared before crash with no launch artifacts: launch it unless stopped.
              toPrepareAndLaunch.push({ g, prepared: true });
            } else {
              // On recovery, inspect verified part directories on disk independently of terminal
              // visibility so a running or artifact-bearing gatherer is NEVER rewritten or relaunched.
              if (recovered) {
                const disc = await ensureDiscoveredParts();
                if (!disc.ok || disc.planInvalid) {
                  const abortRes = await abortAndAwaitLiveParts(toAttachLive);
                  if (abortRes?.ok === false) {
                    return enterStopOnlyFallback(abortRes.error || disc.error || disc.planError, "Stopped by user");
                  }
                  return await persistTerminal("failed", disc.error || disc.planError || `Could not verify ${g.id} directory on recovery.`);
                }
                const dPart = disc.parts[g.id];
                if (dPart) {
                  let liveTerm = null;
                  if (!dPart.hasLaunchedArtifact) {
                    liveTerm = await verifyTerminalForRun({
                      runId: runRec.runId,
                      spaceId: origin.spaceId ?? null,
                      partKey: g.id,
                      paneId: part.paneId,
                      requireLive: true,
                    });
                  }
                  if (dPart.hasLaunchedArtifact || liveTerm?.address) {
                    part.dir = dPart.dir;
                    part.dev = dPart.dev;
                    part.ino = dPart.ino;
                    if (liveTerm?.address) part.paneId = liveTerm.address;
                    if (!part.beginTag || !part.endTag) {
                      const pTxt = await readResultText({ readTextFile, exec, resultPath: `${dPart.dir}/prompt.txt` });
                      const tags = extractTagsFromPrompt(pTxt, "gatherer");
                      if (tags.beginTag && tags.endTag) {
                        part.beginTag = tags.beginTag;
                        part.endTag = tags.endTag;
                      }
                    }
                    planState.parts[g.id] = {
                      ...pState,
                      dir: part.dir,
                      dev: part.dev,
                      ino: part.ino,
                      paneId: part.paneId,
                      beginTag: part.beginTag,
                      endTag: part.endTag,
                    };
                    const insp = await inspectExistingPartState({
                      partKey: g.id,
                      part,
                      pState: planState.parts[g.id],
                    });
                    if (insp.kind === "error") {
                      const abortRes = await abortAndAwaitLiveParts([
                        ...toAttachLive,
                        { partKey: g.id, seenLiveInitially: Boolean(part.paneId) },
                      ]);
                      if (abortRes?.ok === false) return enterStopOnlyFallback(abortRes.error || insp.error, "Stopped by user");
                      return await persistTerminal("failed", insp.error);
                    }
                    if (insp.kind === "live") {
                      await savePlanSnapshot().catch(() => {});
                      toAttachLive.push({ g, seenLiveInitially: insp.seenLiveInitially, seenRunningInitially: Boolean(insp.seenRunningInitially) });
                      continue;
                    }
                    if (insp.kind === "terminal" || insp.kind === "artifact-failed" || insp.kind === "vanished") {
                      await savePlanSnapshot().catch(() => {});
                      alreadyTerminal.push({ g, outcome: insp.outcome });
                      continue;
                    }
                  }
                }
              }
              toPrepareAndLaunch.push({ g, prepared: false });
            }
          }

          const toMonitor = [...toAttachLive];

          if (toPrepareAndLaunch.length > 0) {
            if (runRec.stopRequested && toMonitor.length > 0) {
              if (!runRec.stopFailed && (!runRec.stopPersisted || !runRec.stopFileWritten || hasUnstoppedPartDir(runRec))) {
                await applyStopPersistenceAndMarker({ origin, snippetId, runRec });
              }
            } else {
              const gate = await checkFreshBeforePhase(LARGE_GATHERER_IDS, { liveParts: toMonitor });
              if (!gate.proceed) return gate.result;

              const rDir = await resolveRuntimeDirectory(runRec.runtimeDir || origin.runtimeDir);
              if (!rDir) {
                const abortRes = await abortAndAwaitLiveParts(toMonitor);
                if (abortRes?.ok === false) return enterStopOnlyFallback(abortRes.error, "Stopped by user");
                return await persistTerminal("failed", "Private runtime folder is unavailable for preparing gatherers.");
              }
              runRec.runtimeDir = rDir;
              origin.runtimeDir = rDir;

              const unprepared = toPrepareAndLaunch.filter((entry) => !entry.prepared);
              if (unprepared.length > 0) {
                // Persist preparation intent in plan.json before writing part directories.
                for (const { g } of unprepared) {
                  runRec.parts[g.id].status = "preparing";
                  planState.parts[g.id] = {
                    ...planState.parts[g.id],
                    status: "preparing",
                  };
                }
                const intentSave = await savePlanSnapshot();
                if (!intentSave.ok) {
                  const abortRes = await abortAndAwaitLiveParts(toMonitor);
                  if (abortRes?.ok === false) return enterStopOnlyFallback(abortRes.error || intentSave.error, "Stopped by user");
                  return await persistTerminal("failed", intentSave.error || "Could not save Large gatherer preparation intent.");
                }
              }

              const toLaunch = [];
              for (const entry of toPrepareAndLaunch) {
                if (entry.prepared) {
                  toLaunch.push(entry);
                  continue;
                }
                const { g } = entry;
                const part = runRec.parts[g.id];
                const pState = planState.parts[g.id];
                const hadSavedTags = Boolean(part.beginTag && part.endTag);
                const gBuilt = buildLargeGathererRequest({
                  harness: planState.launch.harness,
                  spaceName: planState.spaceName,
                  cwd: planState.cwd,
                  treeRoot: planState.treeRoot,
                  snippetText: planState.baseText,
                  scratchSummary: planState.scratchSummary,
                  treeEntries: planState.treeEntries,
                  treeTruncated: planState.treeTruncated,
                  tickets: planState.tickets,
                  ticketNote: planState.ticketNote,
                  planSummary: planState.plan.summary,
                  gatherer: g,
                });
                const gReqObj = {
                  harness: planState.launch.harness,
                  mode: "large",
                  model: planState.launch.model,
                  thinking: planState.launch.thinking,
                  ...(planState.launch.account ? { account: planState.launch.account } : {}),
                  launcher: planState.launch.launcher,
                  web: g.role === "researcher",
                  token_cap: planState.cap,
                  timeout_sec: planState.timeoutSec,
                };
                const prep = await writePrivateRunPartFiles({
                  exec,
                  writeTextFile,
                  runDir: runRec.runDir,
                  runDev: runRec.runDev,
                  runIno: runRec.runIno,
                  cwd: planState.cwd,
                  partKey: g.id,
                  runtimeDir: rDir,
                  requestObj: gReqObj,
                  promptText: gBuilt.prompt,
                  stagePrefix: "enhance-g",
                  now,
                });
                if (!prep.ok) {
                  const abortRes = await abortAndAwaitLiveParts(toMonitor);
                  if (abortRes?.ok === false) return enterStopOnlyFallback(abortRes.error || prep.error, "Stopped by user");
                  return await persistTerminal("failed", prep.error || `Could not prepare ${g.id} files.`);
                }
                part.dir = prep.partDir;
                part.dev = prep.partDev;
                part.ino = prep.partIno;

                if (prep.alreadyLaunched) {
                  part.launched = true;
                  if (!hadSavedTags) {
                    const pTxt = await readResultText({ readTextFile, exec, resultPath: `${prep.partDir}/prompt.txt` });
                    const tags = extractTagsFromPrompt(pTxt, "gatherer");
                    if (tags.beginTag && tags.endTag) {
                      part.beginTag = tags.beginTag;
                      part.endTag = tags.endTag;
                    }
                  }
                  planState.parts[g.id] = {
                    ...pState,
                    dir: prep.partDir,
                    dev: prep.partDev,
                    ino: prep.partIno,
                    launched: true,
                    beginTag: part.beginTag,
                    endTag: part.endTag,
                  };
                  const adopted = await inspectExistingPartState({ partKey: g.id, part, pState: planState.parts[g.id] });
                  if (adopted.kind === "error") {
                    const abortRes = await abortAndAwaitLiveParts([
                      ...toMonitor,
                      { partKey: g.id, seenLiveInitially: Boolean(part.paneId) },
                    ]);
                    if (abortRes?.ok === false) return enterStopOnlyFallback(abortRes.error || adopted.error, "Stopped by user");
                    return await persistTerminal("failed", adopted.error);
                  }
                  if (adopted.kind === "live") {
                    toMonitor.push({ g, seenLiveInitially: adopted.seenLiveInitially, seenRunningInitially: Boolean(adopted.seenRunningInitially) });
                  } else {
                    alreadyTerminal.push({ g, outcome: adopted.outcome });
                  }
                  const adoptedSave = await savePlanSnapshot();
                  if (!adoptedSave.ok) {
                    const abortRes = await abortAndAwaitLiveParts(toMonitor);
                    if (abortRes?.ok === false) return enterStopOnlyFallback(abortRes.error || adoptedSave.error, "Stopped by user");
                    return await persistTerminal("failed", adoptedSave.error || `Could not save recovered ${g.id} metadata.`);
                  }
                  continue;
                }

                part.beginTag = gBuilt.findingsBeginTag;
                part.endTag = gBuilt.findingsEndTag;
                part.status = "pending";
                planState.parts[g.id] = {
                  ...pState,
                  dir: prep.partDir,
                  dev: prep.partDev,
                  ino: prep.partIno,
                  beginTag: gBuilt.findingsBeginTag,
                  endTag: gBuilt.findingsEndTag,
                  status: "pending",
                };
                const savedPart = await savePlanSnapshot();
                if (!savedPart.ok) {
                  const abortRes = await abortAndAwaitLiveParts(toMonitor);
                  if (abortRes?.ok === false) return enterStopOnlyFallback(abortRes.error || savedPart.error, "Stopped by user");
                  return await persistTerminal("failed", savedPart.error || `Could not save ${g.id} metadata.`);
                }
                toLaunch.push({ g, prepared: true });
              }

              if (toLaunch.length > 0) {
                const preLaunchStop = await checkLargeStopFiles(runRec, LARGE_GATHERER_IDS);
                if (!preLaunchStop.ok) {
                  const abortRes = await abortAndAwaitLiveParts(toMonitor);
                  if (abortRes?.ok === false) return enterStopOnlyFallback(abortRes.error || preLaunchStop.error, "Stopped by user");
                  return await persistTerminal("failed", preLaunchStop.error);
                }
                if (preLaunchStop.present || runRec.stopRequested) {
                  let stopApplyRes = { ok: true };
                  if (runRec.stopFailed) {
                    stopApplyRes = { ok: false, error: runRec.stopError || "Could not stop Large run." };
                  } else if (!runRec.stopPersisted || !runRec.stopFileWritten || hasUnstoppedPartDir(runRec)) {
                    stopApplyRes = await applyStopPersistenceAndMarker({ origin, snippetId, runRec });
                  }
                  const abortRes = toMonitor.length > 0
                    ? await abortAndAwaitLiveParts(toMonitor, { userStop: true })
                    : { ok: true };
                  if (!stopApplyRes?.ok || abortRes?.ok === false) {
                    return enterStopOnlyFallback(abortRes?.error || stopApplyRes?.error || runRec.stopError, "Stopped by user");
                  }
                  return await persistTerminal("stopped", "Stopped by user");
                }

                // Run descriptor-relative launch-artifact pre-flight check in deterministic order
                // right before concurrent hc run calls so no directory with launch artifacts is
                // ever relaunched and gatherer-1..3 launch synchronously in order.
                const readyToLaunch = [];
                for (const { g } of toLaunch) {
                  const pre = await inspectExistingPartState({
                    partKey: g.id,
                    part: runRec.parts[g.id],
                    pState: planState.parts[g.id],
                  });
                  if (pre.kind === "error") {
                    const abortRes = await abortAndAwaitLiveParts([
                      ...toMonitor,
                      { partKey: g.id, seenLiveInitially: Boolean(runRec.parts[g.id]?.paneId) },
                    ]);
                    if (abortRes?.ok === false) return enterStopOnlyFallback(abortRes.error || pre.error, "Stopped by user");
                    return await persistTerminal("failed", pre.error);
                  }
                  if (pre.kind === "terminal" || pre.kind === "artifact-failed" || pre.kind === "vanished") {
                    alreadyTerminal.push({ g, outcome: pre.outcome });
                  } else if (pre.kind === "live") {
                    await savePlanSnapshot().catch(() => {});
                    toMonitor.push({ g, seenLiveInitially: pre.seenLiveInitially, seenRunningInitially: Boolean(pre.seenRunningInitially) });
                  } else {
                    readyToLaunch.push({ g });
                  }
                }

                // Settle every gatherer launch independently, persist each paneId incrementally as it
                // settles, and reconcile uncertain/rejected launches (including running state.json).
                const launchOutcomes = readyToLaunch.length > 0
                  ? await Promise.all(
                      readyToLaunch.map(async ({ g }) => {
                        const res = await launchLargePartPane({
                          partKey: g.id,
                          part: runRec.parts[g.id],
                          pState: planState.parts[g.id],
                          bin,
                          phase: "gather",
                          preChecked: true,
                        });
                        return { g, ...res };
                      }),
                    )
                  : [];

                const firstPaneSaveFailed = launchOutcomes.find((lo) => lo.paneSaveFailed)?.paneSaveFailed ?? null;
                const firstPlanSaveFailed = launchOutcomes.find((lo) => lo.planSaveFailed)?.planSaveFailed ?? null;
                if (firstPaneSaveFailed || firstPlanSaveFailed) {
                  const allActiveRecords = [];
                  const seenRecordKeys = new Set();
                  for (const lo of launchOutcomes) {
                    const part = runRec.parts[lo.g.id];
                    if (part && (lo.ok || lo.launched || lo.paneId) && !seenRecordKeys.has(lo.g.id)) {
                      seenRecordKeys.add(lo.g.id);
                      allActiveRecords.push({
                        partKey: lo.g.id,
                        partDir: part.dir,
                        partDev: part.dev,
                        partIno: part.ino,
                        paneId: lo.paneId || part.paneId,
                        seenLiveInitially: Boolean(lo.seenLiveInitially || lo.paneId || part.paneId),
                        seenRunningInitially: Boolean(lo.seenRunningInitially),
                      });
                    }
                  }
                  for (const { g, seenLiveInitially, seenRunningInitially } of toMonitor) {
                    const part = runRec.parts[g.id];
                    if (part && !seenRecordKeys.has(g.id)) {
                      seenRecordKeys.add(g.id);
                      allActiveRecords.push({
                        partKey: g.id,
                        partDir: part.dir,
                        partDev: part.dev,
                        partIno: part.ino,
                        paneId: part.paneId,
                        seenLiveInitially: Boolean(seenLiveInitially || part.paneId),
                        seenRunningInitially: Boolean(seenRunningInitially),
                      });
                    }
                  }
                  return await handlePaneSaveFailure(
                    firstPaneSaveFailed || firstPlanSaveFailed,
                    allActiveRecords,
                    { closePanes: Boolean(firstPaneSaveFailed) },
                  );
                }

                for (const lo of launchOutcomes) {
                  if (lo.ok && lo.state === "reconciled-terminal") {
                    alreadyTerminal.push({ g: lo.g, outcome: lo.outcome });
                  } else if (lo.ok) {
                    toMonitor.push({
                      g: lo.g,
                      seenLiveInitially: Boolean(lo.seenLiveInitially),
                      seenRunningInitially: Boolean(lo.seenRunningInitially),
                    });
                  } else {
                    alreadyTerminal.push({
                      g: lo.g,
                      outcome: {
                        state: "failed",
                        tokens: 0,
                        seconds: 0,
                        error: lo.error,
                        resultPath: "",
                        ...(lo.stopWriteFailed || lo.unconfirmedStop
                          ? { stopWriteFailed: Boolean(lo.stopWriteFailed), unconfirmedStop: true }
                          : {}),
                      },
                    });
                  }
                }

                onChange({ reloadDir: origin.scratchDir });
              } else if (toMonitor.length > 0) {
                if (runRec.stopRequested && !runRec.stopFailed && (!runRec.stopPersisted || !runRec.stopFileWritten || hasUnstoppedPartDir(runRec))) {
                  await applyStopPersistenceAndMarker({ origin, snippetId, runRec });
                }
              }
            }
          } else if (toAttachLive.length > 0) {
            if (runRec.stopRequested && !runRec.stopFailed && (!runRec.stopPersisted || !runRec.stopFileWritten || hasUnstoppedPartDir(runRec))) {
              await applyStopPersistenceAndMarker({ origin, snippetId, runRec });
            }
          }

          const monitorSettledIds = new Set();
          let internalAbortTriggered = false;
          let internalAbortPromise = Promise.resolve();
          let unconfirmedStopError = null;

          // Dynamically check the >= 2 gatherer failure/cap threshold (or any unconfirmed/failed stop)
          // after every gatherer settles and immediately internal-abort remaining live gatherers with
          // ONLY `<partDir>/stop` (never `<runDir>/stop` or `runRec.stopRequested`).
          const maybeTriggerInternalAbort = () => {
            if (runRec.stopRequested || internalAbortTriggered || toMonitor.length === 0) {
              return Promise.resolve();
            }
            const failedOrCappedCount = gatherers.filter((gg) => {
              const p = runRec.parts[gg.id];
              return p && isTerminalPartStatus(p.status) && p.status !== "done" && !p.internalAbort;
            }).length;
            if (!unconfirmedStopError && failedOrCappedCount < 2) return Promise.resolve();

            const liveTargets = toMonitor.filter(({ g: mg }) =>
              !monitorSettledIds.has(mg.id) && !isTerminalPartStatus(runRec.parts[mg.id]?.status));
            if (liveTargets.length === 0) return Promise.resolve();

            internalAbortTriggered = true;
            const abortRequestedAt = now();
            for (const { g: mg } of liveTargets) {
              const p = runRec.parts[mg.id];
              if (p) {
                p.internalAbort = true;
                if (typeof p.abortRequestedAt !== "number") {
                  p.abortRequestedAt = abortRequestedAt;
                }
                if (planState.parts[mg.id]) planState.parts[mg.id].internalAbort = true;
              }
            }
            internalAbortPromise = (async () => {
              await Promise.all(
                liveTargets.map(async ({ g: mg }) => {
                  const p = runRec.parts[mg.id];
                  if (!p) return;
                  if (!p.dir) {
                    p.stopWriteFailed = true;
                    p.stopWriteError = p.stopWriteError || `Missing run directory for ${mg.id}; could not write stop marker.`;
                    await closePartPane({
                      runId: runRec.runId,
                      spaceId: origin.spaceId ?? null,
                      partKey: mg.id,
                      paneId: p.paneId,
                    }).catch(() => false);
                    return;
                  }
                  if (!p.stopFileWritten) {
                    const sRes = await writePrivateStopFile({
                      exec,
                      runDir: p.dir,
                      runDev: p.dev ?? null,
                      runIno: p.ino ?? null,
                    }).catch((err) => ({ ok: false, error: firstLine(err?.message ?? err) || `Could not write stop marker for ${mg.id}.` }));
                    if (sRes?.ok) {
                      p.stopFileWritten = true;
                      p.stopWriteFailed = false;
                      p.stopWriteError = null;
                      p.abortRequestedAt = now();
                    } else {
                      p.stopWriteFailed = true;
                      p.stopWriteError = sRes?.error || `Could not write stop marker for ${mg.id}.`;
                      await closePartPane({
                        runId: runRec.runId,
                        spaceId: origin.spaceId ?? null,
                        partKey: mg.id,
                        paneId: p.paneId,
                      }).catch(() => false);
                    }
                  }
                }),
              );
              await savePlanSnapshot().catch(() => {});
            })();
            return internalAbortPromise;
          };

          const processGathererOutcome = async (g, outcome) => {
            const part = runRec.parts[g.id];
            const pState = planState.parts[g.id];
            const gTokens = typeof outcome.tokens === "number" && Number.isFinite(outcome.tokens)
              ? Math.max(0, Math.floor(outcome.tokens))
              : (part.tokens ?? 0);
            part.tokens = gTokens;
            part.seconds = outcome.seconds ?? part.seconds ?? 0;
            pState.tokens = gTokens;
            pState.seconds = part.seconds;

            if (outcome.stopWriteFailed || outcome.unconfirmedStop) {
              part.unconfirmedStop = true;
              if (outcome.stopWriteFailed) {
                part.stopWriteFailed = true;
                part.stopWriteError = outcome.error || part.stopWriteError || `Could not stop ${g.id}.`;
              }
              if (!unconfirmedStopError) {
                unconfirmedStopError = outcome.error || `Could not confirm ${g.id} stopped.`;
              }
            }

            const stopCheck = await checkLargeStopFiles(runRec, [g.id]);
            const effectiveState = !stopCheck.ok || outcome.stopWriteFailed || outcome.unconfirmedStop
              ? "failed"
              : ((runRec.stopRequested && outcome.state === "done") ? "stopped" : outcome.state);

            if (effectiveState === "done") {
              const rawRes = outcome.resultPath
                ? await readResultText({ readTextFile, exec, resultPath: outcome.resultPath })
                : "";
              const parsedG = parseLargeGathererAnswer(rawRes, {
                runState: "done",
                findingsBeginTag: part.beginTag,
                findingsEndTag: part.endTag,
              });
              if (parsedG.ok) {
                part.status = "done";
                part.findingsText = parsedG.findingsText;
                part.reason = null;
                pState.status = "done";
                pState.reason = null;
                // Close succeeded pane via label verification even when paneId was null during launch.
                await closePartPane({
                  runId: runRec.runId,
                  spaceId: origin.spaceId ?? null,
                  partKey: g.id,
                  paneId: part.paneId,
                });
                part.paneId = null;
                pState.paneId = null;
              } else {
                part.status = "failed";
                part.reason = parsedG.refusalReason || `${g.id} returned invalid findings.`;
                pState.status = "failed";
                pState.reason = part.reason;
                // Keep failed gatherer pane open for inspection!
              }
            } else {
              const termSt = effectiveState === "capped" || effectiveState === "stopped" ? effectiveState : "failed";
              part.status = termSt;
              part.reason = !stopCheck.ok
                ? stopCheck.error
                : (termSt === "stopped"
                  ? (runRec.stopRequested
                    ? "Stopped by user"
                    : (part.internalAbort
                      ? "Stopped early after sibling gatherer failures"
                      : (outcome.error || `${g.id} was stopped.`)))
                  : (outcome.error || `${g.id} ended with ${termSt}.`));
              pState.status = termSt;
              pState.reason = part.reason;
              // Keep failed/capped/stopped gatherer pane open!
            }
            syncLargeProgress(runRec);
            onChange();
            maybeTriggerInternalAbort();
            await savePlanSnapshot().catch(() => {});
          };

          // Process already-terminal gatherers first, then monitor all live gatherers concurrently!
          for (const item of alreadyTerminal) {
            await processGathererOutcome(item.g, item.outcome);
          }

          if (runRec.stopRequested && toMonitor.length > 0) {
            if (!runRec.stopFailed && (!runRec.stopPersisted || !runRec.stopFileWritten || hasUnstoppedPartDir(runRec))) {
              await applyStopPersistenceAndMarker({ origin, snippetId, runRec });
            }
          } else {
            await maybeTriggerInternalAbort();
          }

          if (toMonitor.length > 0) {
            await Promise.all(
              toMonitor.map(async ({ g, seenLiveInitially, seenRunningInitially }) => {
                const outcome = await monitorLargePart({
                  origin,
                  runRec,
                  partKey: g.id,
                  seenLiveInitially,
                  seenRunningInitially: Boolean(seenRunningInitially),
                });
                monitorSettledIds.add(g.id);
                await processGathererOutcome(g, outcome);
              }),
            );
          }
          await internalAbortPromise;

          const unconfirmedGatherer = gatherers.find((g) => {
            const p = runRec.parts[g.id];
            return Boolean(p?.unconfirmedStop || p?.stopWriteFailed);
          });
          if (unconfirmedStopError || unconfirmedGatherer) {
            await abortAndAwaitLiveParts(null, { userStop: Boolean(runRec.stopRequested) }).catch(() => {});
            const uPart = unconfirmedGatherer ? runRec.parts[unconfirmedGatherer.id] : null;
            const err = unconfirmedStopError
              || uPart?.stopWriteError
              || uPart?.reason
              || `Could not confirm ${unconfirmedGatherer?.id || "gatherer"} stopped.`;
            return enterStopOnlyFallback(err, "Stopped by user");
          }

          const stopAfterGather = await checkLargeStopFiles(runRec, LARGE_GATHERER_IDS);
          if (!stopAfterGather.ok) {
            return await persistTerminal("failed", stopAfterGather.error);
          }
          if (stopAfterGather.present || runRec.stopRequested) {
            return await persistTerminal("stopped", "Stopped by user");
          }

          // Evaluate partial-failure rule: 3/3 or 2/3 succeeded -> proceed to Lead turn 2; <2 -> fail/cap!
          const succeededGatherers = [];
          const failedGatherers = [];
          for (const g of gatherers) {
            const p = runRec.parts[g.id];
            if (p?.status === "done") succeededGatherers.push(g);
            else failedGatherers.push({ g, part: p });
          }

          if (succeededGatherers.length < 2) {
            const triggeringFailures = failedGatherers.filter((f) => !f.part?.internalAbort);
            const rootFailures = triggeringFailures.length > 0 ? triggeringFailures : failedGatherers;
            const allStopped = rootFailures.length > 0 && rootFailures.every((f) => f.part?.status === "stopped");
            const allCapped = rootFailures.length > 0 && rootFailures.every((f) => f.part?.status === "capped");
            const termStatus = allStopped ? "stopped" : (allCapped ? "capped" : "failed");
            const summary = failedGatherers
              .map((f) => `${f.g.id}: ${f.part?.internalAbort ? "aborted" : (f.part?.status || "failed")}`)
              .join("; ");
            const reason = termStatus === "stopped"
              ? "Stopped by user"
              : (termStatus === "capped"
                ? `${rootFailures.length} of ${gatherers.length} gatherers reached token cap (${summary}); snippet was not changed.`
                : `${failedGatherers.length} of ${gatherers.length} gatherers did not finish (${summary}); snippet was not changed.`);
            // Do NOT launch Lead turn 2; leave failed/capped gatherer panes open!
            return await persistTerminal(termStatus, reason);
          }

          planState.phase = "join";
          const savedJoinPhase = await savePlanSnapshot();
          if (!savedJoinPhase.ok) {
            return await persistTerminal("failed", savedJoinPhase.error || "Could not save Large join phase.");
          }
          const joinPhaseSave = await persistRunStatus({
            level: "large",
            spaceId: origin.spaceId ?? null,
            status: "running",
            phase: "join",
            paneId: firstOpenPaneId(runRec),
            partPanes: openPartPanesMap(runRec),
            replacePartPanes: true,
            tokens: runRec.tokens ?? 0,
            seconds: runRec.seconds ?? 0,
            requireRunningMatch: true,
          });
          if (joinPhaseSave && joinPhaseSave.ok === false) {
            if (joinPhaseSave.code === "stopped") return await persistTerminal("stopped", "Stopped by user");
            if (joinPhaseSave.code === "superseded" || joinPhaseSave.code === "not-running" || joinPhaseSave.code === "missing") {
              return { ok: false, state: joinPhaseSave.code === "superseded" ? "superseded" : "failed", runId: runRec.runId, level: "large", error: joinPhaseSave.error };
            }
            return await persistTerminal("failed", joinPhaseSave.error || "Could not persist Large join phase.");
          }
        }

        // ==================== PHASE 3: lead-join ====================
        if (planState.phase === "join") {
          runRec.phase = "join";
          syncLargeProgress(runRec);
          onChange();

          const remainingLeadCap = planState.cap - (planState.leadPlanTokens || 0);
          if (remainingLeadCap <= 0) {
            const reason = `Lead reached its ${formatCompactCap(planState.cap)} token cap before joining (${planState.leadPlanTokens}/${planState.cap}); snippet was not changed.`;
            return await persistTerminal("capped", reason);
          }

          let joinPart = runRec.parts["lead-join"] || planState.parts["lead-join"] || null;
          let joinOutcome = null;

          // On recovery, inspect verified lead-join directory on disk independently of terminal
          // visibility so an already-launched lead-join is adopted without rewriting or relaunching.
          if (recovered && (!joinPart?.dir || joinPart?.status === "preparing")) {
            const disc = await discoverPrivateRunParts({
              exec,
              runDir: runRec.runDir,
              runDev: runRec.runDev,
              runIno: runRec.runIno,
            });
            if (!disc.ok || disc.planInvalid) {
              const abortRes = await abortAndAwaitLiveParts(null, { userStop: false });
              if (abortRes?.ok === false) {
                return enterStopOnlyFallback(abortRes.error || disc.error || disc.planError, "Stopped by user");
              }
              return await persistTerminal("failed", disc.error || disc.planError || "Could not verify lead-join directory on recovery.");
            }
            const dJoin = disc.parts["lead-join"];
            if (dJoin) {
              const liveJoinRecover = await verifyTerminalForRun({
                runId: runRec.runId,
                spaceId: origin.spaceId ?? null,
                partKey: "lead-join",
                paneId: joinPart?.paneId ?? null,
                requireLive: true,
              });
              if (dJoin.hasLaunchedArtifact || liveJoinRecover?.address) {
                const pTxt = await readResultText({ readTextFile, exec, resultPath: `${dJoin.dir}/prompt.txt` });
                const tags = extractTagsFromPrompt(pTxt, "join");
                joinPart = {
                  ...(joinPart || {}),
                  dir: dJoin.dir,
                  dev: dJoin.dev,
                  ino: dJoin.ino,
                  paneId: liveJoinRecover?.address ?? joinPart?.paneId ?? null,
                  launched: true,
                  role: "lead",
                  status: "running",
                  tokens: joinPart?.tokens ?? 0,
                  seconds: joinPart?.seconds ?? 0,
                  snippetBeginTag: joinPart?.snippetBeginTag || tags.snippetBeginTag || runRec.snippetBeginTag,
                  snippetEndTag: joinPart?.snippetEndTag || tags.snippetEndTag || runRec.snippetEndTag,
                  packetBeginTag: joinPart?.packetBeginTag || tags.packetBeginTag || runRec.packetBeginTag,
                  packetEndTag: joinPart?.packetEndTag || tags.packetEndTag || runRec.packetEndTag,
                  cap: remainingLeadCap,
                  reason: null,
                  stopFileWritten: Boolean(joinPart?.stopFileWritten),
                };
                runRec.parts["lead-join"] = joinPart;
                planState.parts["lead-join"] = { ...joinPart };
                delete planState.parts["lead-join"].stopFileWritten;
                if (joinPart.snippetBeginTag) runRec.snippetBeginTag = joinPart.snippetBeginTag;
                if (joinPart.snippetEndTag) runRec.snippetEndTag = joinPart.snippetEndTag;
                if (joinPart.packetBeginTag) runRec.packetBeginTag = joinPart.packetBeginTag;
                if (joinPart.packetEndTag) runRec.packetEndTag = joinPart.packetEndTag;
                await savePlanSnapshot().catch(() => {});
              }
            }
          }

          if (joinPart?.dir && joinPart.status !== "preparing") {
            runRec.parts["lead-join"] = joinPart;
            if (!planState.parts["lead-join"]) {
              planState.parts["lead-join"] = { ...joinPart };
              delete planState.parts["lead-join"].stopFileWritten;
            }
            const joinInsp = await inspectExistingPartState({
              partKey: "lead-join",
              part: joinPart,
              pState: planState.parts["lead-join"],
            });
            if (joinInsp.kind === "error") {
              const abortRes = await abortAndAwaitLiveParts(
                [{ partKey: "lead-join", seenLiveInitially: Boolean(joinPart.paneId) }],
                { userStop: false },
              );
              if (abortRes?.ok === false) {
                return enterStopOnlyFallback(abortRes.error || joinInsp.error, "Stopped by user");
              }
              return await persistTerminal("failed", joinInsp.error);
            }
            if (joinInsp.kind === "terminal") {
              joinOutcome = joinInsp.outcome;
            } else if (joinInsp.kind === "live") {
              syncLargeProgress(runRec);
              await savePlanSnapshot().catch(() => {});
              if (runRec.stopRequested && !runRec.stopFailed && (!runRec.stopPersisted || !runRec.stopFileWritten || hasUnstoppedPartDir(runRec))) {
                await applyStopPersistenceAndMarker({ origin, snippetId, runRec });
              }
              onChange();
              joinOutcome = await monitorLargePart({
                origin,
                runRec,
                partKey: "lead-join",
                seenLiveInitially: joinInsp.seenLiveInitially,
                seenRunningInitially: Boolean(joinInsp.seenRunningInitially),
              });
            } else if (joinInsp.kind === "artifact-failed") {
              await savePlanSnapshot().catch(() => {});
              if (joinInsp.outcome?.stopWriteFailed || joinInsp.outcome?.unconfirmedStop) {
                return enterStopOnlyFallback(joinInsp.outcome.error, "Stopped by user");
              }
              const stopCheck = await checkLargeStopFiles(runRec, ["lead-join"]);
              if (!stopCheck.ok) return await persistTerminal("failed", stopCheck.error);
              const wasStopped = Boolean(runRec.stopRequested);
              return await persistTerminal(
                wasStopped ? "stopped" : "failed",
                wasStopped ? "Stopped by user" : joinInsp.outcome.error,
              );
            } else if (joinInsp.kind === "vanished") {
              const stopCheck = await checkLargeStopFiles(runRec, ["lead-join"]);
              if (!stopCheck.ok) return await persistTerminal("failed", stopCheck.error);
              const wasStopped = Boolean(runRec.stopRequested);
              return await persistTerminal(
                wasStopped ? "stopped" : "failed",
                wasStopped ? "Stopped by user" : "Lead joining pane ended before completion",
              );
            }
          }

          if (!joinOutcome) {
            const gate = await checkFreshBeforePhase(["lead-join"]);
            if (!gate.proceed) return gate.result;

            let adoptedAlreadyLaunched = false;
            if (!joinPart?.dir || joinPart.status === "preparing") {
              const hadSavedJoinTags = Boolean(
                joinPart?.snippetBeginTag
                && joinPart?.snippetEndTag
                && joinPart?.packetBeginTag
                && joinPart?.packetEndTag,
              );

              // Persist lead-join preparation intent before creating/writing its part directory.
              planState.parts["lead-join"] = {
                ...(planState.parts["lead-join"] || {}),
                role: "lead",
                status: "preparing",
                cap: remainingLeadCap,
              };
              const joinIntentSave = await savePlanSnapshot();
              if (!joinIntentSave.ok) {
                return await persistTerminal("failed", joinIntentSave.error || "Could not save lead-join preparation intent.");
              }

              // Gather findings from memory or from each succeeded gatherer's result.txt on disk (restart recovery!).
              const gatherers = Array.isArray(planState.plan?.gatherers) ? planState.plan.gatherers : [];
              const gathererResults = [];
              for (const g of gatherers) {
                const p = runRec.parts[g.id] || planState.parts[g.id];
                if (p?.status === "done") {
                  let findingsText = p.findingsText;
                  if (typeof findingsText !== "string" || !findingsText.trim()) {
                    const rawRes = p.dir
                      ? await readResultText({ readTextFile, exec, resultPath: `${p.dir}/result.txt` })
                      : "";
                    const reparsed = parseLargeGathererAnswer(rawRes, {
                      runState: "done",
                      findingsBeginTag: p.beginTag,
                      findingsEndTag: p.endTag,
                    });
                    findingsText = reparsed.ok ? reparsed.findingsText : "";
                  }
                  gathererResults.push({
                    id: g.id,
                    role: g.role,
                    title: g.title,
                    status: findingsText ? "done" : "failed",
                    findingsText,
                    reason: findingsText ? null : "Gatherer findings could not be read",
                  });
                } else {
                  gathererResults.push({
                    id: g.id,
                    role: g.role,
                    title: g.title,
                    status: p?.status || "failed",
                    findingsText: null,
                    reason: p?.reason || `Ended with ${p?.status || "failed"}`,
                  });
                }
              }

              const usableCount = gathererResults.filter((r) => r.status === "done").length;
              if (usableCount < 2) {
                return await persistTerminal("failed", "Fewer than 2 gatherers produced usable findings; snippet was not changed.");
              }

              const joinBuilt = buildLargeJoinRequest({
                harness: planState.launch.harness,
                spaceName: planState.spaceName,
                cwd: planState.cwd,
                treeRoot: planState.treeRoot,
                snippetText: planState.baseText,
                scratchSummary: planState.scratchSummary,
                treeEntries: planState.treeEntries,
                treeTruncated: planState.treeTruncated,
                tickets: planState.tickets,
                ticketNote: planState.ticketNote,
                packetPath: planState.packetPath,
                plan: planState.plan,
                gathererResults,
              });

              const rDir = await resolveRuntimeDirectory(runRec.runtimeDir || origin.runtimeDir);
              if (!rDir) {
                return await persistTerminal("failed", "Private runtime folder is unavailable for preparing lead-join.");
              }
              runRec.runtimeDir = rDir;
              origin.runtimeDir = rDir;

              const joinReqObj = {
                harness: planState.launch.harness,
                mode: "large",
                model: planState.launch.model,
                thinking: planState.launch.thinking,
                ...(planState.launch.account ? { account: planState.launch.account } : {}),
                launcher: planState.launch.launcher,
                web: false,
                token_cap: remainingLeadCap,
                timeout_sec: planState.timeoutSec,
              };
              const prepJoin = await writePrivateRunPartFiles({
                exec,
                writeTextFile,
                runDir: runRec.runDir,
                runDev: runRec.runDev,
                runIno: runRec.runIno,
                cwd: planState.cwd,
                partKey: "lead-join",
                runtimeDir: rDir,
                requestObj: joinReqObj,
                promptText: joinBuilt.prompt,
                stagePrefix: "enhance-j",
                now,
              });
              if (!prepJoin.ok) {
                return await persistTerminal("failed", prepJoin.error || "Could not prepare lead-join files.");
              }

              if (prepJoin.alreadyLaunched) {
                adoptedAlreadyLaunched = true;
                let snippetBeginTag = hadSavedJoinTags ? joinPart.snippetBeginTag : null;
                let snippetEndTag = hadSavedJoinTags ? joinPart.snippetEndTag : null;
                let packetBeginTag = hadSavedJoinTags ? joinPart.packetBeginTag : null;
                let packetEndTag = hadSavedJoinTags ? joinPart.packetEndTag : null;
                if (!snippetBeginTag || !snippetEndTag || !packetBeginTag || !packetEndTag) {
                  const pTxt = await readResultText({ readTextFile, exec, resultPath: `${prepJoin.partDir}/prompt.txt` });
                  const tags = extractTagsFromPrompt(pTxt, "join");
                  snippetBeginTag = snippetBeginTag || tags.snippetBeginTag || runRec.snippetBeginTag;
                  snippetEndTag = snippetEndTag || tags.snippetEndTag || runRec.snippetEndTag;
                  packetBeginTag = packetBeginTag || tags.packetBeginTag || runRec.packetBeginTag;
                  packetEndTag = packetEndTag || tags.packetEndTag || runRec.packetEndTag;
                }
                joinPart = {
                  ...(joinPart || {}),
                  dir: prepJoin.partDir,
                  dev: prepJoin.partDev,
                  ino: prepJoin.partIno,
                  paneId: joinPart?.paneId ?? null,
                  launched: true,
                  role: "lead",
                  status: joinPart?.status && joinPart.status !== "preparing" ? joinPart.status : "running",
                  tokens: joinPart?.tokens ?? 0,
                  seconds: joinPart?.seconds ?? 0,
                  snippetBeginTag,
                  snippetEndTag,
                  packetBeginTag,
                  packetEndTag,
                  cap: remainingLeadCap,
                  reason: null,
                  stopFileWritten: Boolean(joinPart?.stopFileWritten),
                };
                runRec.parts["lead-join"] = joinPart;
                planState.parts["lead-join"] = { ...joinPart };
                delete planState.parts["lead-join"].stopFileWritten;
                if (snippetBeginTag) runRec.snippetBeginTag = snippetBeginTag;
                if (snippetEndTag) runRec.snippetEndTag = snippetEndTag;
                if (packetBeginTag) runRec.packetBeginTag = packetBeginTag;
                if (packetEndTag) runRec.packetEndTag = packetEndTag;

                const adopted = await inspectExistingPartState({
                  partKey: "lead-join",
                  part: joinPart,
                  pState: planState.parts["lead-join"],
                });
                if (adopted.kind === "error") {
                  const abortRes = await abortAndAwaitLiveParts([{ partKey: "lead-join", seenLiveInitially: false }]);
                  if (abortRes?.ok === false) return enterStopOnlyFallback(abortRes.error || adopted.error, "Stopped by user");
                  return await persistTerminal("failed", adopted.error);
                }
                const savedAdoptedJoin = await savePlanSnapshot();
                if (!savedAdoptedJoin.ok) {
                  if (adopted.kind === "live") {
                    const abortRes = await abortAndAwaitLiveParts([{
                      partKey: "lead-join",
                      seenLiveInitially: adopted.seenLiveInitially,
                      seenRunningInitially: Boolean(adopted.seenRunningInitially),
                    }]);
                    if (abortRes?.ok === false) {
                      return enterStopOnlyFallback(abortRes.error || savedAdoptedJoin.error, "Stopped by user");
                    }
                  }
                  return await persistTerminal("failed", savedAdoptedJoin.error || "Could not save recovered lead-join metadata.");
                }

                if (adopted.kind === "terminal") {
                  joinOutcome = adopted.outcome;
                } else if (adopted.kind === "live") {
                  syncLargeProgress(runRec);
                  if (runRec.stopRequested && !runRec.stopFailed && (!runRec.stopPersisted || !runRec.stopFileWritten || hasUnstoppedPartDir(runRec))) {
                    await applyStopPersistenceAndMarker({ origin, snippetId, runRec });
                  }
                  onChange();
                  joinOutcome = await monitorLargePart({
                    origin,
                    runRec,
                    partKey: "lead-join",
                    seenLiveInitially: adopted.seenLiveInitially,
                    seenRunningInitially: Boolean(adopted.seenRunningInitially),
                  });
                } else {
                  if (adopted.outcome?.stopWriteFailed || adopted.outcome?.unconfirmedStop) {
                    return enterStopOnlyFallback(adopted.outcome.error, "Stopped by user");
                  }
                  const stopCheck = await checkLargeStopFiles(runRec, ["lead-join"]);
                  if (!stopCheck.ok) return await persistTerminal("failed", stopCheck.error);
                  const wasStopped = Boolean(runRec.stopRequested);
                  return await persistTerminal(
                    wasStopped ? "stopped" : "failed",
                    wasStopped ? "Stopped by user" : (adopted.outcome?.error || "Lead joining pane ended before completion"),
                  );
                }
              } else {
                joinPart = {
                  dir: prepJoin.partDir,
                  dev: prepJoin.partDev,
                  ino: prepJoin.partIno,
                  paneId: null,
                  launched: false,
                  role: "lead",
                  status: "pending",
                  tokens: 0,
                  seconds: 0,
                  snippetBeginTag: joinBuilt.snippetBeginTag,
                  snippetEndTag: joinBuilt.snippetEndTag,
                  packetBeginTag: joinBuilt.packetBeginTag,
                  packetEndTag: joinBuilt.packetEndTag,
                  cap: remainingLeadCap,
                  reason: null,
                  stopFileWritten: false,
                };
                runRec.parts["lead-join"] = joinPart;
                planState.parts["lead-join"] = { ...joinPart };
                delete planState.parts["lead-join"].stopFileWritten;
                runRec.snippetBeginTag = joinBuilt.snippetBeginTag;
                runRec.snippetEndTag = joinBuilt.snippetEndTag;
                runRec.packetBeginTag = joinBuilt.packetBeginTag;
                runRec.packetEndTag = joinBuilt.packetEndTag;

                const savedJoinMeta = await savePlanSnapshot();
                if (!savedJoinMeta.ok) {
                  return await persistTerminal("failed", savedJoinMeta.error || "Could not save lead-join metadata.");
                }
              }
            }

            if (!adoptedAlreadyLaunched && !joinOutcome) {
              const preJoinStop = await checkLargeStopFiles(runRec, ["lead-join"]);
              if (!preJoinStop.ok) return await persistTerminal("failed", preJoinStop.error);
              if (preJoinStop.present || runRec.stopRequested) {
                let stopApplyRes = { ok: true };
                if (runRec.stopFailed) {
                  stopApplyRes = { ok: false, error: runRec.stopError || "Could not stop Large run." };
                } else if (!runRec.stopPersisted || !runRec.stopFileWritten || hasUnstoppedPartDir(runRec)) {
                  stopApplyRes = await applyStopPersistenceAndMarker({ origin, snippetId, runRec });
                }
                if (!stopApplyRes?.ok) {
                  return enterStopOnlyFallback(stopApplyRes?.error || runRec.stopError, "Stopped by user");
                }
                return await persistTerminal("stopped", "Stopped by user");
              }

              const joinLaunch = await launchLargePartPane({
                partKey: "lead-join",
                part: joinPart,
                pState: planState.parts["lead-join"],
                bin,
                phase: "join",
              });
              if (joinLaunch.paneSaveFailed || joinLaunch.planSaveFailed) {
                return await handlePaneSaveFailure(
                  joinLaunch.paneSaveFailed || joinLaunch.planSaveFailed,
                  [{
                    partKey: "lead-join",
                    partDir: joinPart.dir,
                    partDev: joinPart.dev,
                    partIno: joinPart.ino,
                    paneId: joinLaunch.paneId,
                    seenLiveInitially: Boolean(joinLaunch.seenLiveInitially || joinLaunch.paneId),
                    seenRunningInitially: Boolean(joinLaunch.seenRunningInitially),
                  }],
                  { closePanes: Boolean(joinLaunch.paneSaveFailed) },
                );
              }
              if (!joinLaunch.ok) {
                if (joinLaunch.stopWriteFailed || joinLaunch.unconfirmedStop) {
                  return enterStopOnlyFallback(joinLaunch.error, "Stopped by user");
                }
                return await persistTerminal("failed", joinLaunch.error || "herdr-core did not start the Enhance Large lead-join pane.");
              }

              if (joinLaunch.state === "reconciled-terminal") {
                joinOutcome = joinLaunch.outcome;
              } else {
                joinOutcome = await monitorLargePart({
                  origin,
                  runRec,
                  partKey: "lead-join",
                  seenLiveInitially: Boolean(joinLaunch.seenLiveInitially),
                  seenRunningInitially: Boolean(joinLaunch.seenRunningInitially),
                });
              }
            }
          }

          // ==================== FINALIZE LEAD-JOIN ====================
          if (joinOutcome?.stopWriteFailed || joinOutcome?.unconfirmedStop) {
            joinPart.status = "failed";
            joinPart.reason = joinOutcome.error || "Could not confirm lead-join stopped.";
            planState.parts["lead-join"].status = "failed";
            planState.parts["lead-join"].reason = joinPart.reason;
            await savePlanSnapshot().catch(() => {});
            return enterStopOnlyFallback(joinPart.reason, "Stopped by user");
          }

          const stopAfterJoin = await checkLargeStopFiles(runRec, ["lead-join"]);
          const stopCheckError = stopAfterJoin.ok === false
            ? (stopAfterJoin.error || "Could not verify run stop marker.")
            : null;

          const joinTokens = typeof joinOutcome.tokens === "number" && Number.isFinite(joinOutcome.tokens)
            ? Math.max(0, Math.floor(joinOutcome.tokens))
            : (joinPart.tokens ?? 0);
          joinPart.tokens = joinTokens;
          joinPart.seconds = joinOutcome.seconds ?? joinPart.seconds ?? 0;
          planState.parts["lead-join"].tokens = joinTokens;
          planState.parts["lead-join"].seconds = joinPart.seconds;
          syncLargeProgress(runRec);

          const leadTotalTokens = (planState.leadPlanTokens || 0) + joinTokens;
          const leadExceededCombinedCap = joinOutcome.state === "done" && leadTotalTokens > planState.cap;

          const stopAfterReads = Boolean(runRec.stopRequested);
          const rawStateName = stopCheckError
            ? "failed"
            : (leadExceededCombinedCap ? "capped" : (joinOutcome.state || (stopAfterReads ? "stopped" : "failed")));
          const stateName = stopAfterReads && rawStateName === "done" ? "stopped" : rawStateName;
          const stateError = stopCheckError
            || (leadExceededCombinedCap
              ? `Lead reached its ${formatCompactCap(planState.cap)} combined token cap (${leadTotalTokens}/${planState.cap}); snippet was not changed.`
              : (stopAfterReads && rawStateName === "done"
                ? "Stopped by user"
                : (joinOutcome.error || null)));

          const rawJoinResult = await readResultText({
            readTextFile,
            exec,
            resultPath: joinOutcome.resultPath || `${joinPart.dir}/result.txt`,
          });
          const parsed = parseMediumAnswer(rawJoinResult, {
            runState: stateName,
            snippetBeginTag: joinPart.snippetBeginTag || runRec.snippetBeginTag,
            snippetEndTag: joinPart.snippetEndTag || runRec.snippetEndTag,
            packetBeginTag: joinPart.packetBeginTag || runRec.packetBeginTag,
            packetEndTag: joinPart.packetEndTag || runRec.packetEndTag,
            packetPath: planState.packetPath,
            fallbackRole: null,
          });

          if (!runRec.stopRequested && !stopCheckError && stateName === "done" && parsed.ok) {
            const fresh = await inspectFreshRunState(origin, snippetId, runRec.runId, {
              persistedStart: runRec.persistedStart,
            });
            if (fresh.action === "already-delivered") {
              await closePartPane({
                runId: runRec.runId,
                spaceId: origin.spaceId ?? null,
                partKey: "lead-join",
                paneId: joinPart.paneId,
              });
              joinPart.paneId = null;
              return {
                ok: true,
                state: "done",
                runId: runRec.runId,
                runDir: runRec.runDir,
                level: "large",
                packetPath: fresh.packetPath || planState.packetPath,
                mode: null,
                createdId: null,
                alreadyDelivered: true,
              };
            }
            if (fresh.action === "stopped" || runRec.stopRequested) {
              runRec.stopRequested = true;
              return await persistTerminal("stopped", fresh.reason || "Stopped by user", {
                alreadyTerminal: Boolean(fresh.alreadyTerminal),
              });
            }
            if (fresh.action === "superseded") {
              return { ok: false, state: "superseded", runId: runRec.runId, level: "large", error: fresh.error };
            }
            if (fresh.action === "not-running") {
              return {
                ok: fresh.status === "capped",
                state: fresh.status || "failed",
                runId: runRec.runId,
                level: "large",
                error: fresh.reason,
              };
            }
            if (fresh.action === "error") {
              return {
                ok: false,
                state: "failed",
                stale: Boolean(fresh.stale),
                runId: runRec.runId,
                level: "large",
                error: fresh.error,
              };
            }

            runRec.applying = true;
            runRec.phase = "applying";
            syncLargeProgress(runRec);
            onChange();

            const rDir = await resolveRuntimeDirectory(runRec.runtimeDir || origin.runtimeDir);
            if (!rDir) {
              return await persistTerminal("failed", "Private runtime folder is unavailable for writing packet.");
            }

            const preferredFileName = planState.packetFileName
              || buildPacketFileName(planState.baseText || snippetId, runRec.startedAt);
            const packetRes = await writePacketWithRetry({
              scratchDir: origin.scratchDir,
              runtimeDir: rDir,
              preferredFileName,
              runId: runRec.runId,
              content: parsed.packetMarkdown,
              allowExisting: allowExistingPacket,
            });
            if (!packetRes.ok) {
              return await persistTerminal("failed", packetRes.error || "Could not write Large packet file.");
            }

            const finalPacketPath = packetRes.packetPath;
            const finalSnippetText = ensureFinalPacketLine(parsed.snippetText, finalPacketPath, {
              plannedPacketPath: planState.packetPath || "",
              maxSnippetChars: MAX_SNIPPET_CHARS,
            });

            const checkLiveDraft = () => (typeof hasLiveDraft === "function"
              ? Boolean(hasLiveDraft({ dir: origin.scratchDir, spaceKey: origin.spaceKey, snippetId }))
              : false);

            const activeStore = resolveStore();
            const finishRes = activeStore && typeof activeStore.mutate === "function"
              ? await activeStore.mutate({
                  dir: origin.scratchDir,
                  spaceKey: origin.spaceKey,
                  spaceName: origin.spaceName,
                  op: {
                    type: "enhance-finish",
                    id: snippetId,
                    runId: runRec.runId,
                    level: "large",
                    role: null,
                    enhancedText: finalSnippetText,
                    ...(typeof planState.baseText === "string" ? { baseText: planState.baseText } : {}),
                    ...(runRec.baseHash ? { baseHash: runRec.baseHash, baseLen: runRec.baseLen } : {}),
                    editedLocally: checkLiveDraft(),
                    tokens: runRec.tokens ?? 0,
                    seconds: runRec.seconds ?? 0,
                    cap: planState.cap,
                    packetPath: finalPacketPath,
                    finishedAt: now(),
                  },
                  prepareOp: (baseOp) => ({
                    ...baseOp,
                    editedLocally: baseOp.editedLocally === true || checkLiveDraft(),
                  }),
                })
              : { ok: true, mode: "replaced" };

            if (!finishRes.ok) {
              if (finishRes.code === "stopped") {
                return await persistTerminal("stopped", "Stopped by user");
              }
              if (finishRes.code === "superseded" || finishRes.code === "not-running") {
                return {
                  ok: false,
                  state: finishRes.code === "superseded" ? "superseded" : "failed",
                  runId: runRec.runId,
                  level: "large",
                  error: finishRes.error,
                };
              }
              return await persistTerminal("failed", finishRes.error || "Could not save Enhance Large result.");
            }

            await closePartPane({
              runId: runRec.runId,
              spaceId: origin.spaceId ?? null,
              partKey: "lead-join",
              paneId: joinPart.paneId,
            });
            joinPart.status = "done";
            joinPart.paneId = null;
            planState.parts["lead-join"].status = "done";
            planState.parts["lead-join"].paneId = null;
            await savePlanSnapshot().catch(() => {});

            return {
              ok: true,
              state: "done",
              runId: runRec.runId,
              runDir: runRec.runDir,
              level: "large",
              packetPath: finalPacketPath,
              mode: finishRes.mode ?? null,
              createdId: finishRes.createdId ?? null,
              alreadyDelivered: finishRes.alreadyDelivered === true,
              tokens: runRec.tokens ?? 0,
              seconds: runRec.seconds ?? 0,
            };
          }

          const terminalStatus = stateName === "capped" || stateName === "stopped" ? stateName : "failed";
          const reason = stateName === "done"
            ? (parsed.refusalReason || "Large digest response was invalid; snippet was not changed.")
            : (stateError || parsed.refusalReason || `Enhance Large ended with ${terminalStatus}.`);
          joinPart.status = terminalStatus;
          joinPart.reason = reason;
          planState.parts["lead-join"].status = terminalStatus;
          planState.parts["lead-join"].reason = reason;
          await savePlanSnapshot().catch(() => {});
          // Keep lead-join pane open on capped/stopped/failed!
          return await persistTerminal(terminalStatus, reason);
        }

        return await persistTerminal("failed", `Unknown Large phase: ${String(planState.phase)}`);
      } catch (error) {
        const msg = firstLine(error?.message ?? error) || "Enhance Large failed unexpectedly.";
        // Safety net: stop and await all live parts before persisting terminal status and clearing Stop controls.
        const abortRes = await abortAndAwaitLiveParts(null, { userStop: Boolean(runRec.stopRequested) }).catch((e) => ({
          ok: false,
          error: firstLine(e?.message ?? e) || msg,
        }));
        if (abortRes?.ok === false) {
          return enterStopOnlyFallback(abortRes.error || msg, "Stopped by user");
        }
        return await persistTerminal("failed", msg);
      } finally {
        if (!runRec.stopOnlyFallback) {
          const rt = runtimeOf(origin.spaceKey);
          if (rt.activeRuns.get(snippetId) === runRec) {
            rt.activeRuns.delete(snippetId);
          }
          recoveringRunIds.delete(runRec.runId);
        }
        onChange({ reloadDir: origin.scratchDir });
      }
    };

    runRec.finalPromise = executePipeline();
    return runRec.finalPromise;
  }

  async function start({ snippetId, level = "small", spaceKey: requestedKey = null } = {}) {
    const guard = requireActiveLocalSpace(requestedKey);
    if (!guard.ok) return guard;
    const { ctx } = guard;

    const failStart = (errorMsg) => {
      const targetRt = runtimeOf(ctx.spaceKey);
      targetRt.error = errorMsg;
      onChange();
      return { ok: false, error: errorMsg };
    };

    if (typeof snippetId !== "string" || !snippetId) {
      return failStart("Missing snippet id.");
    }
    if (level !== "small" && level !== "medium" && level !== "large") {
      return failStart(`Invalid Enhance level: ${String(level)}`);
    }

    const origin = {
      spaceId: ctx.space,
      spaceKey: ctx.spaceKey,
      spaceName: ctx.spaceName || ctx.space || ctx.spaceKey,
      scratchDir: ctx.scratchDir,
      cwd: ctx.cwd,
      treeRoot: ctx.treeRoot || ctx.cwd,
      runtimeDir: ctx.runtimeDir || null,
      modelChoice: ctx.modelChoice ?? DEFAULT_MODEL_CHOICE,
      caps: normalizeCaps(ctx.caps ?? DEFAULT_CAPS),
      machineModels: ctx.machineModels ?? null,
    };

    if (typeof origin.scratchDir !== "string" || !origin.scratchDir.startsWith("/")) {
      return failStart("Scratch folder is not configured.");
    }
    if (typeof origin.cwd !== "string" || !origin.cwd.startsWith("/")) {
      return failStart("Workspace folder is unavailable.");
    }

    const rt = runtimeOf(origin.spaceKey);
    // Gate new starts until any in-flight initial recovery inventory for this space finishes.
    if (hasPendingRecovery(origin.scratchDir, origin.spaceKey)) {
      if (rt.activeRuns.has(snippetId)) {
        return failStart("Enhance is already running on this snippet.");
      }
      await waitForInitialRecovery(origin.scratchDir, origin.spaceKey);
      const afterGuard = requireActiveLocalSpace(origin.spaceKey);
      if (!afterGuard.ok) return afterGuard;
    }

    // Synchronously reserve per-snippet (max 1) and per-space (max 3) locks BEFORE any await!
    if (rt.activeRuns.has(snippetId)) {
      return failStart("Enhance is already running on this snippet.");
    }
    if (rt.activeRuns.size >= MAX_SPACE_ENHANCE_RUNS) {
      return failStart(`At most ${MAX_SPACE_ENHANCE_RUNS} Enhance runs can run at once in this space.`);
    }

    const startedAt = now();
    const runId = makeRunId(level === "large" ? "enh-l" : (level === "medium" ? "enh-m" : "enh-s"), startedAt);
    const tokenCap = level === "large"
      ? (origin.caps.large ?? DEFAULT_CAPS.large)
      : (level === "medium"
        ? (origin.caps.medium ?? DEFAULT_CAPS.medium)
        : (origin.caps.small ?? DEFAULT_CAPS.small));

    const runRec = {
      runId,
      snippetId,
      level,
      role: null,
      phase: "preparing",
      stageLabel: level === "large" ? formatLargeStageLabel({ phase: "preparing" }) : null,
      recovering: false,
      launched: false,
      persistedStart: false,
      applying: false,
      finalizing: false,
      finalPromise: null,
      localStopRequested: false,
      localStopPersisted: false,
      stopRequested: false,
      stopPersisted: false,
      stopFileWritten: false,
      stopping: false,
      stopFailed: false,
      stopError: null,
      state: "running",
      startedAt,
      seconds: 0,
      tokens: 0,
      tokenCap,
      lastTool: null,
      runDir: null,
      runDev: null,
      runIno: null,
      runtimeDir: origin.runtimeDir,
      paneId: null,
      parts: {},
      planState: null,
      packetPath: null,
      packetFileName: null,
      snippetBeginTag: null,
      snippetEndTag: null,
      packetBeginTag: null,
      packetEndTag: null,
      baseText: null,
      baseHash: null,
      baseLen: 0,
      tail: "",
      harness: origin.modelChoice.harness,
      model: origin.modelChoice.model,
      thinking: origin.modelChoice.thinking,
      origin,
    };

    rt.error = null;
    rt.activeRuns.set(snippetId, runRec);
    onChange();

    const releaseEarly = (errorMsg = null) => {
      if (rt.activeRuns.get(snippetId) === runRec) {
        rt.activeRuns.delete(snippetId);
      }
      if (errorMsg) rt.error = errorMsg;
      onChange({ reloadDir: origin.scratchDir });
    };

    try {
      // 1. Flush pending snippet drafts and load snippets.json cleanly BEFORE starting.
      if (typeof flushSnippetDrafts === "function") {
        const flushed = await flushSnippetDrafts({ dir: origin.scratchDir, spaceKey: origin.spaceKey });
        if (!flushed || flushed.ok === false) {
          const err = flushed?.error || "Could not save pending snippet edits.";
          releaseEarly(err);
          return { ok: false, error: err };
        }
      }
      if (runRec.stopRequested) {
        releaseEarly();
        return { ok: true, state: "stopped", stopped: true, runId };
      }

      const activeStore = resolveStore();
      let targetSnippet = null;
      if (activeStore) {
        if (typeof activeStore.load === "function") {
          const loaded = await loadFreshStore(activeStore, origin.scratchDir);
          if (!loaded.ok) {
            releaseEarly(loaded.error);
            return { ok: false, stale: loaded.stale, error: loaded.error };
          }
        } else if (typeof activeStore.drain === "function") {
          await activeStore.drain();
        }
        if (typeof activeStore.stateFor === "function") {
          const st = activeStore.stateFor(origin.spaceKey, origin.scratchDir);
          if (!st || !st.loaded || st.error) {
            const err = st?.error || "Could not load snippets.json.";
            releaseEarly(err);
            return { ok: false, error: err };
          }
          targetSnippet = st.items.find((s) => s.id === snippetId) ?? null;
        }
      }
      if (!targetSnippet) {
        const err = "Snippet no longer exists.";
        releaseEarly(err);
        return { ok: false, error: err };
      }
      if (targetSnippet.run?.status === "running" && targetSnippet.run.delivered !== true) {
        const err = "Enhance is already running on this snippet.";
        releaseEarly(err);
        return { ok: false, error: err };
      }

      const baseText = typeof targetSnippet.text === "string" ? targetSnippet.text : "";
      if (!baseText.trim()) {
        const err = "Type some text in the snippet before running Enhance.";
        releaseEarly(err);
        return { ok: false, error: err };
      }
      runRec.baseText = baseText;
      runRec.baseHash = fingerprintSnippetText(baseText);
      runRec.baseLen = baseText.length;

      if (runRec.stopRequested) {
        releaseEarly();
        return { ok: true, state: "stopped", stopped: true, runId };
      }

      // 2. Resolve active model choice against local model table.
      let models = origin.machineModels;
      let resolved = resolveModelLaunch(origin.modelChoice, models);
      if (!resolved.ok && !usableTable(models) && typeof refreshModels === "function") {
        const refreshed = await refreshModels();
        if (refreshed?.machineModels) {
          models = refreshed.machineModels;
          resolved = resolveModelLaunch(origin.modelChoice, models);
        }
      }
      if (!resolved.ok) {
        const err = resolved.reason || "Selected model is unavailable on this machine.";
        releaseEarly(err);
        return { ok: false, error: err };
      }

      if (runRec.stopRequested) {
        releaseEarly();
        return { ok: true, state: "stopped", stopped: true, runId };
      }

      // 3. Ensure private runtime directory for staging files.
      const runtimeDir = await resolveRuntimeDirectory(origin.runtimeDir);
      if (!runtimeDir) {
        const err = "Private runtime folder is unavailable.";
        releaseEarly(err);
        return { ok: false, error: err };
      }
      origin.runtimeDir = runtimeDir;
      runRec.runtimeDir = runtimeDir;

      // 4. Gather workspace tree, optional scratch summary, and pre-fetched ticket data.
      const [tree, ticketData, scratchSummary] = await Promise.all([
        listRailTree({ exec, rootDir: origin.treeRoot, maxEntries: MAX_ENHANCE_TREE_ENTRIES }),
        prefetchTickets({ exec, cwd: origin.cwd, snippetText: baseText }),
        typeof readScratchSummary === "function"
          ? Promise.resolve(readScratchSummary(origin.spaceKey, origin)).catch(() => "")
          : Promise.resolve(""),
      ]);

      if (runRec.stopRequested) {
        releaseEarly();
        return { ok: true, state: "stopped", stopped: true, runId };
      }

      // 5. Build Small or Medium request & private 0700/0600 run files.
      const bin = typeof runnerPath === "function" ? runnerPath() : String(runnerPath || "");
      if (!bin) {
        const err = "Runner executable path is unavailable.";
        releaseEarly(err);
        return { ok: false, error: err };
      }

      if (level === "small") {
        const built = buildSmallEnhanceRequest({
          harness: resolved.harness,
          spaceName: origin.spaceName,
          cwd: origin.cwd,
          treeRoot: origin.treeRoot,
          snippetText: baseText,
          scratchSummary,
          treeEntries: tree.entries,
          treeTruncated: tree.truncated,
          tickets: ticketData.tickets,
          ticketNote: ticketData.note,
        });
        runRec.snippetBeginTag = built.snippetBeginTag;
        runRec.snippetEndTag = built.snippetEndTag;

        const reqObj = {
          harness: resolved.harness,
          mode: "small",
          model: resolved.model,
          thinking: resolved.thinking,
          ...(resolved.account ? { account: resolved.account } : {}),
          launcher: resolved.launcher,
          web: false,
          token_cap: tokenCap,
          timeout_sec: smallTimeoutSec,
        };

        const prepared = await writePrivateRunFiles({
          exec,
          writeTextFile,
          scratchDir: origin.scratchDir,
          cwd: origin.cwd,
          runId,
          runtimeDir,
          requestObj: reqObj,
          promptText: built.prompt,
          stagePrefix: "enhance",
          now,
        });
        if (!prepared.ok) {
          releaseEarly(prepared.error);
          return { ok: false, error: prepared.error };
        }
        runRec.runDir = prepared.runDir;
        runRec.runDev = prepared.runDev;
        runRec.runIno = prepared.runIno;

        if (runRec.stopRequested) {
          releaseEarly();
          return { ok: true, state: "stopped", stopped: true, runId, runDir: prepared.runDir };
        }

        if (activeStore && typeof activeStore.mutate === "function") {
          const startedSave = await activeStore.mutate({
            dir: origin.scratchDir,
            spaceKey: origin.spaceKey,
            spaceName: origin.spaceName,
            op: {
              type: "enhance-start",
              id: snippetId,
              run: {
                id: runId,
                level: "small",
                role: null,
                spaceId: origin.spaceId,
                startedAt,
                runDir: prepared.runDir,
                runDev: prepared.runDev,
                runIno: prepared.runIno,
                paneId: null,
                packetPath: null,
                snippetBeginTag: built.snippetBeginTag,
                snippetEndTag: built.snippetEndTag,
                baseText,
                baseHash: runRec.baseHash,
                baseLen: runRec.baseLen,
                cap: tokenCap,
                delivered: false,
              },
            },
          });
          if (!startedSave.ok) {
            releaseEarly(startedSave.error);
            return { ok: false, error: startedSave.error };
          }
          runRec.persistedStart = true;
        }

        if (runRec.stopRequested) {
          await persistStatus(origin, snippetId, runId, {
            level: "small",
            status: "stopped",
            reason: "Stopped by user",
            tokens: 0,
            seconds: 0,
            cap: tokenCap,
            finishedAt: now(),
          });
          releaseEarly();
          return { ok: true, state: "stopped", stopped: true, runId, runDir: prepared.runDir };
        }

        runRec.phase = "running";
        runRec.launched = true;
        onChange({ reloadDir: origin.scratchDir });

        const runnerArgs = ["--run-dir", prepared.runDir];
        if (typeof testHarnessBin === "string" && testHarnessBin) {
          runnerArgs.push("--test-harness-bin", testHarnessBin);
        }

        let pollHandle = null;
        let pollDone = false;
        const stopPolling = () => {
          pollDone = true;
          try { pollHandle?.cancel?.(); } catch { /* ignore */ }
          pollHandle = null;
        };

        const pollOnce = async () => {
          if (pollDone || rt.activeRuns.get(snippetId) !== runRec) return;
          const elapsed = Math.round(((now() - startedAt) / 1000) * 10) / 10;
          let dirty = elapsed !== runRec.seconds;
          if (dirty) runRec.seconds = elapsed;
          try {
            const rawState = await readTextFile(`${prepared.runDir}/state.json`);
            const st = parseJsonSafe(rawState);
            if (st && rt.activeRuns.get(snippetId) === runRec) {
              if (typeof st.seconds === "number" && Number.isFinite(st.seconds) && st.seconds !== runRec.seconds) {
                runRec.seconds = st.seconds;
                dirty = true;
              }
              if (typeof st.tokens === "number" && Number.isFinite(st.tokens) && st.tokens !== runRec.tokens) {
                runRec.tokens = st.tokens;
                dirty = true;
              }
              const nextTool = typeof st.last_tool === "string" && st.last_tool ? st.last_tool : null;
              if (nextTool !== runRec.lastTool) {
                runRec.lastTool = nextTool;
                dirty = true;
              }
            }
          } catch { /* state.json may not exist yet */ }
          if (rt.tailOpen.has(snippetId)) {
            const rawTail = await readTextFile(`${prepared.runDir}/result.txt`).catch(() => null);
            const nextTail = formatTailPreview(rawTail || "");
            if (nextTail !== runRec.tail) {
              runRec.tail = nextTail;
              dirty = true;
            }
          }
          if (dirty) onChange();
          if (!pollDone) {
            pollHandle = scheduleTimer(pollIntervalMs, () => { pollOnce(); });
          }
        };
        pollHandle = scheduleTimer(pollIntervalMs, () => { pollOnce(); });

        let execResult = null;
        let execError = null;
        try {
          execResult = await exec(bin, runnerArgs, { timeout: smallExecTimeoutMs });
        } catch (error) {
          execError = firstLine(error?.message ?? error) || "Could not run editor-run";
        } finally {
          stopPolling();
        }

        const finalStateRaw = await readTextFile(`${prepared.runDir}/state.json`).catch(() => null);
        const finalState = parseJsonSafe(finalStateRaw);
        const finalTokens = typeof finalState?.tokens === "number" && Number.isFinite(finalState.tokens)
          ? finalState.tokens
          : (runRec.tokens ?? 0);
        const finalSeconds = typeof finalState?.seconds === "number" && Number.isFinite(finalState.seconds)
          ? finalState.seconds
          : Math.round(((now() - startedAt) / 1000) * 100) / 100;
        const stateError = typeof finalState?.error === "string" && finalState.error.trim()
          ? finalState.error.trim()
          : (execError || (execResult && execResult.code !== 0 ? firstLine(execResult.stderr) : null));
        const resultPath = typeof finalState?.result_path === "string" && finalState.result_path
          ? finalState.result_path
          : `${prepared.runDir}/result.txt`;

        const rawResult = await readResultText({ readTextFile, exec, resultPath });
        const stopCheck = await hasPrivateStopFile({
          exec,
          runDir: prepared.runDir,
          runDev: prepared.runDev,
          runIno: prepared.runIno,
        });
        if (stopCheck.present) {
          runRec.stopRequested = true;
          runRec.stopFileWritten = true;
        }
        const stopCheckError = stopCheck.ok === false
          ? (stopCheck.error || "Could not verify run stop marker.")
          : null;
        const stopAfterReads = Boolean(runRec.stopRequested);
        const rawStateName = stopCheckError
          ? "failed"
          : (typeof finalState?.state === "string"
            ? finalState.state
            : (stopAfterReads ? "stopped" : "failed"));
        const stateName = stopAfterReads && rawStateName === "done" ? "stopped" : rawStateName;
        const parsed = parseSmallAnswer(rawResult, {
          runState: stateName,
          snippetBeginTag: built.snippetBeginTag,
          snippetEndTag: built.snippetEndTag,
        });

        if (!runRec.stopRequested && !stopCheckError && stateName === "done" && parsed.ok) {
          // Verify fresh on-disk state right BEFORE applying enhance-finish.
          const fresh = await inspectFreshRunState(origin, snippetId, runId, {
            persistedStart: runRec.persistedStart,
          });
          if (fresh.action === "already-delivered") {
            if (rt.activeRuns.get(snippetId) === runRec) rt.activeRuns.delete(snippetId);
            rt.tailOpen.delete(snippetId);
            onChange({ reloadDir: origin.scratchDir });
            return {
              ok: true,
              state: "done",
              runId,
              runDir: prepared.runDir,
              level: "small",
              mode: null,
              createdId: null,
              alreadyDelivered: true,
              tokens: finalTokens,
              seconds: finalSeconds,
              ticketNote: ticketData.note,
            };
          }
          if (fresh.action === "stopped" || runRec.stopRequested) {
            runRec.stopRequested = true;
            if (!fresh.alreadyTerminal) {
              await persistStatus(origin, snippetId, runId, {
                level: "small",
                status: "stopped",
                reason: "Stopped by user",
                tokens: finalTokens,
                seconds: finalSeconds,
                cap: tokenCap,
                finishedAt: now(),
                requireRunningMatch: true,
              });
            }
            if (rt.activeRuns.get(snippetId) === runRec) rt.activeRuns.delete(snippetId);
            rt.tailOpen.delete(snippetId);
            onChange({ reloadDir: origin.scratchDir });
            return {
              ok: true,
              state: "stopped",
              runId,
              runDir: prepared.runDir,
              level: "small",
              error: fresh.reason || "Stopped by user",
            };
          }
          if (fresh.action === "superseded") {
            if (rt.activeRuns.get(snippetId) === runRec) rt.activeRuns.delete(snippetId);
            rt.tailOpen.delete(snippetId);
            onChange({ reloadDir: origin.scratchDir });
            return {
              ok: false,
              state: "superseded",
              runId,
              runDir: prepared.runDir,
              level: "small",
              error: fresh.error,
            };
          }
          if (fresh.action === "not-running") {
            if (rt.activeRuns.get(snippetId) === runRec) rt.activeRuns.delete(snippetId);
            rt.tailOpen.delete(snippetId);
            onChange({ reloadDir: origin.scratchDir });
            return {
              ok: fresh.status === "capped",
              state: fresh.status || "failed",
              runId,
              runDir: prepared.runDir,
              level: "small",
              error: fresh.reason,
            };
          }
          if (fresh.action === "error") {
            if (rt.activeRuns.get(snippetId) === runRec) rt.activeRuns.delete(snippetId);
            rt.tailOpen.delete(snippetId);
            onChange({ reloadDir: origin.scratchDir });
            return {
              ok: false,
              state: "failed",
              stale: Boolean(fresh.stale),
              runId,
              runDir: prepared.runDir,
              level: "small",
              error: fresh.error,
            };
          }

          runRec.applying = true;
          runRec.phase = "applying";
          onChange();

          const checkLiveDraft = () => (typeof hasLiveDraft === "function"
            ? Boolean(hasLiveDraft({ dir: origin.scratchDir, spaceKey: origin.spaceKey, snippetId }))
            : false);

          const finishRes = activeStore && typeof activeStore.mutate === "function"
            ? await activeStore.mutate({
                dir: origin.scratchDir,
                spaceKey: origin.spaceKey,
                spaceName: origin.spaceName,
                op: {
                  type: "enhance-finish",
                  id: snippetId,
                  runId,
                  level: "small",
                  enhancedText: parsed.snippetText,
                  baseText,
                  baseHash: runRec.baseHash,
                  baseLen: runRec.baseLen,
                  editedLocally: checkLiveDraft(),
                  tokens: finalTokens,
                  seconds: finalSeconds,
                  cap: tokenCap,
                  finishedAt: now(),
                },
                prepareOp: (baseOp) => ({
                  ...baseOp,
                  editedLocally: baseOp.editedLocally === true || checkLiveDraft(),
                }),
              })
            : { ok: true, mode: "replaced" };

          if (rt.activeRuns.get(snippetId) === runRec) rt.activeRuns.delete(snippetId);
          rt.tailOpen.delete(snippetId);
          if (!finishRes.ok) {
            if (finishRes.code === "stopped") {
              await persistStatus(origin, snippetId, runId, {
                level: "small",
                status: "stopped",
                reason: "Stopped by user",
                tokens: finalTokens,
                seconds: finalSeconds,
                cap: tokenCap,
                finishedAt: now(),
                requireRunningMatch: true,
              });
              onChange({ reloadDir: origin.scratchDir });
              return { ok: true, state: "stopped", runId, runDir: prepared.runDir, level: "small", error: "Stopped by user" };
            }
            if (finishRes.code === "superseded" || finishRes.code === "not-running") {
              onChange({ reloadDir: origin.scratchDir });
              return {
                ok: false,
                state: finishRes.code === "superseded" ? "superseded" : "failed",
                runId,
                runDir: prepared.runDir,
                level: "small",
                error: finishRes.error,
              };
            }
            const err = finishRes.error || "Could not save Enhance Small result.";
            await persistStatus(origin, snippetId, runId, {
              level: "small",
              status: "failed",
              reason: err,
              tokens: finalTokens,
              seconds: finalSeconds,
              cap: tokenCap,
              finishedAt: now(),
              requireRunningMatch: true,
            });
            onChange({ reloadDir: origin.scratchDir });
            return { ok: false, state: "failed", runId, runDir: prepared.runDir, error: err };
          }
          onChange({ reloadDir: origin.scratchDir });
          return {
            ok: true,
            state: "done",
            runId,
            runDir: prepared.runDir,
            level: "small",
            mode: finishRes.mode ?? null,
            createdId: finishRes.createdId ?? null,
            alreadyDelivered: finishRes.alreadyDelivered === true,
            tokens: finalTokens,
            seconds: finalSeconds,
            ticketNote: ticketData.note,
          };
        }

        const terminalStatus = stateName === "capped" || stateName === "stopped" ? stateName : "failed";
        const reason = stopCheckError
          || (stopAfterReads && rawStateName === "done"
            ? "Stopped by user"
            : (stateName === "done"
              ? (parsed.refusalReason || "Enhance Small response was invalid; snippet was not changed.")
              : (stateError || parsed.refusalReason || `Enhance Small ended with ${terminalStatus}.`)));

        if (terminalStatus === "failed" && !finalState && execError) {
          rt.error = reason;
        }

        await persistStatus(origin, snippetId, runId, {
          level: "small",
          status: terminalStatus,
          reason,
          tokens: finalTokens,
          seconds: finalSeconds,
          cap: tokenCap,
          finishedAt: now(),
          requireRunningMatch: true,
        });
        if (rt.activeRuns.get(snippetId) === runRec) rt.activeRuns.delete(snippetId);
        rt.tailOpen.delete(snippetId);
        onChange({ reloadDir: origin.scratchDir });
        return {
          ok: terminalStatus === "stopped" || terminalStatus === "capped",
          state: terminalStatus,
          runId,
          runDir: prepared.runDir,
          level: "small",
          error: reason,
        };
      }

      // ---- Large run (3-phase: lead-plan -> 3 concurrent gatherers -> lead-join in tab `Editor`) ----
      if (level === "large") {
        if (typeof hc !== "function") {
          const err = "herdr-core (hc) is unavailable for Large Enhance.";
          releaseEarly(err);
          return { ok: false, error: err };
        }

        const packetFileName = buildPacketFileName(baseText, startedAt);
        const plannedPacketPath = buildPacketPath(origin.scratchDir, packetFileName);
        runRec.packetFileName = packetFileName;
        runRec.packetPath = plannedPacketPath;

        const createdDir = await createPrivateRunDir({
          exec,
          scratchDir: origin.scratchDir,
          cwd: origin.cwd,
          runId,
        });
        if (!createdDir.ok) {
          releaseEarly(createdDir.error);
          return { ok: false, error: createdDir.error };
        }
        runRec.runDir = createdDir.runDir;
        runRec.runDev = createdDir.runDev;
        runRec.runIno = createdDir.runIno;

        if (runRec.stopRequested) {
          releaseEarly();
          return { ok: true, state: "stopped", stopped: true, runId, runDir: createdDir.runDir };
        }

        const planBuilt = buildLargePlanRequest({
          harness: resolved.harness,
          spaceName: origin.spaceName,
          cwd: createdDir.cwd,
          treeRoot: origin.treeRoot,
          snippetText: baseText,
          scratchSummary,
          treeEntries: tree.entries,
          treeTruncated: tree.truncated,
          tickets: ticketData.tickets,
          ticketNote: ticketData.note,
        });

        const planReqObj = {
          harness: resolved.harness,
          mode: "large",
          model: resolved.model,
          thinking: resolved.thinking,
          ...(resolved.account ? { account: resolved.account } : {}),
          launcher: resolved.launcher,
          web: false,
          token_cap: tokenCap,
          timeout_sec: largeTimeoutSec,
        };

        const prepPlan = await writePrivateRunPartFiles({
          exec,
          writeTextFile,
          runDir: createdDir.runDir,
          runDev: createdDir.runDev,
          runIno: createdDir.runIno,
          cwd: createdDir.cwd,
          partKey: "lead-plan",
          runtimeDir,
          requestObj: planReqObj,
          promptText: planBuilt.prompt,
          stagePrefix: "enhance-lp",
          now,
        });
        if (!prepPlan.ok) {
          releaseEarly(prepPlan.error);
          return { ok: false, error: prepPlan.error };
        }

        const planState = {
          v: 1,
          runId,
          snippetId,
          spaceId: origin.spaceId,
          spaceKey: origin.spaceKey,
          spaceName: origin.spaceName,
          startedAt,
          cap: tokenCap,
          timeoutSec: largeTimeoutSec,
          cwd: createdDir.cwd,
          treeRoot: origin.treeRoot,
          packetFileName,
          packetPath: plannedPacketPath,
          baseText,
          baseHash: runRec.baseHash,
          baseLen: runRec.baseLen,
          scratchSummary,
          treeEntries: tree.entries,
          treeTruncated: tree.truncated,
          tickets: ticketData.tickets,
          ticketNote: ticketData.note,
          launch: {
            harness: resolved.harness,
            model: resolved.model,
            thinking: resolved.thinking,
            ...(resolved.account ? { account: resolved.account } : {}),
            launcher: resolved.launcher,
          },
          phase: "plan",
          leadPlanTokens: 0,
          plan: null,
          parts: {
            "lead-plan": {
              dir: prepPlan.partDir,
              dev: prepPlan.partDev,
              ino: prepPlan.partIno,
              paneId: null,
              launched: false,
              role: "lead",
              status: "pending",
              tokens: 0,
              seconds: 0,
              beginTag: planBuilt.planBeginTag,
              endTag: planBuilt.planEndTag,
              cap: tokenCap,
              reason: null,
            },
          },
        };
        runRec.planState = planState;
        runRec.parts = {
          "lead-plan": { ...planState.parts["lead-plan"], stopFileWritten: false },
        };

        const planSaved = await writePrivatePlanFile({
          exec,
          writeTextFile,
          runDir: createdDir.runDir,
          runDev: createdDir.runDev,
          runIno: createdDir.runIno,
          runtimeDir,
          planObj: planState,
          now,
        });
        if (!planSaved.ok) {
          releaseEarly(planSaved.error);
          return { ok: false, error: planSaved.error };
        }

        if (runRec.stopRequested) {
          releaseEarly();
          return { ok: true, state: "stopped", stopped: true, runId, runDir: createdDir.runDir };
        }

        // Reserve enhance-start in snippets.json BEFORE launching ANY hc run!
        if (activeStore && typeof activeStore.mutate === "function") {
          const startedSave = await activeStore.mutate({
            dir: origin.scratchDir,
            spaceKey: origin.spaceKey,
            spaceName: origin.spaceName,
            op: {
              type: "enhance-start",
              id: snippetId,
              run: {
                id: runId,
                level: "large",
                role: null,
                phase: "plan",
                spaceId: origin.spaceId,
                startedAt,
                runDir: createdDir.runDir,
                runDev: createdDir.runDev,
                runIno: createdDir.runIno,
                paneId: null,
                partPanes: {},
                packetPath: plannedPacketPath,
                packetFileName,
                baseText,
                baseHash: runRec.baseHash,
                baseLen: runRec.baseLen,
                cap: tokenCap,
                delivered: false,
              },
            },
          });
          if (!startedSave.ok) {
            const err = startedSave.error || "Could not save Enhance Large run state.";
            releaseEarly(err);
            return { ok: false, error: err };
          }
          runRec.persistedStart = true;
        }

        if (runRec.stopRequested) {
          await persistStatus(origin, snippetId, runId, {
            level: "large",
            spaceId: origin.spaceId,
            status: "stopped",
            reason: "Stopped by user",
            tokens: 0,
            seconds: 0,
            cap: tokenCap,
            finishedAt: now(),
            requireRunningMatch: true,
          });
          releaseEarly();
          return { ok: true, state: "stopped", stopped: true, runId, runDir: createdDir.runDir };
        }

        return await runLargePipeline({
          origin,
          snippetId,
          runRec,
          planState,
          allowExistingPacket: false,
        });
      }

      // ---- Medium run (1 visible pane in tab `Editor`, focus does NOT change) ----
      if (typeof hc !== "function") {
        const err = "herdr-core (hc) is unavailable for Medium Enhance.";
        releaseEarly(err);
        return { ok: false, error: err };
      }

      const packetFileName = buildPacketFileName(baseText, startedAt);
      const plannedPacketPath = buildPacketPath(origin.scratchDir, packetFileName);
      runRec.packetFileName = packetFileName;
      runRec.packetPath = plannedPacketPath;

      const built = buildMediumEnhanceRequest({
        harness: resolved.harness,
        spaceName: origin.spaceName,
        cwd: origin.cwd,
        treeRoot: origin.treeRoot,
        snippetText: baseText,
        scratchSummary,
        treeEntries: tree.entries,
        treeTruncated: tree.truncated,
        tickets: ticketData.tickets,
        ticketNote: ticketData.note,
        packetPath: plannedPacketPath,
      });
      runRec.snippetBeginTag = built.snippetBeginTag;
      runRec.snippetEndTag = built.snippetEndTag;
      runRec.packetBeginTag = built.packetBeginTag;
      runRec.packetEndTag = built.packetEndTag;

      const reqObj = {
        harness: resolved.harness,
        mode: "medium",
        model: resolved.model,
        thinking: resolved.thinking,
        ...(resolved.account ? { account: resolved.account } : {}),
        launcher: resolved.launcher,
        web: true,
        token_cap: tokenCap,
        timeout_sec: mediumTimeoutSec,
      };

      const prepared = await writePrivateRunFiles({
        exec,
        writeTextFile,
        scratchDir: origin.scratchDir,
        cwd: origin.cwd,
        runId,
        runtimeDir,
        requestObj: reqObj,
        promptText: built.prompt,
        stagePrefix: "enhance",
        now,
      });
      if (!prepared.ok) {
        releaseEarly(prepared.error);
        return { ok: false, error: prepared.error };
      }
      runRec.runDir = prepared.runDir;
      runRec.runDev = prepared.runDev;
      runRec.runIno = prepared.runIno;

      if (runRec.stopRequested) {
        releaseEarly();
        return { ok: true, state: "stopped", stopped: true, runId, runDir: prepared.runDir };
      }

      // Persist the Medium run record in snippets.json BEFORE launching hc run so an
      // untrackable pane can never launch when storage refuses the record (e.g. near 1 MiB).
      if (activeStore && typeof activeStore.mutate === "function") {
        const startedSave = await activeStore.mutate({
          dir: origin.scratchDir,
          spaceKey: origin.spaceKey,
          spaceName: origin.spaceName,
          op: {
            type: "enhance-start",
            id: snippetId,
            run: {
              id: runId,
              level: "medium",
              role: null,
              spaceId: origin.spaceId,
              startedAt,
              runDir: prepared.runDir,
              runDev: prepared.runDev,
              runIno: prepared.runIno,
              paneId: null,
              packetPath: plannedPacketPath,
              packetFileName,
              snippetBeginTag: built.snippetBeginTag,
              snippetEndTag: built.snippetEndTag,
              packetBeginTag: built.packetBeginTag,
              packetEndTag: built.packetEndTag,
              baseText,
              baseHash: runRec.baseHash,
              baseLen: runRec.baseLen,
              cap: tokenCap,
              delivered: false,
            },
          },
        });
        if (!startedSave.ok) {
          const err = startedSave.error || "Could not save Enhance Medium run state.";
          releaseEarly(err);
          return { ok: false, error: err };
        }
        runRec.persistedStart = true;
      }

      if (runRec.stopRequested) {
        await persistStatus(origin, snippetId, runId, {
          level: "medium",
          spaceId: origin.spaceId,
          status: "stopped",
          reason: "Stopped by user",
          tokens: 0,
          seconds: 0,
          cap: tokenCap,
          finishedAt: now(),
        });
        releaseEarly();
        return { ok: true, state: "stopped", stopped: true, runId, runDir: prepared.runDir };
      }

      const hcArgs = mediumPaneRunArgs({
        spaceId: origin.spaceId,
        cwd: prepared.cwd,
        runId,
        runnerBin: bin,
        runDir: prepared.runDir,
        testHarnessBin,
      });
      const hcRes = await hc(hcArgs);
      const hcJson = parseJsonSafe(hcRes?.stdout) ?? parseJsonSafe(hcRes?.stderr) ?? {};
      const paneAddress = typeof hcJson.address === "string" && hcJson.address ? hcJson.address : null;
      if (hcRes?.code !== 0 || !paneAddress) {
        const err = hcJson?.error?.message || firstLine(hcRes?.stderr) || firstLine(hcRes?.stdout)
          || "herdr-core did not start the Enhance Medium pane.";
        await persistStatus(origin, snippetId, runId, {
          level: "medium",
          spaceId: origin.spaceId,
          status: "failed",
          reason: err,
          tokens: 0,
          seconds: 0,
          cap: tokenCap,
          finishedAt: now(),
        }).catch(() => {});
        releaseEarly(err);
        return { ok: false, error: err };
      }

      runRec.paneId = paneAddress;
      runRec.phase = "running";
      runRec.launched = true;

      // Persist paneId onto the reserved run record; if tracking fails (or run was stopped,
      // superseded, or deleted while hc run was pending), immediately stop & clean up!
      if (activeStore && typeof activeStore.mutate === "function") {
        const paneSave = await persistStatus(origin, snippetId, runId, {
          level: "medium",
          spaceId: origin.spaceId,
          status: "running",
          paneId: paneAddress,
          requireRunningMatch: true,
          ...(runRec.stopRequested ? { stopRequested: true } : {}),
        });
        if (!paneSave || paneSave.ok === false) {
          const err = paneSave?.error || "Could not record Enhance Medium pane in snippets.json.";
          runRec.stopRequested = true;
          await writePrivateStopFile({
            exec,
            runDir: prepared.runDir,
            runDev: prepared.runDev,
            runIno: prepared.runIno,
          }).catch(() => {});
          await closeMediumPane({
            runId,
            spaceId: origin.spaceId,
            paneId: paneAddress,
          }).catch(() => {});
          if (paneSave?.code === "stopped") {
            await persistStatus(origin, snippetId, runId, {
              level: "medium",
              spaceId: origin.spaceId,
              status: "stopped",
              reason: "Stopped by user",
              tokens: 0,
              seconds: 0,
              cap: tokenCap,
              paneId: null,
              finishedAt: now(),
              requireRunningMatch: true,
            }).catch(() => {});
            releaseEarly();
            return { ok: true, state: "stopped", stopped: true, runId, paneId: paneAddress, error: "Stopped by user" };
          }
          if (paneSave?.code !== "superseded" && paneSave?.code !== "not-running" && paneSave?.code !== "missing") {
            await persistStatus(origin, snippetId, runId, {
              level: "medium",
              spaceId: origin.spaceId,
              status: "failed",
              reason: err,
              tokens: 0,
              seconds: 0,
              cap: tokenCap,
              paneId: null,
              finishedAt: now(),
              requireRunningMatch: true,
            }).catch(() => {});
          }
          releaseEarly(err);
          return { ok: false, state: "failed", runId, paneId: paneAddress, error: err };
        }
        if (runRec.stopRequested) {
          runRec.stopPersisted = true;
          if (runRec.localStopRequested) runRec.localStopPersisted = true;
        }
      }

      // If Stop was clicked while hc run was launching, route deferred Stop through the exact
      // same checked stop-marker + persistence path so failures expose Retry Stop cleanly.
      if (runRec.stopRequested && !runRec.stopFailed && (!runRec.stopPersisted || !runRec.stopFileWritten)) {
        await applyStopPersistenceAndMarker({ origin, snippetId, runRec });
      }

      onChange({ reloadDir: origin.scratchDir });

      // Monitor asynchronously and resolve with the terminal result.
      return await monitorMediumRun({ origin, snippetId, runRec });
    } catch (error) {
      const msg = firstLine(error?.message ?? error) || "Enhance failed unexpectedly.";
      if (runRec.persistedStart && !runRec.finalizing) {
        await persistStatus(origin, snippetId, runId, {
          level,
          spaceId: origin.spaceId,
          status: "failed",
          reason: msg,
          tokens: runRec.tokens ?? 0,
          seconds: Math.round(((now() - startedAt) / 1000) * 100) / 100,
          cap: tokenCap,
          paneId: runRec.paneId,
          finishedAt: now(),
        }).catch(() => {});
      }
      releaseEarly(msg);
      return { ok: false, error: msg };
    }
  }

  async function stop({ snippetId, spaceKey: requestedKey = null } = {}) {
    const guard = requireActiveLocalSpace(requestedKey);
    if (!guard.ok) return guard;
    if (typeof snippetId !== "string" || !snippetId) {
      return { ok: false, error: "Missing snippet id." };
    }
    const rt = spaces.get(guard.spaceKey) ? runtimeOf(guard.spaceKey) : null;
    const runRec = rt?.activeRuns.get(snippetId) ?? null;
    if (!runRec) {
      return { ok: false, error: "No Enhance run is active on this snippet." };
    }
    if (runRec.applying) {
      return { ok: false, error: "Enhance result is already being applied." };
    }

    runRec.localStopRequested = true;
    runRec.stopRequested = true;
    runRec.stopping = true;
    runRec.stopFailed = false;
    runRec.stopError = null;
    onChange();

    if (!runRec.persistedStart && !runRec.runDir) {
      return { ok: true, stopping: true };
    }

    const origin = runRec.origin || {
      spaceId: guard.ctx.space,
      spaceKey: guard.spaceKey,
      spaceName: guard.ctx.spaceName || guard.ctx.space || guard.spaceKey,
      scratchDir: guard.ctx.scratchDir,
    };
    const stopRes = await applyStopPersistenceAndMarker({ origin, snippetId, runRec });
    if (stopRes?.ok && runRec.stopOnlyFallback) {
      const termSave = await persistStatus(origin, snippetId, runRec.runId, {
        level: runRec.level || "large",
        role: null,
        spaceId: origin.spaceId ?? null,
        status: "stopped",
        reason: runRec.stopFallbackReason || "Stopped by user",
        tokens: runRec.tokens ?? 0,
        seconds: runRec.seconds ?? 0,
        cap: runRec.tokenCap ?? DEFAULT_CAPS.large,
        paneId: firstOpenPaneId(runRec),
        partPanes: openPartPanesMap(runRec),
        replacePartPanes: true,
        finishedAt: now(),
        requireRunningMatch: true,
      }).catch((err) => ({ ok: false, error: firstLine(err?.message ?? err) || "Could not persist stopped status." }));
      if (
        termSave
        && termSave.ok === false
        && termSave.code !== "stopped"
        && termSave.code !== "superseded"
        && termSave.code !== "not-running"
        && termSave.code !== "missing"
      ) {
        const err = termSave.error || "Could not persist stopped status.";
        runRec.stopping = false;
        runRec.stopFailed = true;
        runRec.stopError = err;
        rt.error = err;
        onChange();
        return { ok: false, error: err };
      }
      runRec.stopOnlyFallback = false;
      if (rt.activeRuns.get(snippetId) === runRec) {
        rt.activeRuns.delete(snippetId);
      }
      recoveringRunIds.delete(runRec.runId);
      onChange({ reloadDir: origin.scratchDir });
      return { ok: true, state: "stopped", stopping: false };
    }
    return stopRes;
  }

  async function show({ snippetId, spaceKey: requestedKey = null } = {}) {
    const guard = requireActiveLocalSpace(requestedKey);
    if (!guard.ok) return guard;
    const { ctx, spaceKey: targetKey } = guard;
    if (typeof snippetId !== "string" || !snippetId) {
      return { ok: false, error: "Missing snippet id." };
    }

    const rt = runtimeOf(targetKey);
    const active = rt.activeRuns.get(snippetId) ?? null;
    if (active && active.level === "small") {
      if (rt.tailOpen.has(snippetId)) {
        rt.tailOpen.delete(snippetId);
        onChange();
        return { ok: true, tailOpen: false };
      }
      rt.tailOpen.add(snippetId);
      if (active.runDir) {
        const rawTail = await readTextFile(`${active.runDir}/result.txt`).catch(() => null);
        active.tail = formatTailPreview(rawTail || "");
      }
      onChange();
      return { ok: true, tailOpen: true, tail: active.tail };
    }

    const activeStore = resolveStore();
    const persistedSnippet = ctx.scratchDir && typeof activeStore?.stateFor === "function"
      ? activeStore.stateFor(targetKey, ctx.scratchDir).items.find((s) => s.id === snippetId) ?? null
      : null;
    const persistedRun = persistedSnippet?.run && typeof persistedSnippet.run === "object"
      ? persistedSnippet.run
      : null;
    const runId = active?.runId || persistedRun?.id || null;
    const level = active?.level || persistedRun?.level || null;
    const savedPartPanes = active?.parts && Object.keys(active.parts).length > 0
      ? openPartPanesMap(active)
      : (persistedRun?.partPanes || {});

    let verifiedTerm = null;
    if (runId && level === "large") {
      // Select preferred partKey(s) strictly matching the active Large phase and require ALL THREE
      // labels (tenant.editor.run, herdr.space, AND tenant.editor.part) before focusing!
      const phase = active?.phase || persistedRun?.phase || null;
      const candidates = [];
      const addPart = (partKey, requireLive) => {
        if (!LARGE_PART_SET.has(partKey)) return;
        if (candidates.some((c) => c.partKey === partKey && c.requireLive === requireLive)) return;
        candidates.push({ partKey, requireLive });
      };

      if (active) {
        const activePhase = phase === "recovering" || phase === "preparing"
          ? (persistedRun?.phase || phase)
          : phase;
        if (activePhase === "plan") {
          addPart("lead-plan", true);
          addPart("lead-plan", false);
        } else if (activePhase === "join" || activePhase === "applying") {
          addPart("lead-join", true);
          addPart("lead-join", false);
        } else if (activePhase === "gather") {
          const isUnfailed = (k) => {
            const st = active.parts?.[k]?.status;
            return st !== "failed" && st !== "capped" && st !== "stopped" && st !== "done";
          };
          for (const gId of LARGE_GATHERER_IDS) {
            if (isUnfailed(gId)) addPart(gId, true);
          }
          for (const gId of LARGE_GATHERER_IDS) {
            if (!isUnfailed(gId)) addPart(gId, true);
          }
          for (const gId of LARGE_GATHERER_IDS) {
            addPart(gId, false);
          }
        } else {
          for (const k of ["lead-join", ...LARGE_GATHERER_IDS, "lead-plan"]) addPart(k, true);
          for (const k of ["lead-join", ...LARGE_GATHERER_IDS, "lead-plan"]) addPart(k, false);
        }
      } else {
        const persistedPhase = phase === "recovering" || phase === "preparing" ? null : phase;
        const ordered = ["lead-join", ...LARGE_GATHERER_IDS, "lead-plan"];
        const savedKeys = ordered.filter((k) => typeof savedPartPanes[k] === "string" && savedPartPanes[k]);
        if (persistedPhase === "plan") {
          addPart("lead-plan", true);
          addPart("lead-plan", false);
        } else if (persistedPhase === "join" || persistedPhase === "applying") {
          addPart("lead-join", true);
          addPart("lead-join", false);
        } else if (persistedPhase === "gather") {
          const savedGatherers = LARGE_GATHERER_IDS.filter((k) => typeof savedPartPanes[k] === "string" && savedPartPanes[k]);
          for (const gId of savedGatherers) addPart(gId, true);
          for (const gId of LARGE_GATHERER_IDS) addPart(gId, true);
          for (const gId of savedGatherers) addPart(gId, false);
          for (const gId of LARGE_GATHERER_IDS) addPart(gId, false);
        } else {
          const targetKeys = savedKeys.length > 0 ? savedKeys : ordered;
          for (const k of targetKeys) addPart(k, false);
        }
        if (persistedRun?.status !== "running" && savedKeys.length > 0) {
          for (const k of savedKeys) addPart(k, false);
        }
      }

      for (const cand of candidates) {
        const match = await verifyTerminalForRun({
          runId,
          spaceId: ctx.space,
          partKey: cand.partKey,
          paneId: savedPartPanes[cand.partKey] || null,
          requireLive: cand.requireLive,
        });
        if (match?.address) {
          verifiedTerm = match;
          break;
        }
      }
    } else if (runId) {
      const savedPaneId = active?.paneId || persistedRun?.paneId || null;
      // Require matching tenant.editor.run AND herdr.space labels before focusing a saved paneId!
      verifiedTerm = await verifyTerminalForRun({
        runId,
        spaceId: ctx.space,
        paneId: savedPaneId,
        requireLive: false,
      });
    }
    const paneId = verifiedTerm?.address ?? null;
    const tabId = editorTabId(ctx.space);

    if (typeof runCommand === "function") {
      if (paneId) {
        const reply = await runCommand("pane.focus", { terminal: paneId }).catch((e) => ({ error: String(e) }));
        if (reply && !reply.error) {
          return { ok: true, focused: "pane", paneId };
        }
      }
      if (tabId) {
        const reply = await runCommand("tab.select", { id: tabId }).catch((e) => ({ error: String(e) }));
        if (reply && !reply.error) {
          return { ok: true, focused: "tab", tabId };
        }
      }
      return { ok: false, error: "Could not focus the Editor tab or Enhance pane." };
    }
    return { ok: false, error: "Window commands are unavailable." };
  }

  function dismissError({ spaceKey: requestedKey = null } = {}) {
    const guard = requireActiveLocalSpace(requestedKey);
    if (!guard.ok) return guard;
    const rt = spaces.get(guard.spaceKey) ? runtimeOf(guard.spaceKey) : null;
    if (rt && rt.error !== null) {
      rt.error = null;
      onChange();
    }
    return { ok: true };
  }

  async function toggleOriginal({ snippetId, spaceKey: requestedKey = null } = {}) {
    const guard = requireActiveLocalSpace(requestedKey);
    if (!guard.ok) return guard;
    const { ctx, spaceKey: targetKey } = guard;
    if (typeof snippetId !== "string" || !snippetId) {
      return { ok: false, error: "Missing snippet id." };
    }
    const rt = runtimeOf(targetKey);
    if (rt.activeRuns.has(snippetId)) {
      return { ok: false, error: "Wait for Enhance to finish before toggling Original." };
    }
    if (typeof flushSnippetDrafts === "function" && ctx.scratchDir) {
      const flushed = await flushSnippetDrafts({ dir: ctx.scratchDir, spaceKey: targetKey });
      if (!flushed || flushed.ok === false) {
        return { ok: false, error: flushed?.error || "Could not save pending snippet edits." };
      }
    }
    const activeStore = resolveStore();
    if (!activeStore || typeof activeStore.mutate !== "function" || !ctx.scratchDir) {
      return { ok: false, error: "Snippet store is unavailable." };
    }
    const res = await activeStore.mutate({
      dir: ctx.scratchDir,
      spaceKey: targetKey,
      spaceName: ctx.spaceName || targetKey,
      op: { type: "enhance-toggle-original", id: snippetId },
    });
    if (res.ok) onChange({ reloadDir: ctx.scratchDir });
    return res;
  }

  async function dismissStatus({ snippetId, spaceKey: requestedKey = null } = {}) {
    const guard = requireActiveLocalSpace(requestedKey);
    if (!guard.ok) return guard;
    const { ctx, spaceKey: targetKey } = guard;
    if (typeof snippetId !== "string" || !snippetId) {
      return { ok: false, error: "Missing snippet id." };
    }
    const activeStore = resolveStore();
    if (!activeStore || typeof activeStore.mutate !== "function" || !ctx.scratchDir) {
      return { ok: false, error: "Snippet store is unavailable." };
    }
    const res = await activeStore.mutate({
      dir: ctx.scratchDir,
      spaceKey: targetKey,
      spaceName: ctx.spaceName || targetKey,
      op: { type: "enhance-status", id: snippetId, clear: true },
    });
    if (res.ok) onChange({ reloadDir: ctx.scratchDir });
    return res;
  }

  /**
   * App-restart recovery: inspects `snippets.json` for `run.status === "running"` and `!run.delivered`.
   * - `small` -> marked `"stopped"` (`"Stopped when Herdr restarted"`), text unchanged.
   * - `medium` -> checks live pane + `state.json`:
   *   * already terminal -> finalizes ONCE (idempotent; closes pane on `done`, keeps pane on error/cap/stop).
   *   * still running with live pane -> resumes live polling and delivers once on completion.
   *   * pane gone & state still running/missing -> marked `"failed"` (`"Run ended before completion"`).
   */
  async function recoverRuns({ scratchDir, spaceKey: filterSpaceKey = null } = {}) {
    if (typeof scratchDir !== "string" || !scratchDir.startsWith("/")) {
      return { ok: true, recovered: 0, resumed: [] };
    }
    const activeStore = resolveStore();
    if (!activeStore || typeof activeStore.load !== "function" || typeof activeStore.runningSnippets !== "function") {
      return { ok: true, recovered: 0, resumed: [] };
    }

    let resolveInventory;
    const inventoryPromise = new Promise((resolve) => { resolveInventory = resolve; });
    const dirKey = normalizeDirKey(scratchDir);
    if (filterSpaceKey) {
      runtimeOf(filterSpaceKey).pendingRecoveries.add(inventoryPromise);
    } else {
      if (!globalRecoveries.has(dirKey)) globalRecoveries.set(dirKey, new Set());
      globalRecoveries.get(dirKey).add(inventoryPromise);
    }

    const refreshPlaceholderFromRun = (placeholder, entry, run) => {
      const level = run.level || "medium";
      placeholder.origin.spaceId = spaceIdFor(entry.spaceKey, run.spaceId);
      placeholder.origin.spaceName = entry.spaceName;
      placeholder.level = level;
      placeholder.role = run.role ?? null;
      if (level === "large") {
        placeholder.stageLabel = formatLargeStageLabel({ phase: run.phase || "recovering" });
      }
      const diskStop = run.stopRequested === true;
      placeholder.stopRequested = Boolean(placeholder.localStopRequested || diskStop);
      placeholder.stopPersisted = Boolean(placeholder.localStopPersisted || diskStop);
      placeholder.stopping = !placeholder.stopFailed && Boolean(placeholder.localStopRequested || diskStop);
      if (typeof run.startedAt === "number") placeholder.startedAt = run.startedAt;
      placeholder.seconds = run.seconds ?? 0;
      placeholder.tokens = run.tokens ?? 0;
      placeholder.tokenCap = run.cap ?? (level === "large"
        ? DEFAULT_CAPS.large
        : (level === "medium" ? DEFAULT_CAPS.medium : DEFAULT_CAPS.small));
      placeholder.runDir = run.runDir ?? null;
      placeholder.runDev = Number.isSafeInteger(run.runDev) ? run.runDev : null;
      placeholder.runIno = Number.isSafeInteger(run.runIno) ? run.runIno : null;
      // Keep paneId null until verifyTerminalForRun resolves it from live labels (hint comes from item.run.paneId).
      placeholder.paneId = null;
      placeholder.packetPath = run.packetPath ?? null;
      placeholder.packetFileName = run.packetFileName ?? null;
      placeholder.snippetBeginTag = run.snippetBeginTag ?? null;
      placeholder.snippetEndTag = run.snippetEndTag ?? null;
      placeholder.packetBeginTag = run.packetBeginTag ?? null;
      placeholder.packetEndTag = run.packetEndTag ?? null;
      placeholder.baseText = typeof run.baseText === "string" ? run.baseText : null;
      placeholder.baseHash = run.baseHash ?? null;
      placeholder.baseLen = Number.isInteger(run.baseLen) ? run.baseLen : null;
    };

    const reserveEntriesSync = (entries) => {
      const reserved = [];
      for (const entry of entries) {
        const { spaceKey, spaceName, snippet } = entry;
        if (filterSpaceKey && spaceKey !== filterSpaceKey) continue;
        const run = snippet?.run;
        if (!run || !run.id || run.status !== "running" || run.delivered === true) continue;

        const rt = runtimeOf(spaceKey);
        if (rt.activeRuns.has(snippet.id) || recoveringRunIds.has(run.id)) continue;

        const origin = {
          spaceId: spaceIdFor(spaceKey, run.spaceId),
          spaceKey,
          spaceName,
          scratchDir,
          runtimeDir: null,
        };
        const placeholder = {
          runId: run.id,
          snippetId: snippet.id,
          level: run.level || "medium",
          role: run.role ?? null,
          phase: "recovering",
          stageLabel: run.level === "large" ? formatLargeStageLabel({ phase: "recovering" }) : null,
          recovering: true,
          launched: true,
          persistedStart: true,
          applying: false,
          finalizing: false,
          finalPromise: null,
          localStopRequested: false,
          localStopPersisted: false,
          stopRequested: false,
          stopPersisted: false,
          stopFileWritten: false,
          stopping: false,
          stopFailed: false,
          stopError: null,
          state: "running",
          startedAt: typeof run.startedAt === "number" ? run.startedAt : now(),
          seconds: 0,
          tokens: 0,
          tokenCap: DEFAULT_CAPS.medium,
          lastTool: null,
          runDir: null,
          runDev: null,
          runIno: null,
          runtimeDir: null,
          paneId: null,
          parts: {},
          planState: null,
          packetPath: null,
          packetFileName: null,
          snippetBeginTag: null,
          snippetEndTag: null,
          packetBeginTag: null,
          packetEndTag: null,
          baseText: null,
          baseHash: null,
          baseLen: null,
          tail: "",
          harness: DEFAULT_MODEL_CHOICE.harness,
          model: DEFAULT_MODEL_CHOICE.model,
          thinking: DEFAULT_MODEL_CHOICE.thinking,
          origin,
        };
        refreshPlaceholderFromRun(placeholder, entry, run);
        recoveringRunIds.add(run.id);
        rt.activeRuns.set(snippet.id, placeholder);
        reserved.push({ entry, run, rt, runRec: placeholder });
      }
      return reserved;
    };

    const allReserved = [];
    try {
      // Synchronously reserve any running snippets already cached in the store BEFORE any await.
      allReserved.push(...reserveEntriesSync(activeStore.runningSnippets(scratchDir)));

      const loaded = await loadFreshStore(activeStore, scratchDir);
      if (!loaded.ok) {
        return {
          ok: false,
          stale: loaded.stale,
          error: loaded.error,
          recovered: 0,
          resumed: [],
        };
      }

      // Reconcile every earlier cached reservation against the fresh on-disk running inventory
      // by (spaceKey, snippet.id, run.id): drop obsolete reservations and refresh surviving matches.
      const freshEntries = activeStore.runningSnippets(scratchDir);
      const freshByKey = new Map();
      for (const entry of freshEntries) {
        const { spaceKey, snippet } = entry;
        if (filterSpaceKey && spaceKey !== filterSpaceKey) continue;
        const run = snippet?.run;
        if (!run || !run.id || run.status !== "running" || run.delivered === true) continue;
        freshByKey.set(`${spaceKey}\0${snippet.id}`, entry);
      }

      const reconciled = [];
      let droppedAny = false;
      for (const item of allReserved) {
        const { entry: oldEntry, run: oldRun, rt, runRec } = item;
        const freshEntry = freshByKey.get(`${oldEntry.spaceKey}\0${oldEntry.snippet.id}`) ?? null;
        const freshRun = freshEntry?.snippet?.run ?? null;
        if (!freshEntry || !freshRun || freshRun.id !== oldRun.id) {
          if (rt.activeRuns.get(oldEntry.snippet.id) === runRec) {
            rt.activeRuns.delete(oldEntry.snippet.id);
          }
          recoveringRunIds.delete(oldRun.id);
          droppedAny = true;
          continue;
        }
        refreshPlaceholderFromRun(runRec, freshEntry, freshRun);
        item.entry = freshEntry;
        item.run = freshRun;
        reconciled.push(item);
      }
      allReserved.length = 0;
      allReserved.push(...reconciled);

      // Synchronously reserve all remaining fresh running snippets BEFORE any async terminal/file queries!
      allReserved.push(...reserveEntriesSync(freshEntries));
      if (allReserved.length > 0 || droppedAny) onChange();

      const resumedPromises = [];
      let recoveredCount = 0;

      for (const item of allReserved) {
        const { entry, run, rt, runRec } = item;
        const { snippet } = entry;
        const origin = runRec.origin;
        let handedOff = false;

        try {
          if (run.level === "small") {
            recoveredCount += 1;
            await persistStatus(origin, snippet.id, run.id, {
              level: "small",
              spaceId: origin.spaceId ?? null,
              status: "stopped",
              reason: "Stopped when Herdr restarted",
              tokens: run.tokens ?? 0,
              seconds: run.seconds ?? 0,
              cap: run.cap ?? DEFAULT_CAPS.small,
              finishedAt: now(),
              requireRunningMatch: true,
            });
            onChange({ reloadDir: scratchDir });
            continue;
          }

          if (run.level === "medium") {
            recoveredCount += 1;
            const liveTerm = await verifyTerminalForRun({
              runId: run.id,
              spaceId: origin.spaceId ?? null,
              paneId: run.paneId,
              requireLive: true,
            });
            const verifiedAnyTerm = liveTerm || (await verifyTerminalForRun({
              runId: run.id,
              spaceId: origin.spaceId ?? null,
              paneId: run.paneId,
              requireLive: false,
            }));
            const resolvedPaneId = verifiedAnyTerm?.address ?? null;
            runRec.paneId = resolvedPaneId;

            const stopCheck = run.runDir
              ? await hasPrivateStopFile({
                  exec,
                  runDir: run.runDir,
                  runDev: runRec.runDev,
                  runIno: runRec.runIno,
                })
              : { ok: true, present: false };
            if (stopCheck.ok === false) {
              await persistStatus(origin, snippet.id, run.id, {
                level: "medium",
                role: run.role ?? null,
                spaceId: origin.spaceId ?? null,
                status: "failed",
                reason: stopCheck.error || "Could not verify run stop marker.",
                tokens: runRec.tokens,
                seconds: runRec.seconds,
                cap: runRec.tokenCap,
                paneId: resolvedPaneId,
                finishedAt: now(),
                requireRunningMatch: true,
              });
              onChange({ reloadDir: scratchDir });
              continue;
            }
            if (stopCheck.present) {
              runRec.stopRequested = true;
              runRec.stopFileWritten = true;
              if (!runRec.stopFailed) runRec.stopping = true;
            }

            const rawState = run.runDir
              ? await readTextFile(`${run.runDir}/state.json`).catch(() => null)
              : null;
            const st = parseJsonSafe(rawState);
            const stName = typeof st?.state === "string" ? st.state : null;

            runRec.phase = "running";
            runRec.recovering = false;
            runRec.state = stName || "running";
            if (typeof st?.seconds === "number") runRec.seconds = st.seconds;
            if (typeof st?.tokens === "number") runRec.tokens = st.tokens;
            if (typeof st?.last_tool === "string" && st.last_tool) runRec.lastTool = st.last_tool;
            if (st?.harness) runRec.harness = st.harness;
            if (st?.model) runRec.model = st.model;
            if (st?.thinking) runRec.thinking = st.thinking;

            if (stName === "done" || stName === "capped" || stName === "stopped" || stName === "failed") {
              handedOff = true;
              onChange();
              const finalRes = await finalizeMediumRun({
                origin,
                snippetId: snippet.id,
                runRec,
                allowExistingPacket: true,
              });
              resumedPromises.push(Promise.resolve(finalRes));
              continue;
            }

            if (liveTerm) {
              // Enforce the 3-per-space cap cleanly on resumed live runs.
              let liveActiveOther = 0;
              for (const [sid, rec] of rt.activeRuns.entries()) {
                if (sid !== snippet.id && !rec.recovering) liveActiveOther += 1;
              }
              if (liveActiveOther >= MAX_SPACE_ENHANCE_RUNS) {
                runRec.stopRequested = true;
                if (runRec.runDir) {
                  await writePrivateStopFile({
                    exec,
                    runDir: runRec.runDir,
                    runDev: runRec.runDev,
                    runIno: runRec.runIno,
                  }).catch(() => {});
                }
                await persistStatus(origin, snippet.id, run.id, {
                  level: "medium",
                  role: run.role ?? null,
                  spaceId: origin.spaceId ?? null,
                  status: "stopped",
                  reason: `At most ${MAX_SPACE_ENHANCE_RUNS} Enhance runs can run at once in this space.`,
                  tokens: runRec.tokens,
                  seconds: runRec.seconds,
                  cap: runRec.tokenCap,
                  paneId: resolvedPaneId,
                  finishedAt: now(),
                  requireRunningMatch: true,
                });
                onChange({ reloadDir: scratchDir });
                continue;
              }

              // If cancellation was persisted before restart without the stop marker file, write it now.
              if (runRec.stopRequested && !runRec.stopFailed && (!runRec.stopPersisted || !runRec.stopFileWritten) && runRec.runDir) {
                await applyStopPersistenceAndMarker({ origin, snippetId: snippet.id, runRec });
              }

              handedOff = true;
              onChange();
              resumedPromises.push(monitorMediumRun({ origin, snippetId: snippet.id, runRec }));
              continue;
            }

            const wasStopped = Boolean(runRec.stopRequested);
            await persistStatus(origin, snippet.id, run.id, {
              level: "medium",
              role: run.role ?? null,
              spaceId: origin.spaceId ?? null,
              status: wasStopped ? "stopped" : "failed",
              reason: wasStopped ? "Stopped by user" : "Run ended before completion",
              tokens: runRec.tokens,
              seconds: runRec.seconds,
              cap: runRec.tokenCap,
              paneId: resolvedPaneId,
              finishedAt: now(),
              requireRunningMatch: true,
            });
            onChange({ reloadDir: scratchDir });
            continue;
          }

          if (run.level === "large") {
            recoveredCount += 1;
            const stopCheck = run.runDir
              ? await hasPrivateStopFile({
                  exec,
                  runDir: run.runDir,
                  runDev: runRec.runDev,
                  runIno: runRec.runIno,
                })
              : { ok: true, present: false };
            if (stopCheck.ok === false) {
              await persistStatus(origin, snippet.id, run.id, {
                level: "large",
                role: null,
                spaceId: origin.spaceId ?? null,
                status: "failed",
                reason: stopCheck.error || "Could not verify run stop marker.",
                tokens: runRec.tokens,
                seconds: runRec.seconds,
                cap: runRec.tokenCap,
                finishedAt: now(),
                requireRunningMatch: true,
              });
              onChange({ reloadDir: scratchDir });
              continue;
            }
            if (stopCheck.present) {
              runRec.stopRequested = true;
              runRec.stopFileWritten = true;
              if (!runRec.stopFailed) runRec.stopping = true;
            }

            const rawPlan = run.runDir
              ? await readResultText({ readTextFile, exec, resultPath: `${run.runDir}/plan.json` })
              : "";
            const planState = parseJsonSafe(rawPlan);
            if (!planState || !planState.launch || !planState.parts || typeof planState.phase !== "string") {
              const wasStopped = Boolean(runRec.stopRequested);
              if (wasStopped && runRec.runDir) {
                const stopRes = runRec.stopFailed
                  ? { ok: false, error: runRec.stopError || "Could not stop Large run." }
                  : await applyStopPersistenceAndMarker({ origin, snippetId: snippet.id, runRec });
                if (!stopRes?.ok) {
                  runRec.recovering = false;
                  runRec.stopping = false;
                  runRec.stopFailed = true;
                  runRec.stopError = stopRes?.error || runRec.stopError || "Could not stop Large run.";
                  runRec.stopOnlyFallback = true;
                  runRec.stopFallbackReason = "Stopped by user";
                  handedOff = true;
                  onChange();
                  continue;
                }
              }
              await persistStatus(origin, snippet.id, run.id, {
                level: "large",
                role: null,
                spaceId: origin.spaceId ?? null,
                status: wasStopped ? "stopped" : "failed",
                reason: wasStopped ? "Stopped by user" : "Large run metadata (plan.json) is missing or invalid",
                tokens: runRec.tokens,
                seconds: runRec.seconds,
                cap: runRec.tokenCap,
                finishedAt: now(),
                requireRunningMatch: true,
              });
              onChange({ reloadDir: scratchDir });
              continue;
            }

            // Hydrate origin & runRec from plan.json cleanly; fail closed if spaceId cannot be resolved.
            origin.spaceId = origin.spaceId || (typeof planState.spaceId === "string" && planState.spaceId ? planState.spaceId : null);
            origin.cwd = planState.cwd || origin.cwd || null;
            origin.treeRoot = planState.treeRoot || origin.cwd || null;
            const prevParts = runRec.parts && typeof runRec.parts === "object" ? runRec.parts : {};
            runRec.planState = planState;
            runRec.parts = {};
            for (const [k, v] of Object.entries(planState.parts || {})) {
              if (!LARGE_PART_SET.has(k) || !v || typeof v !== "object") continue;
              const prev = prevParts[k];
              runRec.parts[k] = {
                ...v,
                stopFileWritten: Boolean(prev?.stopFileWritten),
                findingsText: null,
              };
            }
            for (const [k, prev] of Object.entries(prevParts)) {
              if (!LARGE_PART_SET.has(k) || !prev || typeof prev !== "object") continue;
              if (!runRec.parts[k]) {
                runRec.parts[k] = { ...prev };
              }
            }
            if (typeof origin.spaceId !== "string" || !origin.spaceId) {
              const wasStopped = Boolean(runRec.stopRequested);
              if (wasStopped && runRec.runDir) {
                const stopRes = runRec.stopFailed
                  ? { ok: false, error: runRec.stopError || "Could not stop Large run." }
                  : await applyStopPersistenceAndMarker({ origin, snippetId: snippet.id, runRec });
                if (!stopRes?.ok) {
                  runRec.recovering = false;
                  runRec.stopping = false;
                  runRec.stopFailed = true;
                  runRec.stopError = stopRes?.error || runRec.stopError || "Could not stop Large run.";
                  runRec.stopOnlyFallback = true;
                  runRec.stopFallbackReason = "Stopped by user";
                  handedOff = true;
                  onChange();
                  continue;
                }
              }
              await persistStatus(origin, snippet.id, run.id, {
                level: "large",
                role: null,
                spaceId: null,
                status: wasStopped ? "stopped" : "failed",
                reason: wasStopped ? "Stopped by user" : "Space ID is unavailable for Large run recovery",
                tokens: runRec.tokens,
                seconds: runRec.seconds,
                cap: runRec.tokenCap,
                finishedAt: now(),
                requireRunningMatch: true,
              });
              onChange({ reloadDir: scratchDir });
              continue;
            }
            runRec.phase = planState.phase;
            runRec.recovering = false;
            runRec.tokenCap = planState.cap ?? runRec.tokenCap ?? DEFAULT_CAPS.large;
            runRec.packetPath = planState.packetPath ?? runRec.packetPath;
            runRec.packetFileName = planState.packetFileName ?? runRec.packetFileName;
            runRec.harness = planState.launch.harness || runRec.harness;
            runRec.model = planState.launch.model || runRec.model;
            runRec.thinking = planState.launch.thinking || runRec.thinking;
            if (planState.parts["lead-join"]) {
              runRec.snippetBeginTag = planState.parts["lead-join"].snippetBeginTag ?? runRec.snippetBeginTag;
              runRec.snippetEndTag = planState.parts["lead-join"].snippetEndTag ?? runRec.snippetEndTag;
              runRec.packetBeginTag = planState.parts["lead-join"].packetBeginTag ?? runRec.packetBeginTag;
              runRec.packetEndTag = planState.parts["lead-join"].packetEndTag ?? runRec.packetEndTag;
            }
            syncLargeProgress(runRec);

            // Enforce the 3-per-space cap cleanly on resumed live Large runs.
            let liveActiveOther = 0;
            for (const [sid, rec] of rt.activeRuns.entries()) {
              if (sid !== snippet.id && !rec.recovering) liveActiveOther += 1;
            }
            if (liveActiveOther >= MAX_SPACE_ENHANCE_RUNS) {
              const capReason = `At most ${MAX_SPACE_ENHANCE_RUNS} Enhance runs can run at once in this space.`;
              runRec.stopRequested = true;
              const stopRes = runRec.stopFailed
                ? { ok: false, error: runRec.stopError || "Could not stop Large run." }
                : await applyStopPersistenceAndMarker({ origin, snippetId: snippet.id, runRec });
              if (!stopRes?.ok) {
                runRec.recovering = false;
                runRec.stopping = false;
                runRec.stopFailed = true;
                runRec.stopError = stopRes?.error || runRec.stopError || "Could not stop Large run.";
                runRec.stopOnlyFallback = true;
                runRec.stopFallbackReason = capReason;
                handedOff = true;
                onChange();
                continue;
              }
              await persistStatus(origin, snippet.id, run.id, {
                level: "large",
                role: null,
                spaceId: origin.spaceId ?? null,
                status: "stopped",
                reason: capReason,
                tokens: runRec.tokens,
                seconds: runRec.seconds,
                cap: runRec.tokenCap,
                paneId: firstOpenPaneId(runRec),
                partPanes: openPartPanesMap(runRec),
                replacePartPanes: true,
                finishedAt: now(),
                requireRunningMatch: true,
              });
              onChange({ reloadDir: scratchDir });
              continue;
            }

            // If cancellation was persisted before restart (or requested during recovery) without
            // all stop marker files, apply them now; on failure preserve Retry Stop fallback
            // without handing off to runLargePipeline or marking snippets.json stopped.
            if (runRec.stopRequested) {
              const needsStopApply = !runRec.stopPersisted || !runRec.stopFileWritten || hasUnstoppedPartDir(runRec);
              const stopRes = runRec.stopFailed
                ? { ok: false, error: runRec.stopError || "Could not stop Large run." }
                : (needsStopApply
                  ? await applyStopPersistenceAndMarker({ origin, snippetId: snippet.id, runRec })
                  : { ok: true });
              if (!stopRes?.ok) {
                runRec.recovering = false;
                runRec.stopping = false;
                runRec.stopFailed = true;
                runRec.stopError = stopRes?.error || runRec.stopError || "Could not stop Large run.";
                runRec.stopOnlyFallback = true;
                runRec.stopFallbackReason = "Stopped by user";
                handedOff = true;
                onChange();
                continue;
              }
            }

            handedOff = true;
            onChange();
            resumedPromises.push(runLargePipeline({
              origin,
              snippetId: snippet.id,
              runRec,
              planState,
              allowExistingPacket: true,
              recovered: true,
            }));
            continue;
          }
        } finally {
          if (!handedOff) {
            if (rt.activeRuns.get(snippet.id) === runRec) {
              rt.activeRuns.delete(snippet.id);
            }
            recoveringRunIds.delete(run.id);
          }
        }
      }

      return { ok: true, recovered: recoveredCount, resumed: resumedPromises };
    } finally {
      for (const { entry, run, rt, runRec } of allReserved) {
        if (runRec.recovering && rt.activeRuns.get(entry.snippet.id) === runRec) {
          rt.activeRuns.delete(entry.snippet.id);
          recoveringRunIds.delete(run.id);
        }
      }
      if (filterSpaceKey) {
        runtimeOf(filterSpaceKey).pendingRecoveries.delete(inventoryPromise);
      } else {
        const gSet = globalRecoveries.get(dirKey);
        if (gSet) {
          gSet.delete(inventoryPromise);
          if (gSet.size === 0) globalRecoveries.delete(dirKey);
        }
      }
      resolveInventory();
      onChange();
    }
  }

  return {
    stateFor,
    start,
    stop,
    show,
    toggleOriginal,
    dismissStatus,
    dismissError,
    recoverRuns,
  };
}
