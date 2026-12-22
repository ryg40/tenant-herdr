// sources.js: the rules that turn the quota readings into rows. quota_read.py opens the files (the list of
// files is there); main.js runs it and draws. No "herdr" import, so `node --test` loads this file as it is.
//
// Every value that reaches the view passes an allow-list here. Account labels come from fixed ids
// (never from a label in a file), window labels from fixed names, percents from finite numbers in
// 0..100, and times from strict timestamps. No text of a provider reaches the view. The reader applies
// the same lists before it writes its answer, so no text of a provider leaves the reader either.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** main.js reads the files again after this time (the task allows 30 to 60 seconds). */
export const REFRESH_MS = 45_000;
/** The chip thresholds of the operations footer. */
export const LOW_PERCENT = 25;
export const EXHAUSTED_PERCENT = 10;
/** A reading older than this is no reading: the footer keeps a last good reading for one day at most. */
export const MAX_AGE_MS = DAY;
/** The lifetime floor of the footer for a quota reading, with its default poll: 2 x 60 s + 33 s. */
export const FLOOR_MS = 153_000;
/** A time later than the clock by more than this contradicts the reading (the clock skew of the footer). */
const SKEW_MS = 5 * MINUTE;
/** A reset further from now than this is not a quota window. */
const RESET_RANGE_MS = 400 * DAY;
/** The default poll period of the Claude readings (`pollSeconds` 300). The mod reads no settings file. */
const CLAUDE_POLL_SECONDS = 300;
const MIN_CLAUDE_POLL_SECONDS = 60;
const MAX_CLAUDE_POLL_SECONDS = 3600;
/** The Claude lifetime of the footer: 2 poll periods (at least the floor) + one refresh of the mod. */
export const CLAUDE_LIFETIME_MS = Math.max(2 * CLAUDE_POLL_SECONDS * 1000, FLOOR_MS) + REFRESH_MS;
/** Claude reading lifetime for a configured `pollSeconds` (60..3600), defaulting to CLAUDE_LIFETIME_MS. */
export function claudeLifetimeMs(pollSeconds = CLAUDE_POLL_SECONDS) {
  const secs = finite(pollSeconds);
  const clamped = secs !== undefined
    ? Math.max(MIN_CLAUDE_POLL_SECONDS, Math.min(MAX_CLAUDE_POLL_SECONDS, Math.floor(secs)))
    : CLAUDE_POLL_SECONDS;
  return Math.max(2 * clamped * 1000, FLOOR_MS) + REFRESH_MS;
}
/** The Codex floor of the status line that writes `codex-usage.json`: 2 polls of its default 300 s + 33 s. */
export const CODEX_FLOOR_MS = 2 * 300_000 + 33_000;
/** An account hash of a slot reading: 12 hex digits of a SHA-256. It is only compared, never shown. */
const ACCOUNT_HASH = /^[0-9a-f]{12}$/;
/** The footer runs `agy` one time in 5 minutes and keeps a reading for three poll periods. */
export const ANTIGRAVITY_LIFETIME_MS = Math.max(3 * 5 * MINUTE, FLOOR_MS) + REFRESH_MS;
/**
 * Pi polls Google AI Ultra one time in 5 minutes. The Claude Code status line keeps a reading for that poll and the
 * lifetime floor (5 minutes + 153 s); then one refresh of the mod.
 */
export const GOOGLE_LIFETIME_MS = 5 * MINUTE + FLOOR_MS + REFRESH_MS;
/** The footer polls OpenRouter one time in 5 minutes and keeps a reading for three poll periods (15 minutes). */
export const OPENROUTER_LIFETIME_MS = Math.max(3 * 5 * MINUTE, FLOOR_MS) + REFRESH_MS;
/** The footer's back-off after a sign-in request of `agy`. A longer back-off in the file does not hold. */
const ANTIGRAVITY_BACKOFF_MS = 6 * HOUR;
/** A provider check older than this makes a saved period end `stale`. */
const PERIOD_STALE_MS = DAY;

const record = (v) => (v !== null && typeof v === "object" && !Array.isArray(v) ? v : undefined);
const finite = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
/** A percent in 0..100. A string never counts: the writers store numbers. */
const percentOf = (v) => {
  const n = finite(v);
  return n !== undefined && n >= 0 && n <= 100 ? n : undefined;
};
/** A count in 0..10,000,000 (Copilot requests). */
const countOf = (v) => {
  const n = finite(v);
  return n !== undefined && n >= 0 && n <= 10_000_000 ? n : undefined;
};
/** A US dollar limit or spend in 0..1,000,000,000 (OpenRouter). */
const moneyOf = (v) => {
  const n = finite(v);
  return n !== undefined && n >= 0 && n <= 1_000_000_000 ? n : undefined;
};
/** A US dollar balance in -1,000,000,000..1,000,000,000 (OpenRouter). */
const balanceOf = (v) => {
  const n = finite(v);
  return n !== undefined && n >= -1_000_000_000 && n <= 1_000_000_000 ? n : undefined;
};
/** The time of a reading in epoch ms: after 2001, and not later than the clock plus the skew. */
const readingTime = (v, now) => {
  const n = finite(v);
  return n !== undefined && n > 1e12 && n <= now + SKEW_MS ? n : undefined;
};
/** A reset time in epoch ms, inside the reset range around now. */
const resetTime = (ms, now) => (ms !== undefined && Math.abs(ms - now) <= RESET_RANGE_MS ? ms : undefined);

/** The reader of the files, in the folder of the mod. It takes no argument: its list of files is fixed. */
export const READER = "quota_read.py";
/** The Claude account slots of `claude-account`. */
export const CLAUDE_SLOTS = Object.freeze(["1", "2", "3"]);
/** The keys of the files of quota_read.py. Any other key of its output is left. */
export const FILE_KEYS = [
  "store",
  "usage", ...CLAUDE_SLOTS.map((slot) => `usage-${slot}`),
  "rate-limits", ...CLAUDE_SLOTS.map((slot) => `rate-limits-${slot}`),
  "codex", "copilot", "antigravity", "openrouter", "google",
];

/**
 * The files from the answer of quota_read.py: for each key, the checked fields of its file. The reader parses the
 * files and writes no other text of them. A complete answer has `ok: true` and every key of FILE_KEYS in `files`,
 * an object for a reading and null for none. Any other answer gives undefined, so the caller keeps its last files:
 * an answer that lacks a key never clears a row.
 */
export function readerFiles(stdout) {
  const out = parseJson(stdout);
  const files = record(out?.files);
  if (out?.ok !== true || !files) return undefined;
  if (!FILE_KEYS.every((key) => Object.hasOwn(files, key) && (files[key] === null || record(files[key])))) return undefined;
  return Object.fromEntries(FILE_KEYS.filter((key) => files[key] !== null).map((key) => [key, files[key]]));
}

/** A JSON object from a text, or undefined. */
export function parseJson(text) {
  if (typeof text !== "string" || !text || text.length > 262_144) return undefined;
  try {
    return record(JSON.parse(text));
  } catch {
    return undefined;
  }
}

const ZONED = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;
/** Epoch ms of an ISO 8601 time with a real calendar date and a zone (`Z` or `+hh:mm`), or undefined. */
export function zonedTime(value) {
  if (typeof value !== "string" || value.length > 40) return undefined;
  const m = ZONED.exec(value);
  if (!m) return undefined;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (year < 2000 || month < 1 || month > 12 || day < 1 || day > days || hour > 23 || minute > 59 || second > 59) return undefined;
  const offsetHours = m[10] ? Number(m[10]) : 0;
  const offsetMinutes = m[11] ? Number(m[11]) : 0;
  if (offsetHours > 23 || offsetMinutes > 59) return undefined;
  const offset = (m[9] === "-" ? -1 : 1) * (offsetHours * 60 + offsetMinutes) * MINUTE;
  const millis = m[7] ? Number(m[7].padEnd(3, "0").slice(0, 3)) : 0;
  return Date.UTC(year, month - 1, day, hour, minute, second, millis) - offset;
}

// --- Claude: the shared readings of anthropic-usage and of the Claude Code status line -------------------------

/**
 * The windows of the Claude meter, in this order: the allow-list of the footer. The footer shows no 5-hour window
 * (`session`, `five_hour`): no chip, no state, no reset and no age.
 */
export const CLAUDE_WINDOWS = ["7d", "opus", "sonnet", "fable"];
const CLAUDE_KINDS = new Map([["weekly_all", "7d"]]);
const CLAUDE_SCOPED = new Set(["opus", "sonnet", "fable"]);
/** ASCII whitespace and the no-break space around a model name, as ASCII_SPACE of quota_read.py: trim() removes other spaces than Python's strip(). */
const ASCII_SPACE = /^[ \t\n\v\f\r\u00a0]+|[ \t\n\v\f\r\u00a0]+$/g;
const scopedLabel = (scope) => {
  const name = record(record(scope)?.model)?.display_name;
  const label = typeof name === "string" && name.length <= 32 ? name.replace(ASCII_SPACE, "").toLowerCase() : undefined;
  return label && CLAUDE_SCOPED.has(label) ? label : undefined;
};

/** The account hash of a reading (`account`), or undefined. It never reaches the view. */
const accountOf = (v) => (typeof v?.account === "string" && ACCOUNT_HASH.test(v.account) ? v.account : undefined);

/** A usage reading (`usage.json`, `usage-<slot>.json`): the `limits` of the usage endpoint, `percent` used. */
export function claudeUsage(file, now) {
  const v = record(file);
  const at = readingTime(v?.at, now);
  if (at === undefined) return undefined;
  const windows = [];
  for (const raw of Array.isArray(v.limits) ? v.limits.slice(0, 16) : []) {
    const l = record(raw);
    if (!l) continue;
    const label = CLAUDE_KINDS.get(l.kind) ?? (l.kind === "weekly_scoped" ? scopedLabel(l.scope) : undefined);
    const used = percentOf(l.percent);
    if (!label || used === undefined || windows.some((w) => w.label === label)) continue;
    windows.push({ label, remaining: 100 - used, resetsAt: resetTime(zonedTime(l.resets_at), now) });
  }
  return { at, windows, account: accountOf(v) };
}

/** A session reading of the Claude Code status line (`rate-limits*.json`): `used_percentage`, the reset in epoch seconds. Its `five_hour` is left out. */
export function claudeSession(file, now) {
  const v = record(file);
  const at = readingTime(v?.at, now);
  if (at === undefined) return undefined;
  const limits = record(v.limits) ?? {};
  const windows = [];
  for (const [key, label] of [["seven_day", "7d"]]) {
    const l = record(limits[key]);
    const used = percentOf(l?.used_percentage);
    if (used === undefined) continue;
    const seconds = finite(l.resets_at);
    windows.push({ label, remaining: 100 - used, resetsAt: seconds === undefined ? undefined : resetTime(seconds * 1000, now) });
  }
  return { at, windows, account: accountOf(v) };
}

// Both readings name one live window: the resets are known, still ahead, and within a minute of each other.
const sameWindow = (a, b, now) => a.resetsAt > now && b.resetsAt > now && Math.abs(a.resetsAt - b.resetsAt) <= MINUTE;

/**
 * One Claude account from its two readings. The usage reading has every window; the session reading has `7d`
 * and is newer while Claude Code runs. Each window comes from the newest reading that has it (the usage
 * reading on a tie). One exception: when both readings give a window with the same reset (still ahead, within a
 * minute) and their percents differ, the reading with less left wins, because the use of one window never
 * falls. Each Claude Code session writes its own last percent with the time of now, so an idle session can write
 * an old percent as the newest reading. `checkedAt` is the time of the oldest reading that gives a window, and
 * `sources` names only the readings that give one. When both readings hold an account hash and the hashes differ, the slot changed its
 * login between them. A newer time does not prove which account the slot holds now (a late usage poll of the old
 * account can end after a session reading of the new one), and no permitted file names that account: no row, so
 * a row never shows the windows of another account. The hashes of every valid reading count, also of a reading older
 * than the age cutoff: the cutoff only selects the windows, so the evidence of a second account is never lost.
 */
export function claudeAccount(usage, session, now, names) {
  const hashes = new Set([usage, session].map((reading) => reading?.account).filter(Boolean));
  if (hashes.size > 1) return undefined;
  const readings = [usage, session]
    .map((reading, i) => ({ reading, name: names[i] }))
    .filter((x) => x.reading && now - x.reading.at <= MAX_AGE_MS);
  const winners = new Map();
  for (const x of readings) {
    for (const w of x.reading.windows) {
      const held = winners.get(w.label);
      const lower = held && w.remaining !== held.w.remaining && sameWindow(w, held.w, now);
      if (!held || (lower ? w.remaining < held.w.remaining : x.reading.at > held.x.reading.at)) {
        winners.set(w.label, { w, x });
      }
    }
  }
  const windows = CLAUDE_WINDOWS.filter((label) => winners.has(label)).map((label) => winners.get(label).w);
  if (!windows.length) return undefined;
  const used = readings.filter((x) => [...winners.values()].some((held) => held.x === x));
  return { windows, checkedAt: Math.min(...used.map((x) => x.reading.at)), sources: used.map((x) => x.name) };
}

/**
 * The Claude rows. With the account store of `claude-account` (its `state.json` names slot 1, 2 or 3), one row
 * per slot, `Claude1`, `Claude2` and `Claude3`; `active` marks the slot of the last switch. Without it, one `Claude` row.
 */
export function claudeRows(files, now, options = {}) {
  const lifetime = claudeLifetimeMs(options?.claudePollSeconds);
  const store = record(files.store);
  const active = CLAUDE_SLOTS.includes(store?.active) ? store.active : undefined;
  const account = (usageKey, sessionKey) =>
    claudeAccount(claudeUsage(files[usageKey], now), claudeSession(files[sessionKey], now), now, [`${usageKey}.json`, `${sessionKey}.json`]);
  if (!active) {
    const a = account("usage", "rate-limits");
    return a ? [{ id: "claude", provider: "claude", label: "Claude", order: 900, state: "ok", lifetime, ...a }] : [];
  }
  return CLAUDE_SLOTS.flatMap((slot) => {
    const a = account(`usage-${slot}`, `rate-limits-${slot}`);
    return a ? [{ id: `claude${slot}`, provider: "claude", label: `Claude${slot}`, order: 900 + Number(slot), state: "ok", active: slot === active, lifetime, ...a }] : [];
  });
}

// --- Antigravity: the shared reading of the footer -------------------------------------------------------------

/** `antigravity-usage.json` of the footer: `windows` with the remaining `percent`, `resetsAt` in epoch ms. Only `7d` shows: a `5h` window is left out, as in the footer. */
export function antigravityRows(file, now) {
  const v = record(file);
  if (!v) return [];
  const backoffAt = finite(v.backoffAt);
  const backoffUntil = finite(v.backoffUntil);
  // A back-off of the footer gives no row, as in the footer.
  if (backoffAt !== undefined && backoffUntil !== undefined && backoffAt <= now && now < backoffUntil && backoffUntil - backoffAt <= ANTIGRAVITY_BACKOFF_MS) return [];
  const at = readingTime(v.at, now);
  if (at === undefined || now - at > MAX_AGE_MS) return [];
  const windows = [];
  for (const raw of Array.isArray(v.windows) ? v.windows.slice(0, 2) : []) {
    const w = record(raw);
    const remaining = percentOf(w?.percent);
    if (!w || w.name !== "7d" || remaining === undefined || windows.some((x) => x.label === w.name)) continue;
    windows.push({ label: w.name, remaining, resetsAt: resetTime(finite(w.resetsAt), now) });
  }
  // An API-key sign-in has an empty reading: no account quota, no row. A reading with only a `5h` window has no row either.
  if (!windows.length) return [];
  return [{ id: "antigravity", provider: "antigravity", label: "Antigravity", order: 1100, state: "ok", windows, checkedAt: at, lifetime: ANTIGRAVITY_LIFETIME_MS, sources: ["antigravity-usage.json"] }];
}

// --- Codex and Copilot: the shared readings of the Claude Code status line -------------------------------------
// `codex-usage.json` is `{ attemptAt, at, goodAt, snapshot }` and `copilot-usage.json` is `{ attemptAt, at, snapshot }`:
// `snapshot` is the `CodexStatusSnapshot` or `CopilotStatusSnapshot` of tenant-pi, `goodAt` the time of the last good
// reading of each Codex account (README.md, "Sources").

/** The lifetime of a snapshot: its `staleAfter`, at most 2 hours and at least the floor of its writer (as the footer). */
export function snapshotLifetime(staleAfter, floor = FLOOR_MS) {
  const n = finite(staleAfter);
  return Math.max(Math.min(n !== undefined && n >= 0 ? n : 60_000, 2 * HOUR), floor) + REFRESH_MS;
}
const snapshotTime = (v, now) => {
  const at = readingTime(v?.checkedAt, now);
  return at !== undefined && now - at <= MAX_AGE_MS ? at : undefined;
};

/** The normalized plans of the account extension. `unknown` shows no plan. */
const CODEX_PLANS = new Set(["free", "go", "plus", "pro", "pro_lite", "team", "business", "enterprise", "edu"]);
/** A duration of 1 to 3 digits with m, h or d, or a fixed name. Any other label shows as `window`. */
const CODEX_WINDOW = /^(?:[1-9]\d{0,2}[mhd]|week|weekly|daily)$/i;
const WINDOW_NAMES = new Map([["weekly", "week"], ["daily", "24h"]]);
/** `openai-codex` is Codex1, `openai-codex-<n>` is Codex<n>. Codex orders stay below the Claude order 900. */
const codexNumber = (provider) => {
  if (provider === "openai-codex") return 1;
  const m = typeof provider === "string" ? /^openai-codex-([1-9]\d{0,2})$/.exec(provider) : null;
  return m && Number(m[1]) < 900 ? Number(m[1]) : undefined;
};

/** The saved period end of a token-file account: only strict zoned times cross, and a check time after the clock gives none. */
function periodOf(value, now) {
  const v = record(value);
  if (!v || v.source !== "token-file" || v.state === "unavailable") return {};
  const endsAt = zonedTime(v.periodEndsAt);
  const checkedAt = zonedTime(v.providerCheckedAt);
  if (endsAt === undefined || (checkedAt !== undefined && checkedAt - now > SKEW_MS)) return {};
  return { period: { endsAt, ...(checkedAt !== undefined ? { checkedAt } : {}) } };
}

/** `codex-usage.json`: the `CodexStatusSnapshot` in `snapshot`. An account with no login (`login: false`) takes no row. */
export function codexRows(file, now) {
  const v = record(file);
  const snapshot = record(v?.snapshot);
  const checkedAt = snapshotTime(snapshot, now);
  if (checkedAt === undefined || !Array.isArray(snapshot.accounts)) return [];
  const lifetime = snapshotLifetime(snapshot.staleAfter, CODEX_FLOOR_MS);
  const goodAt = record(v.goodAt) ?? {};
  const rows = [];
  for (const raw of snapshot.accounts.slice(0, 8)) {
    const a = record(raw);
    const n = codexNumber(a?.provider);
    if (!a || n === undefined || a.login === false || rows.some((r) => r.order === n)) continue;
    const state = a.state === "ok" || a.state === "error" ? a.state : "unknown";
    // After a credential failure the writer keeps the percents of the last good reading as `unknown`. They count only
    // with the time of that reading in `goodAt`: without a valid one they show as n/a. A window that the last
    // collection found unavailable is no cached percent, so it needs no time.
    const cached = state === "unknown";
    const good = cached && Object.hasOwn(goodAt, a.provider) ? readingTime(goodAt[a.provider], now) : undefined;
    const windows = [];
    for (const rawWindow of Array.isArray(a.windows) ? a.windows.slice(0, 8) : []) {
      const w = record(rawWindow);
      if (!w) continue;
      const name = typeof w.label === "string" && CODEX_WINDOW.test(w.label) ? w.label.toLowerCase() : "window";
      const label = WINDOW_NAMES.get(name) ?? name;
      // The footer shows no 5h window: no chip, no state, no reset and no age. An account with only that window takes no row.
      if (label === "5h") continue;
      const remaining = percentOf(w.remainingPercent);
      windows.push(w.unavailable === true || remaining === undefined || (cached && good === undefined)
        ? { label, unavailable: true }
        : { label, remaining, resetsAt: resetTime(zonedTime(w.resetsAt), now) });
    }
    // An account with no window and no error takes no row here, so that it does not take the place of its other id.
    if (state !== "error" && !windows.length) continue;
    // The age of the row: that of the cached percents when a chip shows one, else that of the last collection. A
    // percent whose reset has passed shows as n/a (`showsPercent`, as in `chipOf`), so its time does not count.
    const at = good !== undefined && windows.some((w) => showsPercent(w, now)) ? Math.min(good, checkedAt) : checkedAt;
    if (now - at > MAX_AGE_MS) continue;
    const plan = typeof a.plan === "string" && CODEX_PLANS.has(a.plan) ? a.plan : undefined;
    rows.push({
      id: `codex${n}`, provider: "codex", label: `Codex${n}`, order: n, checkedAt: at, lifetime, sources: ["codex-usage.json"],
      state, windows: state === "error" ? [] : windows, ...(plan ? { plan } : {}), ...periodOf(a.subscription, now),
    });
  }
  return rows;
}

const COPILOT_WINDOWS = ["premium", "chat", "compl"];
const COPILOT_PLAN = /^[a-z_]{1,40}$/;
/** `copilot-usage.json`: the `CopilotStatusSnapshot` in `snapshot`. */
export function copilotRows(file, now) {
  const v = record(record(file)?.snapshot);
  const checkedAt = snapshotTime(v, now);
  // `absent`: no credential reached the endpoint, so no row.
  if (checkedAt === undefined || !Array.isArray(v.windows) || (v.state !== "ok" && v.state !== "error")) return [];
  const windows = [];
  for (const raw of v.windows.slice(0, 4)) {
    const w = record(raw);
    if (!w || !COPILOT_WINDOWS.includes(w.label) || windows.some((x) => x.label === w.label)) continue;
    const remaining = percentOf(w.remainingPercent);
    if (remaining === undefined) { windows.push({ label: w.label, unavailable: true }); continue; }
    const left = countOf(w.remaining);
    const of = countOf(w.entitlement);
    windows.push({ label: w.label, remaining, resetsAt: resetTime(zonedTime(w.resetsAt), now), ...(left !== undefined && of ? { left, of } : {}) });
  }
  const plan = typeof v.plan === "string" && COPILOT_PLAN.test(v.plan) ? v.plan : undefined;
  // A plan whose every quota is unlimited has no metered window: show one `unlimited` chip.
  if (v.state === "ok" && !windows.length) {
    windows.push({ label: "unlimited", remaining: 100, unlimited: true });
  } else {
    windows.sort((a, b) => COPILOT_WINDOWS.indexOf(a.label) - COPILOT_WINDOWS.indexOf(b.label));
  }
  return [{
    id: "copilot", provider: "copilot", label: "Copilot", order: 1000, state: v.state,
    windows: v.state === "error" ? [] : windows, ...(plan ? { plan } : {}),
    checkedAt, lifetime: snapshotLifetime(v.staleAfter), sources: ["copilot-usage.json"],
  }];
}

// --- Google AI Ultra: the shared reading of google-ultra-usage in Pi ----------------------------------------------

/**
 * `google-ultra-<login>.json` of google-ultra-usage, of the login of the Pi profile (quota_read.py picks the file):
 * `{ checkedAt, remaining, resetsAt }`, the percent left of the monthly allowance and its reset in epoch ms. A reading
 * with only `checkedAt` (a poll that runs now or that failed) shows `month n/a`, as `Google unknown` in the footer.
 */
export function googleRows(file, now) {
  const v = record(file);
  const at = readingTime(v?.checkedAt, now);
  if (at === undefined || now - at > MAX_AGE_MS) return [];
  const remaining = percentOf(v.remaining);
  const resetsAt = resetTime(finite(v.resetsAt), now);
  const window = remaining !== undefined && resetsAt !== undefined ? { label: "month", remaining, resetsAt } : { label: "month", unavailable: true };
  return [{
    id: "google", provider: "google", label: "Google", order: 1050, state: "ok", windows: [window],
    checkedAt: at, lifetime: GOOGLE_LIFETIME_MS, sources: ["google-ultra-<login>.json"],
  }];
}

// --- OpenRouter: the shared reading of ops-footer ---------------------------------------------------------------

/** The fixed US dollar scale of the OpenRouter chip: empty at $0 left, full at $25 left or more. */
export const OPENROUTER_SCALE_DOLLARS = 25;
const OPENROUTER_WINDOWS = new Map([["daily", "24h"], ["weekly", "week"], ["monthly", "month"]]);
/**
 * The money that the key can still spend; the two copies agree (`openrouterLeft` of ops-footer): the account balance; the limit
 * left (limit less spend) when there is no balance or when it is smaller than the balance. `undefined` with neither: no row.
 */
export function openrouterLeft({ limit, spent, balance }) {
  const limitLeft = limit !== undefined && limit > 0 ? limit - spent : undefined;
  if (balance !== undefined && (limitLeft === undefined || balance <= limitLeft)) return { left: balance, source: "balance" };
  return limitLeft !== undefined ? { left: limitLeft, source: "limit" } : undefined;
}
/** `openrouter-usage.json` of ops-footer: `{ at, attemptAt, limit, spent, interval, resetsAt, balance }`. */
export function openrouterRows(file, now) {
  const v = record(file);
  if (!v) return [];
  const at = readingTime(v.at, now);
  if (at === undefined || now - at > MAX_AGE_MS) return [];
  const spent = moneyOf(v.spent);
  if (spent === undefined) return [];
  const limit = moneyOf(v.limit);
  // A limit of $0 or less: no row, as ops-footer (`openrouterStatus`), also with a balance.
  if (limit !== undefined && !(limit > 0)) return [];
  const balance = balanceOf(v.balance);
  const money = openrouterLeft({ limit, spent, balance });
  if (!money) return [];
  const fill = Math.max(0, Math.min(money.left, OPENROUTER_SCALE_DOLLARS)) / OPENROUTER_SCALE_DOLLARS;
  const window = money.source === "balance" ? { label: "left", dollars: money.left, fill }
    : { label: OPENROUTER_WINDOWS.get(v.interval) ?? "total", dollars: money.left, fill, resetsAt: resetTime(finite(v.resetsAt), now) };
  return [{
    id: "openrouter", provider: "openrouter", label: "OpenRouter", order: 1200, state: "ok",
    windows: [window],
    money: { left: money.left, source: money.source, ...(money.source === "limit" && balance === undefined ? { noBalance: true } : {}) },
    checkedAt: at, lifetime: OPENROUTER_LIFETIME_MS, sources: ["openrouter-usage.json"],
  }];
}

// --- Rows, chips and text ----------------------------------------------------------------------------------------

/**
 * Whether a window shows its percent, the one decision of availability for the chip and for the age of a row. A
 * reset that has passed: the reading is of the window before, so it says nothing about this one (`n/a`).
 */
export function showsPercent(w, now) {
  const passed = w.resetsAt !== undefined && w.resetsAt <= now;
  return !w.unavailable && !passed && w.remaining !== undefined;
}

/** The fill ratio in 0..1 of a window: `fill` for a money window, else `remaining / 100`, clamped. */
export function fillOf(w) {
  if (w?.fill !== undefined) {
    const raw = finite(w.fill);
    return raw !== undefined ? Math.max(0, Math.min(1, raw)) : 0;
  }
  const rem = finite(w?.remaining);
  return rem !== undefined ? Math.max(0, Math.min(1, rem / 100)) : 0;
}

/** The state of a chip and its text, as in the footer: `7d 80%`, `⚠ 7d 20%`, `✗ 7d 2%`, `7d n/a`, or `left $18.18`. */
export function chipOf(w, now) {
  if (w.unlimited) return { ...w, level: "normal", text: w.label };
  if (w.dollars !== undefined) {
    // A money window: the money left on its scale; an empty chip is the alarm, with the thresholds of a percent window.
    const passed = w.resetsAt !== undefined && w.resetsAt <= now;
    const pct = fillOf(w) * 100;
    const level = w.unavailable || passed ? "unavailable"
      : pct <= EXHAUSTED_PERCENT ? "exhausted" : pct <= LOW_PERCENT ? "low" : "normal";
    const glyph = level === "exhausted" ? "✗ " : level === "low" ? "⚠ " : "";
    return { ...w, level, text: level === "unavailable" ? `${w.label} n/a` : `${glyph}${w.label} ${formatDollars(w.dollars)}` };
  }
  const level = !showsPercent(w, now) ? "unavailable"
    : w.remaining <= EXHAUSTED_PERCENT ? "exhausted" : w.remaining <= LOW_PERCENT ? "low" : "normal";
  return { ...w, level, text: chipText(w.label, level, w.remaining) };
}
export function chipText(label, level, remaining) {
  if (level === "unavailable") return `${label} n/a`;
  const glyph = level === "exhausted" ? "✗ " : level === "low" ? "⚠ " : "";
  return `${glyph}${label} ${Math.round(remaining)}%`;
}

/**
 * Every row in identity order: Codex accounts, Claude accounts, Copilot, Google, Antigravity, OpenRouter. An account with no
 * window and no error takes no row. Severity, percent and reset time never change the order.
 */
export function buildRows(files, now, options = {}) {
  const rows = [
    ...codexRows(files.codex, now),
    ...claudeRows(files, now, options),
    ...copilotRows(files.copilot, now),
    ...googleRows(files.google, now),
    ...antigravityRows(files.antigravity, now),
    ...openrouterRows(files.openrouter, now),
  ].filter((r) => r.state === "error" || r.windows.length);
  rows.sort((a, b) => a.order - b.order);
  return rows.map((r) => ({ ...r, stale: now - r.checkedAt >= r.lifetime, windows: r.windows.map((w) => chipOf(w, now)) }));
}

/** The text after the chips when the row has room: `stale` for an old reading, else the reset of its lowest window. */
export function rowMeta(row, now) {
  if (row.stale) return { kind: "stale", text: "stale" };
  if (row.state === "error") return undefined;
  const open = row.windows.filter((w) => w.level !== "unavailable" && w.resetsAt !== undefined && w.resetsAt > now);
  if (!open.length) return undefined;
  const lowest = open.reduce((m, w) => (w.remaining < m.remaining ? w : m));
  return { kind: "reset", text: `↺ ${formatRelative(lowest.resetsAt - now)}` };
}

/**
 * The lines of a row: up to `columns` chips per line, so the chips stand in columns across rows. The text of
 * `rowMeta` fills the free cells of the last line. With no free cell, `stale` takes a line of its own and a
 * reset time is left out (the details show it).
 */
export function rowLines(row, now, columns = 3) {
  if (row.state === "error") return [{ items: [{ kind: "error", text: "✗ error", span: columns }] }];
  const lines = [];
  for (let i = 0; i < row.windows.length; i += columns) {
    lines.push({ items: row.windows.slice(i, i + columns).map((chip) => ({ kind: "chip", chip, span: 1 })) });
  }
  if (!lines.length) lines.push({ items: [] });
  const meta = rowMeta(row, now);
  const last = lines[lines.length - 1];
  const free = columns - last.items.length;
  if (meta && free > 0) last.items.push({ kind: meta.kind, text: meta.text, span: free });
  else if (meta?.kind === "stale") lines.push({ items: [{ kind: "stale", text: "stale", span: columns }] });
  return lines;
}

/** `$3.40`, `$47.25`, `$150`: cents below 100 dollars, whole dollars from 100, matching `openrouter.ts`. */
export function formatDollars(n) {
  const abs = Math.abs(n);
  const text = abs < 100 ? abs.toFixed(2) : Math.round(abs).toString();
  return `${n < 0 && Number(text) !== 0 ? "-" : ""}$${text}`;
}

/** The details of a row for its hover card. Each text is built here from validated values. */
export function details(row, now, timeZone) {
  const lines = row.windows.map((w) => ({
    label: w.label,
    level: w.level,
    value: w.unlimited ? "unlimited" : w.level === "unavailable" ? "n/a"
      : w.dollars !== undefined ? `${formatDollars(w.dollars)} left` : `${Math.round(w.remaining)}% left`,
    ...(w.left !== undefined ? { count: `${Math.round(w.left)} of ${Math.round(w.of)}` } : {}),
    reset: w.unlimited ? "no metered quota" : w.resetsAt === undefined ? "no reset time"
      : `${w.resetsAt <= now ? "reset passed" : "resets"} ${formatWhen(w.resetsAt, timeZone)}`,
    ...(w.resetsAt !== undefined && w.resetsAt > now ? { relative: `in ${formatRelative(w.resetsAt - now)}` } : {}),
  }));
  const note = row.state === "error" ? "the last collection failed" : row.active ? "active login" : undefined;
  const budget = row.money
    ? (row.money.source === "balance" ? `${formatDollars(row.money.left)} left of the balance`
      : `${formatDollars(row.money.left)} left of the key limit${row.money.noBalance ? " (no balance)" : ""}`)
    : undefined;
  return {
    title: row.label,
    ...(note ? { note } : {}),
    lines,
    ...(budget ? { budget } : {}),
    ...(row.period ? { period: periodText(row.period, now, timeZone) } : {}),
    ...(row.plan ? { plan: `plan ${row.plan}` } : {}),
    age: `${row.stale ? "stale · " : ""}read ${formatRelative(now - row.checkedAt)} ago`,
    stale: row.stale,
    sources: row.sources ?? [],
  };
}

/** `cached`, `stale` or `past`, derived again at each read, as in the footer. Never a billing date. */
export function periodState(period, now) {
  if (period.endsAt <= now) return "past";
  return period.checkedAt === undefined || now - period.checkedAt > PERIOD_STALE_MS ? "stale" : "cached";
}
export function periodText(period, now, timeZone) {
  const state = periodState(period, now);
  return `period end ${formatDay(period.endsAt, timeZone)} (${state === "cached" ? "cached" : `cached, ${state}`})`;
}

/** Which subscription has a shared reading now, for the hover card of the section label. */
export function sourceNotes(rows) {
  const has = (re) => rows.some((r) => re.test(r.id));
  return [
    { name: "Codex", text: has(/^codex\d+$/) ? "codex-usage.json" : "no shared reading" },
    { name: "Claude", text: has(/^claude\d?$/) ? "usage and rate-limits files" : "no shared reading" },
    { name: "Copilot", text: has(/^copilot$/) ? "copilot-usage.json" : "no shared reading" },
    { name: "Google", text: has(/^google$/) ? "google-ultra-<login>.json" : "no shared reading" },
    { name: "Antigravity", text: has(/^antigravity$/) ? "antigravity-usage.json" : "no shared reading" },
    { name: "OpenRouter", text: has(/^openrouter$/) ? "openrouter-usage.json" : "no shared reading" },
  ];
}

/** Relative duration, as in the footer: `<1m`, `35m`, `2h 47m`, `5d 7h`. */
export function formatRelative(ms) {
  const minutes = Math.floor(Math.max(0, ms) / MINUTE);
  if (minutes < 1) return "<1m";
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days > 0) return hours ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const two = (n) => String(n).padStart(2, "0");
/** The UTC offset of a local time, `UTC`, `UTC-5` or `UTC+5:30`: the zone text when Intl gives none. */
const offsetName = (date) => {
  const off = -date.getTimezoneOffset();
  if (!off) return "UTC";
  const a = Math.abs(off);
  return `UTC${off < 0 ? "-" : "+"}${Math.floor(a / 60)}${a % 60 ? `:${two(a % 60)}` : ""}`;
};
const hasIntl = () => typeof Intl === "object" && typeof Intl?.DateTimeFormat === "function";

/**
 * Friendly local time, as in the footer: `Sat 11/28 · 17:00 EST`. Never raw ISO. The app's JavaScript may
 * have no Intl; then the local clock and its UTC offset. `timeZone` is for tests and needs Intl.
 */
export function formatWhen(epoch, timeZone, intl = hasIntl()) {
  const date = new Date(epoch);
  if (intl) {
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        weekday: "short", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
        timeZoneName: "short", ...(timeZone ? { timeZone } : {}),
      }).formatToParts(date);
      const get = (type) => parts.find((p) => p.type === type)?.value ?? "";
      const text = `${get("weekday")} ${get("month")}/${get("day")} · ${get("hour")}:${get("minute")} ${get("timeZoneName")}`.trim();
      if (/^[A-Z][a-z]{2} \d{1,2}\/\d{1,2} · \d{2}:\d{2}/.test(text)) return text;
    } catch { /* the fallback below */ }
  }
  return `${DAYS[date.getDay()]} ${date.getMonth() + 1}/${date.getDate()} · ${two(date.getHours())}:${two(date.getMinutes())} ${offsetName(date)}`;
}

/** The calendar day in the local zone: `2026-11-05`. */
export function formatDay(epoch, timeZone, intl = hasIntl()) {
  if (intl && timeZone) {
    try {
      return new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone }).format(new Date(epoch));
    } catch { /* the fallback below */ }
  }
  const d = new Date(epoch);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

// Rough advance widths in em of a sans-serif UI font, measured on the app's font and rounded up: enough to choose the columns.
const EM = [
  [" ", 0.3], ["iljI'.,:;|!", 0.3], ["ftr", 0.38], ["mwMW%", 0.88], ["⚠✗↺", 0.85], ["0123456789", 0.6],
];
/** The width of a text in px at a font size, from the table above: lowercase 0.57 em, uppercase 0.7 em. */
export function textWidth(text, size) {
  let em = 0;
  for (const ch of String(text)) {
    const known = EM.find(([chars]) => chars.includes(ch));
    em += known ? known[1] : ch === ch.toLowerCase() ? 0.57 : 0.7;
  }
  return Math.ceil(em * size);
}

/**
 * The number of chip columns (3, else 2, else 1) and the chip width. Every row uses the same columns, so the
 * chips stand in columns; the widest chip text of all rows decides, so no chip text is cut.
 */
export function layoutColumns(rows, { inner, labelW, gap, pad, size, edge = 0 }) {
  const need = Math.max(0, ...rows.flatMap((r) => r.windows.map((w) => textWidth(w.text, size) + 2 * (pad + edge))));
  for (const columns of [3, 2, 1]) {
    const chipW = Math.floor((inner - labelW - columns * gap) / columns);
    if (chipW >= need || columns === 1) return { columns, chipW: Math.max(chipW, 24) };
  }
  return { columns: 1, chipW: 24 };
}

/** A theme color with an alpha in 0..1, for fills and edges. A color that is not plain hex stays as it is. */
export function withAlpha(color, a) {
  if (typeof color !== "string") return color;
  const byte = (x) => two(Math.max(0, Math.min(255, Math.round(x * 255))).toString(16));
  let m = /^#([0-9a-f]{3})$/i.exec(color);
  if (m) return `#${[...m[1]].map((c) => c + c).join("")}${byte(a)}`;
  m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(color);
  if (!m) return color;
  return `#${m[1]}${byte((m[2] ? parseInt(m[2], 16) / 255 : 1) * a)}`;
}
