// GPUI rendering for chat-pane's picked Torch Light Thread layout (ticket 476).
// Shown in chat mode when the active theme provides chat tokens (`hasChatTokens(t)`).
// Uses only chatTokens(t) / theme() colors (no color literals).
// Out of scope (rendered unchanged by folded-view.js): composer, question card body, ops footer.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, TextView } from "gpui-base";
import { hexColor as hex, imagesAsLinks, openExternalUrl } from "../_lib/markdown.js";
import { formatLocationParts } from "../_lib/ops-footer.js";
import { activitySummary, foldToolOutput, formatDuration } from "../_lib/transcript.js";
import { READ_MAX_W, codeCopyText, oneLine, splitBlocks } from "./boxes.js";
import { chatTokens } from "./chat-theme.js";
import { formatHm, formatWhen, shortTip } from "./folded-history.js";
import {
  renderFoldedNotice,
  renderFoldedTurnRow,
  renderFramedTable,
  renderHoverCopyButton,
  renderQuestionCard,
  renderStateMark,
  renderThreadImages,
  splitSentImages,
} from "./folded-view.js";
import { cardOutcomeLabel, cardQuestion, classifyPickedQuestionCard, questionAnswerSummary } from "./question-card.js";
import { formatToolToggleLabel } from "./render.js";
import {
  DIFF_PREVIEW_LINES,
  formatCodeDisplayLine,
  formatHeaderLocation,
  formatHeaderModel,
  formatHeaderState,
  pickedTurnStateMark,
  threadThinkingLabel,
  toolRowMeta,
} from "./thread-format.js";

const RAIL_W = 28;
const RAIL_GAP = 14;
const CONTENT_INSET = RAIL_W + RAIL_GAP;

// --- Header band (.head from take.html) ---

export function renderThreadHeader(t, _mono, {
  target,
  model = null,
  modelProvider = null,
  modelId = null,
  thinkingLevel = null,
  git = null,
  homeDir = null,
  turns = [],
  nowMs = Date.now(),
  workingSince = null,
  sessionStartedAt = null,
  pendingQuestions = 0,
  pendingQuestionTarget = null,
  paneWidth = 960,
  onJumpQuestion = null,
  onTerminal = null,
} = {}) {
  const c = chatTokens(t);
  const narrow = paneWidth > 0 && paneWidth < 680;
  const compact = paneWidth > 0 && paneWidth < 860;
  const agentTitle = target?.agentName ?? target?.name ?? "Agent";
  const modelMeta = formatHeaderModel({
    model,
    modelProvider,
    modelId,
    thinkingLevel,
    agent: target?.agent,
  });
  const cwd = target?.fgCwd ?? target?.cwd ?? null;
  const loc = formatLocationParts({ cwd, homeDir, git });
  const locationLine = formatHeaderLocation(loc, target);
  const state = formatHeaderState(target, turns, { workingSince, sessionStartedAt, nowMs });

  const isErrorState = state.tone === "error";
  const stateDot = state.tone === "live"
    ? div().w(10).h(10).flex_none().rounded_full().bg(c.live).border(1.5).border_color(c.liveLine)
    : div().w(8).h(8).flex_none().rounded_full().bg(
      isErrorState ? c.destructive : (state.tone === "ok" ? c.bandOk : c.bandMuted),
    );
  const stateTextColor = isErrorState ? c.destructive : c.bandForeground;

  return h_flex().id("fh-thread-header").h(56).flex_none().w_full().min_w(0)
    .px(16).gap(compact ? 10 : 12).items_center()
    .bg(c.band).border_b(1).border_color(c.bandLine)
    .text_color(c.bandForeground)
    .child(
      h_flex().w(32).h(32).flex_none().rounded_full().items_center().justify_center()
        .bg(c.secondary)
        .child(svg("mods/chat-pane/sprig.svg").size(21).flex_none().text_color(c.strong)),
    )
    .child(
      v_flex().flex_1().min_w(0).justify_center().gap(1)
        .child(
          h_flex().w_full().min_w(0).items_baseline().gap(8)
            .child(div().flex_none().text_size(15).font_semibold().text_color(c.bandForeground).child(agentTitle))
            .when(Boolean(modelMeta), (el) => el.child(
              div().min_w(0).truncate().text_size(13).font_medium().text_color(c.bandMuted).child(modelMeta),
            )),
        )
        .when(Boolean(locationLine), (el) => el.child(
          div().w_full().min_w(0).truncate().text_size(12).text_color(c.bandMuted).child(locationLine),
        )),
    )
    .child(
      h_flex().id("fh-header-state").flex_none().items_center().gap(7)
        .when(isErrorState, (el) => el.h(26).px(9).rounded_full().bg(c.destructiveSoft).border_1().border_color(c.destructive))
        .child(stateDot)
        .child(div().flex_none().text_size(13).font_medium().text_color(stateTextColor).child(state.label))
        .when(Boolean(state.duration) && !compact, (el) => el.child(
          div().flex_none().text_size(13).font_medium().text_color(stateTextColor).child(state.duration),
        )),
    )
    .when(pendingQuestions > 0, (el) => el.child(
      h_flex().id("fh-header-needs").flex_none().h(28).px(11).items_center().justify_center()
        .rounded_full().bg(c.live).text_color(c.liveInk)
        .text_size(13).font_semibold()
        .when(Boolean(onJumpQuestion), (btn) => btn
          .cursor_pointer()
          .hover((s) => s.bg(c.liveHover))
          .tooltip("Go to the question")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            cx.stop_propagation();
            onJumpQuestion(cx, pendingQuestionTarget);
          }))
        .child(pendingQuestions === 1 ? "1 question" : `${pendingQuestions} questions`),
    ))
    .child(
      h_flex().id("fh-mode-switch").flex_none().p(2).rounded_full().bg(c.bandSoft).items_center()
        .child(
          h_flex().id("fh-mode-chat").flex_none().h(28).px(narrow ? 10 : 12).gap(6)
            .items_center().rounded_full()
            .bg(c.bandOn).text_color(c.strong).text_size(13).font_semibold()
            .when(!compact, (btn) => btn.child(
              svg("mods/chat-pane/chat.svg").size(14).flex_none().text_color(c.strong),
            ))
            .child("Chat"),
        )
        .when(Boolean(onTerminal) && Boolean(target?.address), (el) => el.child(
          h_flex().id("fh-mode-terminal").flex_none().h(28).px(narrow ? 10 : 12).gap(6)
            .items_center().rounded_full()
            .text_color(c.bandMuted).text_size(13)
            .cursor_pointer()
            .hover((s) => s.text_color(c.bandForeground))
            .tooltip("Return to the live terminal in this pane")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => {
              cx.stop_propagation();
              onTerminal(cx);
            })
            .when(!compact, (btn) => btn.child(
              svg("mods/workspace-chrome/terminal.svg").size(14).flex_none(),
            ))
            .child("Terminal"),
        )),
    );
}

// --- Thread rail & row frame (.ev + .node from take.html) ---

function renderRailSegment(c, lineKind, { top, bottom = null, height = null }) {
  if (!lineKind) return null;
  let seg = div().absolute().left(13).top(top);
  if (bottom !== null) seg = seg.bottom(bottom);
  if (height !== null) seg = seg.h(height);
  if (lineKind === "next") {
    return seg.w(2).border_l(2).border_dashed().border_color(c.dash);
  }
  return seg.w(2).bg(lineKind === "live" ? c.liveLine : c.borderStrong);
}

function renderTimelineRow(c, {
  id,
  node,
  nodeTop = 0,
  prevLine = null,
  nextLine = null,
  sep = false,
  isLast = false,
  content,
}) {
  const midY = nodeTop + 14;
  const bottomPad = isLast ? 0 : (sep ? 16 : 4);
  const topSeg = renderRailSegment(c, prevLine, { top: 0, height: midY });
  const botSeg = renderRailSegment(c, nextLine, { top: midY, bottom: 0 });

  return div().id(id).flex().flex_row().items_stretch().w_full().min_w(0).gap(RAIL_GAP)
    .child(
      div().relative().w(RAIL_W).flex_none()
        .when(Boolean(topSeg), (el) => el.child(topSeg))
        .when(Boolean(botSeg), (el) => el.child(botSeg))
        .child(
          h_flex().relative().mt(nodeTop).w(RAIL_W).h(RAIL_W).items_center().justify_center()
            .bg(c.background)
            .child(node),
        ),
    )
    .child(
      v_flex().flex_1().min_w(0).pb(bottomPad)
        .child(content),
    );
}

// --- Assistant Markdown & code block with Copy + line numbers (.md, .block) ---

function threadMarkdownStyle(t) {
  const c = chatTokens(t);
  return {
    foreground: hex(c.foreground),
    muted_foreground: hex(c.mutedForeground),
    link: hex(c.select),
    selection: hex(c.selection),
    code_background: hex(c.code),
    border: hex(c.codeEdge),
    heading_color: hex(c.strong),
    heading_sizes: [20, 18.5, 17, 15.5, 15, 14],
    heading_weight: 600,
    inline_code_color: hex(c.strong),
    inline_code_background: hex(c.accent),
    paragraph_gap: 10,
    code_block_radius: 12,
    code_block_border: 1,
    code_block_padding_x: 14,
    code_text_size: 13,
    code_line_height: 1.65,
  };
}

function renderThreadProse(t, text, id) {
  if (typeof text !== "string" || !text.trim()) return null;
  return TextView.markdown(id, imagesAsLinks(text), threadMarkdownStyle(t))
    .w_full().min_w(0).py(1)
    .text_size(15).line_height(1.65)
    .selectable(true)
    .on_link_click((url, cx) => openExternalUrl(url, cx));
}

export function renderThreadCodeBox(t, mono, block, id, fullMessageText, {
  copiedId = null,
  onCopy = null,
  onOpenMenu = null,
  isLastBlock = false,
} = {}) {
  const c = chatTokens(t);
  const codeText = codeCopyText(block);
  const lines = codeText.split("\n");
  const gutterW = Math.max(44, (String(lines.length).length + 1) * 8 + 16);
  const isCopied = copiedId === id;
  const copyColor = isCopied ? c.addInk : c.accentForeground;

  let box = v_flex().id(id).w_full().min_w(0).mt(10).mb(isLastBlock ? 2 : 10).overflow_hidden()
    .rounded(12).border_1().border_color(c.codeEdge).bg(c.code)
    .child(
      h_flex().w_full().min_h(36).pl(14).pr(6).gap(12).items_center().justify_between()
        .bg(c.codeBand)
        .child(
          div().flex_1().min_w(0).truncate().font_family(mono).text_size(12)
            .text_color(c.mutedForeground)
            .child(block.lang || "code"),
        )
        .when(Boolean(onCopy), (el) => el.child(
          h_flex().id(`${id}-copy`).flex_none().h(28).px(9).gap(5).items_center()
            .rounded(9)
            .text_size(12).font_medium().text_color(copyColor)
            .cursor_pointer()
            .hover((s) => s.bg(c.secondary).text_color(c.strong))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => {
              cx.stop_propagation();
              onCopy(id, codeText, cx);
            })
            .child(
              svg(isCopied ? "mods/workspace-chrome/check.svg" : "mods/chat-pane/copy.svg")
                .size(14).flex_none().text_color(copyColor),
            )
            .child(isCopied ? "Copied" : "Copy"),
        )),
    )
    .child(
      v_flex().w_full().min_w(0).py(9)
        .children(lines.map((line, idx) => (
          h_flex().w_full().min_w(0).items_start().pr(18)
            .child(
              div().w(gutterW).flex_none().pr(14).text_right()
                .font_family(mono).text_size(13).line_height(1.65)
                .text_color(c.lineNo)
                .child(String(idx + 1)),
            )
            .child(
              div().flex_1().min_w(0).whitespace_normal()
                .font_family(mono).text_size(13).line_height(1.65)
                .text_color(c.foreground)
                .child(formatCodeDisplayLine(line)),
            )
        ))),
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

function renderThreadMarkdown(t, mono, fm, text, idPrefix, width, {
  copiedId = null,
  onCopy = null,
  onOpenMenu = null,
} = {}) {
  if (typeof text !== "string" || !text.trim()) return null;
  const blocks = splitBlocks(text);
  if (blocks.length === 1 && blocks[0].k === "md") {
    return renderThreadProse(t, blocks[0].text, `${idPrefix}-0`);
  }
  const children = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i];
    if (b.k === "code") {
      children.push(renderThreadCodeBox(t, mono, b, `${idPrefix}-k${i}`, text, {
        copiedId,
        onCopy,
        onOpenMenu,
        isLastBlock: i === blocks.length - 1,
      }));
    } else if (b.k === "table") {
      const c = chatTokens(t);
      children.push(renderFramedTable(t, fm, b, `${idPrefix}-t${i}`, width, null, {
        headLinkColor: hex(c.accentForeground),
      }));
    } else {
      const p = renderThreadProse(t, b.text, `${idPrefix}-${i}`);
      if (p) children.push(p);
    }
  }
  return v_flex().w_full().min_w(0).children(children);
}

// --- Edit diff block (.block.diff from take.html) ---

function formatDiffFooterLabel({
  totalBody,
  shownBody,
  canToggle,
  expanded,
  isPartial,
  omittedLines,
}) {
  if (canToggle) {
    if (!expanded) {
      const remaining = Math.max(0, totalBody - shownBody);
      if (isPartial && omittedLines > 0) {
        return `\u2026 (${remaining} more diff lines, ${omittedLines} omitted, click to expand)`;
      }
      if (isPartial) {
        return `\u2026 (${remaining} more diff lines, truncated at limit, click to expand)`;
      }
      return `\u2026 (${remaining} more diff lines, click to expand)`;
    }
    if (isPartial && omittedLines > 0) {
      return `\u25be (showing ${totalBody} diff lines, ${omittedLines} omitted, click to fold)`;
    }
    if (isPartial) {
      return `\u25be (showing ${totalBody} diff lines, truncated at limit, click to fold)`;
    }
    return `\u25be (showing ${totalBody} diff lines, click to fold)`;
  }
  if (isPartial) {
    if (omittedLines > 0) {
      return `\u2026 (partial diff: showing ${totalBody} lines, ${omittedLines} omitted)`;
    }
    return "\u2026 (partial diff: output truncated at display limit)";
  }
  return null;
}

export function renderThreadDiffBox(t, mono, diff, item, {
  disclosureKey = null,
  expanded = false,
  onToggleExpand = null,
} = {}) {
  const c = chatTokens(t);
  const key = disclosureKey || item.itemKey;
  const allLines = Array.isArray(diff.lines) ? diff.lines : [];
  let totalBody = 0;
  for (const l of allLines) {
    if (l.kind !== "file") totalBody += 1;
  }
  const canToggle = totalBody > DIFF_PREVIEW_LINES;
  let shown = allLines;
  let shownBody = totalBody;
  if (canToggle && !expanded) {
    shown = [];
    shownBody = 0;
    for (let i = 0; i < allLines.length; i += 1) {
      const l = allLines[i];
      if (l.kind === "file") {
        // Avoid trailing orphaned file header when preview limit is reached.
        if (shownBody >= DIFF_PREVIEW_LINES) break;
        shown.push(l);
      } else {
        if (shownBody >= DIFF_PREVIEW_LINES) break;
        shown.push(l);
        shownBody += 1;
      }
    }
  }

  let maxNo = 0;
  for (const l of shown) {
    if (typeof l.lineNo === "number" && l.lineNo > maxNo) maxNo = l.lineNo;
  }
  const hasLineNumbers = maxNo > 0;
  const digits = Math.max(2, String(maxNo || 1).length);
  const gutterW = Math.max(44, digits * 8 + 20);
  const startsWithFile = shown.length > 0 && shown[0].kind === "file";
  const rawTarget = oneLine(item?.arg);
  const singleFileHeader = !startsWithFile
    && Array.isArray(diff.files)
    && diff.files.length === 1
    && (!rawTarget || (rawTarget !== diff.files[0] && !rawTarget.endsWith(`/${diff.files[0]}`)))
    ? diff.files[0]
    : null;
  const isPartial = Boolean(diff.truncated || item?.truncated);
  const omittedLines = typeof diff.omittedLines === "number" && diff.omittedLines > 0 ? diff.omittedLines : 0;
  const footerLabel = formatDiffFooterLabel({
    totalBody,
    shownBody,
    canToggle,
    expanded,
    isPartial,
    omittedLines,
  });

  return v_flex().id(`fh-diff-${key}`).w_full().min_w(0).mt(6).overflow_hidden()
    .rounded(12).border_1().border_color(c.codeEdge).bg(c.code)
    .pt((startsWithFile || singleFileHeader) ? 0 : 9).pb(9)
    .when(Boolean(singleFileHeader), (el) => el.child(
      h_flex().w_full().min_w(0).px(14).py(5)
        .border_b(1).border_color(c.codeEdge).bg(c.codeBand)
        .child(
          div().flex_1().min_w(0).truncate().font_family(mono).text_size(12).font_medium()
            .text_color(c.strong)
            .child(singleFileHeader),
        ),
    ))
    .children(shown.map((line, idx) => {
      if (line.kind === "file") {
        return h_flex().w_full().min_w(0).px(14).py(5)
          .when(idx > 0, (el) => el.mt(6).border_t(1).border_color(c.codeEdge))
          .border_b(1).border_color(c.codeEdge)
          .bg(c.codeBand)
          .child(
            div().flex_1().min_w(0).truncate().font_family(mono).text_size(12).font_medium()
              .text_color(c.strong)
              .child(line.text),
          );
      }
      const isMeta = line.kind === "meta";
      const isAdd = line.kind === "add";
      const isDel = line.kind === "del";
      const rowBg = isAdd ? c.add : (isDel ? c.del : null);
      const numColor = isAdd ? c.addInk : (isDel ? c.delInk : c.lineNo);
      const signColor = isAdd ? c.addInk : (isDel ? c.delInk : c.faint);
      const textColor = isMeta ? c.mutedForeground : c.foreground;
      return h_flex().w_full().min_w(0).items_start().pr(18)
        .when(!hasLineNumbers, (el) => el.pl(14))
        .when(Boolean(rowBg), (el) => el.bg(rowBg))
        .when(hasLineNumbers, (el) => el.child(
          div().w(gutterW).flex_none().pr(12).text_right()
            .font_family(mono).text_size(13).line_height(1.65)
            .text_color(numColor)
            .child(line.lineNo !== null ? String(line.lineNo) : ""),
        ))
        .child(
          div().w(18).flex_none()
            .font_family(mono).text_size(13).line_height(1.65).font_bold()
            .text_color(signColor)
            .child(line.sign === " " ? "\u00a0" : line.sign),
        )
        .child(
          div().flex_1().min_w(0).whitespace_normal()
            .font_family(mono).text_size(13).line_height(1.65)
            .text_color(textColor)
            .child(formatCodeDisplayLine(line.text)),
        );
    }))
    .when(Boolean(footerLabel), (el) => el.child(
      div().id(`fh-diff-toggle-${key}`).w_full().px(14).pt(6)
        .font_family(mono).text_size(12)
        .text_color(canToggle ? c.accentForeground : c.faint)
        .when(canToggle && Boolean(onToggleExpand), (btn) => btn
          .cursor_pointer().hover((s) => s.text_color(c.strong))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            cx.stop_propagation();
            onToggleExpand(key, cx);
          }))
        .child(footerLabel),
    ));
}

// --- User bubble (.ask), its images, and queued bubble (.queued) ---

function renderPickedUserBubble(t, fm, {
  rowId,
  hoverId,
  copyKey,
  text,
  statusLabel = null,
  colWidth = READ_MAX_W,
  hoveredId = null,
  copiedId = null,
  resolveImage = null,
  onHoverMessage = null,
  onCopy = null,
  onOpenMenu = null,
} = {}) {
  const c = chatTokens(t);
  const bubbleMaxW = Math.max(200, Math.round(colWidth * 0.78));
  const { shownText, images } = splitSentImages(text, resolveImage);
  const lines = shownText ? shownText.split("\n") : [];
  const isHovered = hoveredId === hoverId;
  const isCopied = copiedId === copyKey;
  const imagesNode = renderThreadImages(t, fm, images, rowId, colWidth);

  let bubble = lines.length > 0
    ? v_flex().id(`${rowId}-bubble`).max_w(bubbleMaxW).min_w(0).overflow_hidden()
      .px(18).py(9).gap(2)
      .rounded(22).bg(c.secondary)
      .children(lines.map((line) => (
        div().min_w(0).whitespace_normal()
          .text_size(15).line_height(1.55).text_color(c.strong)
          .child(line || " ")
      )))
    : null;

  if (bubble && onOpenMenu) {
    bubble = bubble.on_mouse_down("right", (event, cx) => {
      cx.stop_propagation();
      onOpenMenu([{ label: "Copy message", text: shownText }], event);
    });
  }

  let row = v_flex().id(rowId).w_full().min_w(0).pb(16).items_end().gap(4)
    .when(Boolean(bubble), (rowEl) => rowEl.child(
      h_flex().w_full().min_w(0).justify_end().items_end().gap(6)
        .when(Boolean(onCopy), (el) => el.child(
          renderHoverCopyButton(t, fm, {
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
    .when(Boolean(statusLabel), (el) => el.child(
      div().id(`${rowId}-status`).text_size(12).text_color(c.faint).child(statusLabel),
    ));

  if (onHoverMessage) {
    row = row.on_hover((hovered, cx) => onHoverMessage(hoverId, hovered, cx));
  }
  return row;
}

function renderPickedQueuedContent(t, fm, row, {
  colWidth = READ_MAX_W,
  hoveredId = null,
  copiedId = null,
  resolveImage = null,
  onHoverMessage = null,
  onCopy = null,
  onOpenMenu = null,
} = {}) {
  const c = chatTokens(t);
  const bubbleMaxW = Math.max(200, Math.round(colWidth * 0.78));
  const { shownText, images } = splitSentImages(row.text, resolveImage);
  const lines = shownText ? shownText.split("\n") : [];
  const imagesNode = renderThreadImages(t, fm, images, row.rowId, colWidth);
  const isHovered = hoveredId === row.hoverId;
  const isCopied = copiedId === row.copyKey;
  const isSending = row.status === "sending";
  const showQueuedMark = row.showQueuedMark !== false;

  let bubble = lines.length > 0
    ? v_flex().id(`${row.rowId}-bubble`).max_w(bubbleMaxW).min_w(0).overflow_hidden()
      .px(18).py(9).gap(2)
      .rounded(22).bg(c.background)
      .border(1.5).border_dashed().border_color(c.input)
      .children(lines.map((line) => (
        div().min_w(0).whitespace_normal()
          .text_size(15).line_height(1.55).text_color(c.foreground)
          .child(line || " ")
      )))
    : null;

  if (bubble && onOpenMenu) {
    bubble = bubble.on_mouse_down("right", (event, cx) => {
      cx.stop_propagation();
      onOpenMenu([{ label: "Copy message", text: shownText }], event);
    });
  }

  let wrap = v_flex().id(row.rowId).w_full().min_w(0).pt(4).items_end().gap(5)
    .when(Boolean(bubble), (wrapEl) => wrapEl.child(
      h_flex().w_full().min_w(0).justify_end().items_end().gap(6)
        .when(Boolean(onCopy), (el) => el.child(
          renderHoverCopyButton(t, fm, {
            id: `${row.rowId}-copy`,
            copyKey: row.copyKey,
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
    .when(isSending || showQueuedMark, (el) => el.child(
      h_flex().id(`${row.rowId}-status`).flex_none().gap(4).items_center()
        .child(div().text_size(12).font_semibold().text_color(c.strong).child(isSending ? "Sending\u2026" : "Queued"))
        .when(!isSending && showQueuedMark, (cap) => cap.child(
          div().text_size(12).text_color(c.faint).child("starts after this turn"),
        )),
    ));

  if (onHoverMessage) {
    wrap = wrap.on_hover((hovered, cx) => onHoverMessage(row.hoverId, hovered, cx));
  }
  return wrap;
}

// --- Thinking row (.ev + think.svg + details) ---

function renderPickedThinkingRow(t, row, {
  isOpen = false,
  working = false,
  onToggleThinking = null,
  onOpenMenu = null,
} = {}) {
  const c = chatTokens(t);
  const item = row.item;
  const disclosureKey = row.disclosureKey || item.itemKey;
  const label = threadThinkingLabel(item, { working });
  const preview = item.preview || oneLine(item.text);
  const tip = preview ? `${label}\n${shortTip(preview, 96)}` : label;

  let summary = h_flex().id(`fh-think-head-${disclosureKey}`).min_w(0)
    .min_h(28).ml(-8).px(8).py(2).gap(8).items_center()
    .rounded(9)
    .tooltip(tip)
    .child(div().flex_none().text_size(13).font_semibold().text_color(c.strong).child(label))
    .when(Boolean(preview), (el) => el.child(
      div().flex_1().min_w(0).truncate().text_size(13).text_color(c.mutedForeground).child(preview),
    ))
    .when(!preview, (el) => el.child(div().flex_1().min_w(0)))
    .child(
      svg(isOpen ? "mods/workspace-chrome/chevron-down.svg" : "mods/workspace-chrome/chevron-right.svg")
        .size(14).flex_none().text_color(c.faint),
    );

  if (onToggleThinking) {
    summary = summary.cursor_pointer()
      .hover((s) => s.bg(c.muted).text_color(c.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        onToggleThinking(disclosureKey, cx);
      });
  }

  let body = null;
  if (isOpen) {
    const lines = String(item.text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
    body = v_flex().id(`fh-think-body-${disclosureKey}`).w_full().max_w(560).min_w(0)
      .pt(6).pb(2).gap(2)
      .children(lines.map((line) => (
        div().w_full().min_w(0).whitespace_normal()
          .text_size(14).line_height(1.6).text_color(c.mutedForeground)
          .child(line || " ")
      )));
    if (onOpenMenu) {
      body = body.on_mouse_down("right", (event, cx) => {
        cx.stop_propagation();
        onOpenMenu([{ label: "Copy thinking", text: item.text }], event);
      });
    }
  }

  const content = v_flex().w_full().min_w(0)
    .child(summary)
    .when(Boolean(body), (el) => el.child(body));

  return renderTimelineRow(c, {
    id: `fh-think-${disclosureKey}`,
    node: svg("mods/chat-pane/think.svg").size(16).flex_none().text_color(c.faint),
    prevLine: row.prevLine,
    nextLine: row.nextLine,
    sep: row.sep,
    isLast: row.isLast,
    content,
  });
}

// --- Tool row (Read, Edit with diff, Bash, Running with spinning node, Interrupted) ---

function renderPickedToolRow(t, mono, row, {
  nowMs = Date.now(),
  openCalls = null,
  closedRunningTools = null,
  expandedTools = null,
  onToggleCall = null,
  onToggleToolOutput = null,
  onOpenMenu = null,
} = {}) {
  const c = chatTokens(t);
  const item = row.item;
  const disclosureKey = row.disclosureKey || item.itemKey;
  const isInterrupted = Boolean(row.isInterrupted);
  const isUnresolved = Boolean(row.isUnresolved);
  const noResult = item?.status !== "ok" && item?.status !== "error";
  const rowRunning = row.isRunning !== undefined ? Boolean(row.isRunning) : (noResult && !isInterrupted && !isUnresolved);
  const runningHasOutput = rowRunning && Boolean(item.output);
  const isOpen = runningHasOutput
    ? !closedRunningTools?.has(disclosureKey)
    : Boolean(openCalls?.has(disclosureKey));

  const meta = toolRowMeta(item, {
    nowMs,
    interrupted: isInterrupted,
    unresolved: isUnresolved,
    parseDiff: isOpen,
  });

  const hasDiffCounts = meta.diff.added > 0 || meta.diff.removed > 0;
  const partialTail = [
    meta.diff.truncated ? "partial" : "",
    meta.durationText,
  ].filter(Boolean).join(", ");
  const plainMeta = [meta.lineCountText, meta.durationText].filter(Boolean).join(", ");
  const tip = shortTip(`${meta.verb} ${meta.target}`, 96);

  let summary = h_flex().id(`fh-tool-head-${disclosureKey}`).min_w(0)
    .min_h(28).ml(-8).px(8).py(2).gap(8).items_center()
    .rounded(9)
    .tooltip(tip)
    .child(div().flex_none().text_size(13).font_semibold().text_color(c.strong).child(meta.verb))
    .when(Boolean(meta.target), (el) => el.child(
      div().flex_1().min_w(0).truncate().font_family(mono).text_size(13)
        .text_color(c.mutedForeground)
        .child(meta.target),
    ))
    .when(!meta.target, (el) => el.child(div().flex_1().min_w(0)))
    .child(
      h_flex().flex_none().pl(8).gap(4).items_center()
        .when(meta.isError, (el) => el.child(
          div().text_size(12).font_semibold().text_color(c.destructive).child("failed"),
        ))
        .when(meta.isInterrupted, (el) => el.child(
          div().text_size(12).font_semibold().text_color(c.warnInk).child("interrupted"),
        ))
        .when(meta.isUnresolved, (el) => el.child(
          div().text_size(12).text_color(c.faint).child("no result"),
        ))
        .when(hasDiffCounts, (el) => el
          .when(meta.diff.added > 0, (a) => a.child(
            div().text_size(12).font_semibold().text_color(c.addInk).child(`+${meta.diff.added}`),
          ))
          .when(meta.diff.removed > 0, (d) => d.child(
            div().text_size(12).font_semibold().text_color(c.delInk).child(`\u2212${meta.diff.removed}`),
          ))
          .when(Boolean(partialTail), (dur) => dur.child(
            div().text_size(12).text_color(c.faint).child(
              meta.diff.truncated ? ` (${partialTail})` : `, ${partialTail}`,
            ),
          )))
        .when(!hasDiffCounts && Boolean(plainMeta), (el) => el.child(
          div().text_size(12).text_color(c.faint).child(
            meta.isError || meta.isInterrupted || meta.isUnresolved ? `, ${plainMeta}` : plainMeta,
          ),
        )),
    )
    .child(
      svg(isOpen ? "mods/workspace-chrome/chevron-down.svg" : "mods/workspace-chrome/chevron-right.svg")
        .size(14).flex_none().text_color(c.faint),
    );

  if (onToggleCall) {
    summary = summary.cursor_pointer()
      .hover((s) => s.bg(c.muted).text_color(c.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        onToggleCall(disclosureKey, cx, { runningHasOutput });
      });
  }

  let body = null;
  if (isOpen) {
    if (meta.diff.isDiff) {
      const diffCard = renderThreadDiffBox(t, mono, meta.diff, item, {
        disclosureKey,
        expanded: Boolean(expandedTools?.has(disclosureKey)),
        onToggleExpand: onToggleToolOutput,
      });
      if (meta.diff.plainLines && meta.diff.plainLines.length > 0) {
        const plainBox = v_flex().id(`fh-diff-plain-${disclosureKey}`).w_full().min_w(0)
          .mt(4).mb(4).px(12).py(6).gap(1).rounded(9).bg(c.code)
          .children(meta.diff.plainLines.map((line) => (
            div().w_full().min_w(0).whitespace_normal()
              .font_family(mono).text_size(13).line_height(1.6)
              .text_color(c.mutedForeground)
              .child(formatCodeDisplayLine(line))
          )));
        body = v_flex().w_full().min_w(0).child(diffCard).child(plainBox);
      } else {
        body = diffCard;
      }
    } else if (meta.isRunning) {
      const folded = foldToolOutput(item.output, {
        expanded: Boolean(expandedTools?.has(disclosureKey)),
        totalLines: item.totalLines,
        truncated: item.truncated,
      });
      body = v_flex().id(`fh-tool-out-${disclosureKey}`).w_full().min_w(0).mt(3).gap(1)
        .when(folded.visibleLines.length > 0, (el) => el.children(
          folded.visibleLines.map((line) => (
            div().w_full().min_w(0).whitespace_normal()
              .font_family(mono).text_size(13).line_height(1.6)
              .text_color(c.mutedForeground)
              .child(formatCodeDisplayLine(line))
          )),
        ))
        .when(folded.visibleLines.length === 0, (el) => el.child(
          div().font_family(mono).text_size(13).line_height(1.6).text_color(c.faint).child("Running\u2026"),
        ));
    } else {
      const folded = foldToolOutput(item.output, {
        expanded: Boolean(expandedTools?.has(disclosureKey)),
        totalLines: item.totalLines,
        truncated: item.truncated,
      });
      const toggleLabel = formatToolToggleLabel(folded);
      body = v_flex().id(`fh-tool-out-${disclosureKey}`).w_full().min_w(0)
        .mt(4).mb(4).px(12).py(6).gap(1).rounded(9)
        .bg(meta.isError ? c.destructiveSoft : c.code)
        .when(folded.visibleLines.length > 0, (el) => el.children(
          folded.visibleLines.map((line) => (
            div().w_full().min_w(0).whitespace_normal()
              .font_family(mono).text_size(13).line_height(1.6)
              .text_color(meta.isError ? c.destructive : c.mutedForeground)
              .child(formatCodeDisplayLine(line))
          )),
        ))
        .when(folded.visibleLines.length === 0, (el) => el.child(
          div().font_family(mono).text_size(12.5).text_color(c.faint).child(
            meta.isInterrupted
              ? "Interrupted before a result."
              : (meta.isUnresolved ? "No result recorded." : "(no output)"),
          ),
        ))
        .when(Boolean(toggleLabel), (el) => el.child(
          div().id(`fh-tool-more-${disclosureKey}`).pt(4)
            .font_family(mono).text_size(12)
            .text_color(meta.isError ? c.destructive : c.accentForeground)
            .when(folded.canToggle && Boolean(onToggleToolOutput), (btn) => btn
              .cursor_pointer()
              .hover((s) => s.text_color(c.strong))
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => {
                cx.stop_propagation();
                onToggleToolOutput(disclosureKey, cx);
              }))
            .child(toggleLabel),
        ));
    }
    const copyOut = typeof item.diff === "string" && item.diff ? item.diff : item.output;
    if (body && copyOut && onOpenMenu) {
      body = body.on_mouse_down("right", (event, cx) => {
        cx.stop_propagation();
        onOpenMenu([{ label: "Copy output", text: copyOut }], event);
      });
    }
  }

  const node = meta.isRunning
    ? h_flex().w(24).h(24).rounded_full().items_center().justify_center().bg(c.run)
      .child(svg("mods/chat-pane/arc.svg").size(16).flex_none().text_color(c.live).spin(900))
    : svg(meta.icon).size(16).flex_none().text_color(
      meta.isError ? c.destructive : (meta.isInterrupted ? c.warnInk : c.faint),
    );

  const content = v_flex().w_full().min_w(0)
    .child(summary)
    .when(Boolean(body), (el) => el.child(body));

  return renderTimelineRow(c, {
    id: `fh-tool-${disclosureKey}`,
    node,
    prevLine: row.prevLine,
    nextLine: row.nextLine,
    sep: row.sep,
    isLast: row.isLast,
    content,
  });
}

// --- Working row (.ev.sep.next with .tip node) ---

function renderPickedWorkingRow(t, mono, row, {
  nowMs = Date.now(),
  workingSince = null,
  pulseOn = true,
  reduceMotion = false,
} = {}) {
  const c = chatTokens(t);
  const turn = row.turn ?? { startedAt: workingSince ?? nowMs, endedAt: nowMs, steps: [] };
  const summary = activitySummary(turn, { working: true, nowMs, fallbackStartMs: workingSince });
  const dur = formatDuration(summary.seconds).replace(/\s+([ms])\b/g, "$1");
  const stepText = summary.lastStep ? summary.lastStep.replace(/^last step:\s*/, "") : null;
  const dotOpacity = reduceMotion ? 1 : (pulseOn ? 1 : 0.45);

  const node = div().id(`fh-work-tip-${row.id}`).w(14).h(14).rounded_full()
    .bg(c.live).border(2).border_color(c.liveLine)
    .opacity(dotOpacity)
    .transition("opacity", { duration: 850, easing: "ease-in-out" });

  const content = h_flex().min_h(28).w_full().min_w(0).items_center().gap(8)
    .child(div().flex_none().text_size(14).font_medium().text_color(c.strong).child("Working"))
    .child(div().flex_none().font_family(mono).text_size(12).text_color(c.faint).child(dur))
    .when(Boolean(stepText), (el) => el
      .child(div().flex_none().text_size(12).text_color(c.faint).child("\u00b7"))
      .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(12).text_color(c.faint).child(stepText)));

  return renderTimelineRow(c, {
    id: `fh-working-${row.id}`,
    node,
    prevLine: row.prevLine,
    nextLine: row.nextLine,
    sep: row.sep,
    isLast: row.isLast,
    content,
  });
}

// --- Master flat row renderer for the picked layout ---

export function renderPickedThreadRow(t, mono, fm, row, {
  agentName = "Claude Code",
  colWidth = READ_MAX_W,
  generation = 0,
  nowMs = Date.now(),
  working = false,
  workingSince = null,
  openCalls = null,
  closedRunningTools = null,
  openThinking = null,
  openQuestions = null,
  expandedTools = null,
  hoveredId = null,
  copiedId = null,
  pulseOn = true,
  reduceMotion = false,
  questionCtx = null,
  resolveImage = null,
  sent = null,
  onToggleTurn = null,
  onToggleCall = null,
  onToggleThinking = null,
  onToggleQuestion = null,
  onToggleToolOutput = null,
  onHoverMessage = null,
  onCopy = null,
  onOpenMenu = null,
} = {}) {
  const c = chatTokens(t);
  const contentWidth = Math.max(220, colWidth - CONTENT_INSET);

  switch (row.kind) {
    case "notice":
      return div().w_full().min_w(0).py(4).child(renderFoldedNotice(t, fm, row.entry));

    case "folded_turn": {
      const mark = pickedTurnStateMark(row.entry, {
        isLatest: row.isLatest,
        working,
        turnClosed: Boolean(row.turnClosed),
        turnInterrupted: Boolean(row.turnInterrupted),
        nowMs,
      });
      return div().w_full().min_w(0).pb(2).child(renderFoldedTurnRow(t, mono, fm, row.entry, {
        isLatest: row.isLatest,
        working,
        nowMs,
        colors: null,
        stateMark: mark,
        sent,
        onToggleTurn,
      }));
    }

    case "older_head": {
      const { turn } = row.entry;
      const mark = pickedTurnStateMark(row.entry, {
        isLatest: false,
        working,
        turnClosed: row.turnClosed !== false,
        turnInterrupted: Boolean(row.turnInterrupted),
        nowMs,
      });
      const when = formatWhen(turn.startedAt, nowMs);
      return h_flex().id(`fh-open-head-${turn.id}`).w_full().min_w(0)
        .mt(6).mb(6).h(26).px(6).gap(6).items_center()
        .rounded(9).cursor_pointer()
        .hover((s) => s.bg(c.muted))
        .tooltip("Click to fold back to one line")
        .when(Boolean(onToggleTurn), (el) => el.on_click((_e, cx) => onToggleTurn(turn.id, false, cx)))
        .child(svg("mods/workspace-chrome/chevron-down.svg").size(12).flex_none().text_color(c.faint))
        .child(div().flex_none().font_family(mono).text_size(11.5).text_color(c.faint).child(when ? `Earlier \u00b7 ${when}` : "Earlier turn"))
        .child(div().flex_1().min_w(0))
        .child(renderStateMark(t, mono, fm, mark));
    }

    case "user":
      return renderPickedUserBubble(t, fm, {
        rowId: row.rowId || `fh-user-${row.turn.id}`,
        hoverId: row.hoverId || `user:${row.turn.id}`,
        copyKey: row.copyKey || `copy-user-${row.turn.id}`,
        text: row.text,
        statusLabel: row.isPending && row.status === "sending" ? "Sending\u2026" : null,
        colWidth,
        hoveredId,
        copiedId,
        resolveImage,
        onHoverMessage,
        onCopy,
        onOpenMenu,
      });

    case "hc": {
      const noteHoverId = `hc:${row.turn.id}`;
      const noteCopyKey = `copy-hc-${row.turn.id}`;
      const noteMd = renderThreadMarkdown(t, mono, fm, row.text, `fh-hc-g${generation}-${row.turn.id}`, Math.max(200, colWidth - 16), {
        copiedId,
        onCopy,
        onOpenMenu,
      });
      let block = v_flex().id(`fh-hc-${row.turn.id}`).w_full().min_w(0).mb(14).pl(12).py(4).gap(4)
        .border_l(2).border_color(c.borderStrong)
        .child(
          h_flex().w_full().min_w(0).items_center().justify_between().gap(8)
            .child(div().min_w(0).truncate().font_family(mono).text_size(11.5).text_color(c.faint).child(`\u21b3 ${row.sender.fullLabel}`))
            .when(Boolean(onCopy), (el) => el.child(
              renderHoverCopyButton(t, fm, {
                id: `fh-hc-copy-${row.turn.id}`,
                copyKey: noteCopyKey,
                text: row.text,
                visible: hoveredId === noteHoverId,
                copied: copiedId === noteCopyKey,
                showLabel: false,
                onCopy,
              }),
            )),
        )
        .child(noteMd ?? div().w_full().min_w(0).whitespace_normal().text_size(14).line_height(1.6).text_color(c.mutedForeground).child(row.text));
      if (onHoverMessage) {
        block = block.on_hover((hovered, cx) => onHoverMessage(noteHoverId, hovered, cx));
      }
      if (onOpenMenu) {
        block = block.on_mouse_down("right", (event, cx) => {
          cx.stop_propagation();
          onOpenMenu([{ label: "Copy message", text: row.text }], event);
        });
      }
      return block;
    }

    case "agent_head": {
      const hm = formatHm(row.turn?.startedAt);
      const mark = h_flex().w(28).h(28).rounded_full().items_center().justify_center()
        .bg(c.secondary)
        .child(svg("mods/chat-pane/sprig.svg").size(19).flex_none().text_color(c.strong));
      const content = h_flex().h(28).w_full().min_w(0).items_center().gap(8)
        .child(div().flex_none().text_size(15).font_semibold().text_color(c.strong).child(agentName))
        .when(Boolean(hm), (el) => el.child(
          div().flex_none().text_size(12).text_color(c.faint).child(hm),
        ));
      return renderTimelineRow(c, {
        id: `fh-head-${row.turn.id}`,
        node: mark,
        prevLine: row.prevLine,
        nextLine: row.nextLine,
        sep: row.sep,
        isLast: row.isLast,
        content,
      });
    }

    case "thinking":
      return renderPickedThinkingRow(t, row, {
        isOpen: Boolean(openThinking?.has(row.disclosureKey || row.item.itemKey)),
        working: row.isLatest && working && row.isLast,
        onToggleThinking,
        onOpenMenu,
      });

    case "tool":
      return renderPickedToolRow(t, mono, row, {
        nowMs,
        openCalls,
        closedRunningTools,
        expandedTools,
        onToggleCall,
        onToggleToolOutput,
        onOpenMenu,
      });

    case "text":
    case "reply": {
      const idPrefix = row.kind === "text"
        ? `fh-md-g${generation}-${row.item?.itemKey || `${row.turn.id}-${row.index}`}`
        : `fh-md-g${generation}-${row.turn.id}-reply`;
      const md = renderThreadMarkdown(t, mono, fm, row.text, idPrefix, contentWidth, {
        copiedId,
        onCopy,
        onOpenMenu,
      });
      if (!md) return null;
      const replyHoverId = `reply:${row.id}`;
      const replyCopyKey = `copy-reply-${row.id}`;
      let wrap = v_flex().id(`fh-reply-${row.id}`).w_full().min_w(0).gap(1)
        .child(md)
        .when(Boolean(onCopy), (el) => el.child(
          h_flex().w_full().h(20).items_center().gap(6)
            .child(renderHoverCopyButton(t, fm, {
              id: `fh-reply-copy-${row.id}`,
              copyKey: replyCopyKey,
              text: row.text,
              visible: hoveredId === replyHoverId,
              copied: copiedId === replyCopyKey,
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
          onOpenMenu([{ label: "Copy message", text: row.text }], event);
        });
      }
      const node = row.isLiveTip
        ? div().w(14).h(14).rounded_full().bg(c.live).border(2).border_color(c.liveLine)
        : div().w(9).h(9).rounded_full().bg(c.borderStrong);
      return renderTimelineRow(c, {
        id: `fh-ev-${row.id}`,
        node,
        prevLine: row.prevLine,
        nextLine: row.nextLine,
        sep: Boolean(onCopy) ? false : row.sep,
        isLast: row.isLast,
        content: wrap,
      });
    }

    case "question": {
      const stoppedError = questionCtx?.stoppedByKey?.get(row.item?.itemKey) ?? null;
      const rawSent = questionCtx?.sentByKey?.get(row.item?.itemKey) ?? null;
      const sentEntry = rawSent && (rawSent.callId ?? null) === (row.item?.id ?? null) ? rawSent : null;
      const waiting = Boolean(questionCtx?.awaitingKeys?.has(row.item?.itemKey) || sentEntry?.waiting);
      const sentLocked = Boolean(sentEntry?.locked);
      const mode = classifyPickedQuestionCard({
        item: row.item,
        target: questionCtx?.target ?? null,
        boundAddress: questionCtx?.boundAddress ?? null,
        expectedInstanceKey: questionCtx?.expectedInstanceKey ?? null,
        turns: questionCtx?.turns ?? [],
        sessionVerified: Boolean(questionCtx?.sessionVerified),
        keysSupported: Boolean(questionCtx?.keysSupported),
        stopped: Boolean(stoppedError),
        sentLocked,
        waiting,
      });
      if (mode === "answered") {
        const disclosureKey = row.disclosureKey || row.item.itemKey;
        const isOpen = Boolean(openQuestions?.has(disclosureKey));
        const question = cardQuestion(row.item.question);
        const summaryText = questionAnswerSummary(question);
        const hm = formatHm(row.item.endedAt ?? row.item.startedAt);
        const qCard = isOpen ? renderQuestionCard(t, fm, row.item, { generation, questionCtx, mono }) : null;
        let summaryRow = h_flex().id(`fh-q-ans-head-${disclosureKey}`).min_w(0)
          .min_h(28).ml(-8).px(8).py(2).gap(8).items_center()
          .rounded(9)
          .tooltip(isOpen ? "Click to fold answered question" : "Click to inspect options and answer")
          .child(div().flex_none().text_size(13).font_semibold().text_color(c.strong).child(cardOutcomeLabel(question) ?? "You answered"))
          .when(Boolean(summaryText), (el) => el.child(
            div().flex_1().min_w(0).truncate().text_size(13).text_color(c.mutedForeground).child(summaryText),
          ))
          .when(!summaryText, (el) => el.child(div().flex_1().min_w(0)))
          .when(Boolean(hm), (el) => el.child(
            div().flex_none().pl(8).text_size(12).text_color(c.faint).child(hm),
          ))
          .child(
            svg(isOpen ? "mods/workspace-chrome/chevron-down.svg" : "mods/workspace-chrome/chevron-right.svg")
              .size(14).flex_none().text_color(c.faint),
          );
        if (onToggleQuestion) {
          summaryRow = summaryRow.cursor_pointer()
            .hover((s) => s.bg(c.muted).text_color(c.foreground))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => {
              cx.stop_propagation();
              onToggleQuestion(disclosureKey, cx);
            });
        }
        const content = v_flex().w_full().min_w(0)
          .child(summaryRow)
          .when(Boolean(qCard), (el) => el.child(div().w_full().min_w(0).mt(6).child(qCard)));
        return renderTimelineRow(c, {
          id: `fh-ev-${row.id}`,
          node: svg("mods/chat-pane/ask.svg").size(16).flex_none().text_color(c.faint),
          prevLine: row.prevLine,
          nextLine: row.nextLine,
          sep: row.sep,
          isLast: row.isLast,
          content,
        });
      }

      const qCard = renderQuestionCard(t, fm, row.item, { generation, questionCtx, mono });
      if (!qCard) return null;
      const isLive = mode === "live_interactive" || mode === "live_terminal" || mode === "live_stopped";
      const node = isLive
        ? h_flex().w(26).h(26).rounded_full().items_center().justify_center()
          .bg(c.live).border(2).border_color(c.liveLine)
          .child(svg("mods/chat-pane/question-mark.svg").size(16).flex_none().text_color(c.liveInk))
        : svg("mods/chat-pane/ask.svg").size(16).flex_none().text_color(c.faint);
      return renderTimelineRow(c, {
        id: `fh-ev-${row.id}`,
        node,
        prevLine: row.prevLine,
        nextLine: row.nextLine,
        sep: row.sep,
        isLast: row.isLast,
        content: qCard,
      });
    }

    case "working":
      return renderPickedWorkingRow(t, mono, row, {
        nowMs,
        workingSince,
        pulseOn,
        reduceMotion,
      });

    case "empty_reply":
      return renderTimelineRow(c, {
        id: `fh-empty-${row.turn.id}`,
        node: div().w(9).h(9).rounded_full().bg(c.borderStrong),
        prevLine: row.prevLine,
        nextLine: row.nextLine,
        sep: row.sep,
        isLast: row.isLast,
        content: div().min_h(28).flex().items_center().text_size(13).text_color(c.faint).child("No reply text."),
      });

    case "queued":
      return renderTimelineRow(c, {
        id: `fh-ev-${row.id}`,
        node: svg("mods/workspace-chrome/clock.svg").size(16).flex_none().text_color(c.faint),
        nodeTop: 9,
        prevLine: row.prevLine,
        nextLine: row.nextLine,
        sep: row.sep,
        isLast: row.isLast,
        content: renderPickedQueuedContent(t, fm, row, {
          colWidth: contentWidth,
          hoveredId,
          copiedId,
          resolveImage,
          onHoverMessage,
          onCopy,
          onOpenMenu,
        }),
      });

    case "older_queued":
      return renderTimelineRow(c, {
        id: `fh-ev-${row.id}`,
        node: svg("mods/workspace-chrome/clock.svg").size(16).flex_none().text_color(c.faint),
        prevLine: row.prevLine,
        nextLine: row.nextLine,
        sep: row.sep,
        isLast: row.isLast,
        content: v_flex().w_full().min_w(0).gap(2).pt(4)
          .children(row.queued.map((q, qi) => (
            h_flex().id(`fh-q-${row.turn.id}-${qi}`).gap(6).items_start()
              .child(div().flex_none().font_family(mono).text_size(11).text_color(c.faint).child(formatHm(q.at)))
              .child(div().flex_1().min_w(0).whitespace_normal().text_size(12).text_color(c.mutedForeground).child(q.text))
          ))),
      });

    default:
      return null;
  }
}
