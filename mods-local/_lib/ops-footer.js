// Pure ops-footer logic for chat mode (layout v4):
// settings validation, quota row budget, context bar math (Hamilton largest-remainder),
// model/usage formatting, Git status v2 parsing, location/state formatting, and footer palette.
// No import from "gpui-kit", "gpui-base", or "herdr", so Node tests run it directly.

const MAX_JSON_BYTES = 64 * 1024;

export const MIN_MAXIMUM_ROWS = 3;
export const MAX_MAXIMUM_ROWS = 12;
export const MIN_CLAUDE_POLL_SECONDS = 60;
export const MAX_CLAUDE_POLL_SECONDS = 3600;
/** Chat mode always renders the 3 fixed rows: model, location, and context bar. */
export const FIXED_FOOTER_ROWS = 3;
export const DEFAULT_OPS_FOOTER_SETTINGS = Object.freeze({
  maximumRows: 8,
  antigravityUsage: "auto",
});

export const CONTEXT_THRESHOLDS = Object.freeze({
  prepare: 60,
  transition: 75,
  critical: 90,
});
export const SYSTEM_PROMPT_WARNING_TOKENS = 10_000;
export const CONTEXT_SOURCES = Object.freeze(["sys", "prompt", "assistant", "think", "tools"]);
export const CONTEXT_LABELS = Object.freeze([
  ["sys", "sys", "S"],
  ["prompt", "pr", "P"],
  ["assistant", "as", "A"],
  ["think", "th", "T"],
  ["tools", "tl", "R"],
  ["free", "fr", "F"],
]);

const ANTIGRAVITY_MODES = new Set(["auto", "on", "off"]);
const VALID_EFFORTS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const AGY_MODEL_RE = /^[A-Za-z0-9._:/-]{1,120}$/;
const AGY_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const AGY_PATH_RE = /\/brain\/([A-Za-z0-9._-]+)\/\.system_generated\/logs\/transcript_full\.jsonl$/;

/**
 * Ops-footer color palette: maps semantic kinds to close app theme tokens with exact
 * ops-footer RGB fallbacks (`paint.ts`), and keeps fixed truecolor values for the
 * context bar blocks (`context-meter/bar.ts`) and quota chips (`ops-footer/widgets.ts`).
 */
export function opsFooterPalette(t) {
  return {
    text: t?.foreground ?? "#cdd6e4",
    muted: t?.muted ?? "#96a2b4",
    dim: t?.dim ?? "#687282",
    accent: t?.ansi4 ?? t?.accent ?? "#8ab4ff",
    success: t?.done ?? t?.ansi2 ?? "#7dd3a8",
    warning: t?.blocked ?? t?.ansi3 ?? "#ffc460",
    error: t?.ansi1 ?? "#ff7a7a",
    bar: {
      sys: "#81a1c1",
      prompt: "#88c0b0",
      assistant: "#7aa2f7",
      think: "#aa96e8",
      tools: "#cab692",
      free: "#1b212e",
      freePlan: "#202e4c",
      freeWarn: "#48361c",
      freeCrit: "#58202c",
      freeUnknown: "#3c4452",
      bandPlan: "#243456",
      bandWarn: "#523e22",
      bandCrit: "#642632",
      darkInk: "#0c141e",
      lightInk: "#cdd6e4",
      marker: "#7686a0",
      sysWarn: "#84121e",
    },
    chip: {
      normal: { fill: "#467688", onFill: "#e2ecf2", onRest: "#a8b4c4" },
      low: { fill: "#cc923c", onFill: "#181208", onRest: "#ffc460" },
      exhausted: { fill: "#c44040", onFill: "#ffeeee", onRest: "#ff7a7a" },
      unavailable: { fill: "#383e4a", onFill: "#828a98", onRest: "#828a98" },
      rest: "#1b212e",
    },
  };
}

function asPlainObject(raw) {
  if (raw === null || raw === undefined) return null;
  let obj = raw;
  if (typeof raw === "string") {
    if (!raw.trim() || raw.length > MAX_JSON_BYTES) return null;
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  return obj;
}

/**
 * Validates one untrusted ops-footer settings file (JSON string or parsed object).
 * Extracts only the fields chat mode uses (`maximumRows`, `antigravityUsage`).
 * Invalid or missing fields are omitted so defaults or lower layers remain intact.
 */
export function parseOpsFooterSettings(raw) {
  const obj = asPlainObject(raw);
  if (!obj) return {};
  const out = {};
  if (Object.hasOwn(obj, "maximumRows")) {
    const v = obj.maximumRows;
    if (typeof v === "number" && Number.isFinite(v)) {
      out.maximumRows = Math.max(MIN_MAXIMUM_ROWS, Math.min(MAX_MAXIMUM_ROWS, Math.round(v)));
    }
  }
  if (Object.hasOwn(obj, "antigravityUsage")) {
    const v = obj.antigravityUsage;
    if (typeof v === "string" && ANTIGRAVITY_MODES.has(v)) {
      out.antigravityUsage = v;
    }
  }
  return out;
}

/**
 * Merges global and profile ops-footer settings over the defaults from `extensions/ops-footer/settings.ts`.
 * Damaged or non-object inputs fall back cleanly to defaults.
 */
export function mergeOpsFooterSettings(globalRaw, profileRaw) {
  return {
    ...DEFAULT_OPS_FOOTER_SETTINGS,
    ...parseOpsFooterSettings(globalRaw),
    ...parseOpsFooterSettings(profileRaw),
  };
}

/**
 * Validates one untrusted `anthropic-usage/settings.json` file (JSON string or parsed object)
 * and extracts its clamped `pollSeconds` (60..3600, matching tenantext anthropic-usage/settings.ts),
 * or null when absent/invalid.
 */
export function parseAnthropicUsagePollSeconds(raw) {
  const obj = asPlainObject(raw);
  if (!obj || !Object.hasOwn(obj, "pollSeconds")) return null;
  const v = obj.pollSeconds;
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  return Math.max(MIN_CLAUDE_POLL_SECONDS, Math.min(MAX_CLAUDE_POLL_SECONDS, Math.floor(v)));
}

/** Merges global and profile `anthropic-usage/settings.json` `pollSeconds`, or null if neither sets one. */
export function mergeAnthropicUsagePollSeconds(globalRaw, profileRaw) {
  return parseAnthropicUsagePollSeconds(profileRaw) ?? parseAnthropicUsagePollSeconds(globalRaw);
}

/**
 * Extracts a validated agy conversation ID from its `transcript_full.jsonl` path, or null.
 */
export function agyConversationIdFromPath(transcriptPath) {
  if (typeof transcriptPath !== "string" || !transcriptPath) return null;
  const m = AGY_PATH_RE.exec(transcriptPath);
  if (!m) return null;
  const id = m[1];
  if (!AGY_ID_RE.test(id) || id.includes("..")) return null;
  return id;
}

/**
 * The session ID of a Claude Code transcript path (`.../<id>.jsonl`), or null. The ID becomes a
 * part of a file name, so only the characters of the status line cache name pass.
 */
export function claudeSessionIdFromPath(transcriptPath) {
  if (typeof transcriptPath !== "string") return null;
  const m = /(?:^|\/)([A-Za-z0-9_-]{1,128})\.jsonl$/.exec(transcriptPath);
  return m ? m[1] : null;
}

/**
 * Validates an untrusted agy session metadata cache file (`agy-session-<id>.json`).
 * Returns null if damaged or empty; never throws.
 */
export function parseAgySessionMeta(raw) {
  const obj = asPlainObject(raw);
  if (!obj) return null;
  const meta = {};
  // The status lines of the kit keep the status line input of the harness: `input.context_window`.
  const nested = asPlainObject(asPlainObject(obj.input)?.context_window);
  const win = obj.context_window_size ?? obj.contextWindow ?? obj.window ?? nested?.context_window_size;
  if (typeof win === "number" && Number.isFinite(win) && win >= 1000 && win <= 100_000_000) {
    meta.contextWindow = Math.round(win);
  }
  const effortRaw = obj.effort ?? obj.thinkingLevel ?? obj.thinking;
  if (typeof effortRaw === "string") {
    const lower = effortRaw.trim().toLowerCase();
    if (VALID_EFFORTS.has(lower)) meta.effort = lower;
  }
  const cost = obj.cost_usd ?? obj.costUsd ?? obj.totalCostUSD;
  if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0 && cost <= 100_000) {
    meta.costUsd = cost;
  }
  if (typeof obj.model === "string" && AGY_MODEL_RE.test(obj.model.trim())) {
    meta.model = obj.model.trim();
  }
  return Object.keys(meta).length > 0 ? meta : null;
}

function isQuotaAlertRow(row) {
  if (!row || typeof row !== "object") return false;
  if (row.state === "error") return true;
  const windows = Array.isArray(row.windows) ? row.windows : [];
  return windows.some((w) => w && (w.level === "low" || w.level === "exhausted"));
}

/**
 * Applies `antigravityUsage` and `maximumRows` budget to quota rows from `buildRows()`.
 * Follows `extensions/ops-footer/render.ts`:
 * - `antigravityUsage === "off"` omits the Antigravity row.
 * - `maximumRows - 3` quota slots are available (3 fixed rows: model, location, context bar).
 * - Alerts stay first, then logged-in rows, then `no login` rows drop first.
 * - Kept rows preserve identity order; `overflow` counts dropped accounts for the dim `+N` tail.
 */
export function selectFooterQuotaRows(rows, rawSettings = DEFAULT_OPS_FOOTER_SETTINGS) {
  const cfg = { ...DEFAULT_OPS_FOOTER_SETTINGS, ...(rawSettings || {}) };
  const list = Array.isArray(rows) ? rows.filter((r) => r && typeof r === "object") : [];
  const filtered = cfg.antigravityUsage === "off"
    ? list.filter((r) => r.provider !== "antigravity")
    : list;

  const maxRows = typeof cfg.maximumRows === "number" && Number.isFinite(cfg.maximumRows)
    ? Math.max(MIN_MAXIMUM_ROWS, Math.min(MAX_MAXIMUM_ROWS, Math.round(cfg.maximumRows)))
    : DEFAULT_OPS_FOOTER_SETTINGS.maximumRows;
  const slots = Math.max(0, maxRows - FIXED_FOOTER_ROWS);

  if (filtered.length <= slots) {
    return { rows: filtered, overflow: 0 };
  }
  if (slots === 0) {
    return { rows: [], overflow: filtered.length };
  }

  const ranked = filtered
    .map((row, index) => ({
      row,
      index,
      alert: isQuotaAlertRow(row) ? 1 : 0,
      noLogin: row.login === false ? 1 : 0,
    }))
    .sort((a, b) => (b.alert - a.alert) || (a.noLogin - b.noLogin) || (a.index - b.index));

  const keepIndexes = new Set(ranked.slice(0, slots).map((item) => item.index));
  const kept = filtered.filter((_row, index) => keepIndexes.has(index));
  return { rows: kept, overflow: filtered.length - kept.length };
}

/** Token formatter matching `extensions/ops-footer/view.ts` (`tokens`). */
export function formatFooterTokens(n) {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return "0";
  if (n < 1000) return `${Math.round(n)}`;
  if (n < 100_000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** Splits provider and model name for the model row (provider muted, model in text weight). */
export function parseModelIdentity({ model = null, modelProvider = null, modelId = null, agent = null } = {}) {
  const cleanProvider = typeof modelProvider === "string" && modelProvider.trim() ? modelProvider.trim() : null;
  const cleanId = typeof modelId === "string" && modelId.trim() ? modelId.trim() : null;
  if (cleanProvider && cleanId) {
    return { provider: cleanProvider, model: cleanId };
  }
  const raw = typeof model === "string" && model.trim() ? model.trim() : null;
  if (!raw) return { provider: null, model: null };
  const slash = raw.indexOf("/");
  if (slash > 0 && slash < raw.length - 1) {
    return { provider: raw.slice(0, slash), model: raw.slice(slash + 1) };
  }
  if (agent === "claude") return { provider: "anthropic", model: raw };
  if (agent === "agy") return { provider: "antigravity", model: raw };
  return { provider: null, model: raw };
}

/** Thinking level semantic color kind (`warning` for high/xhigh/max, `accent` else, null if off/absent). */
export function thinkingTone(level) {
  if (typeof level !== "string") return null;
  const clean = level.trim();
  if (!clean || clean.toLowerCase() === "off") return null;
  const lower = clean.toLowerCase();
  return lower === "high" || lower === "xhigh" || lower === "max" ? "warning" : "accent";
}

/** Formats session token totals and cost for the right side of the model row. */
export function formatModelUsage(usage) {
  if (!usage || !usage.hasUsage) return "";
  const parts = [];
  const uncached = typeof usage.uncachedInput === "number" && Number.isFinite(usage.uncachedInput) ? usage.uncachedInput : 0;
  const cacheRead = typeof usage.cacheRead === "number" && Number.isFinite(usage.cacheRead) ? usage.cacheRead : 0;
  const cacheWrite = typeof usage.cacheWrite === "number" && Number.isFinite(usage.cacheWrite) ? usage.cacheWrite : 0;
  const totalInput = typeof usage.input === "number" && Number.isFinite(usage.input) ? usage.input : 0;
  const output = typeof usage.output === "number" && Number.isFinite(usage.output) ? usage.output : 0;
  const cost = typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd) ? usage.costUsd : 0;

  if (uncached > 0) parts.push(`↑${formatFooterTokens(uncached)}`);
  else if (cacheRead === 0 && cacheWrite === 0 && totalInput > 0) parts.push(`↑${formatFooterTokens(totalInput)}`);
  if (output > 0) parts.push(`↓${formatFooterTokens(output)}`);
  if (cacheRead > 0) parts.push(`R${formatFooterTokens(cacheRead)}`);
  if (cacheWrite > 0) parts.push(`W${formatFooterTokens(cacheWrite)}`);
  if (cost > 0) parts.push(`$${cost < 0.01 ? cost.toFixed(3) : cost.toFixed(2)}`);
  return parts.join(" ");
}

/** Parses `git status --porcelain=v2 --branch` output into structured facts. */
export function parseGitPorcelainV2(stdout) {
  const result = {
    isRepo: true,
    branch: null,
    oid: null,
    staged: 0,
    modified: 0,
    untracked: 0,
    ahead: 0,
    behind: 0,
  };
  if (typeof stdout !== "string") return result;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith("# branch.head ")) {
      result.branch = line.slice("# branch.head ".length).trim() || null;
    } else if (line.startsWith("# branch.oid ")) {
      const oid = line.slice("# branch.oid ".length).trim();
      if (oid && oid !== "(initial)") result.oid = oid;
    } else if (line.startsWith("# branch.ab ")) {
      const m = /\+(\d+)\s+-(\d+)/.exec(line);
      if (m) {
        result.ahead = Number(m[1]) || 0;
        result.behind = Number(m[2]) || 0;
      }
    } else if (line.startsWith("1 ") || line.startsWith("2 ")) {
      const xy = line.slice(2, 4);
      if (xy.length === 2) {
        if (xy[0] !== ".") result.staged += 1;
        if (xy[1] !== ".") result.modified += 1;
      }
    } else if (line.startsWith("u ")) {
      result.modified += 1;
    } else if (line.startsWith("? ")) {
      result.untracked += 1;
    }
  }
  if (result.branch === "(detached)") {
    result.branch = result.oid ? `@${result.oid.slice(0, 7)}` : "detached";
  }
  return result;
}

/** Counts worktrees from `git worktree list --porcelain` output. */
export function parseWorktreeCount(stdout) {
  if (typeof stdout !== "string" || !stdout) return 0;
  let count = 0;
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) count += 1;
  }
  return count;
}

export function shortenHomePath(cwd, homeDir = null) {
  if (typeof cwd !== "string" || !cwd.trim()) return "";
  const clean = cwd.trim().replace(/\/+$/, "") || "/";
  if (typeof homeDir === "string" && homeDir.trim()) {
    const h = homeDir.trim().replace(/\/+$/, "");
    if (clean === h) return "~";
    if (clean.startsWith(`${h}/`)) return `~${clean.slice(h.length)}`;
  }
  return clean;
}

function pathBasename(p) {
  if (typeof p !== "string" || !p.trim()) return "";
  const clean = p.trim().replace(/\/+$/, "");
  if (!clean) return "/";
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

/** Builds location row left-side pieces matching `extensions/ops-footer/view.ts` and `render.ts`. */
export function formatLocationParts({ cwd = null, homeDir = null, git = null } = {}) {
  const pwd = shortenHomePath(cwd, homeDir);
  const dirName = pwd === "~" ? "~" : pathBasename(cwd);
  const isRepo = Boolean(git && git.isRepo);
  const branch = isRepo && typeof git.branch === "string" && git.branch ? git.branch : null;
  const facts = [];
  const compactFacts = [];
  if (isRepo) {
    if (git.staged > 0) facts.push(`${git.staged} staged`);
    if (git.modified > 0) facts.push(`${git.modified} modified`);
    if (git.untracked > 0) facts.push(`${git.untracked} untracked`);
    if (git.ahead > 0) facts.push(`ahead ${git.ahead}`);
    if (git.behind > 0) facts.push(`behind ${git.behind}`);

    const changed = (git.staged || 0) + (git.modified || 0) + (git.untracked || 0);
    if (changed > 0) compactFacts.push(`${changed} changed`);
    if (git.ahead > 0) compactFacts.push(`ahead ${git.ahead}`);
    if (git.behind > 0) compactFacts.push(`behind ${git.behind}`);
  }
  const worktrees = isRepo && typeof git.worktreeCount === "number" && git.worktreeCount > 1
    ? `${git.worktreeCount} wt`
    : null;
  return { dirName, branch, facts, compactFacts, worktrees, pwd, isRepo };
}

/** Duration format for the location row right side: `14s`, `4m 18s`, `1h 12m`. */
export function formatFooterDuration(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (totalMin < 60) return sec > 0 ? `${totalMin}m ${sec}s` : `${totalMin}m`;
  const hours = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  return min > 0 ? `${hours}h ${min}m` : `${hours}h`;
}

/** Agent state word, tone, and elapsed duration for the location row right side. */
export function formatAgentFooterState(target, { workingSince = null, sessionStartedAt = null, nowMs = Date.now() } = {}) {
  const status = target?.status || "idle";
  const isFile = target?.kind === "file";
  const isWorking = target?.kind === "ready" && status === "working";
  const isBlocked = target?.kind === "ready" && (status === "blocked" || target?.reportedState === "blocked");
  const isDone = target?.kind === "ready" && status === "done" && !isBlocked;

  let text = "idle";
  let kind = "dim";
  let bold = false;
  if (isFile) {
    text = "preview";
    kind = "accent";
  } else if (isBlocked) {
    text = "blocked";
    kind = "warning";
    bold = true;
  } else if (isWorking) {
    text = "working";
    kind = "accent";
    bold = true;
  } else if (isDone) {
    text = "idle";
    kind = "dim";
  }

  let duration = "";
  if (isWorking && typeof workingSince === "number" && Number.isFinite(workingSince)) {
    duration = formatFooterDuration(Math.max(0, nowMs - workingSince));
  } else if (!isFile) {
    const start = (typeof sessionStartedAt === "number" && Number.isFinite(sessionStartedAt))
      ? sessionStartedAt
      : (typeof target?.createdMs === "number" && Number.isFinite(target.createdMs) ? target.createdMs : null);
    if (start !== null && nowMs >= start) {
      duration = formatFooterDuration(nowMs - start);
    }
  }

  return { text, kind, bold, duration, isWorking, isBlocked };
}

/**
 * Reconciled 6-source weights `[sys, prompt, assistant, think, tools, free]` matching
 * `extensions/context-meter/snapshot.ts`. Returns null when `window` is unknown.
 */
export function reconciledContextWeights(used, window, estimates = null) {
  if (typeof window !== "number" || !Number.isFinite(window) || window <= 0) return null;
  const u = typeof used === "number" && Number.isFinite(used) && used >= 0 ? used : 0;
  const clampedUsed = Math.min(u, window);
  const est = estimates && typeof estimates === "object" ? estimates : {};
  const raw = CONTEXT_SOURCES.map((key) => {
    const n = est[key];
    return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
  });
  const total = raw.reduce((a, b) => a + b, 0);
  const usedWeights = raw.map((n, i) => (total > 0 ? (n / total) * clampedUsed : (i === 1 ? clampedUsed : 0)));
  return [...usedWeights, Math.max(0, window - clampedUsed)];
}

/**
 * Hamilton (largest-remainder) allocation with stable source-order ties, matching
 * `extensions/context-meter/snapshot.ts`. Guarantees sum === total for integer total >= 0.
 */
export function allocateHamilton(weights, total) {
  const nTotal = Number.isFinite(total) ? Math.max(0, Math.floor(total)) : 0;
  if (!Array.isArray(weights) || weights.length === 0) return [];
  const sum = weights.reduce((a, b) => a + (Number.isFinite(b) && b > 0 ? b : 0), 0);
  if (!(sum > 0)) {
    return weights.map((_w, i) => (i === weights.length - 1 ? nTotal : 0));
  }
  const exact = weights.map((w) => ((Number.isFinite(w) && w > 0 ? w : 0) / sum) * nTotal);
  const result = exact.map(Math.floor);
  const order = exact
    .map((v, i) => ({ i, rem: v - result[i] }))
    .sort((a, b) => (b.rem - a.rem) || (a.i - b.i));
  const remaining = nTotal - result.reduce((a, b) => a + b, 0);
  for (let i = 0; i < remaining; i += 1) {
    result[order[i].i] += 1;
  }
  return result;
}

function pickSegmentLabel(forms, availPx, isFree) {
  const charPx = 6.3;
  const padPx = isFree ? 10 : 6;
  if (availPx < 14) return "";
  for (const form of forms) {
    if (form.length * charPx + padPx <= availPx) return form;
  }
  return "";
}

/**
 * Builds the full GPUI render model for the context bar (layout v4).
 * When `window` is unknown: never invents a window; shows used tokens and no percent.
 */
export function buildContextBarModel({
  used = null,
  window = null,
  estimates = null,
  widthPx = 600,
  palette = opsFooterPalette(null),
} = {}) {
  const wPx = Math.max(120, Math.floor(Number.isFinite(widthPx) ? widthPx : 600));
  const hasUsed = typeof used === "number" && Number.isFinite(used) && used > 0;
  const hasWindow = typeof window === "number" && Number.isFinite(window) && window > 0;

  if (!hasWindow) {
    const rightText = hasUsed ? formatFooterTokens(used) : "";
    return {
      knownWindow: false,
      stage: "UNKNOWN",
      stageWord: null,
      stageColor: palette.muted,
      barBg: palette.bar.freeUnknown,
      segments: [],
      markers: [],
      freeBands: [],
      leftLabel: hasUsed ? "context (window unknown)" : "context unknown",
      rightTotals: rightText,
      rightPercent: "",
      systemWarning: false,
      widthPx: wPx,
    };
  }

  const u = typeof used === "number" && Number.isFinite(used) && used >= 0 ? used : 0;
  const pct = (u / window) * 100;
  const pctRounded = Math.min(100, Math.round(pct));
  let stage = "OK";
  let stageWord = null;
  let stageColor = palette.bar.lightInk;
  let freeBg = palette.bar.free;
  if (pct >= CONTEXT_THRESHOLDS.critical) {
    stage = "CRIT";
    stageWord = "CRIT";
    stageColor = palette.error;
    freeBg = palette.bar.freeCrit;
  } else if (pct >= CONTEXT_THRESHOLDS.transition) {
    stage = "WARN";
    stageWord = "WARN";
    stageColor = palette.warning;
    freeBg = palette.bar.freeWarn;
  } else if (pct >= CONTEXT_THRESHOLDS.prepare) {
    stage = "PLAN";
    stageWord = "PLAN";
    stageColor = palette.accent;
    freeBg = palette.bar.freePlan;
  }

  const sysEst = typeof estimates?.sys === "number" && Number.isFinite(estimates.sys) ? estimates.sys : 0;
  const systemWarning = sysEst >= SYSTEM_PROMPT_WARNING_TOKENS;
  const weights = reconciledContextWeights(u, window, estimates);
  const widths = allocateHamilton(weights, wPx);

  const rightTotals = `${formatFooterTokens(u)}/${formatFooterTokens(window)}`;
  const rightPercent = `${pctRounded}%`;
  const overlayChars = (stageWord ? stageWord.length + 1 : 0) + rightTotals.length + 1 + rightPercent.length + 2;
  const overlayPx = Math.ceil(overlayChars * 6.4) + 12;

  const blockColors = [
    palette.bar.sys,
    palette.bar.prompt,
    palette.bar.assistant,
    palette.bar.think,
    palette.bar.tools,
    freeBg,
  ];
  const keys = [...CONTEXT_SOURCES, "free"];

  const segments = [];
  let cursor = 0;
  for (let i = 0; i < widths.length; i += 1) {
    const segW = widths[i];
    const start = cursor;
    const end = cursor + segW;
    cursor = end;
    if (segW <= 0) continue;
    const isFree = i === widths.length - 1;
    const usableW = Math.max(0, Math.min(end, wPx - overlayPx) - start);
    const label = pickSegmentLabel(CONTEXT_LABELS[i], usableW, isFree);
    segments.push({
      key: keys[i],
      start,
      width: segW,
      isFree,
      bg: blockColors[i],
      fg: isFree ? palette.bar.lightInk : (i === 0 && systemWarning ? palette.bar.sysWarn : palette.bar.darkInk),
      bold: i === 0 && systemWarning,
      label,
    });
  }

  const freeSeg = segments.find((s) => s.isFree);
  const usedEnd = freeSeg ? freeSeg.start : wPx;
  const markerLimit = Math.max(0, wPx - overlayPx);
  const markers = [CONTEXT_THRESHOLDS.prepare, CONTEXT_THRESHOLDS.transition, CONTEXT_THRESHOLDS.critical]
    .map((p) => {
      const x = Math.min(wPx - 1, Math.floor((wPx * p) / 100));
      return {
        percent: p,
        x,
        color: x >= usedEnd ? palette.bar.marker : palette.bar.darkInk,
      };
    })
    .filter((mk) => mk.x < markerLimit);

  // Subtle threshold bands inside the free region starting at 60%, 75%, 90%.
  const freeBands = [];
  if (freeSeg && freeSeg.width > 0) {
    const bandSpecs = [
      { p: CONTEXT_THRESHOLDS.prepare, bg: palette.bar.bandPlan },
      { p: CONTEXT_THRESHOLDS.transition, bg: palette.bar.bandWarn },
      { p: CONTEXT_THRESHOLDS.critical, bg: palette.bar.bandCrit },
    ];
    for (let i = 0; i < bandSpecs.length; i += 1) {
      const startX = Math.max(freeSeg.start, Math.floor((wPx * bandSpecs[i].p) / 100));
      const nextX = i + 1 < bandSpecs.length ? Math.floor((wPx * bandSpecs[i + 1].p) / 100) : wPx;
      const bandW = Math.max(0, Math.min(wPx, nextX) - startX);
      if (bandW > 0) {
        freeBands.push({ left: startX, width: bandW, bg: bandSpecs[i].bg });
      }
    }
  }

  return {
    knownWindow: true,
    stage,
    stageWord,
    stageColor,
    barBg: freeBg,
    segments,
    markers,
    freeBands,
    leftLabel: "",
    rightTotals,
    rightPercent,
    systemWarning,
    widthPx: wPx,
  };
}
