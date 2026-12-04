// Thread, tool block, Markdown, jump hint, and footer rendering for chat-pane.
// Uses only theme() tokens (no hex colors) and follows look.js (pill vs hairline).
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, TextView } from "gpui-base";
import { isHairline, HAIRLINE_SHAPES } from "../_lib/look.js";
import { hexColor as hex, imagesAsLinks, isOpenableUrl, openExternalUrl } from "../_lib/markdown.js";
import {
  activitySummary,
  buildFooterStats,
  foldToolOutput,
  formatHcSender,
  formatToolDuration,
  withAlpha,
} from "../_lib/transcript.js";
import { chatTokens } from "./chat-theme.js";
import { sentMessageText, splitSentImages } from "./image-attachments.js";

export { imagesAsLinks, isOpenableUrl, openExternalUrl };

const TOOL_TINT_ALPHA = 0.14;
const OWNER_TINT_ALPHA = 0.16;
const INLINE_CODE_BG_ALPHA = 0.09;

export const THREAD_BLOCK_PAGE = 80;

const toolRenderCache = new WeakMap();

export function chatLook() {
  const hairline = isHairline();
  if (hairline) {
    return {
      hairline: true,
      blockRadius: HAIRLINE_SHAPES.radius.chip, // 3
      controlRadius: HAIRLINE_SHAPES.radius.control, // 4
      chipRadius: HAIRLINE_SHAPES.radius.chip, // 3
      inputRadius: HAIRLINE_SHAPES.radius.input, // 4
      blockPadX: HAIRLINE_SHAPES.padX, // 10
      blockPadY: 7,
      threadPadX: 10,
      threadPadY: 10,
      threadGap: 8,
      bodySize: 12.5,
      monoSize: 11.5,
      metaSize: HAIRLINE_SHAPES.fontSize.small, // 11
      controlHeight: HAIRLINE_SHAPES.controlHeight, // 22
    };
  }
  return {
    hairline: false,
    blockRadius: 8,
    controlRadius: 999,
    chipRadius: 999,
    inputRadius: 14,
    blockPadX: 12,
    blockPadY: 8,
    threadPadX: 12,
    threadPadY: 12,
    threadGap: 10,
    bodySize: 13,
    monoSize: 12,
    metaSize: 11.5,
    controlHeight: 24,
  };
}

function getCachedToolData(item, expanded) {
  const headerKey = String(item.header || item.tool || "tool");
  let entry = toolRenderCache.get(item);
  if (
    !entry
    || entry.output !== item.output
    || entry.totalLines !== item.totalLines
    || entry.truncated !== item.truncated
    || entry.headerKey !== headerKey
  ) {
    entry = {
      output: item.output,
      totalLines: item.totalLines,
      truncated: item.truncated,
      headerKey,
      headerLines: headerKey.split("\n"),
      folded: null,
      expanded: null,
    };
    toolRenderCache.set(item, entry);
  }
  if (expanded) {
    if (!entry.expanded) {
      entry.expanded = foldToolOutput(item.output, {
        expanded: true,
        totalLines: item.totalLines,
        truncated: item.truncated,
      });
    }
    return { headerLines: entry.headerLines, folded: entry.expanded };
  }
  if (!entry.folded) {
    entry.folded = foldToolOutput(item.output, {
      expanded: false,
      totalLines: item.totalLines,
      truncated: item.truncated,
    });
  }
  return { headerLines: entry.headerLines, folded: entry.folded };
}

export function markdownStyle(t, m) {
  const c = chatTokens(t);
  if (c.hasChat) {
    return {
      foreground: hex(c.foreground),
      muted_foreground: hex(c.mutedForeground),
      link: hex(c.select),
      selection: hex(c.selection),
      code_background: hex(c.code),
      border: hex(c.codeEdge),
      heading_color: hex(c.strong),
      heading_sizes: [
        m.bodySize + 3,
        m.bodySize + 1.5,
        m.bodySize + 0.5,
        m.bodySize + 0.5,
        m.bodySize + 0.5,
        m.bodySize + 0.5,
      ],
      heading_weight: 700,
      inline_code_color: hex(c.strong),
      inline_code_background: hex(c.accent),
      paragraph_gap: 8,
      code_block_radius: m.blockRadius,
      code_block_border: 1,
      code_block_padding_x: m.blockPadX,
      code_text_size: m.monoSize,
      code_line_height: 1.4,
    };
  }
  const fg = hex(t.foreground);
  return {
    foreground: fg,
    muted_foreground: hex(t.muted),
    link: hex(t.ansi4) ?? hex(t.accent),
    selection: hex(t.selection),
    code_background: hex(t.canvas) ?? hex(t.surface) ?? hex(t.background),
    border: hex(t.border),
    heading_color: hex(t.blocked) ?? hex(t.ansi3) ?? hex(t.accent),
    heading_sizes: [
      m.bodySize + 3,
      m.bodySize + 1.5,
      m.bodySize + 0.5,
      m.bodySize + 0.5,
      m.bodySize + 0.5,
      m.bodySize + 0.5,
    ],
    heading_weight: 700,
    inline_code_color: hex(t.ansi6) ?? hex(t.accent),
    inline_code_background: hex(withAlpha(fg, INLINE_CODE_BG_ALPHA)),
    paragraph_gap: 8,
    code_block_radius: m.blockRadius,
    code_block_border: 1,
    code_block_padding_x: m.blockPadX,
    code_text_size: m.monoSize,
    code_line_height: 1.4,
  };
}

export function renderMarkdown(t, _mono, m, text, idPrefix) {
  if (typeof text !== "string" || !text.trim()) return null;
  return TextView.markdown(idPrefix, imagesAsLinks(text), markdownStyle(t, m))
    .w_full().min_w(0).py(2)
    .text_size(m.bodySize).line_height(1.45)
    .selectable(true)
    .on_link_click((url, cx) => openExternalUrl(url, cx));
}

export function renderOwnerBand(t, m, text, id) {
  const c = chatTokens(t);
  const lines = String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const fill = c.hasChat ? c.secondary : withAlpha(t.accent, OWNER_TINT_ALPHA);
  const fg = c.hasChat ? c.strong : t.foreground;
  const borderColor = c.hasChat ? c.border : t.border;
  return v_flex().id(id).w_full().min_w(0).overflow_hidden()
    .px(m.blockPadX).py(m.blockPadY).gap(2)
    .rounded(m.blockRadius).bg(fill)
    .when(m.hairline, (el) => el.border_1().border_color(borderColor))
    .children(lines.map((line) => (
      div().w_full().min_w(0).whitespace_normal()
        .text_size(m.bodySize).line_height(1.45).text_color(fg)
        .child(line || " ")
    )));
}

export function renderNoticeRow(t, m, text, id) {
  const c = chatTokens(t);
  return h_flex().id(id).w_full().min_w(0).justify_center().py(2)
    .child(
      div().min_w(0).max_w_full().overflow_hidden().whitespace_normal().text_center()
        .px(10).py(3).rounded(m.hairline ? m.chipRadius : 12)
        .border_1().border_color(c.hasChat ? c.border : t.border)
        .bg(c.hasChat ? c.muted : (t.surface ?? t.raised))
        .text_size(m.metaSize).text_color(c.hasChat ? c.faint : t.dim)
        .child(text),
    );
}

export function formatToolToggleLabel(folded) {
  if (!folded) return null;
  if (folded.canToggle) {
    if (folded.folded) {
      if (folded.expandableLines > 0) {
        const word = folded.expandableLines === 1 ? "line" : "lines";
        if (folded.omittedLines > 0) {
          return `… (${folded.expandableLines} more ${word}, ${folded.omittedLines} omitted, click to expand)`;
        }
        if (folded.truncated) {
          return `… (${folded.expandableLines} more ${word}, truncated at limit, click to expand)`;
        }
        return `… (${folded.expandableLines} more ${word}, click to expand)`;
      }
      if (folded.hiddenChars > 0) {
        if (folded.omittedLines > 0) {
          const oWord = folded.omittedLines === 1 ? "line" : "lines";
          return `… (${folded.hiddenChars} more chars, ${folded.omittedLines} ${oWord} omitted, click to expand)`;
        }
        if (folded.truncated) {
          return `… (${folded.hiddenChars} more chars, truncated at limit, click to expand)`;
        }
        return `… (${folded.hiddenChars} more chars, click to expand)`;
      }
    } else {
      const lineWord = folded.shownLines === 1 ? "line" : "lines";
      if (folded.omittedLines > 0) {
        return `▾ (showing ${folded.shownLines} of ${folded.totalLines} lines, ${folded.omittedLines} omitted, click to fold)`;
      }
      if (folded.truncated) {
        return `▾ (showing ${folded.shownLines} ${lineWord}, truncated at limit, click to fold)`;
      }
      return `▾ (${folded.shownLines} ${lineWord}, click to fold)`;
    }
  }
  if (folded.omittedLines > 0) {
    return `… (showing ${folded.shownLines} of ${folded.totalLines} lines, ${folded.omittedLines} omitted)`;
  }
  if (folded.truncated) {
    return "… (output truncated at display limit)";
  }
  return null;
}

export function renderToolBlock(t, mono, m, item, { expanded = false, onToggle = null, colors = null } = {}) {
  const c = chatTokens(t);
  const isOk = item.status === "ok";
  const isError = item.status === "error";
  const isRunning = !isOk && !isError;

  const fill = c.hasChat
    ? (isOk ? c.code : (isError ? c.destructiveSoft : c.muted))
    : (isOk
      ? withAlpha(t.done, TOOL_TINT_ALPHA)
      : (isError ? withAlpha(t.ansi1 ?? t.blocked, TOOL_TINT_ALPHA) : null));

  const borderColor = c.hasChat
    ? (isError ? c.destructive : (isRunning ? c.liveLine : c.codeEdge))
    : t.border;
  const spinnerColor = c.hasChat ? c.liveLine : (t.working ?? t.accent);
  const titleColor = colors?.toolTitle ?? (c.hasChat ? c.strong : t.foreground);
  const outputColor = colors?.toolOutput ?? (c.hasChat ? c.mutedForeground : t.muted);
  const tookColor = c.hasChat ? c.faint : withAlpha(titleColor, 0.52);

  const { headerLines, folded } = getCachedToolData(item, expanded);
  const took = formatToolDuration(item.durationMs);
  const toggleLabel = formatToolToggleLabel(folded);

  return v_flex().id(`chat-${item.itemKey}`).w_full().min_w(0).overflow_hidden()
    .px(m.blockPadX).py(m.blockPadY).gap(5)
    .rounded(m.blockRadius)
    .when(Boolean(fill), (el) => el.bg(fill))
    .when(m.hairline || isRunning, (el) => el.border_1().border_color(borderColor))
    .when(folded.canToggle && Boolean(onToggle), (el) => el
      .cursor_pointer()
      .on_click((_e, cx) => onToggle(item.itemKey, cx)))
    .child(
      h_flex().w_full().min_w(0).items_start().gap(6)
        .when(isRunning, (el) => el.child(
          div().pt(3).flex_none().child(
            svg("mods/workspace-chrome/spinner.svg").size(11).flex_none()
              .text_color(spinnerColor).spin(900),
          ),
        ))
        .child(
          v_flex().flex_1().min_w(0).gap(1)
            .children(headerLines.map((line) => (
              div().w_full().min_w(0).whitespace_normal()
                .font_family(mono).text_size(m.monoSize).line_height(1.4).font_semibold()
                .text_color(titleColor)
                .child(line || " ")
            ))),
        ),
    )
    .when(folded.visibleLines.length > 0, (el) => el.child(
      v_flex().w_full().min_w(0).gap(1)
        .children(folded.visibleLines.map((line) => (
          div().w_full().min_w(0).whitespace_normal()
            .font_family(mono).text_size(Math.max(10.5, m.monoSize - 0.5)).line_height(1.4)
            .text_color(outputColor)
            .child(line || " ")
        ))),
    ))
    .when(Boolean(toggleLabel), (el) => el.child(
      div().id(`chat-toggle-${item.itemKey}`).w_full().min_w(0).py(1)
        .font_family(mono).text_size(m.metaSize).text_color(outputColor)
        .when(folded.canToggle, (s) => s.hover((h) => h.text_color(titleColor)))
        .child(toggleLabel),
    ))
    .when(Boolean(took), (el) => el.child(
      div().w_full().min_w(0).font_family(mono).text_size(m.metaSize)
        .text_color(tookColor).child(took),
    ));
}

export function renderWorkingRow(t, mono, m, turn, { nowMs, fallbackStartMs, id }) {
  const c = chatTokens(t);
  const summary = activitySummary(turn, { working: true, nowMs, fallbackStartMs });
  return h_flex().id(id).w_full().min_w(0).px(m.blockPadX).py(6).gap(7).items_center()
    .rounded(m.blockRadius).border_1().border_color(c.hasChat ? c.liveLine : t.border)
    .when(c.hasChat, (el) => el.bg(c.surface))
    .child(
      svg("mods/workspace-chrome/spinner.svg").size(11).flex_none()
        .text_color(c.hasChat ? c.liveLine : (t.working ?? t.accent)).spin(900),
    )
    .child(div().flex_none().font_family(mono).text_size(m.metaSize).text_color(c.hasChat ? c.strong : t.muted).child(summary.title))
    .when(Boolean(summary.lastStep), (el) => el.child(
      div().flex_1().min_w(0).truncate().font_family(mono).text_size(m.metaSize).text_color(c.hasChat ? c.mutedForeground : t.dim)
        .child(summary.lastStep),
    ));
}

function turnHasRunningTool(turn, scanLimit = THREAD_BLOCK_PAGE) {
  if (!turn) return false;
  if (typeof turn.runningTools === "number") return turn.runningTools > 0;
  const items = Array.isArray(turn.items) ? turn.items : [];
  const start = Math.max(0, items.length - scanLimit);
  for (let i = items.length - 1; i >= start; i -= 1) {
    const item = items[i];
    if (item && item.kind === "tool" && item.status === "running") return true;
  }
  return false;
}

export function turnShowsWorkingRow(turn, scanLimit = THREAD_BLOCK_PAGE) {
  if (!turn || turn.notice) return false;
  return !turn.reply || turnHasRunningTool(turn, scanLimit);
}

function turnBlockDescriptors(turn, { isLast, isWorking }) {
  const out = [];
  if (turn.notice) {
    out.push({ kind: "notice", turn });
  } else if (turn.hcFrom) {
    out.push({ kind: "hc", turn });
  } else if (turn.user) {
    out.push({ kind: "user", turn });
  }

  const items = Array.isArray(turn.items) ? turn.items : [];
  let hasVisibleItems = false;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item.kind === "tool") {
      hasVisibleItems = true;
      out.push({ kind: "tool", turn, item });
    } else if (item.kind === "text" && item.text) {
      hasVisibleItems = true;
      out.push({ kind: "text", turn, item, index: i });
    }
  }

  if (!hasVisibleItems && turn.reply) {
    out.push({ kind: "reply", turn });
  }

  // Keep the live working row visible while a tool runs so elapsed time stays live in the thread.
  const turnWorking = isLast && isWorking && turnShowsWorkingRow(turn, items.length || THREAD_BLOCK_PAGE);
  if (turnWorking) {
    out.push({ kind: "working", turn });
  }
  return out;
}

// Walk backward only to `maxBlocks` so each 1-second working tick does bounded work even on
// a 10,000-tool turn, and make one decision for the live working / pending row and child count.
export function selectVisibleThreadBlocks(turns, {
  maxBlocks = THREAD_BLOCK_PAGE,
  isWorking = false,
  pendingWorking = false,
  totalBlocks = null,
} = {}) {
  const budget = Math.max(1, maxBlocks);
  const list = Array.isArray(turns) ? turns : [];
  const lastTurn = list.length > 0 ? list[list.length - 1] : null;
  const scanLimit = Math.max(THREAD_BLOCK_PAGE, budget);
  const emitTurnWorking = Boolean(isWorking && lastTurn && turnShowsWorkingRow(lastTurn, scanLimit));
  const showPendingWorking = Boolean(
    isWorking && pendingWorking && (list.length === 0 || !emitTurnWorking),
  );

  const selectedReversed = [];
  let hasHidden = false;
  const hasKnownTotal = typeof totalBlocks === "number" && Number.isFinite(totalBlocks) && totalBlocks >= 0;

  for (let tIdx = list.length - 1; tIdx >= 0; tIdx -= 1) {
    if (hasHidden || (hasKnownTotal && selectedReversed.length >= budget)) break;
    const turn = list[tIdx];
    const isLast = tIdx === list.length - 1;

    if (isLast && emitTurnWorking) {
      if (selectedReversed.length < budget) {
        selectedReversed.push({ kind: "working", turn });
      } else {
        hasHidden = true;
        break;
      }
      if (hasKnownTotal && selectedReversed.length >= budget) break;
    }

    const items = Array.isArray(turn.items) ? turn.items : [];
    const hasVisibleItems = items.some((it) => it && (it.kind === "tool" || (it.kind === "text" && it.text)));
    if (hasVisibleItems) {
      for (let i = items.length - 1; i >= 0; i -= 1) {
        const item = items[i];
        let desc = null;
        if (item && item.kind === "tool") {
          desc = { kind: "tool", turn, item };
        } else if (item && item.kind === "text" && item.text) {
          desc = { kind: "text", turn, item, index: i };
        }
        if (!desc) continue;
        if (selectedReversed.length < budget) {
          selectedReversed.push(desc);
          if (hasKnownTotal && selectedReversed.length >= budget) break;
        } else {
          hasHidden = true;
          break;
        }
      }
      if (hasHidden || (hasKnownTotal && selectedReversed.length >= budget)) break;
    } else if (turn.reply) {
      if (selectedReversed.length < budget) {
        selectedReversed.push({ kind: "reply", turn });
        if (hasKnownTotal && selectedReversed.length >= budget) break;
      } else {
        hasHidden = true;
        break;
      }
    }

    const headerKind = turn.notice ? "notice" : (turn.hcFrom ? "hc" : (turn.user ? "user" : null));
    if (headerKind) {
      if (selectedReversed.length < budget) {
        selectedReversed.push({ kind: headerKind, turn });
        if (hasKnownTotal && selectedReversed.length >= budget) break;
      } else {
        hasHidden = true;
        break;
      }
    }
  }

  selectedReversed.reverse();

  let hiddenBlocks = 0;
  if (hasKnownTotal) {
    hiddenBlocks = Math.max(0, totalBlocks + (emitTurnWorking ? 1 : 0) - selectedReversed.length);
    hasHidden = hiddenBlocks > 0;
  } else {
    hiddenBlocks = hasHidden ? null : 0;
  }

  const hasAny = selectedReversed.length > 0 || showPendingWorking;
  const totalChildren = (hasHidden ? 1 : 0)
    + selectedReversed.length
    + (showPendingWorking ? 1 : 0)
    + (hasAny ? 1 : 0); // +1 for the bottom sentinel.

  return {
    blocks: selectedReversed,
    hiddenBlocks,
    hasHidden,
    pendingWorking: showPendingWorking,
    totalChildren,
  };
}

// `generation` is the generation of the transcript (TranscriptParser.generation): it is part of the
// ID of each native text view.
export function renderThreadDescriptor(t, mono, m, desc, {
  nowMs = Date.now(),
  workingSince = null,
  expandedTools = null,
  onToggleTool = null,
  generation = 0,
  sent = null,
  resolveImage = null,
  renderImages = null,
} = {}) {
  const { kind, turn } = desc;
  if (kind === "notice") return renderNoticeRow(t, m, turn.notice, `chat-notice-${turn.id}`);
  if (kind === "hc") return renderNoticeRow(t, m, `Message from ${formatHcSender(turn.hcFrom)}`, `chat-hc-${turn.id}`);
  if (kind === "user") {
    const rowId = `chat-user-${turn.id}`;
    const userText = sentMessageText({ raw: turn.rawUser, pasted: turn.pastedUser, fallback: turn.user || turn.rawUser }, sent).text;
    const { shownText, images } = splitSentImages(userText, resolveImage);
    const imagesNode = typeof renderImages === "function" ? renderImages(images, rowId) : null;
    if (!imagesNode) return renderOwnerBand(t, m, shownText || userText, rowId);
    return v_flex().id(rowId).w_full().min_w(0).gap(4)
      .when(Boolean(shownText), (el) => el.child(renderOwnerBand(t, m, shownText, `${rowId}-text`)))
      .child(imagesNode);
  }
  if (kind === "tool") {
    return renderToolBlock(t, mono, m, desc.item, {
      expanded: Boolean(expandedTools?.has(desc.item.itemKey)),
      onToggle: onToggleTool,
    });
  }
  if (kind === "text") {
    return renderMarkdown(t, mono, m, desc.item.text, `chat-md-g${generation}-${desc.item.itemKey || `${turn.id}-${desc.index}`}`);
  }
  if (kind === "reply") {
    return renderMarkdown(t, mono, m, turn.reply, `chat-md-g${generation}-${turn.id}-reply`);
  }
  if (kind === "working") {
    return renderWorkingRow(t, mono, m, turn, {
      nowMs,
      fallbackStartMs: workingSince,
      id: `chat-working-${turn.id}`,
    });
  }
  return null;
}

// Flatten a turn into direct thread block elements so every block spans full width
// and ScrollHandle.scroll_to_item reaches the true end of the thread.
export function buildTurnBlocks(t, mono, m, turn, {
  isLast = false,
  isWorking = false,
  nowMs = Date.now(),
  workingSince = null,
  expandedTools = null,
  onToggleTool = null,
  generation = 0,
} = {}) {
  const descriptors = turnBlockDescriptors(turn, { isLast, isWorking });
  const blocks = [];
  for (let i = 0; i < descriptors.length; i += 1) {
    const el = renderThreadDescriptor(t, mono, m, descriptors[i], {
      nowMs,
      workingSince,
      expandedTools,
      onToggleTool,
      generation,
    });
    if (el) blocks.push(el);
  }
  return blocks;
}

export function renderJumpToLatest(t, m, onJump) {
  const c = chatTokens(t);
  return h_flex().id("chat-jump-row").flex_none().w_full().justify_center().py(5).px(12)
    .child(
      h_flex().id("chat-jump-bottom").h(m.hairline ? 22 : 26).px(12).gap(6).items_center().justify_center()
        .rounded(m.hairline ? m.chipRadius : 999)
        .border_1().border_color(c.hasChat ? c.borderStrong : t.border)
        .bg(c.hasChat ? c.surface : (t.raised ?? t.surface))
        .cursor_pointer().hover((s) => s.bg(c.hasChat ? c.accent : (t.hover ?? t.raised)))
        .on_click(onJump)
        .child(div().text_size(m.metaSize).font_semibold().text_color(c.hasChat ? c.accentForeground : (t.accent ?? t.foreground)).child("↓"))
        .child(div().text_size(m.metaSize).text_color(c.hasChat ? c.strong : t.foreground).child("Jump to latest message")),
    );
}

export function renderFooter(t, mono, m, { model = null, thinkingLevel = null, usage = null } = {}) {
  const stats = buildFooterStats({ model, thinkingLevel, usage });
  if (!stats.hasContent) return null;
  const c = chatTokens(t);

  return h_flex().id("chat-footer").flex_none().w_full().min_w(0)
    .px(m.threadPadX).py(5).gap(12).items_center().justify_between()
    .border_t(1).border_color(c.hasChat ? c.border : t.border)
    .bg(c.hasChat ? c.muted : (t.chrome ?? t.surface ?? t.background))
    .font_family(mono).text_size(m.metaSize)
    .child(
      h_flex().flex_1().min_w(0).gap(6).items_center().overflow_hidden()
        .when(Boolean(stats.model), (el) => el.child(
          div().min_w(0).truncate().text_color(c.hasChat ? c.accentForeground : t.muted).child(stats.model),
        ))
        .when(Boolean(stats.model && stats.thinkingLevel), (el) => el.child(
          div().flex_none().text_color(c.hasChat ? c.faint : t.dim).child("·"),
        ))
        .when(Boolean(stats.thinkingLevel), (el) => el.child(
          div().flex_none().font_semibold().text_color(c.hasChat ? c.strong : (t.accent ?? t.ansi5 ?? t.foreground))
            .child(stats.thinkingLevel),
        )),
    )
    .when(Boolean(stats.rightText), (el) => el.child(
      div().flex_none().text_color(c.hasChat ? c.mutedForeground : t.muted).child(stats.rightText),
    ));
}
