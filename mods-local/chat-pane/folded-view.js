// GPUI rendering for chat-pane's chat mode ("Folded history", round 3):
// - Centered reading column with calm spacing on the pane background
// - Older turns: quiet 1-line folded rows (no "You" chip), opening on click
// - User messages & queued messages: compact right-aligned rounded bubbles (no sender chip)
// - Assistant replies: plain Markdown on background with generous line height, no card box
// - Thinking blocks & tool groups: one quiet disclosure line per group, opening on click
// - Hover Copy action on user messages, queued messages, and assistant replies
// - Soft-animated borderless working line and floating jump-to-bottom button
// - Large rounded composer with round send button, hint, and ops-footer layout v4 below
// Preserves hairline/pill looks (../_lib/look.js) and harness terminal text colors
// (../_lib/harness-colors.js) on dark themes.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, TextView, Textarea } from "gpui-base";
import { HAIRLINE_SHAPES as S, isHairline } from "../_lib/look.js";
import {
  activitySummary,
  formatDuration,
  formatToolDuration,
  withAlpha,
} from "../_lib/transcript.js";
import {
  details as quotaRowDetails,
  formatRelative as formatQuotaRelative,
  formatWhen as formatQuotaWhen,
} from "../_lib/quota-sources.js";
import {
  buildContextBarModel,
  formatAgentFooterState,
  formatLocationParts,
  formatModelUsage,
  opsFooterPalette,
  parseModelIdentity,
  selectFooterQuotaRows,
  thinkingTone,
} from "../_lib/ops-footer.js";
import {
  READ_MAX_W,
  codeCopyText,
  codeMarkdown,
  colWidths,
  oneLine,
  splitBlocks,
} from "./boxes.js";
import {
  imagesAsLinks,
  markdownStyle,
  openExternalUrl,
  renderNoticeRow,
  renderToolBlock,
} from "./render.js";
import {
  formatHm,
  formatWhen,
  promptPreview,
  senderChipInfo,
  shortTip,
  thinkingSummaryLabel,
  toolGroupSummary,
  turnStateMark,
} from "./folded-history.js";
import {
  COMPOSER_KEY_CONTEXT,
  COMPOSER_SUBMIT_ACTION,
  composerSendHint,
  composerSendTooltip,
  handleComposerKeyDown,
  handleComposerSubmit,
  safeComposerText,
} from "./composer-keys.js";
import { drawNode } from "../_lib/a2ui/draw.js";
import { classifyQuestionCard } from "../_lib/question-keys.js";
import {
  JUMP_TERMINAL_BUTTON_ID,
  LIVE_PICKER_ID,
  SUBMIT_ANSWERS_BUTTON_ID,
  buildQuestionCardSurface,
} from "./question-card.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export function foldedLook() {
  const hairline = isHairline();
  if (hairline) {
    return {
      hairline: true,
      cardRadius: S.radius.card, // 4
      blockRadius: S.radius.chip, // 3
      controlRadius: S.radius.control, // 4
      chipRadius: S.radius.chip, // 3
      inputRadius: 12,
      bubbleRadius: 10,
      badgeRadius: S.radius.badge, // 999
      blockPadX: 12,
      blockPadY: 8,
      threadPadX: 20,
      threadPadY: 14,
      threadGap: 0,
      bodySize: 13.5,
      bodyLineHeight: 1.58,
      monoSize: 11.5,
      metaSize: 11.5,
      labelSize: 10.5,
      controlHeight: S.controlHeight, // 22
      foldedH: 28,
      disclosureH: 24,
      callRowH: 25,
      sendSize: 28,
    };
  }
  return {
    hairline: false,
    cardRadius: 12,
    blockRadius: 10,
    controlRadius: 999,
    chipRadius: 999,
    inputRadius: 20,
    bubbleRadius: 18,
    badgeRadius: 999,
    blockPadX: 14,
    blockPadY: 10,
    threadPadX: 24,
    threadPadY: 16,
    threadGap: 4,
    bodySize: 14,
    bodyLineHeight: 1.62,
    monoSize: 12,
    metaSize: 12,
    labelSize: 11,
    controlHeight: 26,
    foldedH: 30,
    disclosureH: 26,
    callRowH: 26,
    sendSize: 32,
  };
}

function compactDurationMs(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 100) return "";
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec - mins * 60);
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

// --- Calm hover Copy action (smooth opacity transition, zero layout jump) ---

function renderHoverCopyButton(t, m, {
  id,
  copyKey,
  text,
  visible = false,
  copied = false,
  showLabel = false,
  onCopy = null,
} = {}) {
  const active = Boolean(visible || copied);
  let btn = h_flex().id(id).flex_none()
    .h(m.hairline ? 22 : 24)
    .px(showLabel ? 7 : 5)
    .gap(4).items_center().justify_center()
    .rounded(m.hairline ? m.controlRadius : 7)
    .text_size(m.labelSize)
    .text_color(copied ? (t.done ?? t.accent) : t.muted)
    .opacity(active ? 1 : 0)
    .transition("opacity", { duration: 140, easing: "ease-out" })
    .child(
      svg(copied ? "mods/workspace-chrome/check.svg" : "mods/chat-pane/copy.svg")
        .size(12).flex_none()
        .text_color(copied ? (t.done ?? t.accent) : t.muted),
    )
    .when(showLabel, (el) => el.child(copied ? "Copied" : "Copy"));

  if (active && onCopy) {
    btn = btn.cursor_pointer()
      .tooltip(copied ? "Copied" : "Copy message")
      .hover((s) => s.bg(t.hover ?? t.surface).text_color(copied ? (t.done ?? t.accent) : t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        onCopy(copyKey, text, cx);
      });
  }
  return btn;
}

// --- Assistant Markdown (plain prose on background, framed code boxes, framed tables) ---

function foldedMarkdownStyle(t, m, colors = null) {
  const base = markdownStyle(t, m);
  const styled = {
    ...base,
    paragraph_gap: 10,
    code_line_height: 1.48,
  };
  if (!colors) return styled;
  return {
    ...styled,
    foreground: colors.assistantText,
    heading_color: colors.mdHeading,
    inline_code_color: colors.mdCode,
    inline_code_background: withAlpha(colors.assistantText, 0.09),
    link: colors.mdLink,
  };
}

function renderProseBlock(t, m, text, id, colors = null) {
  if (typeof text !== "string" || !text.trim()) return null;
  return TextView.markdown(id, imagesAsLinks(text), foldedMarkdownStyle(t, m, colors))
    .w_full().min_w(0).py(1)
    .text_size(m.bodySize).line_height(m.bodyLineHeight)
    .selectable(true)
    .on_link_click((url, cx) => openExternalUrl(url, cx));
}

function renderCodeBox(t, mono, m, block, id, fullMessageText, {
  colors = null,
  copiedId = null,
  onCopy = null,
  onOpenMenu = null,
} = {}) {
  const codeText = codeCopyText(block);
  const baseStyle = foldedMarkdownStyle(t, m, colors);
  const style = {
    foreground: colors?.assistantText ?? baseStyle.foreground,
    selection: baseStyle.selection,
    paragraph_gap: 0,
  };
  const isCopied = copiedId === id;

  let box = v_flex().id(id).w_full().min_w(0).my(8).overflow_hidden()
    .rounded(m.hairline ? m.cardRadius : 12)
    .bg(t.canvas ?? t.surface)
    .border_1().border_color(withAlpha(t.border, 0.9))
    .child(
      h_flex().w_full().h(28).px(12).gap(8).items_center().justify_between()
        .bg(t.surface ?? t.chrome).border_b(1).border_color(withAlpha(t.border, 0.85))
        .child(
          div().flex_1().min_w(0).font_family(mono).text_size(10.5)
            .text_color(colors?.mdCode ?? t.dim).truncate().child(block.lang || "code"),
        )
        .when(Boolean(onCopy), (el) => el.child(
          h_flex().id(`${id}-copy`).flex_none().h(20).px(6).gap(4).items_center()
            .rounded(m.hairline ? m.chipRadius : 6)
            .font_family(mono).text_size(10.5)
            .text_color(isCopied ? (t.done ?? t.accent) : t.muted)
            .cursor_pointer().hover((s) => s.bg(t.hover ?? t.raised).text_color(t.foreground))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => {
              cx.stop_propagation();
              onCopy(id, codeText, cx);
            })
            .child(
              svg(isCopied ? "mods/workspace-chrome/check.svg" : "mods/chat-pane/copy.svg")
                .size(11).flex_none()
                .text_color(isCopied ? (t.done ?? t.accent) : t.muted),
            )
            .child(isCopied ? "Copied" : "Copy"),
        )),
    )
    .child(
      div().w_full().min_w(0).px(14).py(10)
        .child(
          TextView.markdown(`${id}-tv`, codeMarkdown(block.text), style)
            .w_full().min_w(0)
            .font_family(mono).text_size(m.monoSize).line_height(1.48)
            .selectable(true),
        ),
    );

  if (onOpenMenu) {
    box = box.on_mouse_down("right", (event, cx) => {
      cx.stop_propagation();
      onOpenMenu([
        { label: "Copy code", text: codeText },
        { label: "Copy message", text: fullMessageText },
      ], event);
    });
  }
  return box;
}

function renderFramedTable(t, m, block, id, width, colors = null) {
  const n = Math.max(1, block.head.length, ...block.rows.map((r) => r.length));
  const cellSize = Math.max(12, m.bodySize - 1);
  const ws = colWidths(width, [block.head, ...block.rows], n, cellSize);
  const cellStyle = { ...foldedMarkdownStyle(t, m, colors), paragraph_gap: 0 };
  const frameRadius = m.hairline ? m.cardRadius : 10;
  const headRadius = m.hairline ? Math.max(0, m.cardRadius - 1) : 9;
  const headColor = colors?.mdHeading ?? colors?.assistantText ?? t.foreground;
  const bodyColor = colors?.assistantText ?? t.foreground;

  const renderCell = (key, cellText, c, isHead) => {
    const tv = TextView.markdown(key, imagesAsLinks(cellText ?? ""), cellStyle)
      .w_full().min_w(0)
      .text_size(cellSize).line_height(1.45)
      .selectable(true)
      .on_link_click((url, cx) => openExternalUrl(url, cx));
    return div().w(ws[c]).flex_none().overflow_hidden().px(10).py(7)
      .when(block.align[c] === "right", (el) => el.text_right())
      .when(block.align[c] === "center", (el) => el.text_center())
      .when(isHead, (el) => el.font_semibold().text_color(headColor))
      .child(tv);
  };

  const renderRow = (cells, rKey, isHead) => h_flex().w_full().items_start()
    .when(isHead, (el) => el.bg(t.surface ?? t.raised).rounded_t(headRadius))
    .when(!isHead, (el) => el.border_t(1).border_color(t.border))
    .children(Array.from({ length: n }, (_v, c) => renderCell(`${id}-c${rKey}-${c}`, cells[c], c, isHead)));

  return v_flex().id(id).w_full().min_w(0).my(8)
    .rounded(frameRadius).border_1().border_color(t.border)
    .text_size(cellSize).text_color(bodyColor)
    .overflow_hidden()
    .child(renderRow(block.head, "h", true))
    .children(block.rows.map((r, idx) => renderRow(r, idx, false)));
}

function renderFoldedMarkdown(t, mono, m, text, idPrefix, width, {
  colors = null,
  copiedId = null,
  onCopy = null,
  onOpenMenu = null,
} = {}) {
  if (typeof text !== "string" || !text.trim()) return null;
  const blocks = splitBlocks(text);
  if (blocks.length === 1 && blocks[0].k === "md") {
    return renderProseBlock(t, m, blocks[0].text, `${idPrefix}-0`, colors);
  }
  const children = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i];
    if (b.k === "code") {
      children.push(renderCodeBox(t, mono, m, b, `${idPrefix}-k${i}`, text, { colors, copiedId, onCopy, onOpenMenu }));
    } else if (b.k === "table") {
      children.push(renderFramedTable(t, m, b, `${idPrefix}-t${i}`, width, colors));
    } else {
      const p = renderProseBlock(t, m, b.text, `${idPrefix}-${i}`, colors);
      if (p) children.push(p);
    }
  }
  return v_flex().w_full().min_w(0).children(children);
}

// --- Quiet disclosure line for thinking blocks (opens on click, harness thinkingText color) ---

function renderThinkingBlock(t, m, item, {
  isOpen = false,
  working = false,
  colors = null,
  onToggle = null,
  onOpenMenu = null,
} = {}) {
  const thinkColor = colors?.thinkingText ?? t.muted;
  const label = thinkingSummaryLabel(item, { working });
  const preview = item.preview || oneLine(item.text);
  const tip = preview ? `${label}\n${shortTip(preview, 96)}` : label;

  let header = h_flex().id(`fh-think-head-${item.itemKey}`).w_full().min_w(0)
    .h(m.disclosureH).px(4).gap(6).items_center()
    .rounded(m.hairline ? m.chipRadius : 6)
    .text_size(m.metaSize)
    .tooltip(tip)
    .child(
      svg(isOpen ? "mods/workspace-chrome/chevron-down.svg" : "mods/workspace-chrome/chevron-right.svg")
        .size(11).flex_none().text_color(isOpen ? thinkColor : t.dim),
    )
    .child(
      div().min_w(0).truncate()
        .text_color(isOpen ? thinkColor : withAlpha(thinkColor, 0.88))
        .child(label),
    );

  if (onToggle) {
    header = header.cursor_pointer()
      .hover((s) => s.bg(withAlpha(t.hover ?? t.surface, 0.72)))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        onToggle(item.itemKey, cx);
      });
  }

  const wrap = v_flex().id(`fh-think-${item.itemKey}`).w_full().min_w(0).gap(3)
    .child(header);

  if (!isOpen) return wrap;

  const lines = String(item.text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  let body = v_flex().id(`fh-think-body-${item.itemKey}`).w_full().min_w(0)
    .pl(14).pr(8).py(5).gap(2)
    .border_l(2).border_color(withAlpha(thinkColor, 0.35))
    .children(lines.map((line) => (
      div().w_full().min_w(0).whitespace_normal()
        .text_size(Math.max(12, m.bodySize - 1)).line_height(1.52)
        .text_color(thinkColor)
        .child(line || " ")
    )));

  if (onOpenMenu) {
    body = body.on_mouse_down("right", (event, cx) => {
      cx.stop_propagation();
      onOpenMenu([{ label: "Copy thinking", text: item.text }], event);
    });
  }

  return wrap.child(body);
}

// --- Quiet disclosure line for tool work ("Ran 3 commands"), opens on click ---

function renderCallLine(t, mono, m, item, { isOpen = false, colors = null, onClick = null } = {}) {
  const isOk = item.status === "ok";
  const isError = item.status === "error";
  const isRunning = !isOk && !isError;
  const summary = oneLine(item.arg || item.header);
  const took = formatToolDuration(item.durationMs);
  const compactTook = took ? took.replace(/^Took\s+/, "") : "";
  const hasOutput = Boolean(item.output);
  const titleColor = colors?.toolTitle ?? t.foreground;
  const outputColor = colors?.toolOutput ?? t.muted;

  let row = h_flex().id(`fh-tc-${item.itemKey}`).w_full().min_w(0).h(m.callRowH).px(8).gap(6).items_center()
    .rounded(m.hairline ? m.chipRadius : 6)
    .when(isOpen, (el) => el.bg(t.surface ?? t.raised))
    .text_size(m.monoSize)
    .tooltip(shortTip(`${oneLine(item.tool)} ${summary}`, 88));

  if (onClick) {
    row = row.cursor_pointer()
      .hover((s) => s.bg(t.hover ?? t.surface ?? t.raised))
      .on_click((_e, cx) => onClick(item.itemKey, cx));
  }

  return row
    .child(
      svg(isOpen ? "mods/workspace-chrome/chevron-down.svg" : "mods/workspace-chrome/chevron-right.svg")
        .size(11).flex_none().text_color(isOpen ? titleColor : t.dim),
    )
    .child(div().flex_none().font_family(mono).font_semibold().text_color(titleColor).child(oneLine(item.tool) || "tool"))
    .child(div().flex_1().min_w(0).truncate().font_family(mono).text_color(outputColor).child(summary))
    .when(Boolean(compactTook), (el) => el.child(
      div().flex_none().font_family(mono).text_size(m.labelSize).text_color(t.dim).child(compactTook),
    ))
    .when(hasOutput && !isOpen && item.totalLines > 0, (el) => el.child(
      div().flex_none().font_family(mono).text_size(10).text_color(t.dim).child(`${item.totalLines}L`),
    ))
    .child(
      isError
        ? div().flex_none().font_semibold().text_size(m.labelSize).text_color(t.blocked ?? t.ansi1).child("failed")
        : isRunning
          ? svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(t.working ?? t.accent).spin(900)
          : svg("mods/workspace-chrome/check.svg").size(12).flex_none().text_color(t.done ?? t.accent),
    );
}

function renderToolGroupLine(t, mono, m, group, {
  isOpen = false,
  colors = null,
  openCalls = null,
  expandedTools = null,
  onToggleGroup = null,
  onToggleCall = null,
  onToggleToolOutput = null,
} = {}) {
  const summary = toolGroupSummary(group);
  const accent = colors?.accent ?? t.accent;
  const titleColor = colors?.toolTitle ?? t.foreground;
  const outputColor = colors?.toolOutput ?? t.muted;
  const durStr = !summary.running ? compactDurationMs(summary.durationMs) : "";

  let header = h_flex().id(`fh-tg-head-${group.groupKey}`).w_full().min_w(0)
    .h(m.disclosureH).px(4).gap(6).items_center()
    .rounded(m.hairline ? m.chipRadius : 6)
    .text_size(m.metaSize)
    .text_color(isOpen ? titleColor : outputColor)
    .tooltip(isOpen ? "Click to fold tool calls" : "Click to inspect tool calls")
    .child(
      svg(isOpen ? "mods/workspace-chrome/chevron-down.svg" : "mods/workspace-chrome/chevron-right.svg")
        .size(11).flex_none().text_color(summary.hasError ? (t.blocked ?? outputColor) : (isOpen ? titleColor : t.dim)),
    )
    .child(div().min_w(0).truncate().child(summary.text))
    .when(summary.running, (el) => el.child(
      svg("mods/workspace-chrome/spinner.svg").size(10.5).flex_none().text_color(t.working ?? accent).spin(900),
    ))
    .when(summary.hasError && !summary.running, (el) => el
      .child(div().size(5.5).flex_none().rounded_full().bg(t.blocked ?? t.ansi1))
      .child(div().flex_none().font_semibold().text_size(m.labelSize).text_color(t.blocked ?? t.ansi1).child("failed")))
    .when(Boolean(durStr), (el) => el.child(
      div().flex_none().font_family(mono).text_size(m.labelSize).text_color(t.dim).child(durStr),
    ));

  if (onToggleGroup) {
    header = header.cursor_pointer()
      .hover((s) => s.bg(withAlpha(t.hover ?? t.surface, 0.72)).text_color(titleColor))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        onToggleGroup(group.groupKey, cx);
      });
  }

  const wrap = v_flex().id(`fh-tg-${group.groupKey}`).w_full().min_w(0).gap(3)
    .child(header);

  if (!isOpen) return wrap;

  const callRows = [];
  for (const item of group.items) {
    const callOpen = Boolean(openCalls?.has(item.itemKey));
    callRows.push(renderCallLine(t, mono, m, item, {
      isOpen: callOpen,
      colors,
      onClick: onToggleCall,
    }));
    if (callOpen) {
      callRows.push(
        div().w_full().min_w(0).pl(14).py(2)
          .child(renderToolBlock(t, mono, m, item, {
            expanded: Boolean(expandedTools?.has(item.itemKey)),
            onToggle: onToggleToolOutput,
            colors,
          })),
      );
    }
  }

  return wrap.child(
    v_flex().w_full().min_w(0).pl(12).py(2).gap(2)
      .border_l(1).border_color(withAlpha(t.border, 0.75))
      .children(callRows),
  );
}

// --- Compact right-aligned user bubble (no sender chip) + hover Copy ---

function renderUserBubbleRow(t, mono, m, {
  rowId,
  hoverId,
  copyKey,
  text,
  colWidth = READ_MAX_W,
  colors = null,
  hoveredId = null,
  copiedId = null,
  queuedLabel = null,
  mutedBubble = false,
  onHoverMessage = null,
  onCopy = null,
  onOpenMenu = null,
} = {}) {
  const accent = colors?.accent ?? t.accent;
  const fill = colors?.userBg ?? (m.hairline ? t.surface : (t.raised ?? t.surface));
  const border = m.hairline
    ? (colors ? withAlpha(accent, mutedBubble ? 0.28 : 0.34) : t.border)
    : withAlpha(t.border, mutedBubble ? 0.45 : 0.62);
  const userTextColor = colors?.userText ?? t.foreground;
  const bubbleMaxW = Math.max(200, Math.round(colWidth * 0.80));
  const lines = String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const isHovered = hoveredId === hoverId;
  const isCopied = copiedId === copyKey;

  let bubble = v_flex().id(`${rowId}-bubble`).max_w(bubbleMaxW).min_w(0).overflow_hidden()
    .px(m.hairline ? 13 : 15).py(m.hairline ? 8 : 10).gap(2)
    .rounded(m.bubbleRadius).bg(fill)
    .border_1().border_color(border)
    .when(mutedBubble, (el) => el.opacity(0.88))
    .children(lines.map((line) => (
      div().min_w(0).whitespace_normal()
        .text_size(m.bodySize).line_height(1.52).text_color(userTextColor)
        .child(line || " ")
    )));

  if (onOpenMenu) {
    bubble = bubble.on_mouse_down("right", (event, cx) => {
      cx.stop_propagation();
      onOpenMenu([{ label: "Copy message", text }], event);
    });
  }

  let row = v_flex().id(rowId).w_full().min_w(0).items_end().gap(3)
    .child(
      h_flex().w_full().min_w(0).justify_end().items_end().gap(6)
        .when(Boolean(onCopy), (el) => el.child(
          renderHoverCopyButton(t, m, {
            id: `${rowId}-copy`,
            copyKey,
            text,
            visible: isHovered,
            copied: isCopied,
            showLabel: false,
            onCopy,
          }),
        ))
        .child(bubble),
    )
    .when(Boolean(queuedLabel), (el) => el.child(
      h_flex().id(`${rowId}-status`).flex_none().pr(6).gap(5).items_center()
        .child(div().size(5).flex_none().rounded_full().bg(withAlpha(accent, 0.72)))
        .child(div().font_family(mono).text_size(10.5).text_color(t.dim).child(queuedLabel)),
    ));

  if (onHoverMessage) {
    row = row.on_hover((hovered, cx) => onHoverMessage(hoverId, hovered, cx));
  }
  return row;
}

/**
 * Optimistic queued message shown immediately in chat mode after Send, before
 * the transcript holds it. Uses the same right-aligned user bubble with a quiet
 * "queued" (or "sending…") caption underneath.
 */
export function renderQueuedMessageRow(t, mono, m, item, {
  colWidth = READ_MAX_W,
  colors = null,
  hoveredId = null,
  copiedId = null,
  onHoverMessage = null,
  onCopy = null,
  onOpenMenu = null,
} = {}) {
  const queuedLabel = item.showQueuedMark
    ? "queued"
    : (item.status === "sending" ? "sending…" : null);
  return renderUserBubbleRow(t, mono, m, {
    rowId: `fh-pending-${item.id}`,
    hoverId: `pending:${item.id}`,
    copyKey: `copy-pending-${item.id}`,
    text: item.text,
    colWidth,
    colors,
    hoveredId,
    copiedId,
    queuedLabel,
    mutedBubble: Boolean(queuedLabel),
    onHoverMessage,
    onCopy,
    onOpenMenu,
  });
}

// --- Quiet borderless working line with soft breathing animation ---

/**
 * Calm, borderless working line directly on the pane background.
 * Uses native gpui-base `transition("opacity", ...)` and `spring("opacity", ...)`
 * so GPUI's `App::reduce_motion` snaps motion cleanly when reduced motion is active.
 */
export function renderChatModeWorkingRow(t, mono, m, turn, {
  nowMs = Date.now(),
  fallbackStartMs = null,
  id = "fh-working",
  colors = null,
  pulseOn = true,
  reduceMotion = false,
} = {}) {
  const summary = activitySummary(turn, { working: true, nowMs, fallbackStartMs });
  const workColor = colors?.accent ?? t.working ?? t.accent;
  const dur = formatDuration(summary.seconds);
  const stepText = summary.lastStep ? summary.lastStep.replace(/^last step:\s*/, "") : null;
  const haloOpacity = reduceMotion ? 0.45 : (pulseOn ? 0.92 : 0.22);
  const coreOpacity = reduceMotion ? 0.92 : (pulseOn ? 1.0 : 0.52);

  return h_flex().id(id).w_full().min_w(0).py(6).px(2).gap(8).items_center()
    .opacity(1)
    .spring("opacity", { response: 240, damping: 1 })
    .child(
      h_flex().w(14).h(14).flex_none().items_center().justify_center().relative()
        .child(
          div().id(`${id}-halo`).absolute().size(12).rounded_full()
            .bg(withAlpha(workColor, 0.24))
            .opacity(haloOpacity)
            .transition("opacity", { duration: 850, easing: "ease-in-out" }),
        )
        .child(
          div().id(`${id}-dot`).size(6).flex_none().rounded_full()
            .bg(workColor)
            .opacity(coreOpacity)
            .transition("opacity", { duration: 850, easing: "ease-in-out" }),
        ),
    )
    .child(div().flex_none().text_size(m.metaSize).font_medium().text_color(t.muted).child("Working"))
    .child(div().flex_none().font_family(mono).text_size(m.labelSize).text_color(t.dim).child(dur))
    .when(Boolean(stepText), (el) => el
      .child(div().flex_none().text_size(m.labelSize).text_color(t.dim).child("·"))
      .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(m.labelSize).text_color(t.dim).child(stepText)));
}

// --- Quiet state mark for folded earlier turns ---

function renderStateMark(t, mono, m, mark) {
  if (mark.kind === "working") {
    return h_flex().flex_none().gap(5).items_center().tooltip(mark.label)
      .child(svg("mods/workspace-chrome/spinner.svg").size(10.5).flex_none().text_color(t.working ?? t.accent).spin(900))
      .when(Boolean(mark.text), (el) => el.child(
        div().font_family(mono).text_size(m.labelSize).text_color(t.working ?? t.accent).child(mark.text),
      ));
  }
  if (mark.kind === "error") {
    return h_flex().flex_none().gap(4).items_center().tooltip(mark.label)
      .child(div().size(5.5).flex_none().rounded_full().bg(t.blocked ?? t.ansi1))
      .child(div().font_family(mono).text_size(m.labelSize).font_semibold().text_color(t.blocked ?? t.ansi1).child("err"));
  }
  if (mark.kind === "done") {
    return h_flex().flex_none().gap(4).items_center().tooltip(mark.label)
      .when(mark.hadToolError, (el) => el.child(div().size(5).flex_none().rounded_full().bg(t.blocked ?? t.ansi3)))
      .child(svg("mods/workspace-chrome/check.svg").size(11.5).flex_none().text_color(withAlpha(t.done ?? t.accent, 0.85)))
      .when(Boolean(mark.text), (el) => el.child(
        div().font_family(mono).text_size(m.labelSize).text_color(t.dim).child(mark.text),
      ));
  }
  return div().flex_none().font_family(mono).text_size(m.labelSize).text_color(t.dim).tooltip(mark.label).child("—");
}

/**
 * Older turn: one quiet folded line (chevron, optional agent sender label, prompt preview,
 * tool count, state mark) with no "You" chip or card border. Click opens the turn.
 */
export function renderFoldedTurnRow(t, mono, m, entry, {
  isLatest = false,
  working = false,
  nowMs = Date.now(),
  colors = null,
  onToggleTurn = null,
} = {}) {
  const { turn } = entry;
  const sender = senderChipInfo(turn);
  const preview = promptPreview(turn);
  const mark = turnStateMark(entry, { isLatest, working, nowMs });
  const when = formatHm(turn.startedAt);
  const toolNote = entry.toolCount > 0 ? `${entry.toolCount} ${entry.toolCount === 1 ? "tool" : "tools"}` : "";
  const tip = `${sender.fullLabel}${when ? ` · ${when}` : ""}${toolNote ? ` · ${toolNote}` : ""}\n${shortTip(preview.firstLine, 86)}`;
  const promptFg = withAlpha(colors?.userText ?? t.foreground, 0.74);

  return h_flex().id(`fh-folded-${turn.id}`).w_full().min_w(0).h(m.foldedH)
    .px(m.hairline ? 8 : 10).gap(7).items_center()
    .cursor_pointer()
    .tooltip(tip)
    .when(m.hairline, (el) => el
      .rounded(m.chipRadius)
      .border_b(1).border_color(withAlpha(t.border, 0.48))
      .hover((s) => s.bg(t.hover)))
    .when(!m.hairline, (el) => el
      .rounded(10)
      .hover((s) => s.bg(withAlpha(t.surface ?? t.hover, 0.85))))
    .when(Boolean(onToggleTurn), (el) => el.on_click((_e, cx) => onToggleTurn(turn.id, isLatest, cx)))
    .child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim))
    .when(!sender.isOwner, (el) => el.child(
      div().flex_none().max_w(110).truncate()
        .font_family(mono).text_size(m.labelSize).text_color(t.dim)
        .child(`↳ ${sender.label}`),
    ))
    .child(
      div().flex_1().min_w(0).truncate()
        .text_size(Math.max(12, m.bodySize - 1)).text_color(promptFg)
        .child(preview.firstLine),
    )
    .when(Boolean(toolNote), (el) => el.child(
      div().flex_none().font_family(mono).text_size(m.labelSize).text_color(t.dim).child(toolNote),
    ))
    .child(renderStateMark(t, mono, m, mark));
}

// --- Inline A2UI card for agent question calls (AskUserQuestion / ask_user_question / ask_question) ---

const PICKER_ID_RE = /^q(\d+)-pick$/;
const CHECKBOX_ID_RE = /^q(\d+)-cb-(\d+)$/;

function renderQuestionCard(t, m, item, { generation = 0, questionCtx = null } = {}) {
  const stoppedError = questionCtx?.stoppedByKey?.get(item.itemKey) ?? null;
  const stopped = Boolean(stoppedError);
  const mode = classifyQuestionCard({
    item,
    target: questionCtx?.target ?? null,
    boundAddress: questionCtx?.boundAddress ?? null,
    expectedInstanceKey: questionCtx?.expectedInstanceKey ?? null,
    turns: questionCtx?.turns ?? [],
    sessionVerified: Boolean(questionCtx?.sessionVerified),
    keysSupported: Boolean(questionCtx?.keysSupported),
    stopped,
  });
  const sending = Boolean(questionCtx?.inFlightKey && questionCtx.inFlightKey === item.itemKey);
  const waiting = Boolean(questionCtx?.awaitingKeys?.has(item.itemKey));
  const draftPicks = questionCtx?.draftByKey?.get(item.itemKey) ?? null;
  const errorText = stopped ? stoppedError : (questionCtx?.errorByKey?.get(item.itemKey) ?? null);

  let built = null;
  const cache = questionCtx?.surfaceCache ?? null;
  const q = item?.question ?? null;
  const cacheSig = cache && q
    ? `${mode}|${sending ? 1 : 0}|${waiting ? 1 : 0}|${errorText ?? ""}|${JSON.stringify(draftPicks)}|${q.state ?? ""}|${Array.isArray(q.answers) ? q.answers.length : 0}|${q.globalNote ?? ""}`
    : null;
  if (cache && cacheSig) {
    const hit = cache.get(item.itemKey);
    if (hit && hit.questionRef === q && hit.sig === cacheSig) {
      built = hit.built;
    }
  }
  if (!built) {
    built = buildQuestionCardSurface({ item, mode, draftPicks, sending, waiting, errorText });
    if (cache && cacheSig && built) {
      if (cache.size > 64) cache.clear();
      cache.set(item.itemKey, { questionRef: q, sig: cacheSig, built });
    }
  }
  if (!built?.tree?.root) return null;

  const isInteractive = mode === "live_interactive" && !sending && !waiting;
  const safeKey = String(item.itemKey ?? "q").replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 48);
  const env = {
    t,
    scope: `fhq-${generation}-${safeKey}`,
    generation: built.surface.generation,
    hairline: m.hairline,
    shapes: S,
    control: () => null,
    note: () => null,
    onButton: (id, _gen, cx) => {
      if (id === JUMP_TERMINAL_BUTTON_ID) {
        questionCtx?.onTerminal?.(cx);
      } else if (id === SUBMIT_ANSWERS_BUTTON_ID && isInteractive) {
        questionCtx?.onSubmitQuestion?.(item, cx);
      }
    },
    onCheck: (id, checked, _gen, cx) => {
      if (!isInteractive) return;
      const match = CHECKBOX_ID_RE.exec(id);
      if (!match) return;
      const qi = Number(match[1]);
      const oi = Number(match[2]);
      if (Number.isInteger(qi) && Number.isInteger(oi)) {
        questionCtx?.onToggleOption?.(item, qi, oi, Boolean(checked), cx);
      }
    },
    onPick: (id, value, _gen, cx) => {
      if (!isInteractive) return;
      const match = PICKER_ID_RE.exec(id);
      if (!match) return;
      const qi = Number(match[1]);
      const idx = Number(value);
      if (!Number.isInteger(qi) || !Number.isInteger(idx) || idx < 0) return;
      if (built.singleClick) {
        if (id === LIVE_PICKER_ID) {
          questionCtx?.onAnswerQuestion?.(item, idx, cx);
        }
      } else {
        questionCtx?.onSelectOption?.(item, qi, idx, cx);
      }
    },
    onRate: () => {},
    onTab: () => {},
  };

  return div().id(`fh-question-${safeKey}`).w_full().min_w(0).py(2)
    .child(drawNode(built.tree.root, env).w_full());
}

/**
 * Opened turn (newest turn by default, or any clicked older turn) in the calm Claude/Codex layout:
 * - No outer card box around the turn or reply
 * - Compact right-aligned rounded user bubble with no sender chip and hover Copy
 * - Quiet one-line thinking and tool disclosures opening on click
 * - Inline A2UI cards for agent question tool calls
 * - Plain Markdown reply directly on t.background with hover Copy underneath
 * - Expanded older turns carry a quiet top fold strip and subtle left guide line
 */
export function renderOpenedTurnBoxes(t, mono, m, entry, {
  isLatest = false,
  working = false,
  nowMs = Date.now(),
  workingSince = null,
  colWidth = READ_MAX_W,
  generation = 0,
  colors = null,
  openGroups = null,
  openCalls = null,
  openThinking = null,
  expandedTools = null,
  hoveredId = null,
  copiedId = null,
  pulseOn = true,
  reduceMotion = false,
  questionCtx = null,
  onToggleTurn = null,
  onToggleGroup = null,
  onToggleCall = null,
  onToggleThinking = null,
  onToggleToolOutput = null,
  onHoverMessage = null,
  onCopy = null,
  onOpenMenu = null,
} = {}) {
  const { turn } = entry;
  const sender = senderChipInfo(turn);
  const preview = promptPreview(turn);
  const mark = turnStateMark(entry, { isLatest, working, nowMs });
  const when = formatWhen(turn.startedAt, nowMs);
  const innerWidth = Math.max(220, isLatest ? colWidth : colWidth - 16);

  let promptBlock = null;
  if (preview.fullText) {
    if (sender.isOwner) {
      promptBlock = renderUserBubbleRow(t, mono, m, {
        rowId: `fh-user-${turn.id}`,
        hoverId: `user:${turn.id}`,
        copyKey: `copy-user-${turn.id}`,
        text: preview.fullText,
        colWidth: innerWidth,
        colors,
        hoveredId,
        copiedId,
        onHoverMessage,
        onCopy,
        onOpenMenu,
      });
    } else {
      const noteHoverId = `hc:${turn.id}`;
      const noteCopyKey = `copy-hc-${turn.id}`;
      const noteHovered = hoveredId === noteHoverId;
      const noteCopied = copiedId === noteCopyKey;
      const noteMd = renderFoldedMarkdown(
        t,
        mono,
        m,
        preview.fullText,
        `fh-hc-g${generation}-${turn.id}`,
        innerWidth - 16,
        { colors, copiedId, onCopy, onOpenMenu },
      );
      promptBlock = v_flex().id(`fh-hc-${turn.id}`).w_full().min_w(0).pl(12).py(4).gap(4)
        .border_l(2).border_color(withAlpha(t.border, 0.85))
        .child(
          h_flex().w_full().min_w(0).items_center().justify_between().gap(8)
            .child(div().min_w(0).truncate().font_family(mono).text_size(m.labelSize).text_color(t.dim).child(`↳ ${sender.fullLabel}`))
            .when(Boolean(onCopy), (el) => el.child(
              renderHoverCopyButton(t, m, {
                id: `fh-hc-copy-${turn.id}`,
                copyKey: noteCopyKey,
                text: preview.fullText,
                visible: noteHovered,
                copied: noteCopied,
                showLabel: false,
                onCopy,
              }),
            )),
        )
        .child(noteMd ?? div().w_full().min_w(0).whitespace_normal().text_size(m.bodySize).line_height(m.bodyLineHeight).text_color(t.muted).child(preview.fullText));
      if (onHoverMessage) {
        promptBlock = promptBlock.on_hover((hovered, cx) => onHoverMessage(noteHoverId, hovered, cx));
      }
      if (onOpenMenu) {
        promptBlock = promptBlock.on_mouse_down("right", (event, cx) => {
          cx.stop_propagation();
          onOpenMenu([{ label: "Copy message", text: preview.fullText }], event);
        });
      }
    }
  }

  const bodyNodes = [];
  for (let i = 0; i < entry.boxItems.length; i += 1) {
    const item = entry.boxItems[i];
    const isLastBodyItem = i === entry.boxItems.length - 1;
    if (item.kind === "thinking") {
      bodyNodes.push(renderThinkingBlock(t, m, item, {
        isOpen: Boolean(openThinking?.has(item.itemKey)),
        working: isLatest && working && isLastBodyItem && !entry.hasReply,
        colors,
        onToggle: onToggleThinking,
        onOpenMenu,
      }));
    } else if (item.kind === "question") {
      const qCard = renderQuestionCard(t, m, item.item, { generation, questionCtx });
      if (qCard) bodyNodes.push(qCard);
    } else if (item.kind === "tool_group") {
      bodyNodes.push(renderToolGroupLine(t, mono, m, item, {
        isOpen: Boolean(openGroups?.has(item.groupKey)),
        colors,
        openCalls,
        expandedTools,
        onToggleGroup,
        onToggleCall,
        onToggleToolOutput,
      }));
    } else if (item.kind === "text" || item.kind === "reply") {
      const idPrefix = item.kind === "text"
        ? `fh-md-g${generation}-${item.item?.itemKey || `${turn.id}-${item.index}`}`
        : `fh-md-g${generation}-${turn.id}-reply`;
      const md = renderFoldedMarkdown(t, mono, m, item.text, idPrefix, innerWidth, {
        colors,
        copiedId,
        onCopy,
        onOpenMenu,
      });
      if (md) {
        const replyHoverId = `reply:${item.id}`;
        const replyCopyKey = `copy-reply-${item.id}`;
        const replyHovered = hoveredId === replyHoverId;
        const replyCopied = copiedId === replyCopyKey;
        let wrap = v_flex().id(`fh-reply-${item.id}`).w_full().min_w(0).gap(2)
          .child(md)
          .when(Boolean(onCopy), (el) => el.child(
            h_flex().w_full().h(m.hairline ? 22 : 24).items_center().gap(6)
              .child(renderHoverCopyButton(t, m, {
                id: `fh-reply-copy-${item.id}`,
                copyKey: replyCopyKey,
                text: item.text,
                visible: replyHovered,
                copied: replyCopied,
                showLabel: true,
                onCopy,
              })),
          ));
        if (onHoverMessage) {
          wrap = wrap.on_hover((hovered, cx) => onHoverMessage(replyHoverId, hovered, cx));
        }
        if (onOpenMenu) {
          wrap = wrap.on_mouse_down("right", (event, cx) => {
            cx.stop_propagation();
            onOpenMenu([{ label: "Copy message", text: item.text }], event);
          });
        }
        bodyNodes.push(wrap);
      }
    }
  }

  const showWorking = isLatest && working && (!entry.hasReply || entry.isRunning);
  const queuedAttachments = Array.isArray(turn.queued) && turn.queued.length > 0 ? turn.queued : [];

  const turnFlow = v_flex().w_full().min_w(0).gap(m.hairline ? 10 : 12)
    .when(Boolean(promptBlock), (el) => el.child(promptBlock))
    .children(bodyNodes)
    .when(showWorking, (el) => el.child(
      renderChatModeWorkingRow(t, mono, m, turn, {
        nowMs,
        fallbackStartMs: workingSince,
        id: `fh-working-${turn.id}`,
        colors,
        pulseOn,
        reduceMotion,
      }),
    ))
    .when(bodyNodes.length === 0 && !showWorking, (el) => el.child(
      div().text_size(m.metaSize).text_color(t.dim).child("No reply text."),
    ))
    .when(queuedAttachments.length > 0 && isLatest, (el) => el.children(
      queuedAttachments.map((q, qi) => renderUserBubbleRow(t, mono, m, {
        rowId: `fh-q-${turn.id}-${qi}`,
        hoverId: `queued-att:${turn.id}:${qi}`,
        copyKey: `copy-qatt-${turn.id}-${qi}`,
        text: q.text,
        colWidth: innerWidth,
        colors,
        hoveredId,
        copiedId,
        queuedLabel: "queued",
        mutedBubble: true,
        onHoverMessage,
        onCopy,
        onOpenMenu,
      })),
    ))
    .when(queuedAttachments.length > 0 && !isLatest, (el) => el.child(
      v_flex().w_full().min_w(0).gap(2).pl(10).border_l(2).border_color(withAlpha(t.border, 0.7))
        .children(queuedAttachments.map((q, qi) => h_flex().id(`fh-q-${turn.id}-${qi}`).gap(6).items_start()
          .child(div().flex_none().font_family(mono).text_size(m.labelSize).text_color(t.dim).child(formatHm(q.at)))
          .child(div().flex_1().min_w(0).whitespace_normal().text_size(m.metaSize).text_color(t.muted).child(q.text)))),
    ));

  if (isLatest) {
    return v_flex().id(`fh-open-${turn.id}`).w_full().min_w(0)
      .pt(m.hairline ? 10 : 14).pb(4)
      .child(turnFlow);
  }

  // Expanded earlier turn: quiet fold bar + subtle left guide line, no enclosing box.
  const olderFoldBar = h_flex().id(`fh-open-head-${turn.id}`).w_full().min_w(0)
    .h(24).px(6).gap(6).items_center()
    .rounded(m.hairline ? m.chipRadius : 6)
    .cursor_pointer()
    .hover((s) => s.bg(withAlpha(t.hover ?? t.surface, 0.75)))
    .tooltip("Click to fold back to one line")
    .when(Boolean(onToggleTurn), (el) => el.on_click((_e, cx) => onToggleTurn(turn.id, false, cx)))
    .child(svg("mods/workspace-chrome/chevron-down.svg").size(11).flex_none().text_color(t.dim))
    .child(div().flex_none().font_family(mono).text_size(m.labelSize).text_color(t.dim).child(when ? `Earlier · ${when}` : "Earlier turn"))
    .child(div().flex_1().min_w(0))
    .child(renderStateMark(t, mono, m, mark));

  return v_flex().id(`fh-open-${turn.id}`).w_full().min_w(0)
    .my(m.hairline ? 6 : 8).gap(6)
    .child(olderFoldBar)
    .child(
      div().w_full().min_w(0).pl(12).pb(6)
        .border_l(2).border_color(withAlpha(t.border, 0.65))
        .child(turnFlow),
    );
}

/** Floating jump-to-bottom button anchored above the composer when scrolled up. */
export function renderChatModeJumpToBottom(t, m, onJump, { colors = null } = {}) {
  const accent = colors?.accent ?? t.accent;
  return h_flex().id("fh-jump-bottom")
    .flex_none().h(m.hairline ? 26 : 30).px(12).gap(6)
    .items_center().justify_center()
    .rounded(m.hairline ? m.controlRadius : 999)
    .bg(t.raised ?? t.surface)
    .border_1().border_color(t.input ?? t.border)
    .shadow_md()
    .opacity(1)
    .spring("opacity", { response: 220, damping: 1 })
    .cursor_pointer()
    .hover((s) => s.bg(t.hover ?? t.surface).border_color(withAlpha(accent, 0.65)))
    .tooltip("Scroll to the latest message")
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((e, cx) => {
      cx.stop_propagation();
      onJump?.(e, cx);
    })
    .child(svg("mods/chat-pane/arrow-down.svg").size(12).flex_none().text_color(t.foreground))
    .child(div().text_size(m.metaSize).font_medium().text_color(t.foreground).child("Jump to bottom"));
}

/** Notice row inside the folded history list. */
export function renderFoldedNotice(t, m, entry) {
  return renderNoticeRow(t, m, entry.text, `fh-notice-${entry.turn.id}`);
}

/**
 * Large, rounded composer directly above the ops-footer in chat mode, aligned to the
 * centered reading column, with a round circular send button and the keyboard hint.
 * Enter sends, Shift+Enter inserts a new line, Ctrl/Cmd+Enter also sends.
 */
export function renderChatModeComposer(t, mono, m, {
  composer,
  target,
  canSend = false,
  canSendLive = null,
  sending = false,
  disabledReason = null,
  sendError = null,
  sendErrorDetail = null,
  hasLiveInteractiveQuestion = false,
  hasStoppedQuestion = false,
  mac = false,
  onSend = null,
  onTerminal = null,
} = {}) {
  const isBlocked = target?.kind === "ready" && (target.status === "blocked" || target.reportedState === "blocked");
  const blockedKind = target?.report?.kind ?? null;
  const blockedBannerText = blockedKind === "permission"
    ? "Blocked — approve or deny the permission prompt in the terminal."
    : blockedKind === "auth"
      ? "Blocked — complete authentication in the terminal."
      : hasStoppedQuestion
        ? "Blocked — sending stopped partway through. Finish in the terminal."
        : hasLiveInteractiveQuestion
          ? "Blocked — answer above, or open the terminal."
          : "Blocked — answer the question in the terminal first.";
  const sendHint = composerSendHint();
  const sendTip = composerSendTooltip(mac);
  const checkAllowed = typeof canSendLive === "function" ? canSendLive : canSend;
  const solidBg = t.solid ?? t.accent;
  const solidFg = t.solid_foreground ?? t.accent_foreground;
  const sendIconSize = m.hairline ? 14 : 15;
  const hasText = safeComposerText(composer).trim().length > 0;
  const sendReady = canSend && hasText;

  return h_flex().id("fh-composer-wrap").flex_none().w_full().min_w(0)
    .justify_center().px(m.threadPadX).pt(6).pb(m.hairline ? 8 : 10)
    .bg(t.background)
    .child(
      v_flex().w_full().max_w(READ_MAX_W).min_w(0).gap(6)
        .when(isBlocked, (el) => el.child(
          h_flex().id("fh-blocked-banner").w_full().min_w(0).px(12).py(7).gap(8).items_center()
            .rounded(m.hairline ? m.cardRadius : 12)
            .bg(withAlpha(t.blocked, 0.10))
            .border_1().border_color(withAlpha(t.blocked, 0.45))
            .child(div().size(6.5).flex_none().rounded_full().bg(t.blocked))
            .child(
              div().flex_1().min_w(0).whitespace_normal().text_size(m.metaSize).text_color(t.blocked)
                .child(blockedBannerText),
            )
            .when(Boolean(onTerminal), (el2) => el2.child(
              h_flex().id("fh-blocked-terminal").flex_none().h(m.controlHeight).px(9).gap(5).items_center()
                .rounded(m.controlRadius).border_1().border_color(t.blocked).bg(t.background)
                .text_size(m.metaSize).font_semibold().text_color(t.foreground)
                .cursor_pointer().hover((s) => s.bg(t.hover ?? t.raised))
                .on_click(() => onTerminal())
                .child(svg("mods/workspace-chrome/terminal.svg").size(11.5).flex_none().text_color(t.blocked))
                .child("Terminal"),
            )),
        ))
        .when(Boolean(sendError), (el) => el.child(
          v_flex().id("fh-send-error").w_full().min_w(0).px(12).py(6).gap(2)
            .rounded(m.hairline ? m.cardRadius : 10)
            .bg(withAlpha(t.blocked, 0.08))
            .border_1().border_color(withAlpha(t.blocked, 0.4))
            .child(div().text_size(m.metaSize).text_color(t.blocked).truncate().child(sendError))
            .when(Boolean(sendErrorDetail) && sendErrorDetail !== sendError, (el2) => el2.child(
              div().text_size(m.labelSize).text_color(t.dim).truncate().child(sendErrorDetail),
            )),
        ))
        .child(
          v_flex().id("fh-composer-box").w_full().min_w(0)
            .px(m.hairline ? 14 : 16).pt(m.hairline ? 10 : 12).pb(m.hairline ? 8 : 10)
            .gap(m.hairline ? 6 : 8)
            .rounded(m.inputRadius)
            .bg(m.hairline ? (t.surface ?? t.canvas) : (t.surface ?? t.raised))
            .border_1().border_color(t.input ?? t.border)
            .on_click((_e, _cx) => { try { composer?.focus(); } catch { /* ignore */ } })
            .child(
              div().w_full().min_w(0)
                .key_context(COMPOSER_KEY_CONTEXT)
                .on_action(COMPOSER_SUBMIT_ACTION, (_event, cx) => {
                  cx?.stop_propagation?.();
                  handleComposerSubmit({
                    canSend: checkAllowed,
                    text: safeComposerText(composer),
                    onSend,
                    cx,
                  });
                })
                .on_key_down((event, cx) => {
                  handleComposerKeyDown(event, cx, {
                    canSend: checkAllowed,
                    getText: () => safeComposerText(composer),
                    onSend,
                  });
                })
                .child(Textarea.new(composer).w_full().text_size(m.bodySize).text_color(t.foreground)),
            )
            .child(
              h_flex().w_full().min_w(0).gap(10).items_center().justify_between()
                .child(
                  div().flex_1().min_w(0).truncate()
                    .when(m.hairline, (el) => el.font_family(mono))
                    .text_size(m.labelSize)
                    .text_color(disabledReason ? t.muted : t.dim)
                    .child(disabledReason || sendHint),
                )
                .when(Boolean(disabledReason), (el) => el.child(
                  div().flex_none().when(m.hairline, (x) => x.font_family(mono))
                    .text_size(m.labelSize).text_color(t.dim).child(sendHint),
                ))
                .child(
                  h_flex().id("fh-send-btn").flex_none()
                    .w(m.sendSize).h(m.sendSize).items_center().justify_center()
                    .rounded_full()
                    .bg(sendReady || sending ? solidBg : withAlpha(solidBg, 0.28))
                    .text_color(solidFg)
                    .when(!sendReady, (el) => el.tooltip(disabledReason || (sending ? "Sending…" : sendTip)))
                    .when(sendReady, (el) => el.cursor_pointer()
                      .hover((s) => s.bg(withAlpha(solidBg, 0.85)))
                      .tooltip(sendTip)
                      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                      .on_click((_e, cx) => {
                        cx.stop_propagation();
                        onSend?.(cx);
                      }))
                    .child(
                      sending
                        ? svg("mods/workspace-chrome/spinner.svg").size(13).flex_none().text_color(solidFg).spin(900)
                        : svg("mods/chat-pane/arrow-up.svg").size(sendIconSize).flex_none().text_color(solidFg),
                    ),
                ),
            ),
        ),
    );
}

// --- Ops-footer layout v4 below the composer ---
// Order: model row -> location row -> context bar -> quota rows.

function renderOpsContextBar(mono, m, p, { used, window, estimates, widthPx }) {
  const bar = buildContextBarModel({ used, window, estimates, widthPx, palette: p });
  const barR = m.hairline ? 2 : 4;
  const barTip = bar.knownWindow
    ? `Estimated context breakdown (sys, prompt, assistant, think, tools, free): ${bar.rightTotals} (${bar.rightPercent})`
    : (bar.rightTotals
      ? `Context used: ${bar.rightTotals} (window size unknown)`
      : "Context usage unavailable");

  if (!bar.knownWindow) {
    return h_flex().id("fh-footer-context").w_full().h(18).px(7).items_center().justify_between()
      .rounded(barR).overflow_hidden().bg(bar.barBg)
      .font_family(mono).text_size(10.5)
      .tooltip(barTip)
      .child(div().min_w(0).truncate().text_color(withAlpha(p.bar.lightInk, 0.85)).child(bar.leftLabel))
      .when(Boolean(bar.rightTotals), (el) => el.child(
        div().flex_none().font_semibold().text_color(p.bar.lightInk).child(bar.rightTotals),
      ));
  }

  const freeSeg = bar.segments.find((seg) => seg.isFree);
  const usedSegments = bar.segments.filter((seg) => !seg.isFree);
  const usedEnd = freeSeg ? freeSeg.start : bar.widthPx;
  const rightTextLen = (bar.stageWord ? bar.stageWord.length + 1 : 0) + bar.rightTotals.length + 1 + bar.rightPercent.length;
  const rightEstPx = Math.ceil(rightTextLen * 6.5) + 16;
  const needsScrim = usedEnd > bar.widthPx - rightEstPx;

  return div().id("fh-footer-context").relative().w_full().h(18)
    .rounded(barR).overflow_hidden().bg(bar.barBg)
    .font_family(mono).text_size(10.5)
    .tooltip(barTip)
    // Threshold bands inside the free region (60%, 75%, 90%).
    .children(bar.freeBands.map((band, i) => (
      div().id(`fh-ctx-band-${i}`).absolute().top(0).left(band.left).w(band.width).h_full().bg(band.bg)
    )))
    // Proportional used blocks + free block label area.
    .child(
      h_flex().relative().size_full().items_center()
        .children(usedSegments.map((seg) => (
          h_flex().id(`fh-ctx-${seg.key}`).w(seg.width).flex_none().h_full()
            .items_center().justify_center().overflow_hidden().bg(seg.bg)
            .when(Boolean(seg.label), (el) => el.child(
              div().whitespace_nowrap().text_color(seg.fg)
                .when(seg.bold, (b) => b.font_semibold())
                .child(seg.label),
            ))
        )))
        .when(Boolean(freeSeg), (el) => el.child(
          h_flex().id("fh-ctx-free").flex_1().min_w(0).h_full()
            .items_center().justify_start().pl(6).overflow_hidden()
            .when(Boolean(freeSeg.label), (el2) => el2.child(
              div().whitespace_nowrap().text_color(withAlpha(p.bar.lightInk, 0.72)).child(freeSeg.label),
            )),
        )),
    )
    // Thin vertical 1px threshold markers at 60%, 75%, 90%.
    .children(bar.markers.map((mk) => (
      div().id(`fh-ctx-m-${mk.percent}`).absolute().top(0).left(mk.x).w(1).h_full().bg(mk.color)
    )))
    // Right-aligned totals & stage word.
    .child(
      h_flex().id("fh-ctx-right").absolute().top(0).right(5).h_full().gap(5).items_center()
        .when(needsScrim, (el) => el.px(4).rounded(2).bg(withAlpha(bar.barBg, 0.88)))
        .when(Boolean(bar.stageWord), (el) => el.child(
          div().font_semibold().text_color(bar.stageColor).child(bar.stageWord),
        ))
        .child(div().text_color(p.bar.lightInk).child(bar.rightTotals))
        .child(
          div().text_color(bar.stageWord ? bar.stageColor : p.bar.lightInk)
            .when(Boolean(bar.stageWord), (el) => el.font_semibold())
            .child(bar.rightPercent),
        ),
    );
}

function renderOpsQuotaChip(mono, m, p, w) {
  const chipInk = p.chip[w.level] ?? p.chip.normal;
  const text = String(w.text ?? "");
  const chars = [...text];
  const cells = Math.max(10, chars.length + 2);
  const fillCells = w.level === "unavailable"
    ? cells
    : Math.round((Math.min(100, Math.max(0, w.remaining ?? 0)) / 100) * cells);
  const padRight = Math.max(1, cells - 1 - chars.length);
  const padded = `\u00a0${text}${"\u00a0".repeat(padRight)}`;
  const leftChars = [...padded].slice(0, fillCells).join("");
  const rightChars = [...padded].slice(fillCells).join("");

  return h_flex().flex_none().h(16).items_center().overflow_hidden()
    .rounded(m.hairline ? 2 : 3)
    .font_family(mono).text_size(10.5)
    .when(leftChars.length > 0, (el) => el.child(
      div().h_full().flex().items_center().whitespace_nowrap()
        .bg(chipInk.fill).text_color(chipInk.onFill).child(leftChars),
    ))
    .when(rightChars.length > 0, (el) => el.child(
      div().h_full().flex().items_center().whitespace_nowrap()
        .bg(p.chip.rest).text_color(chipInk.onRest).child(rightChars),
    ));
}

function quotaRowTooltip(row, nowMs) {
  try {
    const d = quotaRowDetails(row, nowMs);
    const parts = [d.title + (d.note ? ` (${d.note})` : "")];
    for (const l of d.lines) {
      parts.push(`${l.label}: ${l.value}${l.count ? ` (${l.count})` : ""} — ${l.reset}`);
    }
    if (d.period) parts.push(d.period);
    if (d.plan) parts.push(d.plan);
    if (d.age) parts.push(d.age);
    return parts.join("\n");
  } catch {
    return row?.label ?? "";
  }
}

function formatChipReset(w, nowMs, wide) {
  if (!w || w.level === "unavailable" || typeof w.resetsAt !== "number" || w.resetsAt <= nowMs) return "";
  const rel = `↺ ${formatQuotaRelative(w.resetsAt - nowMs)}`;
  if (wide && w.resetsAt - nowMs >= DAY_MS) {
    return `${rel} · ${formatQuotaWhen(w.resetsAt)}`;
  }
  return rel;
}

/**
 * Ops-footer layout v4 below the composer:
 * 1. Model row (provider muted, model text, bold thinking level, right-aligned usage & cost)
 * 2. Location row (directory bold, branch dim, Git facts accent, worktrees/pwd dim; right state + duration)
 * 3. Context bar (sys/prompt/assistant/think/tools/free blocks, 60/75/90% markers, right totals)
 * 4. Quota rows (one row per account within maximumRows budget, chips with fill, resets, +N overflow)
 */
export function renderOpsFooter(t, mono, m, {
  target = null,
  nowMs = Date.now(),
  workingSince = null,
  sessionStartedAt = null,
  model = null,
  modelProvider = null,
  modelId = null,
  thinkingLevel = null,
  usage = null,
  git = null,
  homeDir = null,
  quotaRows = [],
  footerSettings = null,
  widthPx = READ_MAX_W,
  onWidthChange = null,
} = {}) {
  const p = opsFooterPalette(t);
  const wPx = Math.max(200, Math.min(READ_MAX_W, Math.floor(Number.isFinite(widthPx) ? widthPx : READ_MAX_W)));
  const wide = wPx >= 640;

  // Row 1: Model identity + thinking level + usage/cost.
  const identity = parseModelIdentity({ model, modelProvider, modelId, agent: target?.agent });
  const modelLabel = identity.model || target?.agentName || "Agent";
  const thinkKind = thinkingTone(thinkingLevel);
  const usageText = formatModelUsage(usage);

  const modelRow = h_flex().id("fh-footer-model").w_full().min_w(0).h(17).gap(8).items_center().justify_between()
    .child(
      h_flex().flex_1().min_w(0).items_center().overflow_hidden()
        .when(Boolean(identity.provider), (el) => el.child(
          div().flex_none().text_color(p.muted).child(`${identity.provider}/`),
        ))
        .child(div().min_w(0).truncate().text_color(p.text).child(modelLabel))
        .when(Boolean(thinkKind), (el) => el
          .child(div().flex_none().text_color(p.dim).child(" · "))
          .child(div().flex_none().font_semibold().text_color(p[thinkKind]).child(String(thinkingLevel).trim()))),
    )
    .when(Boolean(usageText), (el) => el.child(
      div().flex_none().text_color(p.muted).whitespace_nowrap().child(usageText),
    ));

  // Row 2: Location (directory, branch, Git facts, worktrees, pwd) + agent state & duration.
  const cwd = target?.fgCwd ?? target?.cwd ?? null;
  const loc = formatLocationParts({ cwd, homeDir, git });
  const shownFacts = wPx >= 540 ? loc.facts : loc.compactFacts;
  const showPwd = wide && Boolean(loc.pwd) && loc.pwd !== loc.dirName;
  const fallbackLoc = !loc.dirName ? (target?.fileName || target?.terminalLabel || target?.address || "") : "";
  const state = formatAgentFooterState(target, { workingSince, sessionStartedAt, nowMs });

  const locationRow = h_flex().id("fh-footer-location").w_full().min_w(0).h(17).gap(8).items_center().justify_between()
    .child(
      h_flex().flex_1().min_w(0).items_center().overflow_hidden()
        .when(Boolean(loc.dirName), (el) => el.child(
          div().flex_none().font_semibold().text_color(p.text).whitespace_nowrap().child(loc.dirName),
        ))
        .when(Boolean(loc.branch), (el) => el.child(
          div().flex_none().text_color(p.dim).whitespace_nowrap().child(` ${loc.branch}`),
        ))
        .when(shownFacts.length > 0, (el) => el
          .child(div().flex_none().text_color(p.dim).child(" · "))
          .child(div().flex_none().text_color(p.accent).whitespace_nowrap().child(shownFacts.join(" · "))))
        .when(Boolean(loc.worktrees), (el) => el
          .child(div().flex_none().text_color(p.dim).child(" · "))
          .child(div().flex_none().text_color(p.dim).whitespace_nowrap().child(loc.worktrees)))
        .when(showPwd, (el) => el
          .child(div().flex_none().text_color(p.dim).child(" · "))
          .child(div().flex_1().min_w(0).truncate().text_color(p.dim).child(`pwd ${loc.pwd}`)))
        .when(Boolean(fallbackLoc), (el) => el.child(
          div().min_w(0).truncate().text_color(p.muted).child(fallbackLoc),
        )),
    )
    .child(
      h_flex().flex_none().gap(5).items_center()
        .when(state.isWorking, (el) => el.child(
          svg("mods/workspace-chrome/spinner.svg").size(10).flex_none().text_color(p[state.kind]).spin(900),
        ))
        .when(state.isBlocked, (el) => el.child(
          div().size(6).flex_none().rounded_full().bg(p[state.kind]),
        ))
        .child(
          div().whitespace_nowrap().text_color(p[state.kind])
            .when(state.bold, (el) => el.font_semibold())
            .child(state.text),
        )
        .when(Boolean(state.duration), (el) => el
          .child(div().text_color(p.dim).child("·"))
          .child(div().whitespace_nowrap().text_color(p.dim).child(state.duration))),
    );

  // Row 3: Context bar.
  const contextBar = renderOpsContextBar(mono, m, p, {
    used: usage?.contextTokens ?? null,
    window: usage?.contextWindow ?? null,
    estimates: usage?.estimates ?? null,
    widthPx: wPx,
  });

  // Row 4+: Quota rows (budgeted by maximumRows and filtered by antigravityUsage).
  const { rows: keptQuota, overflow } = selectFooterQuotaRows(quotaRows, footerSettings);
  const labelChars = keptQuota.length > 0
    ? Math.max(7, ...keptQuota.map((r) => (r.label?.length ?? 0) + (r.active ? 1 : 0)))
    : 7;
  const labelW = Math.ceil(labelChars * 6.8) + 6;
  const showResets = wPx >= 460;

  const quotaNodes = keptQuota.map((r, idx) => {
    const isLast = idx === keptQuota.length - 1;
    const labelText = `${r.label}${r.active ? "*" : ""}`;
    const windows = Array.isArray(r.windows) ? r.windows : [];

    return h_flex().id(`fh-footer-quota-${r.id}`).w_full().min_w(0).h(18).gap(6).items_center().overflow_hidden()
      .tooltip(quotaRowTooltip(r, nowMs))
      .child(
        div().w(labelW).flex_none().whitespace_nowrap().text_color(p.muted).child(labelText),
      )
      .when(r.state === "error", (el) => el.child(
        div().flex_none().font_semibold().text_color(p.error).child("✗ error"),
      ))
      .when(r.state !== "error", (el) => el.children(
        windows.map((w) => {
          const resetStr = showResets ? formatChipReset(w, nowMs, wide && windows.length <= 2) : "";
          return h_flex().flex_none().gap(4).items_center()
            .child(renderOpsQuotaChip(mono, m, p, w))
            .when(Boolean(resetStr), (el2) => el2.child(
              div().flex_none().whitespace_nowrap().text_size(10).text_color(p.dim).child(resetStr),
            ));
        }),
      ))
      .when(Boolean(r.stale), (el) => el.child(
        div().flex_none().text_size(10).text_color(p.dim).child("stale"),
      ))
      .when(isLast && overflow > 0, (el) => el.child(
        div().flex_none().text_size(10).text_color(p.dim).child(`+${overflow}`),
      ));
  });

  let inner = v_flex().id("fh-ops-footer").w_full().max_w(READ_MAX_W).min_w(0)
    .gap(3).font_family(mono).text_size(10.5)
    .child(modelRow)
    .child(locationRow)
    .child(contextBar)
    .children(quotaNodes);

  if (typeof onWidthChange === "function") {
    inner = inner.on_size_change((size, cx) => {
      if (size?.width) onWidthChange(size.width, cx);
    });
  }

  return h_flex().id("fh-ops-footer-wrap").flex_none().w_full().min_w(0)
    .justify_center().px(m.threadPadX).pt(5).pb(m.hairline ? 8 : 10)
    .bg(m.hairline ? t.chrome : (t.chrome ?? t.surface ?? t.background))
    .border_t(1).border_color(withAlpha(t.border, 0.72))
    .child(inner);
}
