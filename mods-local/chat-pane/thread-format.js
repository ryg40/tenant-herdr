// Pure thread projection, diff parsing, and header formatting helpers for chat-pane's
// picked Torch Light Thread layout (shown on themes with chat tokens, `hasChatTokens`).
// No import from "gpui-kit", "gpui-base", or "herdr", so Node can test and probe it directly.
import { formatFooterDuration, parseModelIdentity } from "../_lib/ops-footer.js";
import { formatDuration } from "../_lib/transcript.js";
import { oneLine } from "./boxes.js";
import { formatWorked, isTurnExpanded, promptPreview, queuedCompactText, queuedShownText, senderChipInfo } from "./folded-history.js";

export const DEFAULT_VISIBLE_ROWS = 120;
export const MAX_WINDOW_ROWS = 160;
export const WINDOW_PAGE_STEP = 80;
export const DIFF_PREVIEW_LINES = 60;
const MAX_PARSED_DIFF_LINES = 1500;

const EDIT_TOOLS = new Set([
  "edit",
  "multiedit",
  "notebookedit",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
]);
const WRITE_TOOLS = new Set(["write", "write_file"]);
const READ_TOOLS = new Set(["read", "read_file", "view_file"]);
const SHELL_TOOLS = new Set(["bash", "bashoutput", "monitor", "shell", "run_command", "exec", "sh", "zsh"]);
const SEARCH_TOOLS = new Set(["grep", "glob", "find", "ls", "websearch", "grep_search", "find_by_name"]);
const FETCH_TOOLS = new Set(["webfetch", "read_url_content"]);

const HUNK_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(?:\s+(.*))?$/;
const FILE_HEADER_IN_HUNK_RE = /^(?:--- (?:"?a\/|\/dev\/null(?:\s|$))|\+\+\+ (?:"?b\/|\/dev\/null(?:\s|$)))/;
const NUM_SIGN_RE = /^\s*(\d+)\s+([+\-\u2212])(?:\s(.*)|())$/;
const SIGN_NUM_RE = /^\s*([+\-\u2212])\s*(\d+)\s+(.*)$/;
const NUM_CTX_RE = /^\s*(\d+)\s{2,}(.*)$/;
const EDIT_SUMMARY_COUNTS_RE = /^(?:Updated|Edited|Wrote|Modified|Patched|Replaced|Created)\s+(?:"[^"\n]+"|\S+)\s+\(\+(\d+)\s+[-\u2212](\d+)\)$/;
const GIT_DIFF_HEADER_RE = /^diff --git (?:"a\/(.+?)" "b\/(.+?)"|a\/(.+?) b\/(.+))$/;
const GIT_INDEX_RE = /^index [0-9a-f]{4,}\.\.[0-9a-f]{4,}(?:\s+[0-7]{6})?$/i;
const GIT_SIMILARITY_RE = /^(?:similarity|dissimilarity) index \d+%$/;

const EMPTY_DIFF = Object.freeze({
  isDiff: false,
  added: 0,
  removed: 0,
  truncated: false,
  totalLines: null,
  omittedLines: 0,
  files: Object.freeze([]),
  lines: Object.freeze([]),
  plainLines: Object.freeze([]),
});

const diffParseCache = new WeakMap();

function finiteMs(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function emptyDiffResult() {
  return {
    isDiff: false,
    added: 0,
    removed: 0,
    truncated: false,
    totalLines: null,
    omittedLines: 0,
    files: [],
    lines: [],
    plainLines: [],
  };
}

export function isEditTool(toolName) {
  const lower = String(toolName ?? "").trim().toLowerCase();
  return EDIT_TOOLS.has(lower);
}

/** Format a duration in ms compactly like `0.2s`, `12s`, `1m 42s`. */
export function formatCompactDuration(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 100) return "";
  const sec = ms / 1000;
  if (sec < 10) return `${sec.toFixed(1)}s`;
  if (sec < 60) return `${Math.round(sec)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec - mins * 60);
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const remM = mins % 60;
    return remM > 0 ? `${hrs}h ${remM}m` : `${hrs}h`;
  }
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

/** Thinking row bold label (`Thought for 12s`, `Thought`, `Thinking`) without inventing a duration. */
export function threadThinkingLabel(item, { working = false } = {}) {
  const dur = finiteMs(item?.durationMs);
  if (dur !== null && dur >= 1000) {
    const sec = Math.max(1, Math.round(dur / 1000));
    if (sec < 60) return `Thought for ${sec}s`;
    return `Thought for ${formatDuration(sec).replace(/\s+([ms])\b/g, "$1")}`;
  }
  return working ? "Thinking" : "Thought";
}

/** Preserve leading indentation and tabs for monospace display inside GPUI text divs. */
export function formatCodeDisplayLine(line) {
  const expanded = String(line ?? "").replace(/\r$/, "").replace(/\t/g, "    ");
  if (!expanded) return "\u00a0";
  return expanded.replace(/^ +/, (spaces) => "\u00a0".repeat(spaces.length));
}

function cleanDiffPath(raw, prefix) {
  let s = String(raw ?? "").split("\t")[0].trim();
  if (s.startsWith("\"") && s.endsWith("\"") && s.length >= 2) s = s.slice(1, -1);
  if (!s || s === "/dev/null") return s;
  if (prefix && s.startsWith(prefix)) return s.slice(prefix.length);
  return s;
}

function parseGitDiffPath(line) {
  const m = GIT_DIFF_HEADER_RE.exec(line);
  if (!m) return null;
  return m[2] || m[1] || m[4] || m[3] || null;
}

function gitExtendedHeaderTag(line) {
  let m = /^(old|new|new file|deleted file) mode [0-7]{6}$/.exec(line);
  if (m) return m[1];
  m = /^(rename|copy) (from|to) .+$/.exec(line);
  if (m) return `${m[1]} ${m[2]}`;
  if (/^Binary files .+ and .+ differ$/.test(line)) return "binary";
  if (GIT_INDEX_RE.test(line)) return "index";
  return GIT_SIMILARITY_RE.test(line) ? "similarity" : null;
}

function isCompleteMetaOnlyHeader(h) {
  const t = h?.metaTags;
  if (!h?.hasGitHeader || h.hasOldNewPair || !t) return false;
  if (t.has("old") !== t.has("new") || t.has("rename from") !== t.has("rename to") || t.has("copy from") !== t.has("copy to")) {
    return false;
  }
  return (t.has("old") && t.has("new"))
    || (t.has("rename from") && t.has("rename to"))
    || (t.has("copy from") && t.has("copy to"))
    || t.has("binary")
    || (t.has("index") && t.has("new file") !== t.has("deleted file"));
}

function isValidHunkRange(start, count) {
  return Number.isSafeInteger(start) && Number.isSafeInteger(count)
    && Number.isSafeInteger(start + count) && (count === 0 || start >= 1);
}

function looksLikeHeaderInHunk(lines, j) {
  const line = lines[j];
  return FILE_HEADER_IN_HUNK_RE.test(line)
    || (line.startsWith("--- ") && j + 1 < lines.length && lines[j + 1].startsWith("+++ ")
      && j + 2 < lines.length && HUNK_RE.test(lines[j + 2]));
}

function trimOuterEmptyLines(lines) {
  let start = 0;
  while (start < lines.length && lines[start] === "") start += 1;
  let end = lines.length;
  while (end > start && lines[end - 1] === "") end -= 1;
  return lines.slice(start, end);
}

/**
 * Parse diff lines from tool output or an explicit `item.diff` field.
 *
 * - Ordinary tool output (`explicit === false`): promotes a `@@` hunk only when its ranges are
 *   valid safe integers (nonempty ranges start at >= 1) and its body satisfies the declared
 *   old/new counts without consuming file or hunk headers (or reaches EOF under external
 *   `truncated: true` for the last hunk). An invalid hunk and all text after it stay plain output.
 *   Hunk descriptions and recognized git metadata stay visible as unnumbered `kind: "meta"` rows
 *   without counting as source lines; hunkless file sections require a complete metadata-only
 *   change (`old`+`new mode`, rename/copy pair, binary notice, or `index` + `new/deleted file
 *   mode`). Ambiguous/trailing headers stay in `plainLines`. Count hints like `(+2 -1)` count only
 *   on a single-line edit summary.
 * - Explicit diff field (`explicit === true`): also accepts strict numbered diff lines or bare
 *   unified `+`/`-`/` ` lines (leaving `lineNo: null` and keeping body `---`/`+++` lines).
 */
export function parseDiffLines(text, { explicit = false, truncated = false, totalLines = null } = {}) {
  if (typeof text !== "string" || !text.trim()) {
    return emptyDiffResult();
  }
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const trimmedEnd = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  const allRawLines = trimmedEnd.split("\n");
  const knownTotal = typeof totalLines === "number" && Number.isFinite(totalLines) ? totalLines : null;
  const externalOmitted = knownTotal !== null && knownTotal > allRawLines.length
    ? knownTotal - allRawLines.length
    : 0;

  // 1. Unified diff with validated @@ hunks.
  if (allRawLines.some((l) => HUNK_RE.test(l))) {
    const sections = [];
    let currentSection = null;
    let currentFile = null;
    let pendingHeader = null;
    let diffLineCount = 0;
    let skippedDiffLines = 0;
    let parserTruncated = false;
    let hunkTruncated = false;
    let hasValidHunk = false;
    let added = 0;
    let removed = 0;
    const plainRaw = [];

    const flushPendingHeader = ({ allowMetaOnlySection }) => {
      if (!pendingHeader) return;
      if (allowMetaOnlySection && isCompleteMetaOnlyHeader(pendingHeader)) {
        sections.push({
          file: pendingHeader.file,
          lines: pendingHeader.metaLines.slice(),
        });
        currentSection = null;
        currentFile = pendingHeader.file;
      } else {
        for (const raw of pendingHeader.rawLines) plainRaw.push(raw);
      }
      pendingHeader = null;
    };

    for (let i = 0; i < allRawLines.length; i += 1) {
      const line = allRawLines[i];

      const gitPath = parseGitDiffPath(line);
      if (gitPath) {
        flushPendingHeader({ allowMetaOnlySection: true });
        pendingHeader = {
          file: gitPath,
          rawLines: [line],
          metaLines: [],
          metaTags: new Set(),
          hasGitHeader: true,
          hasOldNewPair: false,
        };
        continue;
      }

      if (pendingHeader && pendingHeader.hasGitHeader && !pendingHeader.hasOldNewPair) {
        const tag = gitExtendedHeaderTag(line);
        if (tag) {
          pendingHeader.rawLines.push(line);
          pendingHeader.metaLines.push({ kind: "meta", lineNo: null, sign: "", text: line });
          pendingHeader.metaTags.add(tag);
          if (tag === "rename to" || tag === "copy to") {
            const dest = line.slice(line.indexOf(" to ") + 4).trim();
            if (dest) pendingHeader.file = dest;
          }
          continue;
        }
      }

      if (line.startsWith("--- ") && i + 1 < allRawLines.length && allRawLines[i + 1].startsWith("+++ ")) {
        const oldPath = cleanDiffPath(line.slice(4), "a/");
        const newPath = cleanDiffPath(allRawLines[i + 1].slice(4), "b/");
        if (pendingHeader && pendingHeader.hasGitHeader && !pendingHeader.hasOldNewPair) {
          const chosen = (newPath && newPath !== "/dev/null")
            ? newPath
            : ((oldPath && oldPath !== "/dev/null") ? oldPath : pendingHeader.file);
          pendingHeader.rawLines.push(line, allRawLines[i + 1]);
          pendingHeader.hasOldNewPair = true;
          if (chosen) pendingHeader.file = chosen;
        } else {
          flushPendingHeader({ allowMetaOnlySection: true });
          const chosen = (newPath && newPath !== "/dev/null")
            ? newPath
            : ((oldPath && oldPath !== "/dev/null") ? oldPath : null);
          pendingHeader = {
            file: chosen,
            rawLines: [line, allRawLines[i + 1]],
            metaLines: [],
            hasGitHeader: false,
            hasOldNewPair: true,
          };
        }
        i += 1;
        continue;
      }

      const hunk = HUNK_RE.exec(line);
      if (hunk) {
        let oldLine = Number(hunk[1]);
        let oldRem = hunk[2] !== undefined ? Number(hunk[2]) : 1;
        let newLine = Number(hunk[3]);
        let newRem = hunk[4] !== undefined ? Number(hunk[4]) : 1;
        const hunkDesc = (hunk[5] ?? "").trim();

        const hunkLines = [];
        let hAdded = 0;
        let hRemoved = 0;
        let hDiffCount = 0;
        let hSkipped = 0;
        let simDiffCount = diffLineCount;
        let simParserTrunc = parserTruncated;
        let j = i + 1;

        const validHeader = (oldRem > 0 || newRem > 0)
          && isValidHunkRange(oldLine, oldRem)
          && isValidHunkRange(newLine, newRem);
        if (validHeader && hunkDesc && !simParserTrunc) {
          hunkLines.push({ kind: "meta", lineNo: null, sign: "", text: hunkDesc });
        }
        while (validHeader && j < allRawLines.length && (oldRem > 0 || newRem > 0)) {
          const hl = allRawLines[j];
          if (looksLikeHeaderInHunk(allRawLines, j)) break;
          if (hl.startsWith("\\ No newline")) {
            if (!simParserTrunc) {
              hunkLines.push({ kind: "meta", lineNo: null, sign: "", text: hl });
            }
            j += 1;
            continue;
          }
          if (hl.startsWith("+") && newRem > 0) {
            if (simDiffCount < MAX_PARSED_DIFF_LINES) {
              hunkLines.push({ kind: "add", lineNo: newLine, sign: "+", text: hl.slice(1) });
              simDiffCount += 1;
              hDiffCount += 1;
              hAdded += 1;
            } else {
              simParserTrunc = true;
              hSkipped += 1;
            }
            newLine += 1;
            newRem -= 1;
            j += 1;
            continue;
          }
          if (hl.startsWith("-") && oldRem > 0) {
            if (simDiffCount < MAX_PARSED_DIFF_LINES) {
              hunkLines.push({ kind: "del", lineNo: oldLine, sign: "\u2212", text: hl.slice(1) });
              simDiffCount += 1;
              hDiffCount += 1;
              hRemoved += 1;
            } else {
              simParserTrunc = true;
              hSkipped += 1;
            }
            oldLine += 1;
            oldRem -= 1;
            j += 1;
            continue;
          }
          if ((hl.startsWith(" ") || hl === "") && oldRem > 0 && newRem > 0) {
            if (simDiffCount < MAX_PARSED_DIFF_LINES) {
              hunkLines.push({
                kind: "ctx",
                lineNo: newLine,
                sign: " ",
                text: hl === "" ? "" : hl.slice(1),
              });
              simDiffCount += 1;
              hDiffCount += 1;
            } else {
              simParserTrunc = true;
              hSkipped += 1;
            }
            oldLine += 1;
            newLine += 1;
            oldRem -= 1;
            newRem -= 1;
            j += 1;
            continue;
          }
          break;
        }

        const complete = validHeader && oldRem === 0 && newRem === 0;
        if (complete && j < allRawLines.length && allRawLines[j].startsWith("\\ No newline")) {
          if (!simParserTrunc) {
            hunkLines.push({ kind: "meta", lineNo: null, sign: "", text: allRawLines[j] });
          }
          j += 1;
        }

        const readerCutAtEof = validHeader
          && !complete
          && Boolean(truncated)
          && j === allRawLines.length
          && (hDiffCount > 0 || hSkipped > 0);

        if (complete || readerCutAtEof) {
          if (pendingHeader) {
            currentFile = pendingHeader.file;
            currentSection = {
              file: currentFile,
              lines: parserTruncated ? [] : pendingHeader.metaLines.slice(),
            };
            sections.push(currentSection);
            pendingHeader = null;
          } else if (!currentSection) {
            currentSection = { file: currentFile, lines: [] };
            sections.push(currentSection);
          }
          for (const hl of hunkLines) currentSection.lines.push(hl);
          diffLineCount = simDiffCount;
          parserTruncated = simParserTrunc;
          skippedDiffLines += hSkipped;
          added += hAdded;
          removed += hRemoved;
          hasValidHunk = true;
          if (readerCutAtEof) hunkTruncated = true;
          i = j - 1;
          continue;
        }

        // Invalid hunk: keep its pending header, the hunk itself, and everything after it as plain output.
        flushPendingHeader({ allowMetaOnlySection: false });
        for (let k = i; k < allRawLines.length; k += 1) plainRaw.push(allRawLines[k]);
        break;
      }

      flushPendingHeader({ allowMetaOnlySection: true });
      plainRaw.push(line);
    }

    flushPendingHeader({ allowMetaOnlySection: true });

    const nonEmptySections = sections.filter((s) => s.lines.length > 0);
    if (hasValidHunk && (added > 0 || removed > 0)) {
      const files = [];
      for (const sec of nonEmptySections) {
        if (sec.file && !files.includes(sec.file)) files.push(sec.file);
      }
      const lines = [];
      const multiSection = nonEmptySections.length > 1;
      for (const sec of nonEmptySections) {
        if (multiSection && sec.file) {
          lines.push({ kind: "file", lineNo: null, sign: "", text: sec.file });
        }
        for (const l of sec.lines) lines.push(l);
      }
      const isTruncated = Boolean(truncated) || parserTruncated || externalOmitted > 0 || hunkTruncated;
      const omittedLines = externalOmitted + skippedDiffLines;
      const reportedTotal = externalOmitted > 0
        ? knownTotal
        : (skippedDiffLines > 0 ? diffLineCount + skippedDiffLines : knownTotal);
      return {
        isDiff: true,
        added,
        removed,
        truncated: isTruncated,
        totalLines: reportedTotal,
        omittedLines,
        files,
        lines,
        plainLines: trimOuterEmptyLines(plainRaw),
      };
    }
  }

  // 2 & 3. Explicit `item.diff` formats without @@ hunks (never used on ordinary tool output).
  if (explicit) {
    // 2. Strict numbered diff lines (`41   ctx`, `42 - old`, `42 + new`, `-42 old`, `+42 new`).
    // Every non-empty line must match so diagnostics are never dropped.
    const numbered = [];
    let numAdded = 0;
    let numRemoved = 0;
    let numSkipped = 0;
    let numTruncated = false;
    let allNumberedValid = true;
    for (const line of allRawLines) {
      if (!line.trim()) continue;
      let parsed = null;
      let m = NUM_SIGN_RE.exec(line);
      if (m) {
        const isAdd = m[2] === "+";
        parsed = { kind: isAdd ? "add" : "del", lineNo: Number(m[1]), sign: isAdd ? "+" : "\u2212", text: m[3] ?? "" };
      } else if ((m = SIGN_NUM_RE.exec(line))) {
        const isAdd = m[1] === "+";
        parsed = { kind: isAdd ? "add" : "del", lineNo: Number(m[2]), sign: isAdd ? "+" : "\u2212", text: m[3] ?? "" };
      } else if ((m = NUM_CTX_RE.exec(line))) {
        parsed = { kind: "ctx", lineNo: Number(m[1]), sign: " ", text: m[2] ?? "" };
      }
      if (!parsed || !Number.isSafeInteger(parsed.lineNo) || parsed.lineNo < 1) {
        allNumberedValid = false;
        break;
      }
      if (numbered.length < MAX_PARSED_DIFF_LINES) {
        if (parsed.kind === "add") numAdded += 1;
        else if (parsed.kind === "del") numRemoved += 1;
        numbered.push(parsed);
      } else {
        numTruncated = true;
        numSkipped += 1;
      }
    }
    if (allNumberedValid && (numAdded > 0 || numRemoved > 0)) {
      const isTruncated = Boolean(truncated) || numTruncated || externalOmitted > 0;
      const omittedLines = externalOmitted + numSkipped;
      const reportedTotal = externalOmitted > 0
        ? knownTotal
        : (numSkipped > 0 ? numbered.length + numSkipped : knownTotal);
      return {
        isDiff: true,
        added: numAdded,
        removed: numRemoved,
        truncated: isTruncated,
        totalLines: reportedTotal,
        omittedLines,
        files: [],
        lines: numbered,
        plainLines: [],
      };
    }

    // 3. Bare unified lines (`+...`, `-...`, ` ...`) without @@ header: leave line numbers blank
    // and keep body lines such as `--- old` and `+++ new`.
    const bare = [];
    let bareSourceCount = 0;
    let bareAdded = 0;
    let bareRemoved = 0;
    let bareSkipped = 0;
    let bareTruncated = false;
    let bareValid = true;
    for (const line of allRawLines) {
      if (line.startsWith("\\ No newline")) {
        if (!bareTruncated) bare.push({ kind: "meta", lineNo: null, sign: "", text: line });
        continue;
      }
      let parsed = null;
      if (line.startsWith("+")) {
        parsed = { kind: "add", lineNo: null, sign: "+", text: line.slice(1) };
      } else if (line.startsWith("-")) {
        parsed = { kind: "del", lineNo: null, sign: "\u2212", text: line.slice(1) };
      } else if (line.startsWith(" ")) {
        parsed = { kind: "ctx", lineNo: null, sign: " ", text: line.slice(1) };
      } else if (line === "") {
        parsed = { kind: "ctx", lineNo: null, sign: " ", text: "" };
      } else {
        bareValid = false;
        break;
      }
      if (bareSourceCount < MAX_PARSED_DIFF_LINES) {
        if (parsed.kind === "add") bareAdded += 1;
        else if (parsed.kind === "del") bareRemoved += 1;
        bareSourceCount += 1;
        bare.push(parsed);
      } else {
        bareTruncated = true;
        bareSkipped += 1;
      }
    }
    if (bareValid && (bareAdded > 0 || bareRemoved > 0)) {
      const isTruncated = Boolean(truncated) || bareTruncated || externalOmitted > 0;
      const omittedLines = externalOmitted + bareSkipped;
      const reportedTotal = externalOmitted > 0
        ? knownTotal
        : (bareSkipped > 0 ? bareSourceCount + bareSkipped : knownTotal);
      return {
        isDiff: true,
        added: bareAdded,
        removed: bareRemoved,
        truncated: isTruncated,
        totalLines: reportedTotal,
        omittedLines,
        files: [],
        lines: bare,
        plainLines: [],
      };
    }
  }

  // 4. Plain summary fallback: detect `(+N -M)` only in a single-line known edit summary.
  const summaryLines = trimOuterEmptyLines(allRawLines);
  const hint = summaryLines.length === 1 ? EDIT_SUMMARY_COUNTS_RE.exec(summaryLines[0].trim()) : null;
  if (hint && Number.isSafeInteger(Number(hint[1])) && Number.isSafeInteger(Number(hint[2]))) {
    const isTruncated = Boolean(truncated) || externalOmitted > 0;
    return {
      isDiff: false,
      added: Number(hint[1]) || 0,
      removed: Number(hint[2]) || 0,
      truncated: isTruncated,
      totalLines: knownTotal,
      omittedLines: externalOmitted,
      files: [],
      lines: [],
      plainLines: [],
    };
  }
  return emptyDiffResult();
}

function getCachedToolDiff(item, { parseIfMissing = true } = {}) {
  if (!item || typeof item !== "object") return EMPTY_DIFF;
  const hasExplicit = typeof item.diff === "string" && item.diff.length > 0;
  const source = hasExplicit ? item.diff : (typeof item.output === "string" ? item.output : "");
  if (!source) return EMPTY_DIFF;
  const status = item.status ?? null;
  const truncated = Boolean(item.truncated);
  const totalLines = typeof item.totalLines === "number" && Number.isFinite(item.totalLines)
    ? item.totalLines
    : null;

  const cached = diffParseCache.get(item);
  if (
    cached
    && cached.source === source
    && cached.hasExplicit === hasExplicit
    && cached.status === status
    && cached.truncated === truncated
    && cached.totalLines === totalLines
  ) {
    return cached.diff;
  }
  if (!parseIfMissing) return EMPTY_DIFF;

  const diff = parseDiffLines(source, { explicit: hasExplicit, truncated, totalLines });
  diffParseCache.set(item, { source, hasExplicit, status, truncated, totalLines, diff });
  return diff;
}

function cleanToolTarget(item) {
  const arg = oneLine(item?.arg);
  if (arg) return arg;
  const header = oneLine(item?.header);
  if (!header) return "";
  if (header.startsWith("$ ")) return header.slice(2).trim();
  if (/^read\s+/i.test(header)) return header.replace(/^read\s+/i, "").trim();
  const tool = oneLine(item?.tool);
  if (tool && header.toLowerCase().startsWith(`${tool.toLowerCase()} `)) {
    return header.slice(tool.length + 1).trim();
  }
  return header === tool ? "" : header;
}

/** Display metadata for one tool event row on the picked chat thread. */
export function toolRowMeta(item, {
  nowMs = Date.now(),
  interrupted = false,
  unresolved = false,
  parseDiff = true,
} = {}) {
  const rawTool = typeof item?.tool === "string" && item.tool.trim() ? item.tool.trim() : "tool";
  const lower = rawTool.toLowerCase();
  const isOk = item?.status === "ok";
  const isError = item?.status === "error";
  const noResult = Boolean(item) && !isOk && !isError;
  const isInterrupted = noResult && Boolean(interrupted);
  const isUnresolved = noResult && !isInterrupted && Boolean(unresolved);
  const isRunning = noResult && !isInterrupted && !isUnresolved;
  const isStopped = isInterrupted || isUnresolved;
  const isEdit = EDIT_TOOLS.has(lower);
  const isWrite = WRITE_TOOLS.has(lower);
  const isRead = READ_TOOLS.has(lower);
  const isShell = SHELL_TOOLS.has(lower);
  const isSearch = SEARCH_TOOLS.has(lower);
  const isFetch = FETCH_TOOLS.has(lower);

  let icon = "mods/workspace-chrome/layers.svg";
  let verb = rawTool;
  if (isRead) {
    icon = "mods/workspace-chrome/file-text.svg";
    verb = isStopped ? rawTool : (isRunning ? "Reading" : "Read");
  } else if (isEdit) {
    icon = "mods/chat-pane/pen.svg";
    verb = isStopped ? rawTool : (isRunning ? "Editing" : "Edited");
  } else if (isWrite) {
    icon = "mods/chat-pane/pen.svg";
    verb = isStopped ? rawTool : (isRunning ? "Writing" : "Wrote");
  } else if (isShell) {
    icon = "mods/workspace-chrome/terminal.svg";
    verb = isStopped ? rawTool : (isRunning ? "Running" : "Ran");
  } else if (isSearch) {
    icon = "mods/workspace-chrome/search.svg";
    verb = isStopped ? rawTool : (isRunning ? "Searching" : "Searched");
  } else if (isFetch) {
    icon = "mods/workspace-chrome/search.svg";
    verb = isStopped ? rawTool : (isRunning ? "Fetching" : "Fetched");
  } else if (isRunning) {
    verb = "Running";
  }

  const hasExplicitDiff = typeof item?.diff === "string" && item.diff.length > 0;
  const canParseDiff = hasExplicitDiff || ((isEdit || isWrite) && isOk);
  const diff = canParseDiff
    ? getCachedToolDiff(item, { parseIfMissing: parseDiff })
    : EMPTY_DIFF;

  let durationText = "";
  if (isRunning) {
    const start = finiteMs(item?.startedAt);
    if (start !== null && nowMs >= start) {
      durationText = formatFooterDuration(nowMs - start);
    }
  } else {
    durationText = formatCompactDuration(item?.durationMs);
  }

  const lineCountText = !isRunning && !isStopped && !diff.isDiff && !(diff.added > 0 || diff.removed > 0) && item?.totalLines > 0
    ? `${item.totalLines} ${item.totalLines === 1 ? "line" : "lines"}`
    : "";

  return {
    icon,
    verb,
    target: cleanToolTarget(item),
    isEdit: isEdit || diff.isDiff,
    isRead,
    isShell,
    isRunning,
    isInterrupted,
    isUnresolved,
    isError,
    diff,
    lineCountText,
    durationText,
  };
}

/**
 * Turn summary state mark for the picked layout (both folded turn rows and opened older-turn
 * headers). Shares the same turnClosed/turnInterrupted rules as expanded tool rows so closed turns
 * never report `working` or a live clock, while leaving legacy `turnStateMark` unchanged.
 */
export function pickedTurnStateMark(entry, {
  isLatest = false,
  working = false,
  turnClosed = false,
  turnInterrupted = false,
  nowMs = Date.now(),
} = {}) {
  const live = !turnClosed && ((isLatest && working) || Boolean(entry?.isRunning));
  if (live) {
    const dur = formatWorked(entry?.turn?.startedAt, nowMs);
    return { kind: "working", text: dur || "\u2026", label: "working", hadToolError: false };
  }
  if (turnInterrupted && (entry?.isRunning || !entry?.hasReply)) {
    return {
      kind: "interrupted",
      text: "interrupted",
      label: "interrupted",
      hadToolError: Boolean(entry?.hasError),
    };
  }
  if (entry?.hasError && !entry?.hasReply) {
    return { kind: "error", text: "err", label: "tool failed", hadToolError: true };
  }
  if (entry?.isRunning) {
    return {
      kind: "unresolved",
      text: "no result",
      label: "no result",
      hadToolError: Boolean(entry.hasError),
    };
  }
  if (entry?.hasReply) {
    const dur = formatWorked(entry.turn.startedAt, entry.turn.endedAt);
    const errNote = entry.hasError ? " \u00b7 tool error" : "";
    return {
      kind: "done",
      text: dur,
      label: dur ? `done in ${dur}${errNote}` : `done${errNote}`,
      hadToolError: Boolean(entry.hasError),
    };
  }
  if (entry?.toolCount > 0) {
    return { kind: "done", text: `${entry.toolCount}t`, label: "tools ran", hadToolError: Boolean(entry.hasError) };
  }
  return { kind: "pending", text: "\u2014", label: "no reply yet", hadToolError: false };
}

/** Header subtitle beside the agent name: model and thinking level (e.g. `claude-opus-5-5, high`). */
export function formatHeaderModel({ model = null, modelProvider = null, modelId = null, thinkingLevel = null, agent = null } = {}) {
  const id = parseModelIdentity({ model, modelProvider, modelId, agent });
  const parts = [];
  if (id.model) parts.push(id.model);
  const level = typeof thinkingLevel === "string" ? thinkingLevel.trim() : "";
  if (level && level.toLowerCase() !== "off") parts.push(level);
  return parts.join(", ");
}

/** Header second line: `folder on branch` (or folder / terminal label fallback). */
export function formatHeaderLocation(loc, target = null) {
  if (loc?.dirName && loc?.branch) return `${loc.dirName} on ${loc.branch}`;
  if (loc?.dirName) return loc.dirName;
  return target?.fileName || target?.terminalLabel || target?.address || "";
}

/** Header right-side state text and compact elapsed time (e.g. `Working`, `1m 42s`, `Error`). */
export function formatHeaderState(target, turns, { workingSince = null, sessionStartedAt = null, nowMs = Date.now() } = {}) {
  const status = target?.status || "idle";
  const isFile = target?.kind === "file";
  const isWorking = target?.kind === "ready" && status === "working";
  const isBlocked = target?.kind === "ready" && (status === "blocked" || target?.reportedState === "blocked");
  const isError = target?.kind === "ready" && (status === "error" || target?.reportedState === "error") && !isWorking && !isBlocked;
  const isDone = target?.kind === "ready" && status === "done" && !isBlocked && !isError;

  let label = "Idle";
  let tone = "idle";
  if (isFile) {
    label = "Preview";
    tone = "ok";
  } else if (isWorking) {
    label = "Working";
    tone = "live";
  } else if (isBlocked) {
    label = "Blocked";
    tone = "live";
  } else if (isError) {
    label = "Error";
    tone = "error";
  } else if (isDone) {
    label = "Done";
    tone = "ok";
  }

  let duration = "";
  const list = Array.isArray(turns) ? turns : [];
  const lastTurn = list.length > 0 ? list[list.length - 1] : null;
  if (isWorking) {
    const openTurn = lastTurn && !lastTurn.reply && !lastTurn.notice ? lastTurn : null;
    const startMs = finiteMs(openTurn?.startedAt) ?? finiteMs(workingSince);
    if (startMs !== null && nowMs >= startMs) {
      duration = formatFooterDuration(nowMs - startMs);
    }
  } else if (!isFile && lastTurn && finiteMs(lastTurn.startedAt) !== null) {
    const end = finiteMs(lastTurn.endedAt) ?? lastTurn.startedAt;
    if (end >= lastTurn.startedAt) {
      duration = formatFooterDuration(end - lastTurn.startedAt);
    }
  } else if (!isFile) {
    const start = finiteMs(sessionStartedAt) ?? finiteMs(target?.createdMs);
    if (start !== null && nowMs >= start) {
      duration = formatFooterDuration(nowMs - start);
    }
  }

  return { label, duration, tone, isWorking, isBlocked, isError };
}

const NON_CLOSING_NOTICES = new Set([
  "Background task ended",
  "one long entry skipped",
]);

function isNonClosingNoticeTurn(turn) {
  if (!turn || !turn.notice) return false;
  return NON_CLOSING_NOTICES.has(String(turn.notice).trim());
}

function activePendingQuestionTurn(turns) {
  if (!Array.isArray(turns) || turns.length === 0) return null;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i];
    if (!turn) continue;
    if (turn.notice) {
      if (isNonClosingNoticeTurn(turn)) continue;
      return null;
    }
    return turn.reply ? null : turn;
  }
  return null;
}

/** Shared selector for unanswered pending questions in the active turn, skipping non-closing notices. */
export function pendingQuestionsInActiveTurn(turns) {
  const turn = activePendingQuestionTurn(turns);
  if (!turn) return [];
  const items = Array.isArray(turn.items) ? turn.items : [];
  const found = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item && item.kind === "tool" && item.question && item.question.state === "pending" && item.status === "running") {
      found.push({
        turnId: turn.id,
        itemKey: item.itemKey || `q:${turn.id}-${i}`,
        item,
      });
    }
  }
  return found;
}

/** True when `target` is the bound ready terminal currently blocked on an agent question. */
export function isBlockedQuestionTarget({ target, boundAddress, expectedInstanceKey }) {
  const bound = typeof boundAddress === "string" ? boundAddress.trim() : "";
  return Boolean(
    bound
    && target
    && target.kind === "ready"
    && target.address === bound
    && typeof expectedInstanceKey === "string"
    && expectedInstanceKey
    && target.instanceKey === expectedInstanceKey
    && target.status === "blocked"
    && target.reportedState === "blocked"
    && target.report?.kind === "question",
  );
}

/**
 * Single nonsending display selector shared by the header question pill and picked question cards.
 * Returns pending questions in the active turn (skipping non-closing notices) only while the bound
 * terminal reports blocked on a question.
 */
export function liveDisplayPendingQuestions({ turns, target, boundAddress, expectedInstanceKey }) {
  if (!isBlockedQuestionTarget({ target, boundAddress, expectedInstanceKey })) return [];
  return pendingQuestionsInActiveTurn(turns);
}

/** Count unanswered pending question tool calls in the active turn. */
export function countPendingQuestions(turns) {
  return pendingQuestionsInActiveTurn(turns).length;
}

/** Return the newest pending question target `{ turnId, itemKey, item }` in the active turn, or null. */
export function findPendingQuestion(turns) {
  const list = pendingQuestionsInActiveTurn(turns);
  return list.length > 0 ? list[list.length - 1] : null;
}

/**
 * Locate the row index in `rows` for a `findPendingQuestion` target:
 * 1. When `target.item` is provided, requires exact `item` object identity inside `target.turnId`.
 * 2. Otherwise falls back to `target.itemKey` inside `target.turnId` only when it matches uniquely.
 * Returns -1 (cancelling the jump) if that target is no longer available in `target.turnId`.
 */
export function matchPendingQuestionRowIndex(rows, target) {
  if (!Array.isArray(rows) || rows.length === 0 || !target) return -1;
  if (target.turnId === null || target.turnId === undefined) return -1;
  if (target.item) {
    return rows.findIndex((r) => (
      r && r.kind === "question" && r.turn?.id === target.turnId && r.item === target.item
    ));
  }
  if (target.itemKey) {
    let matchIdx = -1;
    let matches = 0;
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i];
      if (r && r.kind === "question" && r.turn?.id === target.turnId && r.itemKey === target.itemKey) {
        matchIdx = i;
        matches += 1;
      }
    }
    if (matches === 1) return matchIdx;
  }
  return -1;
}

function isInterruptNoticeEntry(entry) {
  if (!entry || entry.kind !== "notice") return false;
  const text = String(entry.text ?? entry.turn?.notice ?? "").trim();
  return /^request interrupted\b/i.test(text);
}

function claimUniqueKey(seen, base, salt) {
  if (!seen.has(base)) {
    seen.add(base);
    return base;
  }
  let candidate = `${base}#${salt}`;
  let seq = 2;
  while (seen.has(candidate)) {
    candidate = `${base}#${salt}-${seq}`;
    seq += 1;
  }
  seen.add(candidate);
  return candidate;
}

function buildTurnTimelineEvents(entry, { isLatest, isWorking, turnClosed, turnInterrupted }) {
  const turn = entry.turn;
  const items = Array.isArray(turn?.items) ? turn.items : [];
  const raw = [];
  // Allocate view identities strictly per turn so folding or unfolding another turn
  // never changes a row's id or disclosureKey.
  const turnSeenIds = new Set();
  const turnSeenDisclosure = new Set();
  let hasVisibleBody = false;
  let prevTs = finiteMs(turn?.startedAt);

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item) continue;
    if (item.kind === "tool" && item.question) {
      hasVisibleBody = true;
      const baseKey = item.itemKey || `q:${turn.id}-${i}`;
      const disclosureKey = claimUniqueKey(turnSeenDisclosure, `t${turn.id}:${baseKey}`, i);
      const id = claimUniqueKey(turnSeenIds, `q:${disclosureKey}`, i);
      raw.push({
        kind: "question",
        id,
        disclosureKey,
        itemKey: item.itemKey || disclosureKey,
        turn,
        item,
        isLatest,
      });
      prevTs = finiteMs(item.endedAt) ?? finiteMs(item.startedAt) ?? prevTs;
    } else if (item.kind === "tool") {
      hasVisibleBody = true;
      const noResult = item.status !== "ok" && item.status !== "error";
      const isInterrupted = noResult && Boolean(turnInterrupted);
      const isUnresolved = noResult && turnClosed && !isInterrupted;
      const isRunning = noResult && !turnClosed;
      const baseKey = item.itemKey || `tool:${turn.id}-${i}`;
      const disclosureKey = claimUniqueKey(turnSeenDisclosure, `t${turn.id}:${baseKey}`, i);
      const id = claimUniqueKey(turnSeenIds, `tool:${disclosureKey}`, i);
      raw.push({
        kind: "tool",
        id,
        disclosureKey,
        itemKey: item.itemKey || disclosureKey,
        turn,
        item,
        isLatest,
        isRunning,
        isInterrupted,
        isUnresolved,
        isEdit: isEditTool(item.tool),
      });
      prevTs = finiteMs(item.endedAt) ?? finiteMs(item.startedAt) ?? prevTs;
    } else if (item.kind === "thinking" && item.text) {
      const baseKey = item.itemKey || `think:${turn.id}-${i}`;
      const disclosureKey = claimUniqueKey(turnSeenDisclosure, `t${turn.id}:${baseKey}`, i);
      const id = claimUniqueKey(turnSeenIds, `think:${disclosureKey}`, i);
      const thinkTs = finiteMs(item.ts);
      const next = items[i + 1];
      const nextTs = finiteMs(next?.startedAt) ?? finiteMs(next?.ts);
      let durationMs = finiteMs(item.durationMs);
      if (durationMs === null && thinkTs !== null && prevTs !== null && thinkTs > prevTs && thinkTs - prevTs <= 3_600_000) {
        durationMs = thinkTs - prevTs;
      } else if (durationMs === null && thinkTs !== null && nextTs !== null && nextTs > thinkTs && nextTs - thinkTs <= 3_600_000) {
        durationMs = nextTs - thinkTs;
      }
      raw.push({
        kind: "thinking",
        id,
        disclosureKey,
        itemKey: baseKey,
        turn,
        item: {
          ...item,
          itemKey: baseKey,
          preview: oneLine(item.text),
          durationMs,
        },
        isLatest,
      });
      if (thinkTs !== null) prevTs = thinkTs;
    } else if (item.kind === "text" && item.text) {
      hasVisibleBody = true;
      const id = claimUniqueKey(turnSeenIds, `text:t${turn.id}:${item.itemKey || i}`, i);
      raw.push({
        kind: "text",
        id,
        turn,
        item,
        index: i,
        text: item.text,
        isLatest,
      });
      const textTs = finiteMs(item.ts);
      if (textTs !== null) prevTs = textTs;
    }
  }

  if (!hasVisibleBody && turn?.reply) {
    raw.push({
      kind: "reply",
      id: claimUniqueKey(turnSeenIds, `reply:${turn.id}`, 0),
      turn,
      text: turn.reply,
      isLatest,
    });
  }

  if (isLatest && isWorking && !turnClosed) {
    const last = raw.length > 0 ? raw[raw.length - 1] : null;
    if (last && (last.kind === "text" || last.kind === "reply")) {
      last.isLiveTip = true;
    } else if (!last || !(last.kind === "tool" && last.isRunning)) {
      raw.push({
        kind: "working",
        id: claimUniqueKey(turnSeenIds, `working:${turn.id}`, 0),
        turn,
        isLatest: true,
      });
    }
  } else if (raw.length === 0) {
    raw.push({
      kind: "empty_reply",
      id: claimUniqueKey(turnSeenIds, `empty:${turn.id}`, 0),
      turn,
      isLatest,
    });
  }

  return raw;
}

function finalizeTimelineRows(events) {
  if (events.length === 0) return [];
  const isCompactFolded = (ev) => ev.kind === "thinking" || (ev.kind === "tool" && !ev.isEdit && !ev.isRunning);
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    const next = i + 1 < events.length ? events[i + 1] : null;
    ev.isFirst = i === 0;
    ev.isLast = next === null;
    if (!next) {
      ev.nextLine = null;
    } else if (next.kind === "queued" && next.showQueuedMark !== false) {
      ev.nextLine = "next";
    } else if ((ev.kind === "tool" && ev.isRunning) || ev.kind === "working" || ev.isLiveTip) {
      ev.nextLine = "live";
    } else {
      ev.nextLine = "past";
    }
    ev.prevLine = i === 0 ? null : events[i - 1].nextLine;
    if (ev.isLast) {
      ev.sep = false;
    } else if (ev.kind === "agent_head") {
      ev.sep = false;
    } else if (isCompactFolded(ev) && isCompactFolded(next)) {
      ev.sep = false;
    } else {
      ev.sep = true;
    }
  }
  return events;
}

function makePlainPendingRow(qItem, seenRowIds) {
  return {
    kind: "user",
    id: claimUniqueKey(seenRowIds, `pending:${qItem.id}`, 0),
    rowId: `fh-pending-${qItem.id}`,
    hoverId: `pending:${qItem.id}`,
    copyKey: `copy-pending-${qItem.id}`,
    text: qItem.text,
    status: qItem.status === "sending" ? "sending" : "sent",
    showQueuedMark: false,
    isPending: true,
    isLatest: true,
  };
}

function makeQueuedPendingRow(qItem, seenRowIds) {
  return {
    kind: "queued",
    id: claimUniqueKey(seenRowIds, `pending:${qItem.id}`, 0),
    rowId: `fh-pending-${qItem.id}`,
    hoverId: `pending:${qItem.id}`,
    copyKey: `copy-pending-${qItem.id}`,
    text: qItem.text,
    status: qItem.status === "sending" ? "sending" : "queued",
    showQueuedMark: true,
    isLatest: true,
  };
}

/**
 * Flatten `foldedEntries` + optimistic `pendingItems` into one ordered array of flat row
 * descriptors for the picked Torch Light Thread layout. Every expanded turn's timeline events
 * carry exact `isFirst`, `isLast`, `prevLine`, `nextLine`, and `sep` rail connectors, and every
 * row carries a strictly unique `id` (and turn-scoped `disclosureKey` independent of fold state).
 */
export function buildChatThreadRows(entries, pendingItems = [], {
  latestTurnId = null,
  openTurns = null,
  preservedTurns = null,
  collapsedLatest = false,
  isWorking = false,
  isBlocked = false,
  showPendingWorking = false,
  // The sent record (image-files.js): which paste envelopes and image lines this view sent.
  sent = null,
} = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const pending = Array.isArray(pendingItems) ? pendingItems : [];
  const queuedPending = [];
  const plainPending = [];
  for (const qItem of pending) {
    if (!qItem) continue;
    if (qItem.showQueuedMark) queuedPending.push(qItem);
    else plainPending.push(qItem);
  }

  const rows = [];
  const seenTopIds = new Set();
  let attachedQueuedToLatest = false;
  let attachedPlainToLatest = false;

  // Scope interruption evidence strictly to the turn immediately preceding an interruption notice
  // (unrelated notices such as skipped long entries or background task notices never stop tools).
  const hasTurnInterruptNotice = new Array(list.length).fill(false);
  let sawInterruptBeforeNextTurn = false;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const entry = list[i];
    if (entry?.kind === "turn") {
      hasTurnInterruptNotice[i] = sawInterruptBeforeNextTurn;
      sawInterruptBeforeNextTurn = false;
    } else if (isInterruptNoticeEntry(entry)) {
      sawInterruptBeforeNextTurn = true;
    }
  }

  for (let ei = 0; ei < list.length; ei += 1) {
    const entry = list[ei];
    if (!entry) continue;
    if (entry.kind === "notice") {
      rows.push({ kind: "notice", id: claimUniqueKey(seenTopIds, entry.id, ei), entry });
      continue;
    }
    const turn = entry.turn;
    const isLatest = turn.id === latestTurnId;
    const turnInterrupted = hasTurnInterruptNotice[ei];
    const turnClosed = !isLatest
      || Boolean(turn.reply)
      || turnInterrupted
      || (!isWorking && !isBlocked);
    const preserved = Boolean(!isLatest && preservedTurns?.has(turn.id));
    const expanded = preserved || isTurnExpanded(turn.id, { isLatest, openTurns, collapsedLatest });
    if (!expanded) {
      rows.push({
        kind: "folded_turn",
        id: claimUniqueKey(seenTopIds, `folded:${turn.id}`, ei),
        entry,
        turn,
        isLatest,
        turnClosed,
        turnInterrupted,
      });
      continue;
    }

    if (!isLatest && !preserved) {
      rows.push({
        kind: "older_head",
        id: claimUniqueKey(seenTopIds, `older-head:${turn.id}`, ei),
        entry,
        turn,
        turnClosed,
        turnInterrupted,
      });
    }

    const sender = senderChipInfo(turn);
    const preview = promptPreview(turn, sent);
    if (preview.fullText) {
      if (sender.isOwner) {
        rows.push({
          kind: "user",
          id: claimUniqueKey(seenTopIds, `user:${turn.id}`, ei),
          turn,
          text: preview.fullText,
          isLatest,
        });
      } else {
        rows.push({
          kind: "hc",
          id: claimUniqueKey(seenTopIds, `hc:${turn.id}`, ei),
          turn,
          sender,
          text: preview.fullText,
          isLatest,
        });
      }
    }

    const bodyEvents = buildTurnTimelineEvents(entry, {
      isLatest,
      isWorking,
      turnClosed,
      turnInterrupted,
    });
    const timeline = [
      {
        kind: "agent_head",
        id: claimUniqueKey(seenTopIds, `head:${turn.id}`, ei),
        turn,
        isLatest,
      },
      ...bodyEvents,
    ];

    const queuedAttachments = Array.isArray(turn.queued) && turn.queued.length > 0 ? turn.queued : [];
    if (isLatest) {
      for (let qi = 0; qi < queuedAttachments.length; qi += 1) {
        const q = queuedAttachments[qi];
        timeline.push({
          kind: "queued",
          id: claimUniqueKey(seenTopIds, `qatt:${turn.id}:${qi}`, qi),
          rowId: `fh-q-${turn.id}-${qi}`,
          hoverId: `queued-att:${turn.id}:${qi}`,
          copyKey: `copy-qatt-${turn.id}-${qi}`,
          // A queued Claude Code entry: the text inside its paste envelope, as for a turn.
          text: queuedShownText(q, sent),
          status: "queued",
          showQueuedMark: true,
          isLatest: true,
        });
      }
      if (queuedPending.length > 0) {
        attachedQueuedToLatest = true;
        for (const qItem of queuedPending) {
          timeline.push(makeQueuedPendingRow(qItem, seenTopIds));
        }
      }
    } else if (queuedAttachments.length > 0) {
      timeline.push({
        kind: "older_queued",
        id: claimUniqueKey(seenTopIds, `oq:${turn.id}`, ei),
        turn,
        queued: queuedAttachments.map((q) => ({ ...q, text: queuedCompactText(q, sent) })),
        isLatest: false,
      });
    }

    rows.push(...finalizeTimelineRows(timeline));

    if (isLatest && plainPending.length > 0) {
      attachedPlainToLatest = true;
      for (const qItem of plainPending) {
        rows.push(makePlainPendingRow(qItem, seenTopIds));
      }
    }
  }

  if (!attachedPlainToLatest && plainPending.length > 0) {
    for (const qItem of plainPending) {
      rows.push(makePlainPendingRow(qItem, seenTopIds));
    }
  }

  const tailTimeline = [];
  if (showPendingWorking) {
    tailTimeline.push({
      kind: "working",
      id: claimUniqueKey(seenTopIds, "working:pending", 0),
      turn: null,
      isLatest: true,
    });
  }
  if (!attachedQueuedToLatest && queuedPending.length > 0) {
    for (const qItem of queuedPending) {
      tailTimeline.push(makeQueuedPendingRow(qItem, seenTopIds));
    }
  }
  if (tailTimeline.length > 0) {
    rows.push(...finalizeTimelineRows(tailTimeline));
  }

  return rows;
}

/**
 * Estimate which mounted row indices lie inside the viewport from measured GPUI content and
 * viewport bounds, or null when geometry has not been measured yet.
 */
export function pickViewportSlice(visibleRows, contentBounds, viewportBounds, scrollTopOverride = null) {
  const n = Array.isArray(visibleRows) ? visibleRows.length : 0;
  if (n === 0 || !contentBounds || !viewportBounds) return null;
  if (!(contentBounds.height > 0) || !(viewportBounds.height > 0)) return null;
  const scrollTop = typeof scrollTopOverride === "number" && Number.isFinite(scrollTopOverride)
    ? Math.max(0, scrollTopOverride)
    : Math.max(0, viewportBounds.y - contentBounds.y);
  const topFrac = Math.max(0, Math.min(1, scrollTop / contentBounds.height));
  const botFrac = Math.max(0, Math.min(1, (scrollTop + viewportBounds.height) / contentBounds.height));
  const startIdx = Math.min(n - 1, Math.floor(topFrac * n));
  const endIdx = Math.min(n - 1, Math.max(startIdx, Math.ceil(botFrac * n) - 1));
  return { startIdx, endIdx };
}

/**
 * Choose a window anchor `{ id, turnId, index, offset }` from the current viewport when bounds are
 * known, falling back to the tail (or head) of the mounted slice when bounds are unmeasured.
 */
export function pickViewportAnchor(visibleRows, windowStart, contentBounds, viewportBounds, {
  scrollTop = null,
  fallbackBottom = false,
} = {}) {
  const n = Array.isArray(visibleRows) ? visibleRows.length : 0;
  if (n === 0) return null;
  const slice = pickViewportSlice(visibleRows, contentBounds, viewportBounds, scrollTop);
  const offset = slice ? slice.startIdx : (fallbackBottom ? n - 1 : 0);
  const row = visibleRows[offset];
  if (!row) return null;
  const turnId = row.turn?.id ?? row.entry?.turn?.id ?? null;
  return { id: row.id ?? null, turnId, index: windowStart + offset, offset };
}

/** True when `turnId` owns the current viewport anchor or any row estimated inside the viewport. */
export function isTurnInViewport(turnId, {
  anchor = null,
  visibleRows = null,
  contentBounds = null,
  viewportBounds = null,
} = {}) {
  if (turnId === null || turnId === undefined) return false;
  if (anchor && anchor.turnId === turnId) return true;
  const slice = pickViewportSlice(visibleRows, contentBounds, viewportBounds);
  if (!slice || !Array.isArray(visibleRows)) return false;
  for (let i = slice.startIdx; i <= slice.endIdx; i += 1) {
    const r = visibleRows[i];
    const tid = r?.turn?.id ?? r?.entry?.turn?.id ?? null;
    if (tid === turnId) return true;
  }
  return false;
}

/**
 * Compute a bounded sliding window over flat thread rows.
 * - When `pinnedToBottom` is true (and no off-window reveal is requested), returns the latest
 *   `windowSize` rows.
 * - When `pinnedToBottom` is false, anchors to `anchor.id` (falling back to `anchor.turnId` then
 *   `anchor.index`) preserving its `anchor.offset` inside the window so the viewport row stays
 *   mounted without shifting the window on appends or folds.
 * - When `revealIndex` falls outside the current window, shifts the window to reveal it while
 *   keeping the mounted count bounded at `maxWindow`.
 */
export function computeThreadWindow(rows, {
  pinnedToBottom = true,
  anchor = null,
  windowSize = DEFAULT_VISIBLE_ROWS,
  maxWindow = MAX_WINDOW_ROWS,
  revealIndex = -1,
} = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const total = list.length;
  const capped = Math.max(1, Math.min(maxWindow, windowSize || DEFAULT_VISIBLE_ROWS));
  if (total === 0) {
    return { start: 0, end: 0, visible: [], hiddenBefore: 0, hiddenAfter: 0 };
  }

  let start;
  let end;
  if (pinnedToBottom || !anchor) {
    end = total;
    start = Math.max(0, end - capped);
  } else {
    const anchorOffset = typeof anchor.offset === "number" && Number.isFinite(anchor.offset) && anchor.offset > 0
      ? Math.min(capped - 1, Math.floor(anchor.offset))
      : 0;
    let found = -1;
    if (anchor.id) {
      found = list.findIndex((r) => r && r.id === anchor.id);
    }
    if (found < 0 && anchor.turnId !== null && anchor.turnId !== undefined) {
      found = list.findIndex((r) => {
        const tid = r?.turn?.id ?? r?.entry?.turn?.id ?? null;
        return tid === anchor.turnId;
      });
    }
    if (found >= 0) {
      start = Math.max(0, found - anchorOffset);
    } else {
      const fallback = typeof anchor.index === "number" && Number.isFinite(anchor.index)
        ? anchor.index - anchorOffset
        : Math.max(0, total - capped);
      start = Math.max(0, Math.min(total - 1, fallback));
    }
    end = Math.min(total, start + capped);
    if (end - start < Math.min(total, capped) && start > 0) {
      start = Math.max(0, end - capped);
    }
  }

  if (revealIndex >= 0 && revealIndex < total && (revealIndex < start || revealIndex >= end)) {
    const winLen = Math.min(total, capped);
    start = Math.max(0, revealIndex - 12);
    end = Math.min(total, start + winLen);
    if (end - start < winLen) start = Math.max(0, end - winLen);
  }

  return {
    start,
    end,
    visible: list.slice(start, end),
    hiddenBefore: start,
    hiddenAfter: total - end,
  };
}
