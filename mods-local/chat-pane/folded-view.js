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
import { div, image, svg } from "gpui-kit";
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
  fillOf as quotaWindowFill,
  formatRelative as formatQuotaRelative,
  formatWhen as formatQuotaWhen,
} from "../_lib/quota-sources.js";
import {
  CONTEXT_LABELS,
  CONTEXT_SOURCES,
  SYSTEM_PROMPT_WARNING_TOKENS,
  allocateHamilton,
  buildContextBarModel,
  formatAgentFooterState,
  formatFooterTokens,
  formatLocationParts,
  formatModelUsage,
  parseModelIdentity,
  reconciledContextWeights,
  selectFooterQuotaRows,
  thinkingTone,
} from "../_lib/ops-footer.js";
import { chatA2uiTheme, chatOpsFooterPalette, chatTokens } from "./chat-theme.js";
import {
  THREAD_CARD_FOOTER,
  composerCardSize,
  splitSentImages,
  threadCardImageSize,
} from "./image-attachments.js";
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
  contextStageForPercent,
  formatHm,
  formatWhen,
  promptPreview,
  queuedCompactText,
  queuedShownText,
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
import { nodes as a2uiNodes } from "../_lib/a2ui/tree.js";
import { classifyQuestionCard } from "../_lib/question-keys.js";
import {
  JUMP_TERMINAL_BUTTON_ID,
  LIVE_PICKER_ID,
  PICKED_SENT_TIMEOUT_LINE,
  SUBMIT_ANSWERS_BUTTON_ID,
  buildQuestionCardSurface,
  cardOutcomeLabel,
  cardQuestion,
  classifyPickedQuestionCard,
  makeQuestionBinding,
  questionHeadMeta,
} from "./question-card.js";

// The split of a sent message into its text and its images lives in image-attachments.js
// (no host import, so Node tests run it); thread-view.js takes it from here.
export { splitSentImages };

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

export function renderHoverCopyButton(t, m, {
  id,
  copyKey,
  text,
  visible = false,
  copied = false,
  showLabel = false,
  onCopy = null,
} = {}) {
  const c = chatTokens(t);
  const active = Boolean(visible || copied);
  const doneColor = c.hasChat ? c.addInk : (t.done ?? t.accent);
  const idleColor = c.hasChat ? c.accentForeground : t.muted;
  const hoverBg = c.hasChat ? c.secondary : (t.hover ?? t.surface);
  const hoverFg = c.hasChat ? c.strong : (copied ? doneColor : t.foreground);
  let btn = h_flex().id(id).flex_none()
    .h(m.hairline ? 22 : 24)
    .px(showLabel ? 7 : 5)
    .gap(4).items_center().justify_center()
    .rounded(m.hairline ? m.controlRadius : 7)
    .text_size(m.labelSize)
    .text_color(copied ? doneColor : idleColor)
    .opacity(active ? 1 : 0)
    .transition("opacity", { duration: 140, easing: "ease-out" })
    .child(
      svg(copied ? "mods/workspace-chrome/check.svg" : "mods/chat-pane/copy.svg")
        .size(12).flex_none()
        .text_color(copied ? doneColor : idleColor),
    )
    .when(showLabel, (el) => el.child(copied ? "Copied" : "Copy"));

  if (active && onCopy) {
    btn = btn.cursor_pointer()
      .tooltip(copied ? "Copied" : "Copy message")
      .hover((s) => s.bg(hoverBg).text_color(hoverFg))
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
  const c = chatTokens(t);
  const codeText = codeCopyText(block);
  const baseStyle = foldedMarkdownStyle(t, m, colors);
  const style = {
    foreground: colors?.assistantText ?? baseStyle.foreground,
    selection: baseStyle.selection,
    paragraph_gap: 0,
  };
  const isCopied = copiedId === id;
  const copyColor = isCopied
    ? (c.hasChat ? c.addInk : (t.done ?? t.accent))
    : (c.hasChat ? c.accentForeground : t.muted);

  let box = v_flex().id(id).w_full().min_w(0).my(8).overflow_hidden()
    .rounded(m.hairline ? m.cardRadius : 12)
    .bg(c.hasChat ? c.code : (t.canvas ?? t.surface))
    .border_1().border_color(c.hasChat ? c.codeEdge : withAlpha(t.border, 0.9))
    .child(
      h_flex().w_full().h(28).px(12).gap(8).items_center().justify_between()
        .bg(c.hasChat ? c.codeBand : (t.surface ?? t.chrome))
        .border_b(1).border_color(c.hasChat ? c.codeEdge : withAlpha(t.border, 0.85))
        .child(
          div().flex_1().min_w(0).font_family(mono).text_size(10.5)
            .text_color(colors?.mdCode ?? (c.hasChat ? c.mutedForeground : t.dim)).truncate().child(block.lang || "code"),
        )
        .when(Boolean(onCopy), (el) => el.child(
          h_flex().id(`${id}-copy`).flex_none().h(20).px(6).gap(4).items_center()
            .rounded(m.hairline ? m.chipRadius : 6)
            .font_family(mono).text_size(10.5)
            .text_color(copyColor)
            .cursor_pointer()
            .hover((s) => s.bg(c.hasChat ? c.secondary : (t.hover ?? t.raised)).text_color(c.hasChat ? c.strong : t.foreground))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => {
              cx.stop_propagation();
              onCopy(id, codeText, cx);
            })
            .child(
              svg(isCopied ? "mods/workspace-chrome/check.svg" : "mods/chat-pane/copy.svg")
                .size(11).flex_none()
                .text_color(copyColor),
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

export function renderFramedTable(t, m, block, id, width, colors = null, { headLinkColor = null } = {}) {
  const c = chatTokens(t);
  const n = Math.max(1, block.head.length, ...block.rows.map((r) => r.length));
  const cellSize = Math.max(12, m.bodySize - 1);
  const ws = colWidths(width, [block.head, ...block.rows], n, cellSize);
  const cellStyle = { ...foldedMarkdownStyle(t, m, colors), paragraph_gap: 0 };
  const headCellStyle = headLinkColor ? { ...cellStyle, link: headLinkColor } : cellStyle;
  const frameRadius = m.hairline ? m.cardRadius : 10;
  const headRadius = m.hairline ? Math.max(0, m.cardRadius - 1) : 9;
  const headColor = colors?.mdHeading ?? colors?.assistantText ?? (c.hasChat ? c.strong : t.foreground);
  const bodyColor = colors?.assistantText ?? (c.hasChat ? c.foreground : t.foreground);

  const renderCell = (key, cellText, cIdx, isHead) => {
    const tv = TextView.markdown(key, imagesAsLinks(cellText ?? ""), isHead ? headCellStyle : cellStyle)
      .w_full().min_w(0)
      .text_size(cellSize).line_height(1.45)
      .selectable(true)
      .on_link_click((url, cx) => openExternalUrl(url, cx));
    return div().w(ws[cIdx]).flex_none().overflow_hidden().px(10).py(7)
      .when(block.align[cIdx] === "right", (el) => el.text_right())
      .when(block.align[cIdx] === "center", (el) => el.text_center())
      .when(isHead, (el) => el.font_semibold().text_color(headColor))
      .child(tv);
  };

  const renderRow = (cells, rKey, isHead) => h_flex().w_full().items_start()
    .when(isHead, (el) => el.bg(c.hasChat ? c.codeBand : (t.surface ?? t.raised)).rounded_t(headRadius))
    .when(!isHead, (el) => el.border_t(1).border_color(c.hasChat ? c.border : t.border))
    .children(Array.from({ length: n }, (_v, cIdx) => renderCell(`${id}-c${rKey}-${cIdx}`, cells[cIdx], cIdx, isHead)));

  return v_flex().id(id).w_full().min_w(0).my(8)
    .rounded(frameRadius).border_1().border_color(c.hasChat ? c.codeEdge : t.border)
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
  const c = chatTokens(t);
  const thinkColor = colors?.thinkingText ?? (c.hasChat ? c.mutedForeground : t.muted);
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
        .size(11).flex_none().text_color(isOpen ? (c.hasChat ? c.strong : thinkColor) : (c.hasChat ? c.faint : t.dim)),
    )
    .child(
      div().min_w(0).truncate()
        .text_color(c.hasChat ? (isOpen ? c.strong : thinkColor) : (isOpen ? thinkColor : withAlpha(thinkColor, 0.88)))
        .child(label),
    );

  if (onToggle) {
    header = header.cursor_pointer()
      .hover((s) => s.bg(c.hasChat ? c.muted : withAlpha(t.hover ?? t.surface, 0.72)))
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
    .border_l(2).border_color(c.hasChat ? c.borderStrong : withAlpha(thinkColor, 0.35))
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
  const c = chatTokens(t);
  const isOk = item.status === "ok";
  const isError = item.status === "error";
  const isRunning = !isOk && !isError;
  const summary = oneLine(item.arg || item.header);
  const took = formatToolDuration(item.durationMs);
  const compactTook = took ? took.replace(/^Took\s+/, "") : "";
  const hasOutput = Boolean(item.output);
  const titleColor = colors?.toolTitle ?? (c.hasChat ? c.strong : t.foreground);
  const outputColor = colors?.toolOutput ?? (c.hasChat ? c.mutedForeground : t.muted);
  const dimColor = c.hasChat ? c.faint : t.dim;

  let row = h_flex().id(`fh-tc-${item.itemKey}`).w_full().min_w(0).h(m.callRowH).px(8).gap(6).items_center()
    .rounded(m.hairline ? m.chipRadius : 6)
    .when(isOpen, (el) => el.bg(c.hasChat ? c.muted : (t.surface ?? t.raised)))
    .text_size(m.monoSize)
    .tooltip(shortTip(`${oneLine(item.tool)} ${summary}`, 88));

  if (onClick) {
    row = row.cursor_pointer()
      .hover((s) => s.bg(c.hasChat ? c.muted : (t.hover ?? t.surface ?? t.raised)))
      .on_click((_e, cx) => onClick(item.itemKey, cx));
  }

  return row
    .child(
      svg(isOpen ? "mods/workspace-chrome/chevron-down.svg" : "mods/workspace-chrome/chevron-right.svg")
        .size(11).flex_none().text_color(isOpen ? titleColor : dimColor),
    )
    .child(div().flex_none().font_family(mono).font_semibold().text_color(titleColor).child(oneLine(item.tool) || "tool"))
    .child(div().flex_1().min_w(0).truncate().font_family(mono).text_color(outputColor).child(summary))
    .when(Boolean(compactTook), (el) => el.child(
      div().flex_none().font_family(mono).text_size(m.labelSize).text_color(dimColor).child(compactTook),
    ))
    .when(hasOutput && !isOpen && item.totalLines > 0, (el) => el.child(
      div().flex_none().font_family(mono).text_size(10).text_color(dimColor).child(`${item.totalLines}L`),
    ))
    .child(
      isError
        ? div().flex_none().font_semibold().text_size(m.labelSize).text_color(c.hasChat ? c.destructive : (t.blocked ?? t.ansi1)).child("failed")
        : isRunning
          ? svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(c.hasChat ? c.liveLine : (t.working ?? t.accent)).spin(900)
          : svg("mods/workspace-chrome/check.svg").size(12).flex_none().text_color(c.hasChat ? c.addInk : (t.done ?? t.accent)),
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
  const c = chatTokens(t);
  const summary = toolGroupSummary(group);
  const accent = colors?.accent ?? (c.hasChat ? c.select : t.accent);
  const titleColor = colors?.toolTitle ?? (c.hasChat ? c.strong : t.foreground);
  const outputColor = colors?.toolOutput ?? (c.hasChat ? c.mutedForeground : t.muted);
  const dimColor = c.hasChat ? c.faint : t.dim;
  const errColor = c.hasChat ? c.destructive : (t.blocked ?? t.ansi1);
  const durStr = !summary.running ? compactDurationMs(summary.durationMs) : "";

  let header = h_flex().id(`fh-tg-head-${group.groupKey}`).w_full().min_w(0)
    .h(m.disclosureH).px(4).gap(6).items_center()
    .rounded(m.hairline ? m.chipRadius : 6)
    .text_size(m.metaSize)
    .text_color(isOpen ? titleColor : outputColor)
    .tooltip(isOpen ? "Click to fold tool calls" : "Click to inspect tool calls")
    .child(
      svg(isOpen ? "mods/workspace-chrome/chevron-down.svg" : "mods/workspace-chrome/chevron-right.svg")
        .size(11).flex_none().text_color(summary.hasError ? (c.hasChat ? c.destructive : (t.blocked ?? outputColor)) : (isOpen ? titleColor : dimColor)),
    )
    .child(div().min_w(0).truncate().child(summary.text))
    .when(summary.running, (el) => el.child(
      svg("mods/workspace-chrome/spinner.svg").size(10.5).flex_none().text_color(c.hasChat ? c.liveLine : (t.working ?? accent)).spin(900),
    ))
    .when(summary.hasError && !summary.running, (el) => el
      .child(div().size(5.5).flex_none().rounded_full().bg(errColor))
      .child(div().flex_none().font_semibold().text_size(m.labelSize).text_color(errColor).child("failed")))
    .when(Boolean(durStr), (el) => el.child(
      div().flex_none().font_family(mono).text_size(m.labelSize).text_color(dimColor).child(durStr),
    ));

  if (onToggleGroup) {
    header = header.cursor_pointer()
      .hover((s) => s.bg(c.hasChat ? c.muted : withAlpha(t.hover ?? t.surface, 0.72)).text_color(titleColor))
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
      .border_l(1).border_color(c.hasChat ? c.borderStrong : withAlpha(t.border, 0.75))
      .children(callRows),
  );
}

// Theme token map for image input (ticket 486): Look C on chat-token themes, and matching
// token-based surfaces and edges on obsidian-hairline, tokyo-pill, claude-dark and slate-glass.
function imageLook(t, m) {
  const c = chatTokens(t);
  if (c.hasChat) {
    return {
      cardRadius: 12,
      trayBg: c.muted,
      trayBorder: c.border,
      cardBg: c.surface,
      cardBorder: c.borderStrong,
      footerBorder: c.border,
      mediaBg: c.code,
      placeholderBg: c.muted,
      iconColor: c.faint,
      trayNameColor: c.strong,
      threadNameColor: c.mutedForeground,
      removeBg: c.surface,
      removeBorder: c.borderStrong,
      removeIcon: c.strong,
      removeHoverBg: c.destructiveSoft,
      removeHoverBorder: c.destructive,
      pickBg: c.muted,
      pickBorder: c.borderStrong,
      pickHoverBg: c.accent,
      pickHoverBorder: c.select,
      pickIcon: c.accentForeground,
      refusalBg: c.destructiveSoft,
      refusalBorder: c.border,
      refusalFg: c.destructive,
    };
  }
  const surface = t.surface ?? t.raised ?? t.background;
  const trayBg = t.chrome && t.chrome !== surface
    ? t.chrome
    : (t.canvas ?? t.background ?? surface);
  const destructive = c.destructive ?? t.foreground;
  const destructiveSoft = c.destructiveSoft ?? withAlpha(destructive, 0.12);
  return {
    cardRadius: m?.hairline ? (m.cardRadius ?? m.blockRadius ?? S.radius.card) : 12,
    trayBg,
    trayBorder: t.border,
    cardBg: surface,
    cardBorder: t.input ?? t.border,
    footerBorder: t.border,
    mediaBg: t.canvas ?? t.background ?? surface,
    placeholderBg: t.raised ?? surface,
    iconColor: t.dim ?? t.muted ?? t.foreground,
    trayNameColor: t.foreground,
    threadNameColor: t.muted ?? t.foreground,
    removeBg: t.raised ?? surface,
    removeBorder: t.input ?? t.border,
    removeIcon: t.foreground,
    removeHoverBg: destructiveSoft,
    removeHoverBorder: destructive,
    pickBg: t.raised ?? surface,
    pickBorder: t.input ?? t.border,
    pickHoverBg: t.hover ?? t.raised ?? surface,
    pickHoverBorder: t.ring ?? t.accent ?? t.input ?? t.border,
    pickIcon: m?.hairline ? t.foreground : (t.accent ?? t.foreground),
    refusalBg: destructiveSoft,
    refusalBorder: t.border,
    refusalFg: destructive,
  };
}

// Look C of image input in the thread: one image alone takes its own width (the whole card, with
// its footer and border, at most the column width and 320 px high; the image keeps its aspect
// ratio, is never scaled up, and sits in the middle of a card that is wider than it); two or three
// sit side by side and wrap cleanly on a narrow pane. A copy that is not checked yet or gone
// (`assetPath: null`) shows a small placeholder with the file name in every theme.
export function renderThreadImages(t, m, images, rowId, colWidth = READ_MAX_W, { align = "end" } = {}) {
  if (!Array.isArray(images) || images.length === 0) return null;
  const look = imageLook(t, m);
  const singleSize = images.length === 1 && images[0]?.assetPath ? images[0] : null;
  const dim = threadCardImageSize(images.length, colWidth, singleSize);
  const placeholderMaxW = Math.max(120, Math.min(colWidth, 260));
  const row = h_flex().id(`${rowId}-images`).w_full().min_w(0).pt(6).gap(dim.gap)
    .flex_wrap().items_start();
  return (align === "start" ? row.justify_start() : row.justify_end())
    .children(images.map((img, idx) => {
      if (!img?.assetPath) {
        return h_flex().id(`${rowId}-image-${idx}`).max_w(placeholderMaxW).min_w(0).flex_none()
          .h(38).px(12).gap(8).items_center()
          .rounded(look.cardRadius).bg(look.placeholderBg).border_1().border_color(look.cardBorder)
          .tooltip(img?.name ?? "Image")
          .child(svg("mods/chat-pane/image.svg").size(15).flex_none().text_color(look.iconColor))
          .child(div().min_w(0).truncate().text_size(12).font_medium().text_color(look.threadNameColor).child(img?.name ?? "Image"));
      }
      const innerW = Math.max(1, dim.width - 2);
      const imgW = Math.min(innerW, dim.imageWidth ?? innerW);
      const imgH = Math.min(dim.height, dim.imageHeight ?? dim.height);
      return v_flex().id(`${rowId}-image-${idx}`).w(dim.width).h(dim.outerHeight).flex_none()
        .overflow_hidden().rounded(look.cardRadius).bg(look.cardBg).border_1().border_color(look.cardBorder)
        .tooltip(img.name)
        .child(
          h_flex().w_full().h(dim.height).flex_none().items_center().justify_center().overflow_hidden().bg(look.mediaBg)
            .child(image(img.assetPath).w(imgW).h(imgH).flex_none()),
        )
        .child(
          h_flex().w_full().h(THREAD_CARD_FOOTER).flex_none().px(10).gap(6).items_center().border_t(1).border_color(look.footerBorder).bg(look.cardBg)
            .child(svg("mods/chat-pane/image.svg").size(12).flex_none().text_color(look.iconColor))
            .child(div().min_w(0).truncate().text_size(11.5).font_medium().text_color(look.threadNameColor).child(img.name)),
        );
    }));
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
  resolveImage = null,
  onHoverMessage = null,
  onCopy = null,
  onOpenMenu = null,
} = {}) {
  const c = chatTokens(t);
  const accent = colors?.accent ?? (c.hasChat ? c.live : t.accent);
  const fill = c.hasChat
    ? (mutedBubble ? c.background : c.secondary)
    : (colors?.userBg ?? (m.hairline ? t.surface : (t.raised ?? t.surface)));
  const border = c.hasChat
    ? (mutedBubble ? c.input : c.border)
    : (m.hairline
      ? (colors ? withAlpha(accent, mutedBubble ? 0.28 : 0.34) : t.border)
      : withAlpha(t.border, mutedBubble ? 0.45 : 0.62));
  const userTextColor = c.hasChat
    ? (mutedBubble ? c.foreground : c.strong)
    : (colors?.userText ?? t.foreground);
  const bubbleMaxW = Math.max(200, Math.round(colWidth * 0.80));
  const { shownText, images } = splitSentImages(text, resolveImage);
  const lines = shownText ? shownText.split("\n") : [];
  const isHovered = hoveredId === hoverId;
  const isCopied = copiedId === copyKey;
  const imagesNode = renderThreadImages(t, m, images, rowId, colWidth);

  let bubble = lines.length > 0
    ? v_flex().id(`${rowId}-bubble`).max_w(bubbleMaxW).min_w(0).overflow_hidden()
      .px(m.hairline ? 13 : 15).py(m.hairline ? 8 : 10).gap(2)
      .rounded(m.bubbleRadius).bg(fill)
      .border_1().border_color(border)
      .when(mutedBubble && !c.hasChat, (el) => el.opacity(0.88))
      .children(lines.map((line) => (
        div().min_w(0).whitespace_normal()
          .text_size(m.bodySize).line_height(1.52).text_color(userTextColor)
          .child(line || " ")
      )))
    : null;

  if (bubble && onOpenMenu) {
    bubble = bubble.on_mouse_down("right", (event, cx) => {
      cx.stop_propagation();
      onOpenMenu([{ label: "Copy message", text: shownText }], event);
    });
  }

  let row = v_flex().id(rowId).w_full().min_w(0).items_end().gap(3)
    .when(Boolean(bubble), (rowEl) => rowEl.child(
      h_flex().w_full().min_w(0).justify_end().items_end().gap(6)
        .when(Boolean(onCopy), (el) => el.child(
          renderHoverCopyButton(t, m, {
            id: `${rowId}-copy`,
            copyKey,
            text: shownText,
            visible: isHovered,
            copied: isCopied,
            showLabel: false,
            onCopy,
          }),
        ))
        .child(bubble),
    ))
    .when(Boolean(imagesNode), (el) => el.child(imagesNode))
    .when(Boolean(queuedLabel), (el) => el.child(
      h_flex().id(`${rowId}-status`).flex_none().pr(6).gap(5).items_center()
        .child(div().size(5).flex_none().rounded_full().bg(c.hasChat ? c.liveLine : withAlpha(accent, 0.72)))
        .child(div().font_family(mono).text_size(10.5).text_color(c.hasChat ? c.faint : t.dim).child(queuedLabel)),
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
  resolveImage = null,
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
    resolveImage,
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
  const c = chatTokens(t);
  const summary = activitySummary(turn, { working: true, nowMs, fallbackStartMs });
  const workColor = c.hasChat ? c.live : (colors?.accent ?? t.working ?? t.accent);
  const haloColor = c.hasChat ? withAlpha(c.liveLine, 0.35) : withAlpha(workColor, 0.24);
  const dur = formatDuration(summary.seconds);
  const stepText = summary.lastStep ? summary.lastStep.replace(/^last step:\s*/, "") : null;
  const haloOpacity = reduceMotion ? 0.45 : (pulseOn ? 0.92 : 0.22);
  const coreOpacity = reduceMotion ? 0.92 : (pulseOn ? 1.0 : 0.52);
  const dimColor = c.hasChat ? c.faint : t.dim;

  return h_flex().id(id).w_full().min_w(0).py(6).px(2).gap(8).items_center()
    .opacity(1)
    .spring("opacity", { response: 240, damping: 1 })
    .child(
      h_flex().w(14).h(14).flex_none().items_center().justify_center().relative()
        .child(
          div().id(`${id}-halo`).absolute().size(12).rounded_full()
            .bg(haloColor)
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
    .child(div().flex_none().text_size(m.metaSize).font_medium().text_color(c.hasChat ? c.strong : t.muted).child("Working"))
    .child(div().flex_none().font_family(mono).text_size(m.labelSize).text_color(dimColor).child(dur))
    .when(Boolean(stepText), (el) => el
      .child(div().flex_none().text_size(m.labelSize).text_color(dimColor).child("·"))
      .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(m.labelSize).text_color(dimColor).child(stepText)));
}

// --- Quiet state mark for folded earlier turns ---

export function renderStateMark(t, mono, m, mark) {
  const c = chatTokens(t);
  const dimColor = c.hasChat ? c.faint : t.dim;
  if (mark.kind === "working") {
    const workColor = c.hasChat ? c.liveLine : (t.working ?? t.accent);
    return h_flex().flex_none().gap(5).items_center().tooltip(mark.label)
      .child(svg("mods/workspace-chrome/spinner.svg").size(10.5).flex_none().text_color(workColor).spin(900))
      .when(Boolean(mark.text), (el) => el.child(
        div().font_family(mono).text_size(m.labelSize).text_color(workColor).child(mark.text),
      ));
  }
  if (mark.kind === "interrupted") {
    const warnColor = c.hasChat ? c.warnInk : (t.blocked ?? t.ansi3 ?? dimColor);
    return div().flex_none().font_family(mono).text_size(m.labelSize).font_semibold()
      .text_color(warnColor).tooltip(mark.label).child(mark.text || "interrupted");
  }
  if (mark.kind === "error") {
    const errColor = c.hasChat ? c.destructive : (t.blocked ?? t.ansi1);
    return h_flex().flex_none().gap(4).items_center().tooltip(mark.label)
      .child(div().size(5.5).flex_none().rounded_full().bg(errColor))
      .child(div().font_family(mono).text_size(m.labelSize).font_semibold().text_color(errColor).child("err"));
  }
  if (mark.kind === "done") {
    const doneColor = c.hasChat ? c.addInk : withAlpha(t.done ?? t.accent, 0.85);
    const warnDot = c.hasChat ? c.warnInk : (t.blocked ?? t.ansi3);
    return h_flex().flex_none().gap(4).items_center().tooltip(mark.label)
      .when(mark.hadToolError, (el) => el.child(div().size(5).flex_none().rounded_full().bg(warnDot)))
      .child(svg("mods/workspace-chrome/check.svg").size(11.5).flex_none().text_color(doneColor))
      .when(Boolean(mark.text), (el) => el.child(
        div().font_family(mono).text_size(m.labelSize).text_color(dimColor).child(mark.text),
      ));
  }
  return div().flex_none().font_family(mono).text_size(m.labelSize).text_color(dimColor).tooltip(mark.label).child(mark.text || "—");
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
  stateMark = null,
  sent = null,
  onToggleTurn = null,
} = {}) {
  const c = chatTokens(t);
  const { turn } = entry;
  const sender = senderChipInfo(turn);
  const preview = promptPreview(turn, sent);
  const mark = stateMark ?? turnStateMark(entry, { isLatest, working, nowMs });
  const when = formatHm(turn.startedAt);
  const toolNote = entry.toolCount > 0 ? `${entry.toolCount} ${entry.toolCount === 1 ? "tool" : "tools"}` : "";
  const tip = `${sender.fullLabel}${when ? ` · ${when}` : ""}${toolNote ? ` · ${toolNote}` : ""}\n${shortTip(preview.firstLine, 86)}`;
  const promptFg = c.hasChat ? c.mutedForeground : withAlpha(colors?.userText ?? t.foreground, 0.74);
  const dimColor = c.hasChat ? c.faint : t.dim;

  return h_flex().id(`fh-folded-${turn.id}`).w_full().min_w(0).h(m.foldedH)
    .px(m.hairline ? 8 : 10).gap(7).items_center()
    .cursor_pointer()
    .tooltip(tip)
    .when(m.hairline, (el) => el
      .rounded(m.chipRadius)
      .border_b(1).border_color(c.hasChat ? c.border : withAlpha(t.border, 0.48))
      .hover((s) => s.bg(c.hasChat ? c.muted : t.hover)))
    .when(!m.hairline, (el) => el
      .rounded(10)
      .hover((s) => s.bg(c.hasChat ? c.muted : withAlpha(t.surface ?? t.hover, 0.85))))
    .when(Boolean(onToggleTurn), (el) => el.on_click((_e, cx) => onToggleTurn(turn.id, isLatest, cx)))
    .child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(dimColor))
    .when(!sender.isOwner, (el) => el.child(
      div().flex_none().max_w(110).truncate()
        .font_family(mono).text_size(m.labelSize).text_color(dimColor)
        .child(`↳ ${sender.label}`),
    ))
    .child(
      div().flex_1().min_w(0).truncate()
        .text_size(Math.max(12, m.bodySize - 1)).text_color(promptFg)
        .child(preview.firstLine),
    )
    .when(Boolean(toolNote), (el) => el.child(
      div().flex_none().font_family(mono).text_size(m.labelSize).text_color(dimColor).child(toolNote),
    ))
    .child(renderStateMark(t, mono, m, mark));
}

// --- Inline A2UI card for agent question calls (AskUserQuestion / ask_user_question / ask_question) ---

const PICKER_ID_RE = /^q(\d+)-pick$/;
const CHECKBOX_ID_RE = /^q(\d+)-cb-(\d+)$/;

function renderPickedOptionRow(c, mono, {
  id,
  label,
  description = null,
  recommended = false,
  selected = false,
  multiSelect = false,
  keyHint = null,
  interactive = false,
  mutedReadOnly = false,
  onClick = null,
}) {
  const mark = multiSelect
    ? h_flex().w(18).h(18).flex_none().rounded(5).border(1.5)
      .border_color(selected ? c.select : c.input)
      .bg(selected ? c.select : c.surface)
      .items_center().justify_center()
      .text_size(11).font_bold().text_color(c.surface)
      .child(selected ? "\u2713" : "")
    : (selected
      ? h_flex().w(18).h(18).flex_none().rounded_full()
        .bg(c.select).items_center().justify_center()
        .child(div().w(7).h(7).rounded_full().bg(c.surface))
      : div().w(18).h(18).flex_none().rounded_full()
        .border(1.5).border_color(c.input).bg(c.surface));

  let row = h_flex().id(id).w_full().min_w(0).items_center().gap(12)
    .px(10).py(9).rounded(12)
    .border(1.5).border_color(selected ? c.select : c.surface)
    .bg(selected ? c.accent : c.surface)
    .child(mark)
    .child(
      v_flex().flex_1().min_w(0).gap(2)
        .child(
          h_flex().w_full().min_w(0).flex_wrap().items_center().gap(8)
            .child(
              div().min_w(0).whitespace_normal()
                .text_size(15).line_height(1.35).font_semibold().text_color(c.strong)
                .child(label),
            )
            .when(Boolean(recommended), (el) => el.child(
              h_flex().flex_none().h(20).px(9).items_center().justify_center()
                .rounded_full().bg(c.live).text_color(c.liveInk)
                .text_size(12).font_semibold()
                .child("Recommended"),
            )),
        )
        .when(Boolean(description), (el) => el.child(
          div().w_full().min_w(0).whitespace_normal()
            .text_size(13).line_height(1.45).text_color(c.mutedForeground)
            .child(description),
        )),
    )
    .when(Boolean(keyHint), (el) => el.child(
      h_flex().flex_none().min_w(24).h(22).px(6).items_center().justify_center()
        .rounded(6).border_1()
        .border_color(selected ? c.select : c.borderStrong)
        .bg(c.surface)
        .when(Boolean(mono), (k) => k.font_family(mono))
        .text_size(12).font_semibold()
        .text_color(selected ? c.accentForeground : c.mutedForeground)
        .child(keyHint),
    ));

  if (interactive && onClick) {
    row = row.cursor_pointer()
      .when(!selected, (el) => el.hover((s) => s.bg(c.muted).border_color(c.muted)))
      .on_mouse_down("left", (_e, cx) => {
        cx.stop_propagation();
      })
      .on_click((_e, cx) => {
        cx.stop_propagation();
        onClick(cx);
      });
  } else if (mutedReadOnly) {
    row = row.opacity(0.72);
  }
  return row;
}

function renderPickedQuestionCard(c, mono, item, built, {
  mode = "stale",
  sending = false,
  waiting = false,
  draftPicks = null,
  draftTexts = null,
  questionCtx = null,
} = {}) {
  const nodeById = new Map();
  let treeError = null;
  for (const n of a2uiNodes(built.tree)) {
    if (n?.id) nodeById.set(n.id, n);
    if (!treeError && n?.id !== SUBMIT_ANSWERS_BUTTON_ID && typeof n?.message === "string" && n.message) {
      treeError = n.message;
    }
  }
  if (!treeError && nodeById.get("error-line")?.text) {
    treeError = nodeById.get("error-line").text;
  }

  const questions = Array.isArray(item?.question?.questions) ? item.question.questions.slice(0, 12) : [];
  const singleQuestion = questions.length === 1;
  const isLive = mode === "live_interactive" || mode === "live_terminal" || mode === "live_stopped";
  const isInteractive = mode === "live_interactive" && !sending && !waiting;
  const cardBinding = makeQuestionBinding({
    instanceKey: questionCtx?.expectedInstanceKey ?? null,
    transcriptPath: questionCtx?.transcriptPath ?? null,
    transcriptFileId: questionCtx?.transcriptFileId ?? null,
    item,
  });
  const submitBinding = cardBinding
    ? makeQuestionBinding({
      instanceKey: cardBinding.instanceKey,
      transcriptPath: cardBinding.transcriptPath,
      transcriptFileId: cardBinding.transcriptFileId,
      item,
      draftRevision: questionCtx?.draftRevision ?? null,
      draftPicks, draftTexts, requestId: questionCtx?.textCard?.request?.id,
    })
    : null;
  const headMeta = questionHeadMeta(mode, { questions, sending, waiting });
  headMeta.label = cardOutcomeLabel(item.question) ?? headMeta.label;
  const hm = formatHm(item?.startedAt);
  const safeKey = String(item?.itemKey ?? "q").replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 48);
  const showKeys = isInteractive && singleQuestion
    && Array.isArray(questions[0]?.options)
    && questions[0].options.length >= 1
    && questions[0].options.length <= 9;

  const headTitle = built.fallback
    ? (nodeById.get("fb-text")?.text || questions[0]?.question || "Question")
    : (singleQuestion
      ? (nodeById.get("q0-prompt")?.text || questions[0]?.question || "Question")
      : (questions[0]?.header ? `${questions[0].header} (${questions.length} questions)` : `Questions (${questions.length})`));

  const headEl = v_flex().id(`fh-q-head-${safeKey}`).w_full().min_w(0)
    .px(18).pt(12).pb(15).gap(3)
    .rounded_t(14)
    .bg(c.ask).text_color(c.askForeground)
    .child(
      h_flex().w_full().min_w(0).items_baseline().gap(8)
        .child(div().flex_none().text_size(13).font_semibold().text_color(c.askLabel).child(headMeta.label))
        .when(Boolean(hm), (el) => el.child(
          div().flex_none().text_size(12).text_color(c.askMuted).child(hm),
        ))
        .child(div().flex_1().min_w(0))
        .when(Boolean(headMeta.rightHint), (el) => el.child(
          div().flex_none().text_size(12).text_color(c.askMuted).child(headMeta.rightHint),
        )),
    )
    .child(
      div().w_full().min_w(0).whitespace_normal()
        .text_size(17).line_height(1.4).font_semibold().text_color(c.askForeground)
        .child(headTitle),
    );

  const sectionEls = [];
  if (!built.fallback) {
    for (let qi = 0; qi < questions.length; qi += 1) {
      const q = questions[qi];
      if (qi > 0) {
        sectionEls.push(div().w_full().h(1).my(6).mx(10).bg(c.border));
      }
      if (!singleQuestion) {
        const hdrNode = nodeById.get(`q${qi}-hdr`);
        const promptNode = nodeById.get(`q${qi}-prompt`);
        sectionEls.push(
          v_flex().w_full().min_w(0).px(10).pt(4).pb(4).gap(2)
            .when(Boolean(hdrNode?.text), (el) => el.child(
              div().text_size(12).font_semibold().text_color(c.faint).child(hdrNode.text),
            ))
            .when(Boolean(promptNode?.text), (el) => el.child(
              div().w_full().min_w(0).whitespace_normal().text_size(15).font_semibold().text_color(c.strong).child(promptNode.text),
            )),
        );
      }

      if (q.multiSelect) {
        const opts = Array.isArray(q.options) ? q.options.slice(0, 12) : [];
        for (let oi = 0; oi < opts.length; oi += 1) {
          const cbNode = nodeById.get(`q${qi}-cb-${oi}`);
          if (!cbNode) continue;
          const descNode = nodeById.get(`q${qi}-desc-${oi}`);
          const rec = Boolean(built.optionMeta?.[qi]?.[oi]?.recommended);
          sectionEls.push(renderPickedOptionRow(c, mono, {
            id: `fh-q-${safeKey}-q${qi}-opt-${oi}`,
            label: cbNode.label,
            description: descNode?.text ?? null,
            recommended: rec,
            selected: Boolean(cbNode.checked),
            multiSelect: true,
            keyHint: showKeys && oi < 9 ? String(oi + 1) : null,
            interactive: isInteractive && Boolean(cardBinding),
            mutedReadOnly: !(isInteractive && Boolean(cardBinding)) && mode !== "answered",
            onClick: (cx) => {
              questionCtx?.onFocusCard?.(cardBinding);
              questionCtx?.onToggleOption?.(item, qi, oi, !cbNode.checked, cx, cardBinding);
            },
          }));
        }
      } else {
        const pickerNode = nodeById.get(`q${qi}-pick`);
        if (pickerNode && Array.isArray(pickerNode.options)) {
          const rowInteractive = isInteractive && !pickerNode.readOnly && Boolean(cardBinding);
          for (let oi = 0; oi < pickerNode.options.length; oi += 1) {
            const opt = pickerNode.options[oi];
            sectionEls.push(renderPickedOptionRow(c, mono, {
              id: `fh-q-${safeKey}-q${qi}-opt-${oi}`,
              label: opt.label,
              description: opt.description ?? null,
              recommended: Boolean(opt.recommended),
              selected: Boolean(opt.selected),
              multiSelect: false,
              keyHint: showKeys && oi < 9 ? String(oi + 1) : null,
              interactive: rowInteractive,
              mutedReadOnly: !rowInteractive && mode !== "answered",
              onClick: (cx) => {
                questionCtx?.onFocusCard?.(cardBinding);
                questionCtx?.onSelectOption?.(item, qi, oi, cx, cardBinding);
              },
            }));
          }
        } else {
          const freeAns = nodeById.get(`q${qi}-free-ans`);
          const freeNote = nodeById.get(`q${qi}-free-note`);
          if (freeAns?.text) {
            sectionEls.push(div().w_full().min_w(0).px(10).py(6).whitespace_normal().text_size(14).text_color(c.foreground).child(freeAns.text));
          } else if (freeNote?.text) {
            sectionEls.push(div().w_full().min_w(0).px(10).py(6).whitespace_normal().text_size(13).text_color(c.mutedForeground).child(freeNote.text));
          }
        }
      }

      const field = nodeById.get(`q${qi}-text`);
      if (field?.kind === "textField" && isInteractive && cardBinding) {
        sectionEls.push(
          v_flex().id(`fh-q-${safeKey}-text-${qi}`).min_w(0).mx(10).my(5).px(12).py(8)
            .bg(c.muted).rounded(10).border_1().border_color(field.message ? c.destructive : c.borderStrong)
            .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
            .child(Textarea.new(questionCtx.textCard.fields[qi]).w_full().text_size(14).text_color(c.foreground)),
        );
      }

      for (const extraId of [`q${qi}-custom`, `q${qi}-unans`, `q${qi}-note`]) {
        const extraNode = nodeById.get(extraId);
        if (extraNode?.text) {
          sectionEls.push(
            div().w_full().min_w(0).px(10).pt(4).whitespace_normal().text_size(12.5).text_color(c.mutedForeground).child(extraNode.text),
          );
        }
      }
    }
  }

  const submitBtn = nodeById.get(SUBMIT_ANSWERS_BUTTON_ID) ?? null;
  const jumpBtn = nodeById.get(JUMP_TERMINAL_BUTTON_ID) ?? null;
  const statusWait = nodeById.get("status-wait") ?? null;
  const statusCancel = nodeById.get("status-cancel") ?? null;
  const globalNote = nodeById.get("global-note") ?? null;
  const canSendAnswer = Boolean(submitBtn && !submitBtn.disabled && isInteractive && submitBinding);
  const hasFooterActions = Boolean(statusWait || submitBtn || jumpBtn);
  const quietFooterLines = [];
  if (statusCancel?.text) quietFooterLines.push(statusCancel.text);
  if (mode === "stale") quietFooterLines.push("No longer active.");
  if (globalNote?.text) quietFooterLines.push(globalNote.text);

  let footEl = null;
  if (statusWait?.text) {
    footEl = h_flex().id(`fh-q-foot-${safeKey}`).w_full().min_w(0)
      .px(18).pt(12).pb(16).gap(8).items_center()
      .child(svg("mods/workspace-chrome/spinner.svg").size(13).flex_none().text_color(c.select).spin(900))
      .child(div().flex_1().min_w(0).text_size(13).text_color(c.mutedForeground).child(statusWait.text));
  } else if (submitBtn || jumpBtn) {
    const submitLabel = submitBtn?.child?.text || "Send answer";
    const jumpLabel = jumpBtn?.child?.text || (mode === "live_stopped" ? "Finish in the terminal" : "Answer in the terminal");
    const footHint = mode === "live_interactive" && !canSendAnswer
      ? (draftTexts ? "Answer each question." : "Select an option to send.")
      : "";
    footEl = h_flex().id(`fh-q-foot-${safeKey}`).w_full().min_w(0)
      .flex_wrap().items_center().gap(8).px(18).pt(12).pb(16)
      .when(Boolean(submitBtn), (el) => el.child(
        h_flex().id(`fh-q-submit-${safeKey}`).flex_none().h(36).px(16)
          .items_center().justify_center().rounded_full()
          .bg(canSendAnswer ? c.primary : c.secondary)
          .text_size(13).font_semibold()
          .text_color(canSendAnswer ? c.primaryForeground : c.mutedForeground)
          .when(!canSendAnswer, (btn) => btn.tooltip(footHint))
          .when(canSendAnswer, (btn) => btn.cursor_pointer()
            .hover((s) => s.bg(c.primaryHover))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => {
              cx.stop_propagation();
              questionCtx?.onSubmitQuestion?.(item, cx, submitBinding);
            }))
          .child(submitLabel),
      ))
      .when(Boolean(jumpBtn), (el) => el.child(
        h_flex().id(`fh-q-terminal-${safeKey}`).flex_none().h(36).px(16).gap(7)
          .items_center().justify_center().rounded_full()
          .border_1().border_color(c.borderStrong).bg(c.surface)
          .text_size(13).font_semibold().text_color(c.accentForeground)
          .when(Boolean(questionCtx?.onTerminal), (btn) => btn.cursor_pointer()
            .hover((s) => s.bg(c.accent))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => {
              cx.stop_propagation();
              questionCtx?.onTerminal?.(cx);
            }))
          .child(svg("mods/workspace-chrome/terminal.svg").size(15).flex_none().text_color(c.accentForeground))
          .child(jumpLabel),
      ))
      .when(Boolean(footHint), (el) => el.child(
        div().flex_1().min_w(0).text_right().text_size(12).text_color(c.faint).child(footHint),
      ));
  } else if (quietFooterLines.length > 0) {
    footEl = v_flex().id(`fh-q-foot-${safeKey}`).w_full().min_w(0)
      .px(18).pt(8).pb(14).gap(2)
      .children(quietFooterLines.map((line) => (
        div().w_full().min_w(0).whitespace_normal().text_size(12).text_color(c.faint).child(line)
      )));
  }

  let card = v_flex().id(`fh-question-${safeKey}`).w_full().min_w(0).overflow_hidden()
    .rounded(16)
    .when(isLive, (el) => el.border(1.5).border_color(c.liveLine))
    .when(!isLive, (el) => el.border_1().border_color(c.borderStrong))
    .bg(c.surface)
    .child(headEl)
    .when(sectionEls.length > 0, (el) => el.child(
      v_flex().w_full().min_w(0).px(8).pt(8).pb(hasFooterActions || quietFooterLines.length > 0 ? 0 : 10).gap(2)
        .children(sectionEls),
    ))
    .when(Boolean(treeError), (el) => el.child(
      div().mx(18).mt(8).px(12).py(8).rounded(10)
        .bg(c.destructiveSoft).border_1().border_color(c.destructive)
        .text_size(12.5).text_color(c.destructive).whitespace_normal()
        .child(treeError),
    ))
    .when(Boolean(footEl), (el) => el.child(footEl));

  if (isLive && questionCtx?.onFocusCard) {
    card = card.on_mouse_down("left", () => {
      questionCtx.onFocusCard(cardBinding);
    });
  }
  return card;
}

export function renderQuestionCard(t, m, item, { generation = 0, questionCtx = null, mono = null } = {}) {
  const c = chatTokens(t);
  const picked = c.hasChat;
  const question = cardQuestion(item.question);
  if (question !== item.question) item = { ...item, question };
  const stoppedError = questionCtx?.stoppedByKey?.get(item.itemKey) ?? null;
  const stopped = Boolean(stoppedError);
  const rawSent = questionCtx?.sentByKey?.get(item.itemKey) ?? null;
  const sentEntry = rawSent && (rawSent.callId ?? null) === (item?.id ?? null) ? rawSent : null;
  const sending = Boolean(questionCtx?.inFlightKey && questionCtx.inFlightKey === item.itemKey);
  const waiting = Boolean(questionCtx?.awaitingKeys?.has(item.itemKey) || sentEntry?.waiting);
  const sentLocked = Boolean(sentEntry?.locked);
  const card = questionCtx?.textCard?.item === item ? questionCtx.textCard : null;
  const draftTexts = picked && card?.request ? card.fields.map((field) => field.value()) : null;
  const unavailable = !draftTexts && card?.fields.some((field) => field.value());
  const baseMode = picked
    ? classifyPickedQuestionCard({
      item,
      target: questionCtx?.target ?? null,
      boundAddress: questionCtx?.boundAddress ?? null,
      expectedInstanceKey: questionCtx?.expectedInstanceKey ?? null,
      turns: questionCtx?.turns ?? [],
      sessionVerified: Boolean(questionCtx?.sessionVerified),
      keysSupported: Boolean(questionCtx?.keysSupported),
      stopped,
      sentLocked,
      waiting,
    })
    : classifyQuestionCard({
      item,
      target: questionCtx?.target ?? null,
      boundAddress: questionCtx?.boundAddress ?? null,
      expectedInstanceKey: questionCtx?.expectedInstanceKey ?? null,
      turns: questionCtx?.turns ?? [],
      sessionVerified: Boolean(questionCtx?.sessionVerified),
      keysSupported: Boolean(questionCtx?.keysSupported),
      stopped,
    });
  const draftPicks = questionCtx?.draftByKey?.get(item.itemKey) ?? null;
  const mode = (unavailable || sentLocked) && baseMode === "live_interactive" && !waiting && !sending ? "live_terminal" : baseMode;
  const errorText = stopped
    ? stoppedError
    : (sentLocked && !waiting && !sending
      ? (sentEntry.error || PICKED_SENT_TIMEOUT_LINE)
      : (picked && mode === "live_terminal"
        ? (unavailable ? "The text request is no longer available. Answer in the terminal." : null)
        : (questionCtx?.errorByKey?.get(item.itemKey) ?? null)));

  let built = null;
  const cache = questionCtx?.surfaceCache ?? null;
  const q = item?.question ?? null;
  const cacheSig = cache && q
    ? `${picked ? 1 : 0}|${draftTexts ? questionCtx.draftRevision : "-"}|${mode}|${sending ? 1 : 0}|${waiting ? 1 : 0}|${errorText ?? ""}|${JSON.stringify(draftPicks)}|${q.state ?? ""}|${Array.isArray(q.answers) ? q.answers.length : 0}|${q.globalNote ?? ""}`
    : null;
  if (cache && cacheSig) {
    const hit = cache.get(item.itemKey);
    if (hit && hit.questionRef === q && hit.sig === cacheSig) {
      built = hit.built;
    }
  }
  if (!built) {
    built = buildQuestionCardSurface({ item, mode, draftPicks, draftTexts, sending, waiting, errorText, picked });
    if (cache && cacheSig && built) {
      if (cache.size > 64) cache.clear();
      cache.set(item.itemKey, { questionRef: q, sig: cacheSig, built });
    }
  }
  if (!built?.tree?.root) return null;

  if (picked) {
    return renderPickedQuestionCard(c, mono, item, built, { mode, sending, waiting, draftPicks, draftTexts, questionCtx });
  }

  const isInteractive = mode === "live_interactive" && !sending && !waiting;
  const safeKey = String(item.itemKey ?? "q").replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 48);
  const env = {
    t: chatA2uiTheme(t),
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
  resolveImage = null,
  sent = null,
  onToggleTurn = null,
  onToggleGroup = null,
  onToggleCall = null,
  onToggleThinking = null,
  onToggleToolOutput = null,
  onHoverMessage = null,
  onCopy = null,
  onOpenMenu = null,
} = {}) {
  const c = chatTokens(t);
  const { turn } = entry;
  const sender = senderChipInfo(turn);
  const preview = promptPreview(turn, sent);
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
        resolveImage,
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
        .border_l(2).border_color(c.hasChat ? c.borderStrong : withAlpha(t.border, 0.85))
        .child(
          h_flex().w_full().min_w(0).items_center().justify_between().gap(8)
            .child(div().min_w(0).truncate().font_family(mono).text_size(m.labelSize).text_color(c.hasChat ? c.faint : t.dim).child(`↳ ${sender.fullLabel}`))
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
        .child(noteMd ?? div().w_full().min_w(0).whitespace_normal().text_size(m.bodySize).line_height(m.bodyLineHeight).text_color(c.hasChat ? c.mutedForeground : t.muted).child(preview.fullText));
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
      div().text_size(m.metaSize).text_color(c.hasChat ? c.faint : t.dim).child("No reply text."),
    ))
    .when(queuedAttachments.length > 0 && isLatest, (el) => el.children(
      queuedAttachments.map((q, qi) => renderUserBubbleRow(t, mono, m, {
        rowId: `fh-q-${turn.id}-${qi}`,
        hoverId: `queued-att:${turn.id}:${qi}`,
        copyKey: `copy-qatt-${turn.id}-${qi}`,
        // A queued Claude Code entry: the text inside its paste envelope, as for a turn.
        text: queuedShownText(q, sent),
        colWidth: innerWidth,
        colors,
        hoveredId,
        copiedId,
        queuedLabel: "queued",
        mutedBubble: true,
        resolveImage,
        onHoverMessage,
        onCopy,
        onOpenMenu,
      })),
    ))
    .when(queuedAttachments.length > 0 && !isLatest, (el) => el.child(
      v_flex().w_full().min_w(0).gap(2).pl(10).border_l(2).border_color(c.hasChat ? c.borderStrong : withAlpha(t.border, 0.7))
        .children(queuedAttachments.map((q, qi) => h_flex().id(`fh-q-${turn.id}-${qi}`).gap(6).items_start()
          .child(div().flex_none().font_family(mono).text_size(m.labelSize).text_color(c.hasChat ? c.faint : t.dim).child(formatHm(q.at)))
          .child(div().flex_1().min_w(0).whitespace_normal().text_size(m.metaSize).text_color(c.hasChat ? c.mutedForeground : t.muted).child(queuedCompactText(q, sent))))),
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
    .hover((s) => s.bg(c.hasChat ? c.muted : withAlpha(t.hover ?? t.surface, 0.75)))
    .tooltip("Click to fold back to one line")
    .when(Boolean(onToggleTurn), (el) => el.on_click((_e, cx) => onToggleTurn(turn.id, false, cx)))
    .child(svg("mods/workspace-chrome/chevron-down.svg").size(11).flex_none().text_color(c.hasChat ? c.faint : t.dim))
    .child(div().flex_none().font_family(mono).text_size(m.labelSize).text_color(c.hasChat ? c.faint : t.dim).child(when ? `Earlier · ${when}` : "Earlier turn"))
    .child(div().flex_1().min_w(0))
    .child(renderStateMark(t, mono, m, mark));

  return v_flex().id(`fh-open-${turn.id}`).w_full().min_w(0)
    .my(m.hairline ? 6 : 8).gap(6)
    .child(olderFoldBar)
    .child(
      div().w_full().min_w(0).pl(12).pb(6)
        .border_l(2).border_color(c.hasChat ? c.borderStrong : withAlpha(t.border, 0.65))
        .child(turnFlow),
    );
}

/** Floating jump-to-bottom button anchored above the composer when scrolled up. */
export function renderChatModeJumpToBottom(t, m, onJump, { colors = null } = {}) {
  const c = chatTokens(t);
  const accent = colors?.accent ?? (c.hasChat ? c.select : t.accent);
  return h_flex().id("fh-jump-bottom")
    .flex_none().h(m.hairline ? 26 : 30).px(12).gap(6)
    .items_center().justify_center()
    .rounded(m.hairline ? m.controlRadius : 999)
    .bg(c.hasChat ? c.surface : (t.raised ?? t.surface))
    .border_1().border_color(c.hasChat ? c.borderStrong : (t.input ?? t.border))
    .shadow_md()
    .opacity(1)
    .spring("opacity", { response: 220, damping: 1 })
    .cursor_pointer()
    .hover((s) => s.bg(c.hasChat ? c.accent : (t.hover ?? t.surface)).border_color(c.hasChat ? c.select : withAlpha(accent, 0.65)))
    .tooltip("Scroll to the latest message")
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((e, cx) => {
      cx.stop_propagation();
      onJump?.(e, cx);
    })
    .child(svg("mods/chat-pane/arrow-down.svg").size(12).flex_none().text_color(c.hasChat ? c.accentForeground : t.foreground))
    .child(div().text_size(m.metaSize).font_medium().text_color(c.hasChat ? c.strong : t.foreground).child("Jump to bottom"));
}

/** Notice row inside the folded history list. */
export function renderFoldedNotice(t, m, entry) {
  return renderNoticeRow(t, m, entry.text, `fh-notice-${entry.turn.id}`);
}

function renderPickedComposerTray(c, mono, tray, paneWidth) {
  if (!tray) return null;
  const hideMore = paneWidth > 0 && paneWidth < 760;
  const hidePane = paneWidth > 0 && paneWidth < 560;
  const showModel = Boolean(tray.model);
  const showThinking = Boolean(tray.thinking);
  const showFolder = Boolean(tray.folder);
  const showBranch = Boolean(tray.branch);
  const showPane = Boolean(tray.pane) && !hidePane;
  const hasLeftMeta = showModel || showThinking;
  const hasLocMeta = showFolder || showBranch;
  if (!hasLeftMeta && !hasLocMeta && !showPane) return null;

  const branchLabel = showBranch
    ? (tray.changed > 0 && !hideMore ? `${tray.branch}, ${tray.changed} changed` : tray.branch)
    : "";

  return h_flex().id("fh-composer-tray").w_full().min_w(0).min_h(38)
    .px(16).py(6).gap(12).items_center().justify_between()
    .border_b(1).border_color(c.border).bg(c.muted)
    .text_size(13).text_color(c.mutedForeground)
    .child(
      h_flex().flex_1().min_w(0).items_center().gap_x(14).gap_y(4).overflow_hidden()
        .when(showModel, (el) => el.child(
          div().id("fh-tray-model").flex_none().max_w(220).truncate()
            .font_family(mono).text_size(13).font_semibold().text_color(c.accentForeground)
            .child(tray.model),
        ))
        .when(showThinking, (el) => el.child(
          h_flex().id("fh-tray-thinking").flex_none().items_center().gap(4).whitespace_nowrap()
            .child(div().text_color(c.mutedForeground).child("Thinking"))
            .child(div().font_semibold().text_color(c.strong).child(tray.thinking)),
        ))
        .when(hasLeftMeta && hasLocMeta, (el) => el.child(
          div().flex_none().w(1).h(16).bg(c.borderStrong),
        ))
        .when(showFolder, (el) => el.child(
          h_flex().id("fh-tray-folder").flex_none().max_w(180).items_center().gap(5)
            .child(svg("mods/workspace-chrome/folder.svg").size(14).flex_none().text_color(c.input))
            .child(div().min_w(0).truncate().font_semibold().text_color(c.strong).child(tray.folder)),
        ))
        .when(showBranch, (el) => el.child(
          h_flex().id("fh-tray-branch").min_w(0).items_center().gap(5)
            .child(svg("mods/workspace-chrome/branch.svg").size(14).flex_none().text_color(c.input))
            .child(div().min_w(0).truncate().text_color(c.mutedForeground).child(branchLabel)),
        )),
    )
    .when(showPane, (el) => el.child(
      h_flex().id("fh-tray-pane").flex_none().items_center().gap(4).whitespace_nowrap()
        .child(div().text_color(c.mutedForeground).child("pane"))
        .child(div().font_semibold().text_color(c.strong).child(tray.pane)),
    ));
}

function renderPickedStopNotice(c, stopNotice) {
  if (!stopNotice?.text) return null;
  const isOk = stopNotice.tone === "ok";
  const isWarn = stopNotice.tone === "warn";
  const bg = isWarn ? c.warnSoft : c.muted;
  const border = isWarn ? c.borderStrong : c.border;
  const dot = isOk ? c.addInk : (isWarn ? c.warnInk : c.faint);
  const fg = isOk ? c.strong : (isWarn ? c.warnInk : c.mutedForeground);
  return h_flex().id("fh-stop-status").w_full().min_w(0).px(12).py(6).gap(8).items_center()
    .rounded(10).bg(bg).border_1().border_color(border)
    .child(div().size(6.5).flex_none().rounded_full().bg(dot))
    .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(fg).child(stopNotice.text));
}

// Look C of image input (ticket 486): a tray of cards above the input, each with a remove
// control. Shrinks and wraps on narrow panes (360 px) so three cards and every remove control stay
// reachable. A copy with `assetPath: null` (unchecked or gone) shows the small placeholder icon
// with its file name in the footer.
export function renderComposerImages(t, m, images, { busy = false, onRemoveImage = null, paneWidth = 800, wrapPadX = 24 } = {}) {
  if (!Array.isArray(images) || images.length === 0) return null;
  const look = imageLook(t, m);
  const dim = composerCardSize(images.length, paneWidth, wrapPadX);
  const imgW = Math.max(1, dim.width - 2);
  const removeIconSize = dim.removeSize >= 22 ? 12 : 11;
  return h_flex().id("fh-composer-images").w_full().min_w(0)
    .px(dim.padX).py(7).gap(dim.gap).flex_wrap().items_center()
    .bg(look.trayBg).border_b(1).border_color(look.trayBorder)
    .children(images.map((img, idx) => (
      v_flex().id(`fh-comp-image-${idx}`).relative().w(dim.width).h(dim.height).flex_none()
        .rounded(look.cardRadius).overflow_hidden().border_1().border_color(look.cardBorder).bg(look.cardBg)
        .tooltip(img.name)
        .child(
          h_flex().w_full().h(dim.imageHeight).items_center().justify_center().overflow_hidden()
            .bg(img.assetPath ? look.mediaBg : look.placeholderBg)
            .child(img.assetPath
              ? image(img.assetPath).w(imgW).h(dim.imageHeight)
              : svg("mods/chat-pane/image.svg").size(16).flex_none().text_color(look.iconColor)),
        )
        .child(
          h_flex().w_full().h(dim.footerHeight).px(7).gap(5).items_center()
            .border_t(1).border_color(look.footerBorder).bg(look.cardBg)
            .child(svg("mods/chat-pane/image.svg").size(11).flex_none().text_color(look.iconColor))
            .child(div().min_w(0).truncate().text_size(11.5).font_medium().text_color(look.trayNameColor).child(img.name)),
        )
        .when(!busy && Boolean(onRemoveImage), (card) => card.child(
          h_flex().id(`fh-comp-image-rm-${idx}`).absolute().top(dim.removeInset).right(dim.removeInset)
            .w(dim.removeSize).h(dim.removeSize).items_center().justify_center()
            .rounded_full().bg(look.removeBg).border_1().border_color(look.removeBorder)
            .cursor_pointer()
            .hover((st) => st.bg(look.removeHoverBg).border_color(look.removeHoverBorder))
            .tooltip(`Remove ${img.name}`)
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => {
              cx.stop_propagation();
              onRemoveImage(idx, cx);
            })
            .child(svg("mods/workspace-chrome/x.svg").size(removeIconSize).flex_none().text_color(look.removeIcon)),
        ))
    )));
}

export function renderImageRefusal(t, m, line) {
  if (!line) return null;
  const look = imageLook(t, m);
  return h_flex().id("fh-image-refusal").w_full().min_w(0).px(16).py(5).gap(7).items_center()
    .bg(look.refusalBg).border_t(1).border_color(look.refusalBorder)
    .child(div().w(6).h(6).flex_none().rounded_full().bg(look.refusalFg))
    .child(div().flex_1().min_w(0).truncate().text_size(12).font_medium().text_color(look.refusalFg).child(line));
}

// `mac`: the paste key of macOS (Cmd+V) in the tooltip.
export function renderImagePickButton(t, m, { size = 32, iconSize = 16, imageBusy = false, onPickImage = null, mac = false } = {}) {
  const look = imageLook(t, m);
  return h_flex().id("fh-image-pick-btn").flex_none()
    .w(size).h(size).items_center().justify_center()
    .rounded_full().bg(look.pickBg).border_1().border_color(look.pickBorder)
    .tooltip(imageBusy ? "Adding the image\u2026" : `Add images (or paste one with ${mac ? "Cmd+V" : "Ctrl+V"})`)
    .when(!imageBusy && Boolean(onPickImage), (btn) => btn
      .cursor_pointer()
      .hover((st) => st.bg(look.pickHoverBg).border_color(look.pickHoverBorder))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        onPickImage(cx);
      }))
    .child(
      imageBusy
        ? svg("mods/workspace-chrome/spinner.svg").size(Math.max(12, iconSize - 2)).flex_none().text_color(look.pickIcon).spin(900)
        : svg("mods/chat-pane/image.svg").size(iconSize).flex_none().text_color(look.pickIcon),
    );
}

function renderPickedChatModeComposer(t, c, mono, m, {
  composer,
  target,
  canSend = false,
  canSendLive = null,
  sending = false,
  disabledReason = null,
  sendError = null,
  sendErrorDetail = null,
  isBlocked = false,
  blockedBannerText = "",
  mac = false,
  tray = null,
  paneWidth = 960,
  composerFocused = false,
  showStop = false,
  stopping = false,
  stopNotice = null,
  imageInput = false,
  composerImages = [],
  imageRefusal = null,
  imageBusy = false,
  onPickImage = null,
  onRemoveImage = null,
  onSend = null,
  onStop = null,
  onTerminal = null,
}) {
  const isWorking = target?.kind === "ready" && target.reportedState === "working";
  const hideHint = paneWidth > 0 && paneWidth < 560;
  const hintLine = isWorking
    ? "Enter queues the message. Shift+Enter adds a line."
    : "Enter sends the message. Shift+Enter adds a line.";
  const sendTip = isWorking
    ? (mac ? "Queue the message (Enter or Cmd+Enter)" : "Queue the message (Enter or Ctrl+Enter)")
    : composerSendTooltip(mac);
  const checkAllowed = typeof canSendLive === "function" ? canSendLive : canSend;
  const hasImages = imageInput && Array.isArray(composerImages) && composerImages.length > 0;
  const hasText = safeComposerText(composer).trim().length > 0;
  const sendReady = canSend && (hasText || hasImages) && !imageBusy;
  const sendActive = sendReady || sending;
  const sendBtnBg = sendActive ? c.primary : c.secondary;
  const sendBtnFg = sendActive ? c.primaryForeground : c.mutedForeground;
  const trayBar = renderPickedComposerTray(c, mono, tray, paneWidth);
  const stopStatusRow = renderPickedStopNotice(c, stopNotice);
  // The narrow-pane gutter only with image input (its tray); else the composer of 6c55e1f.
  const wrapPadX = imageInput && paneWidth > 0 && paneWidth < 460 ? 10 : 24;
  const imagesTray = hasImages
    ? renderComposerImages(t, m, composerImages, { busy: sending || imageBusy, onRemoveImage, paneWidth, wrapPadX })
    : null;
  const refusalRow = imageInput ? renderImageRefusal(t, m, imageRefusal) : null;

  return h_flex().id("fh-composer-wrap").flex_none().w_full().min_w(0)
    .justify_center().px(wrapPadX).pt(10).pb(14)
    .bg(c.background)
    .child(
      v_flex().w_full().max_w(READ_MAX_W).min_w(0).gap(6)
        .when(isBlocked, (el) => el.child(
          h_flex().id("fh-blocked-banner").w_full().min_w(0).px(12).py(7).gap(8).items_center()
            .rounded(12)
            .bg(c.warnSoft)
            .border_1().border_color(c.liveLine)
            .child(div().size(6.5).flex_none().rounded_full().bg(c.live))
            .child(
              div().flex_1().min_w(0).whitespace_normal().text_size(12).text_color(c.warnInk)
                .child(blockedBannerText),
            )
            .when(Boolean(onTerminal), (el2) => el2.child(
              h_flex().id("fh-blocked-terminal").flex_none().h(26).px(10).gap(5).items_center()
                .rounded_full().border_1().border_color(c.liveLine)
                .bg(c.live)
                .text_size(12).font_semibold().text_color(c.liveInk)
                .cursor_pointer().hover((s) => s.bg(c.liveHover))
                .on_click(() => onTerminal())
                .child(svg("mods/workspace-chrome/terminal.svg").size(11.5).flex_none().text_color(c.liveInk))
                .child("Terminal"),
            )),
        ))
        .when(Boolean(sendError), (el) => el.child(
          v_flex().id("fh-send-error").w_full().min_w(0).px(12).py(6).gap(2)
            .rounded(10)
            .bg(c.destructiveSoft)
            .border_1().border_color(c.destructive)
            .child(div().text_size(12).text_color(c.destructive).truncate().child(sendError))
            .when(Boolean(sendErrorDetail) && sendErrorDetail !== sendError, (el2) => el2.child(
              div().text_size(11).text_color(c.mutedForeground).truncate().child(sendErrorDetail),
            )),
        ))
        .when(Boolean(stopStatusRow), (el) => el.child(stopStatusRow))
        .child(
          v_flex().id("fh-composer-box").w_full().min_w(0).overflow_hidden()
            .rounded(16)
            .bg(c.surface)
            .border_1().border_color(composerFocused ? c.select : c.input)
            .on_click((_e, _cx) => { try { composer?.focus(); } catch { /* ignore */ } })
            .when(Boolean(trayBar), (el) => el.child(trayBar))
            .when(Boolean(imagesTray), (el) => el.child(imagesTray))
            .child(
              div().w_full().min_w(0).px(18).pt(imagesTray ? 10 : 14).pb(2)
                .key_context(COMPOSER_KEY_CONTEXT)
                .on_action(COMPOSER_SUBMIT_ACTION, (_event, cx) => {
                  cx?.stop_propagation?.();
                  handleComposerSubmit({
                    canSend: checkAllowed,
                    text: safeComposerText(composer),
                    hasImages,
                    onSend,
                    cx,
                  });
                })
                .on_key_down((event, cx) => {
                  handleComposerKeyDown(event, cx, {
                    canSend: checkAllowed,
                    getText: () => safeComposerText(composer),
                    hasImages,
                    onSend,
                  });
                })
                .child(Textarea.new(composer).w_full().text_size(15).line_height(1.6).text_color(c.foreground)),
            )
            .when(Boolean(refusalRow), (el) => el.child(refusalRow))
            .child(
              h_flex().id("fh-composer-actions").w_full().min_w(0)
                .pl(imageInput ? 14 : 18).pr(12).pt(refusalRow ? 6 : 4).pb(imageInput ? 10 : 12).gap(10).items_center()
                .when(imageInput, (el) => el.child(
                  renderImagePickButton(t, m, { size: 32, iconSize: 16, imageBusy, onPickImage, mac }),
                ))
                .child(
                  disabledReason
                    ? div().flex_1().min_w(0).truncate().text_size(12).text_color(c.mutedForeground)
                      .tooltip(disabledReason).child(disabledReason)
                    : (hideHint
                      ? div().flex_1().min_w(0)
                      : div().flex_1().min_w(0).truncate().text_size(12).text_color(c.faint).child(hintLine)),
                )
                .when(showStop, (el) => el.child(
                  h_flex().id("fh-stop-btn").flex_none().h(36).px(16).gap(7)
                    .items_center().justify_center()
                    .rounded_full().border_1().border_color(c.destructive)
                    .bg(c.surface)
                    .text_size(13).font_semibold().text_color(c.destructive)
                    .tooltip(stopping ? "Stopping the running turn\u2026" : "Stop the running turn")
                    .when(!stopping && Boolean(onStop), (btn) => btn
                      .cursor_pointer()
                      .hover((s) => s.bg(c.destructiveSoft))
                      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                      .on_click((_e, cx) => {
                        cx.stop_propagation();
                        onStop(cx);
                      }))
                    .child(
                      stopping
                        ? svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(c.destructive).spin(900)
                        : div().w(10).h(10).flex_none().rounded(2).bg(c.destructive),
                    )
                    .child(stopping ? "Stopping\u2026" : "Stop"),
                ))
                .child(
                  h_flex().id("fh-send-btn").flex_none()
                    .w(38).h(38).items_center().justify_center()
                    .rounded_full()
                    .bg(sendBtnBg)
                    .text_color(sendBtnFg)
                    .when(!sendReady, (el) => el.tooltip(disabledReason || (sending ? "Sending\u2026" : sendTip)))
                    .when(sendReady, (el) => el.cursor_pointer()
                      .hover((s) => s.bg(c.primaryHover))
                      .tooltip(sendTip)
                      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                      .on_click((_e, cx) => {
                        cx.stop_propagation();
                        onSend?.(cx);
                      }))
                    .child(
                      sending
                        ? svg("mods/workspace-chrome/spinner.svg").size(15).flex_none().text_color(sendBtnFg).spin(900)
                        : svg("mods/chat-pane/arrow-up.svg").size(19).flex_none().text_color(sendBtnFg),
                    ),
                ),
            ),
        ),
    );
}

/**
 * Large, rounded composer directly above the ops-footer in chat mode, aligned to the
 * centered reading column, with a round circular send button and the keyboard hint.
 * On the four chat themes (`hasChatTokens`), renders the picked tray, roomy field, and Stop button.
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
  tray = null,
  paneWidth = 960,
  composerFocused = false,
  showStop = false,
  stopping = false,
  stopNotice = null,
  imageInput = false,
  composerImages = [],
  imageRefusal = null,
  imageBusy = false,
  onPickImage = null,
  onRemoveImage = null,
  onSend = null,
  onStop = null,
  onTerminal = null,
} = {}) {
  const c = chatTokens(t);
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
  if (c.hasChat) {
    return renderPickedChatModeComposer(t, c, mono, m, {
      composer,
      target,
      canSend,
      canSendLive,
      sending,
      disabledReason,
      sendError,
      sendErrorDetail,
      isBlocked,
      blockedBannerText,
      mac,
      tray,
      paneWidth,
      composerFocused,
      showStop,
      stopping,
      stopNotice,
      imageInput,
      composerImages,
      imageRefusal,
      imageBusy,
      onPickImage,
      onRemoveImage,
      onSend,
      onStop,
      onTerminal,
    });
  }
  const sendHint = composerSendHint();
  const sendTip = composerSendTooltip(mac);
  const checkAllowed = typeof canSendLive === "function" ? canSendLive : canSend;
  const solidBg = c.hasChat ? c.primary : (t.solid ?? t.accent);
  const solidFg = c.hasChat ? c.primaryForeground : (t.solid_foreground ?? t.accent_foreground);
  const sendIconSize = m.hairline ? 14 : 15;
  const hasImages = imageInput && Array.isArray(composerImages) && composerImages.length > 0;
  const hasText = safeComposerText(composer).trim().length > 0;
  const sendReady = canSend && (hasText || hasImages) && !imageBusy;
  const sendActive = sendReady || sending;
  const sendBtnBg = sendActive ? solidBg : (c.hasChat ? c.secondary : withAlpha(solidBg, 0.28));
  const sendBtnFg = sendActive ? solidFg : (c.hasChat ? c.mutedForeground : solidFg);
  // The narrow-pane gutter and the hidden hint only with image input (its picker button takes
  // the room); macOS, Windows and agy chats keep the composer and the send hint of 6c55e1f.
  const hideHint = imageInput && paneWidth > 0 && paneWidth < 520;
  const wrapPadX = imageInput && paneWidth > 0 && paneWidth < 460 ? 10 : m.threadPadX;
  const imagesTray = hasImages
    ? renderComposerImages(t, m, composerImages, { busy: sending || imageBusy, onRemoveImage, paneWidth, wrapPadX })
    : null;
  const refusalRow = imageInput ? renderImageRefusal(t, m, imageRefusal) : null;
  const padX = m.hairline ? 14 : 16;

  return h_flex().id("fh-composer-wrap").flex_none().w_full().min_w(0)
    .justify_center().px(wrapPadX).pt(6).pb(m.hairline ? 8 : 10)
    .bg(c.hasChat ? c.background : t.background)
    .child(
      v_flex().w_full().max_w(READ_MAX_W).min_w(0).gap(6)
        .when(isBlocked, (el) => el.child(
          h_flex().id("fh-blocked-banner").w_full().min_w(0).px(12).py(7).gap(8).items_center()
            .rounded(m.hairline ? m.cardRadius : 12)
            .bg(c.hasChat ? c.warnSoft : withAlpha(t.blocked, 0.10))
            .border_1().border_color(c.hasChat ? c.liveLine : withAlpha(t.blocked, 0.45))
            .child(div().size(6.5).flex_none().rounded_full().bg(c.hasChat ? c.live : t.blocked))
            .child(
              div().flex_1().min_w(0).whitespace_normal().text_size(m.metaSize).text_color(c.hasChat ? c.warnInk : t.blocked)
                .child(blockedBannerText),
            )
            .when(Boolean(onTerminal), (el2) => el2.child(
              h_flex().id("fh-blocked-terminal").flex_none().h(m.controlHeight).px(9).gap(5).items_center()
                .rounded(m.controlRadius).border_1()
                .border_color(c.hasChat ? c.liveLine : t.blocked)
                .bg(c.hasChat ? c.live : t.background)
                .text_size(m.metaSize).font_semibold().text_color(c.hasChat ? c.liveInk : t.foreground)
                .cursor_pointer().hover((s) => s.bg(c.hasChat ? c.liveHover : (t.hover ?? t.raised)))
                .on_click(() => onTerminal())
                .child(svg("mods/workspace-chrome/terminal.svg").size(11.5).flex_none().text_color(c.hasChat ? c.liveInk : t.blocked))
                .child("Terminal"),
            )),
        ))
        .when(Boolean(sendError), (el) => el.child(
          v_flex().id("fh-send-error").w_full().min_w(0).px(12).py(6).gap(2)
            .rounded(m.hairline ? m.cardRadius : 10)
            .bg(c.hasChat ? c.destructiveSoft : withAlpha(t.blocked, 0.08))
            .border_1().border_color(c.hasChat ? c.destructive : withAlpha(t.blocked, 0.4))
            .child(div().text_size(m.metaSize).text_color(c.hasChat ? c.destructive : t.blocked).truncate().child(sendError))
            .when(Boolean(sendErrorDetail) && sendErrorDetail !== sendError, (el2) => el2.child(
              div().text_size(m.labelSize).text_color(c.hasChat ? c.mutedForeground : t.dim).truncate().child(sendErrorDetail),
            )),
        ))
        .child(
          v_flex().id("fh-composer-box").w_full().min_w(0).overflow_hidden()
            .rounded(m.inputRadius)
            .bg(c.hasChat ? c.surface : (m.hairline ? (t.surface ?? t.canvas) : (t.surface ?? t.raised)))
            .border_1().border_color(c.hasChat ? c.input : (t.input ?? t.border))
            .on_click((_e, _cx) => { try { composer?.focus(); } catch { /* ignore */ } })
            .when(Boolean(imagesTray), (el) => el.child(imagesTray))
            .child(
              div().w_full().min_w(0).px(padX).pt(imagesTray ? 8 : (m.hairline ? 10 : 12)).pb(m.hairline ? 4 : 6)
                .key_context(COMPOSER_KEY_CONTEXT)
                .on_action(COMPOSER_SUBMIT_ACTION, (_event, cx) => {
                  cx?.stop_propagation?.();
                  handleComposerSubmit({
                    canSend: checkAllowed,
                    text: safeComposerText(composer),
                    hasImages,
                    onSend,
                    cx,
                  });
                })
                .on_key_down((event, cx) => {
                  handleComposerKeyDown(event, cx, {
                    canSend: checkAllowed,
                    getText: () => safeComposerText(composer),
                    hasImages,
                    onSend,
                  });
                })
                .child(Textarea.new(composer).w_full().text_size(m.bodySize).text_color(c.hasChat ? c.foreground : t.foreground)),
            )
            .when(Boolean(refusalRow), (el) => el.child(refusalRow))
            .child(
              h_flex().id("fh-composer-actions").w_full().min_w(0)
                .pl(imageInput ? (m.hairline ? 10 : 12) : padX).pr(imageInput ? (m.hairline ? 10 : 12) : padX)
                .pt(refusalRow ? 6 : 2).pb(m.hairline ? 8 : 10)
                .gap(10).items_center().justify_between()
                .when(imageInput, (el) => el.child(
                  renderImagePickButton(t, m, { size: m.sendSize, iconSize: m.hairline ? 14 : 15, imageBusy, onPickImage, mac }),
                ))
                .child(
                  disabledReason
                    ? div().flex_1().min_w(0).truncate()
                      .when(m.hairline, (el) => el.font_family(mono))
                      .text_size(m.labelSize)
                      .text_color(c.hasChat ? c.mutedForeground : t.muted)
                      .tooltip(disabledReason)
                      .child(disabledReason)
                    : (hideHint
                      ? div().flex_1().min_w(0)
                      : div().flex_1().min_w(0).truncate()
                        .when(m.hairline, (el) => el.font_family(mono))
                        .text_size(m.labelSize)
                        .text_color(c.hasChat ? c.faint : t.dim)
                        .child(sendHint)),
                )
                .when(Boolean(disabledReason) && !hideHint, (el) => el.child(
                  div().flex_none().when(m.hairline, (x) => x.font_family(mono))
                    .text_size(m.labelSize).text_color(c.hasChat ? c.faint : t.dim).child(sendHint),
                ))
                .child(
                  h_flex().id("fh-send-btn").flex_none()
                    .w(m.sendSize).h(m.sendSize).items_center().justify_center()
                    .rounded_full()
                    .bg(sendBtnBg)
                    .text_color(sendBtnFg)
                    .when(!sendReady, (el) => el.tooltip(disabledReason || (sending ? "Sending…" : sendTip)))
                    .when(sendReady, (el) => el.cursor_pointer()
                      .hover((s) => s.bg(c.hasChat ? c.primaryHover : withAlpha(solidBg, 0.85)))
                      .tooltip(sendTip)
                      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                      .on_click((_e, cx) => {
                        cx.stop_propagation();
                        onSend?.(cx);
                      }))
                    .child(
                      sending
                        ? svg("mods/workspace-chrome/spinner.svg").size(13).flex_none().text_color(sendBtnFg).spin(900)
                        : svg("mods/chat-pane/arrow-up.svg").size(sendIconSize).flex_none().text_color(sendBtnFg),
                    ),
                ),
            ),
        ),
    );
}

// --- Ops-footer layout v4 below the composer ---
// Order: model row -> location row -> context bar -> quota rows.

function renderOpsContextBar(mono, m, p, { used, window, estimates, widthPx, chat = null }) {
  const bar = buildContextBarModel({ used, window, estimates, widthPx, palette: p });
  const barR = m.hairline ? 2 : 4;
  const hasChat = Boolean(chat?.hasChat);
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
      .child(div().min_w(0).truncate().text_color(hasChat ? p.bar.lightInk : withAlpha(p.bar.lightInk, 0.85)).child(bar.leftLabel))
      .when(Boolean(bar.rightTotals), (el) => el.child(
        div().flex_none().font_semibold().text_color(hasChat ? chat.strong : p.bar.lightInk).child(bar.rightTotals),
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
              div().whitespace_nowrap().text_color(seg.key === "think" && p.bar.thinkInk ? p.bar.thinkInk : seg.fg)
                .when(seg.bold, (b) => b.font_semibold())
                .child(seg.label),
            ))
        )))
        .when(Boolean(freeSeg), (el) => el.child(
          h_flex().id("fh-ctx-free").flex_1().min_w(0).h_full()
            .items_center().justify_start().pl(6).overflow_hidden()
            .when(Boolean(freeSeg.label), (el2) => el2.child(
              div().whitespace_nowrap().text_color(hasChat ? p.bar.lightInk : withAlpha(p.bar.lightInk, 0.72)).child(freeSeg.label),
            )),
        )),
    )
    // Thin vertical 1px threshold markers at 60%, 75%, 90%.
    .children(bar.markers.map((mk) => {
      const mkColor = hasChat
        ? (mk.percent === 60 ? p.bar.markerPlan : mk.percent === 75 ? p.bar.markerWarn : p.bar.markerCrit)
        : mk.color;
      return div().id(`fh-ctx-m-${mk.percent}`).absolute().top(0).left(mk.x).w(1).h_full().bg(mkColor);
    }))
    // Right-aligned totals & stage word.
    .child(
      h_flex().id("fh-ctx-right").absolute().top(0).right(5).h_full().gap(5).items_center()
        .when(needsScrim, (el) => el.px(4).rounded(2).bg(withAlpha(bar.barBg, 0.88)))
        .when(Boolean(bar.stageWord), (el) => el.child(
          div().font_semibold().text_color(bar.stageColor).child(bar.stageWord),
        ))
        .child(div().text_color(hasChat ? chat.strong : p.bar.lightInk).child(bar.rightTotals))
        .child(
          div().text_color(bar.stageWord ? bar.stageColor : (hasChat ? chat.strong : p.bar.lightInk))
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
    : Math.round(quotaWindowFill(w) * cells);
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

function pickedUsageItems(usage, { showCache = true } = {}) {
  if (!usage || !usage.hasUsage) return [];
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const uncached = num(usage.uncachedInput);
  const cacheRead = num(usage.cacheRead);
  const cacheWrite = num(usage.cacheWrite);
  const totalInput = num(usage.input);
  const output = num(usage.output);
  const cost = num(usage.costUsd);
  const items = [];
  const inTokens = uncached > 0 ? uncached : (cacheRead === 0 && cacheWrite === 0 && totalInput > 0 ? totalInput : 0);
  if (inTokens > 0) items.push({ text: `in ${formatFooterTokens(inTokens)}`, strong: false });
  if (output > 0) items.push({ text: `out ${formatFooterTokens(output)}`, strong: false });
  const cacheTotal = cacheRead + cacheWrite;
  if (showCache && cacheTotal > 0) items.push({ text: `cache ${formatFooterTokens(cacheTotal)}`, strong: false });
  if (cost > 0) items.push({ text: `$${cost < 0.01 ? cost.toFixed(3) : cost.toFixed(2)}`, strong: true });
  return items;
}

function pickPickedSegmentLabel(forms, tokens, availPx, { showCount = true, isFree = false } = {}) {
  if (availPx < 14 || !Array.isArray(forms) || forms.length === 0) return "";
  const charPx = 6.9;
  const padPx = isFree ? 16 : 8;
  const candidates = showCount && tokens > 0
    ? [`${forms[0]} ${formatFooterTokens(tokens)}`, ...forms]
    : forms;
  for (const cand of candidates) {
    if (cand.length * charPx + padPx <= availPx) return cand;
  }
  return "";
}

function renderPickedContextSection(c, mono, { used, window, estimates, usage, widthPx }) {
  const wPx = Math.max(200, Math.floor(Number.isFinite(widthPx) ? widthPx : READ_MAX_W));
  const hasUsed = typeof used === "number" && Number.isFinite(used) && used > 0;
  const stageInfo = contextStageForPercent(used, window);
  const hasWindow = stageInfo.percent !== null;
  const u = typeof used === "number" && Number.isFinite(used) && used >= 0 ? used : 0;
  const pctShown = stageInfo.percent;
  const totalsText = hasWindow ? `${formatFooterTokens(u)}/${formatFooterTokens(window)}` : (hasUsed ? formatFooterTokens(u) : "");
  const usageItems = wPx >= 480 ? pickedUsageItems(usage, { showCache: wPx >= 600 }) : [];

  let stageBadge = null;
  if (stageInfo.stageWord) {
    const isWarn = stageInfo.tone === "warn";
    const isCrit = stageInfo.tone === "crit";
    stageBadge = h_flex().id("fh-footer-stage").flex_none().h(18).px(8)
      .items_center().justify_center().rounded(6)
      .text_size(11.5).font_bold()
      .bg(isCrit ? c.destructiveSoft : (isWarn ? c.warnSoft : c.live))
      .text_color(isCrit ? c.destructive : (isWarn ? c.warnInk : c.liveInk))
      .when(isWarn || isCrit, (el) => el.border_1().border_color(isCrit ? c.destructive : c.warnInk))
      .child(stageInfo.stageWord);
  }

  const metaRow = h_flex().id("fh-footer-context-meta").w_full().min_w(0).h(18).gap(8).items_center()
    .child(div().flex_none().font_semibold().text_color(c.strong).child("context"))
    .when(hasWindow, (el) => el
      .child(div().flex_none().text_color(c.mutedForeground).child(totalsText))
      .child(div().flex_none().font_semibold().text_color(c.strong).child(`${pctShown}%`))
      .when(Boolean(stageBadge), (el2) => el2.child(stageBadge)))
    .when(!hasWindow && hasUsed, (el) => el
      .child(div().flex_none().text_color(c.mutedForeground).child(totalsText))
      .child(div().flex_none().text_color(c.faint).child("window unknown")))
    .when(!hasWindow && !hasUsed, (el) => el
      .child(div().flex_none().text_color(c.faint).child("no context file")))
    .child(div().flex_1().min_w(0))
    .when(usageItems.length > 0, (el) => el.child(
      h_flex().id("fh-footer-usage").flex_none().gap(14).items_center()
        .children(usageItems.map((it) => (
          div().flex_none().whitespace_nowrap()
            .when(it.strong, (x) => x.font_semibold().text_color(c.strong))
            .when(!it.strong, (x) => x.text_color(c.mutedForeground))
            .child(it.text)
        ))),
    ));

  const barTip = hasWindow
    ? `Estimated context breakdown (sys, prompt, assistant, think, tools, free): ${totalsText} (${pctShown}%)`
    : (hasUsed
      ? `Context used: ${totalsText} (window size unknown)`
      : "No context file or context usage available");

  if (!hasWindow) {
    const emptyBar = h_flex().id("fh-footer-context").w_full().h(22).mt(6).px(10)
      .items_center().justify_between()
      .rounded(6).overflow_hidden().bg(c.stage)
      .border_1().border_color(c.borderStrong)
      .font_family(mono).text_size(11)
      .tooltip(barTip)
      .child(div().min_w(0).truncate().text_color(c.faint).child(hasUsed ? "Context window unknown" : "No context data"))
      .when(hasUsed, (el) => el.child(
        div().flex_none().font_semibold().text_color(c.strong).child(totalsText),
      ));
    return v_flex().w_full().min_w(0).child(metaRow).child(emptyBar);
  }

  const weights = reconciledContextWeights(u, window, estimates);
  const widths = allocateHamilton(weights, wPx);
  const sysEst = typeof estimates?.sys === "number" && Number.isFinite(estimates.sys) ? estimates.sys : 0;
  const systemWarning = sysEst >= SYSTEM_PROMPT_WARNING_TOKENS;
  const segSpecs = [
    { key: CONTEXT_SOURCES[0], bg: c.segSys, fg: c.segInk, isFree: false, bold: systemWarning },
    { key: CONTEXT_SOURCES[1], bg: c.segPrompt, fg: c.segInk, isFree: false, bold: false },
    { key: CONTEXT_SOURCES[2], bg: c.segAssistant, fg: c.segInk, isFree: false, bold: false },
    { key: CONTEXT_SOURCES[3], bg: c.segThink, fg: c.segInkThink, isFree: false, bold: false },
    { key: CONTEXT_SOURCES[4], bg: c.segTools, fg: c.segInk, isFree: false, bold: false },
    { key: "free", bg: c.segFree, fg: c.mutedForeground, isFree: true, bold: false },
  ];

  const activeSegs = [];
  for (let i = 0; i < segSpecs.length; i += 1) {
    const slotW = widths[i] ?? 0;
    if (slotW <= 0) continue;
    activeSegs.push({
      ...segSpecs[i],
      forms: CONTEXT_LABELS[i],
      tokens: Math.round(weights[i] ?? 0),
      slotW,
    });
  }

  const showCounts = wPx >= 560;
  const segNodes = activeSegs.map((seg, idx) => {
    const isFirst = idx === 0;
    const isLast = idx === activeSegs.length - 1;
    const gapPx = !isLast ? (seg.slotW >= 3 ? 2 : (seg.slotW === 2 ? 1 : 0)) : 0;
    const renderW = Math.max(1, seg.slotW - gapPx);
    const label = pickPickedSegmentLabel(seg.forms, seg.tokens, renderW, {
      showCount: showCounts,
      isFree: seg.isFree,
    });
    return h_flex().id(`fh-ctx-${seg.key}`).h_full().items_center().overflow_hidden()
      .bg(seg.bg)
      .when(isLast, (el) => el.flex_1().min_w(0))
      .when(!isLast, (el) => el.w(renderW).flex_none().when(gapPx > 0, (g) => g.mr(gapPx)))
      .when(isFirst, (el) => el.rounded_l(6))
      .when(isLast, (el) => el.rounded_r(6))
      .when(seg.isFree, (el) => el.border_1().border_color(c.borderStrong).justify_start().pl(10).pr(4))
      .when(!seg.isFree, (el) => el.justify_center().px(2))
      .when(Boolean(label), (el) => el.child(
        div().whitespace_nowrap().text_size(11).text_color(seg.fg)
          .when(!seg.isFree, (tEl) => (seg.bold ? tEl.font_bold() : tEl.font_semibold()))
          .child(label),
      ));
  });

  const wideTicks = wPx >= 420;
  const tickLblW = wideTicks ? 64 : 30;
  const tickEls = [];
  for (const mk of stageInfo.marks) {
    const x = Math.min(wPx - 2, Math.max(0, Math.round((wPx * mk.percent) / 100)));
    const tc = mk.tone === "plan" ? c.strong : (mk.tone === "warn" ? c.warnInk : c.destructive);
    const lblText = wideTicks ? `${mk.percent}% ${mk.label}` : `${mk.percent}%`;
    const lblLeft = Math.max(0, Math.min(wPx - tickLblW, Math.round(x - tickLblW / 2)));
    tickEls.push(
      h_flex().id(`fh-ctx-m-${mk.percent}`).absolute().top(0).left(Math.max(0, x - 2)).w(5).h(28)
        .items_center().justify_center().bg(c.muted)
        .child(div().w(2).h(26).bg(tc)),
    );
    tickEls.push(
      h_flex().id(`fh-ctx-ml-${mk.percent}`).absolute().top(29).left(lblLeft).w(tickLblW).h(16)
        .items_center().justify_center()
        .child(
          div().whitespace_nowrap().text_size(11).text_color(tc)
            .when(mk.past, (el) => el.font_bold())
            .child(lblText),
        ),
    );
  }

  const barWrap = div().id("fh-footer-context").relative().w_full().h(45).mt(4)
    .font_family(mono).text_size(11)
    .tooltip(barTip)
    .child(
      h_flex().id("fh-footer-context-segs").absolute().top(3).left(0).right(0).h(22)
        .rounded(6).overflow_hidden()
        .children(segNodes),
    )
    .children(tickEls);

  return v_flex().w_full().min_w(0).child(metaRow).child(barWrap);
}

function renderPickedQuotaMeter(c, mono, w, meterW) {
  const isLow = w.level === "low" || w.level === "exhausted";
  const isUnavailable = w.level === "unavailable";
  const isMoney = w.dollars !== undefined;
  const innerW = Math.max(0, meterW - 2);
  const fillW = isUnavailable ? innerW : Math.round(quotaWindowFill(w) * innerW);
  const borderColor = isLow ? c.destructive : c.borderStrong;
  const trackBg = isUnavailable ? c.stage : c.surface;
  const fillBg = isUnavailable ? c.stage : (isLow ? c.meterLow : c.meter);
  const fg = isUnavailable ? c.faint : (isLow ? c.destructive : c.strong);
  const pct = Math.min(100, Math.max(0, Number(w.remaining ?? 0)));
  const text = isUnavailable
    ? `${w.label} n/a`
    : isMoney
      ? String(w.text ?? "")
      : (meterW >= 136 ? `${w.label} ${Math.round(pct)}% left` : `${w.label} ${Math.round(pct)}%`);

  return div().relative().w(meterW).flex_none().h(22).rounded(6).overflow_hidden()
    .border_1().border_color(borderColor).bg(trackBg)
    .when(!isUnavailable && fillW > 0, (el) => el.child(
      div().absolute().top(0).bottom(0).left(0).w(fillW)
        .rounded_l(5).when(fillW >= innerW - 1, (r) => r.rounded_r(5))
        .bg(fillBg),
    ))
    .child(
      h_flex().relative().size_full().px(9).items_center().overflow_hidden()
        .child(
          div().min_w(0).truncate().font_family(mono).text_size(12).font_semibold().text_color(fg)
            .child(text),
        ),
    );
}

function renderPickedQuotaSection(c, mono, { keptQuota, overflow, nowMs, widthPx }) {
  const wPx = Math.max(200, Math.floor(Number.isFinite(widthPx) ? widthPx : READ_MAX_W));
  if (keptQuota.length === 0) {
    return h_flex().id("fh-footer-quota-empty").w_full().min_w(0).h(18).mt(5).gap(10).items_center()
      .child(div().flex_none().font_semibold().text_color(c.mutedForeground).child("quota"))
      .child(
        div().min_w(0).truncate().text_size(11.5).text_color(c.faint)
          .child(overflow > 0 ? `+${overflow} hidden` : "no quota data"),
      );
  }

  const labelChars = Math.max(7, ...keptQuota.map((r) => (r.label?.length ?? 0) + (r.active ? 1 : 0)));
  const labelW = Math.max(72, Math.ceil(labelChars * 7.2) + 6);
  const maxWin = Math.max(1, ...keptQuota.map((r) => (r.state === "error" ? 0 : (Array.isArray(r.windows) ? r.windows.length : 0))));
  const cols = wPx < 480 ? 1 : Math.min(maxWin, wPx >= 640 ? 3 : 2);
  const availForSlots = Math.max(120, wPx - labelW - 10);
  const slotW = Math.floor((availForSlots - (cols - 1) * 10) / cols);
  const showReset = slotW >= 168;
  const meterW = showReset
    ? Math.min(178, Math.max(96, slotW - 84))
    : Math.min(178, Math.max(90, slotW));

  const rowEls = [];
  for (let idx = 0; idx < keptQuota.length; idx += 1) {
    const r = keptQuota[idx];
    const isLast = idx === keptQuota.length - 1;
    const labelText = `${r.label}${r.active ? "*" : ""}`;
    const windows = Array.isArray(r.windows) ? r.windows : [];
    const tip = quotaRowTooltip(r, nowMs);

    if (r.state === "error" || windows.length === 0) {
      rowEls.push(
        h_flex().id(`fh-footer-quota-${r.id}`).w_full().min_w(0).h(22).gap(10).items_center()
          .tooltip(tip)
          .child(div().w(labelW).flex_none().truncate().font_semibold().text_color(c.strong).child(labelText))
          .child(div().flex_1().min_w(0).truncate().font_semibold().text_color(c.destructive).child(r.state === "error" ? "error" : "no windows"))
          .when(Boolean(r.stale), (el) => el.child(div().flex_none().text_size(11).text_color(c.faint).child("stale")))
          .when(isLast && overflow > 0, (el) => el.child(div().flex_none().text_size(11).text_color(c.faint).child(`+${overflow}`))),
      );
      continue;
    }

    const slotEls = windows.slice(0, cols).map((w) => {
      const hasReset = showReset && w && w.level !== "unavailable" && typeof w.resetsAt === "number" && w.resetsAt > nowMs;
      const relStr = hasReset ? formatQuotaRelative(w.resetsAt - nowMs) : "";
      return h_flex().flex_1().min_w(0).gap(10).items_center().overflow_hidden()
        .child(renderPickedQuotaMeter(c, mono, w, meterW))
        .when(showReset, (el) => el.child(
          relStr
            ? h_flex().flex_1().min_w(0).gap(5).items_center().overflow_hidden()
              .child(svg("mods/chat-pane/again.svg").size(13).flex_none().text_color(c.input))
              .child(div().min_w(0).truncate().text_size(12).text_color(c.mutedForeground).child(relStr))
            : div().flex_1().min_w(0),
        ));
    });
    while (slotEls.length < cols) {
      slotEls.push(div().flex_1().min_w(0));
    }
    rowEls.push(
      h_flex().id(`fh-footer-quota-${r.id}`)
        .w_full().min_w(0).h(22).gap(10).items_center()
        .tooltip(tip)
        .child(div().w(labelW).flex_none().truncate().font_semibold().text_color(c.strong).child(labelText))
        .children(slotEls)
        .when(Boolean(r.stale), (el) => el.child(
          div().flex_none().text_size(11).text_color(c.faint).child("stale"),
        ))
        .when(isLast && overflow > 0, (el) => el.child(
          div().flex_none().text_size(11).text_color(c.faint).child(`+${overflow}`),
        )),
    );
  }

  return v_flex().id("fh-footer-quota").w_full().min_w(0).mt(5).gap(5).children(rowEls);
}

function renderPickedOpsFooter(c, mono, {
  nowMs = Date.now(),
  usage = null,
  quotaRows = [],
  footerSettings = null,
  widthPx = READ_MAX_W,
  onWidthChange = null,
}) {
  const wPx = Math.max(200, Math.min(READ_MAX_W, Math.floor(Number.isFinite(widthPx) ? widthPx : READ_MAX_W)));
  const { rows: keptQuota, overflow } = selectFooterQuotaRows(quotaRows, footerSettings);

  let inner = v_flex().id("fh-ops-footer").w_full().max_w(READ_MAX_W).min_w(0)
    .font_family(mono).text_size(12).text_color(c.mutedForeground)
    .child(renderPickedContextSection(c, mono, {
      used: usage?.contextTokens ?? null,
      window: usage?.contextWindow ?? null,
      estimates: usage?.estimates ?? null,
      usage,
      widthPx: wPx,
    }))
    .child(renderPickedQuotaSection(c, mono, {
      keptQuota,
      overflow,
      nowMs,
      widthPx: wPx,
    }));

  if (typeof onWidthChange === "function") {
    inner = inner.on_size_change((size, cx) => {
      if (size?.width) onWidthChange(size.width, cx);
    });
  }

  return h_flex().id("fh-ops-footer-wrap").flex_none().w_full().min_w(0)
    .justify_center().px(24).pt(10).pb(12)
    .bg(c.muted)
    .border_t(1).border_color(c.border)
    .child(inner);
}

/**
 * Ops-footer layout v4 below the composer:
 * - Picked chat themes (`hasChatTokens`): terminal-style context line, segmented context bar
 *   with 60/75/90% marks, and quota meter rows with reset times.
 * - Legacy themes (`tokyo-pill`, `slate-glass`, `obsidian-hairline`): unchanged 4-part layout
 *   (model row, location row, context bar, quota rows).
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
  const c = chatTokens(t);
  if (c.hasChat) {
    return renderPickedOpsFooter(c, mono, {
      nowMs,
      usage,
      quotaRows,
      footerSettings,
      widthPx,
      onWidthChange,
    });
  }
  const p = chatOpsFooterPalette(t);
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
    chat: c,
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
        div().w(labelW).flex_none().whitespace_nowrap().text_color(c.hasChat ? c.strong : p.muted).child(labelText),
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
    .bg(c.hasChat ? c.muted : (m.hairline ? t.chrome : (t.chrome ?? t.surface ?? t.background)))
    .border_t(1).border_color(c.hasChat ? c.border : withAlpha(t.border, 0.72))
    .child(inner);
}
