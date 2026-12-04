// GPUI rendering for chat-pane's default boxes view and right-click copy menu.
// Uses only theme() tokens (no hex colors) and follows chatLook() (pill vs hairline).
//
// Parts adapted from flockbook (https://github.com/minchenlee/flockbook, commit d59799e):
//   herdr-app/mods/flockbook/chat.js, mdblocks.js, menu.js
//
// MIT License — Copyright (c) 2026 Minchen Lee
// Permission is hereby granted, free of charge, to any person obtaining a copy of this software
// and associated documentation files (the "Software"), to deal in the Software without restriction,
// including without limitation the rights to use, copy, modify, merge, publish, distribute,
// sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
// The above copyright notice and this permission notice shall be included in all copies or
// substantial portions of the Software.

import { div, svg } from "gpui-kit";
import { h_flex, v_flex, TextView } from "gpui-base";
import {
  formatToolDuration,
  withAlpha,
} from "../_lib/transcript.js";
import { chatTokens } from "./chat-theme.js";
import { renderThreadImages } from "./folded-view.js";
import { splitSentImages } from "./image-attachments.js";
import {
  imagesAsLinks,
  markdownStyle,
  openExternalUrl,
  renderNoticeRow,
  renderOwnerBand,
  renderToolBlock,
  renderWorkingRow,
} from "./render.js";
import {
  CALL_ROW_H,
  CHIP_GAP,
  CHIP_H,
  CHIP_PAD_Y,
  OPEN_INDENT,
  ROW_PAD_Y,
  TIME_SEP_H,
  codeCopyText,
  codeMarkdown,
  colWidths,
  noteSender,
  oneLine,
  splitBlocks,
} from "./boxes.js";

function chipFrame(t, m) {
  const c = chatTokens(t);
  return h_flex().h(CHIP_H).px(10).gap(6).items_center()
    .rounded(m.hairline ? m.chipRadius : 14)
    .bg(c.hasChat ? c.muted : (t.chrome ?? t.surface ?? t.raised))
    .border_1().border_color(c.hasChat ? c.border : t.border)
    .text_size(Math.max(11.5, m.metaSize + 0.5))
    .text_color(c.hasChat ? c.mutedForeground : t.muted);
}

function renderProseBlock(t, m, text, id) {
  if (typeof text !== "string" || !text.trim()) return null;
  return TextView.markdown(id, imagesAsLinks(text), markdownStyle(t, m))
    .w_full().min_w(0).py(2)
    .text_size(m.bodySize).line_height(1.45)
    .selectable(true)
    .on_link_click((url, cx) => openExternalUrl(url, cx));
}

function renderCodeBox(t, mono, m, block, id, fullMessageText, { onOpenMenu = null } = {}) {
  const c = chatTokens(t);
  const codeText = codeCopyText(block);
  const baseStyle = markdownStyle(t, m);
  const style = {
    foreground: baseStyle.foreground,
    selection: baseStyle.selection,
    paragraph_gap: 0,
  };
  const codeSize = m.monoSize + 0.5;
  let box = v_flex().id(id).w_full().min_w(0).my(6).px(14).py(10)
    .rounded(m.hairline ? m.blockRadius : 12)
    .bg(c.hasChat ? c.code : (t.raised ?? t.surface))
    .border_1().border_color(c.hasChat ? c.codeEdge : t.border)
    .font_family(mono).text_size(codeSize).line_height(1.45).text_color(c.hasChat ? c.foreground : t.foreground);

  if (onOpenMenu) {
    box = box.on_mouse_down("right", (event, cx) => {
      cx.stop_propagation();
      onOpenMenu([
        { label: "Copy code", text: codeText },
        { label: "Copy message", text: fullMessageText },
      ], event);
    });
  }

  return box.child(
    TextView.markdown(`${id}-tv`, codeMarkdown(block.text), style)
      .w_full().min_w(0)
      .font_family(mono).text_size(codeSize).line_height(1.45)
      .selectable(true),
  );
}

function renderFramedTable(t, m, block, id, width) {
  const c = chatTokens(t);
  const n = Math.max(1, block.head.length, ...block.rows.map((r) => r.length));
  const cellSize = Math.max(11.5, m.bodySize - 0.5);
  const ws = colWidths(width, [block.head, ...block.rows], n, cellSize);
  const cellStyle = { ...markdownStyle(t, m), paragraph_gap: 0 };
  const frameRadius = m.hairline ? m.blockRadius : 12;
  const headRadius = m.hairline ? Math.max(0, m.blockRadius - 1) : 11;

  const renderCell = (key, cellText, cIdx, isHead) => {
    const tv = TextView.markdown(key, imagesAsLinks(cellText ?? ""), cellStyle)
      .w_full().min_w(0)
      .text_size(cellSize).line_height(1.4)
      .selectable(true)
      .on_link_click((url, cx) => openExternalUrl(url, cx));
    return div().w(ws[cIdx]).flex_none().overflow_hidden().px(10).py(7)
      .when(block.align[cIdx] === "right", (el) => el.text_right())
      .when(block.align[cIdx] === "center", (el) => el.text_center())
      .when(isHead, (el) => el.font_semibold().text_color(c.hasChat ? c.strong : t.foreground))
      .child(tv);
  };

  const renderRow = (cells, rKey, isHead) => h_flex().w_full().items_start()
    .when(isHead, (el) => el.bg(c.hasChat ? c.codeBand : (t.raised ?? t.surface)).rounded_t(headRadius))
    .when(!isHead, (el) => el.border_t(1).border_color(c.hasChat ? c.border : t.border))
    .children(Array.from({ length: n }, (_v, cIdx) => renderCell(`${id}-c${rKey}-${cIdx}`, cells[cIdx], cIdx, isHead)));

  return v_flex().id(id).w_full().min_w(0).my(6)
    .rounded(frameRadius).border_1().border_color(c.hasChat ? c.codeEdge : t.border)
    .text_size(cellSize).text_color(c.hasChat ? c.foreground : t.foreground)
    .overflow_hidden()
    .child(renderRow(block.head, "h", true))
    .children(block.rows.map((r, idx) => renderRow(r, idx, false)));
}

export function renderBoxesMarkdown(t, mono, m, text, idPrefix, width, {
  onOpenMenu = null,
} = {}) {
  if (typeof text !== "string" || !text.trim()) return null;
  const blocks = splitBlocks(text);
  if (blocks.length === 1 && blocks[0].k === "md") {
    return renderProseBlock(t, m, blocks[0].text, `${idPrefix}-0`);
  }
  const children = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i];
    if (b.k === "code") {
      children.push(renderCodeBox(t, mono, m, b, `${idPrefix}-k${i}`, text, { onOpenMenu }));
    } else if (b.k === "table") {
      children.push(renderFramedTable(t, m, b, `${idPrefix}-t${i}`, width));
    } else {
      const p = renderProseBlock(t, m, b.text, `${idPrefix}-${i}`);
      if (p) children.push(p);
    }
  }
  return v_flex().w_full().min_w(0).children(children);
}

export function renderTimeSeparator(t, m, label, id) {
  const c = chatTokens(t);
  const ruleColor = c.hasChat ? c.border : withAlpha(t.border, 0.65);
  return h_flex().id(id).w_full().min_w(0).h(TIME_SEP_H).items_center().justify_center().gap(10)
    .child(div().flex_1().h(1).bg(ruleColor))
    .child(div().flex_none().text_size(Math.max(11, m.metaSize)).text_color(c.hasChat ? c.faint : t.dim).child(label))
    .child(div().flex_1().h(1).bg(ruleColor));
}

export function renderCallLine(t, mono, m, item, {
  id,
  isOpen = false,
  onClick = null,
} = {}) {
  const c = chatTokens(t);
  const isOk = item.status === "ok";
  const isError = item.status === "error";
  const isRunning = !isOk && !isError;
  const summary = oneLine(item.arg || item.header);
  const took = formatToolDuration(item.durationMs);
  const hasOutput = Boolean(item.output);

  let row = h_flex().id(id).w_full().min_w(0).h(CALL_ROW_H).px(8).gap(8).items_center()
    .rounded(m.hairline ? m.chipRadius : 6)
    .when(isOpen, (el) => el.bg(c.hasChat ? c.muted : (t.surface ?? t.raised)))
    .text_size(m.monoSize);

  if (onClick) {
    row = row.cursor_pointer()
      .hover((s) => s.bg(c.hasChat ? c.muted : (t.hover ?? t.surface ?? t.raised)))
      .on_click((_e, cx) => onClick(item.itemKey, cx));
  }

  return row
    .child(div().flex_none().text_size(10.5).text_color(c.hasChat ? c.faint : t.dim).child(isOpen ? "▾" : "▸"))
    .child(div().flex_none().font_family(mono).font_semibold().text_color(c.hasChat ? c.strong : t.foreground).child(oneLine(item.tool) || "tool"))
    .child(div().flex_1().min_w(0).truncate().font_family(mono).text_color(c.hasChat ? c.mutedForeground : t.muted).child(summary))
    .when(Boolean(took), (el) => el.child(
      div().flex_none().font_family(mono).text_size(Math.max(10.5, m.metaSize - 0.5)).text_color(c.hasChat ? c.faint : t.dim).child(took),
    ))
    .when(hasOutput && !isOpen, (el) => el.child(
      div().flex_none().font_family(mono).text_size(Math.max(10, m.metaSize - 1)).text_color(c.hasChat ? c.faint : t.dim)
        .child(item.totalLines > 0 ? `${item.totalLines}L` : ""),
    ))
    .child(
      isError
        ? div().flex_none().font_semibold().text_size(m.metaSize).text_color(c.hasChat ? c.destructive : (t.blocked ?? t.ansi1)).child("failed")
        : isRunning
          ? svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(c.hasChat ? c.liveLine : (t.working ?? t.accent)).spin(900)
          : svg("mods/workspace-chrome/check.svg").size(12).flex_none().text_color(c.hasChat ? c.addInk : (t.done ?? t.accent)),
    );
}

export function renderToolChipRow(t, m, entry, {
  isOpen = false,
  onToggleGroup = null,
} = {}) {
  const c = chatTokens(t);
  const chips = entry.chips || [];
  return h_flex().w_full().min_w(0).py(CHIP_PAD_Y).gap(6).flex_wrap()
    .children(chips.map((chip, idx) => {
      let el = chipFrame(t, m).id(`chip-${entry.groupKey}-${idx}`)
        .child(svg(chip.icon).size(12).flex_none().text_color(
          chip.hasError
            ? (c.hasChat ? c.destructive : (t.blocked ?? t.muted))
            : (c.hasChat ? c.mutedForeground : t.muted),
        ))
        .child(div().min_w(0).truncate().child(oneLine(chip.text)))
        .when(chip.running, (x) => x.child(
          svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(c.hasChat ? c.liveLine : (t.working ?? t.accent)).spin(900),
        ))
        .when(chip.hasError && !chip.running, (x) => x.child(
          div().w(6).h(6).flex_none().rounded_full().bg(c.hasChat ? c.destructive : (t.blocked ?? t.ansi1)),
        ))
        .child(div().flex_none().text_color(c.hasChat ? c.faint : t.dim).child(isOpen ? "▴" : "▾"));
      if (onToggleGroup) {
        el = el.cursor_pointer()
          .hover((s) => s.bg(c.hasChat ? c.accent : (t.hover ?? t.raised)).text_color(c.hasChat ? c.strong : t.foreground))
          .on_click((_e, cx) => onToggleGroup(entry.groupKey, cx));
      }
      return el;
    }));
}

export function renderToolGroupEntry(t, mono, m, entry, {
  isOpen = false,
  openCalls = null,
  expandedTools = null,
  onToggleGroup = null,
  onToggleCall = null,
  onToggleToolOutput = null,
} = {}) {
  const c = chatTokens(t);
  const box = v_flex().id(`tg-${entry.groupKey}`).w_full().min_w(0).gap(CHIP_GAP)
    .child(renderToolChipRow(t, m, entry, { isOpen, onToggleGroup }));
  if (!isOpen) return box;

  const callRows = [];
  for (const item of entry.items) {
    const callOpen = Boolean(openCalls?.has(item.itemKey));
    callRows.push(renderCallLine(t, mono, m, item, {
      id: `tc-${item.itemKey}`,
      isOpen: callOpen,
      onClick: onToggleCall,
    }));
    if (callOpen) {
      callRows.push(
        div().w_full().min_w(0).pl(16).py(2)
          .child(renderToolBlock(t, mono, m, item, {
            expanded: Boolean(expandedTools?.has(item.itemKey)),
            onToggle: onToggleToolOutput,
          })),
      );
    }
  }
  return box.child(
    v_flex().w_full().min_w(0).pl(OPEN_INDENT).gap(2)
      .border_l(1).border_color(c.hasChat ? c.borderStrong : withAlpha(t.border, 0.7))
      .children(callRows),
  );
}

export function renderAgentNoteEntry(t, mono, m, entry, {
  isOpen = false,
  colWidth = 760,
  generation = 0,
  onToggleNote = null,
  onOpenMenu = null,
} = {}) {
  const c = chatTokens(t);
  const note = entry.note ?? { from: "", text: "" };
  const sender = noteSender(note.from);
  const preview = oneLine(note.text);
  const label = preview ? `↳ ${sender}: ${preview}` : `↳ ${sender}`;
  const canOpen = Boolean(note.text);

  let chip = chipFrame(t, m).id(`hc-chip-${entry.turn.id}`).max_w_full()
    .child(div().flex_1().min_w(0).truncate().child(label))
    .when(canOpen, (el) => el.child(div().flex_none().text_color(c.hasChat ? c.faint : t.dim).child(isOpen ? "▴" : "▾")));

  if (canOpen && onToggleNote) {
    chip = chip.cursor_pointer()
      .hover((s) => s.bg(c.hasChat ? c.accent : (t.hover ?? t.raised)).text_color(c.hasChat ? c.strong : t.foreground))
      .on_click((_e, cx) => onToggleNote(entry.turn.id, cx));
  }

  const wrap = v_flex().id(`hc-wrap-${entry.turn.id}`).w_full().min_w(0).py(CHIP_PAD_Y).gap(CHIP_GAP)
    .child(h_flex().w_full().min_w(0).child(chip));

  if (!isOpen || !canOpen) return wrap;

  const noteWidth = Math.max(160, colWidth - OPEN_INDENT - 12);
  const bodyId = `chat-hc-g${generation}-${entry.turn.id}`;
  const body = renderBoxesMarkdown(t, mono, m, note.text, bodyId, noteWidth, { onOpenMenu });

  let bodyBox = div().w_full().min_w(0).pl(OPEN_INDENT)
    .border_l(2).border_color(c.hasChat ? c.borderStrong : withAlpha(t.border, 0.8))
    .text_color(c.hasChat ? c.mutedForeground : t.muted)
    .child(body ?? div().text_size(m.bodySize).child(note.text));

  if (onOpenMenu) {
    bodyBox = bodyBox.on_mouse_down("right", (event, cx) => {
      cx.stop_propagation();
      onOpenMenu([{ label: "Copy message", text: note.text }], event);
    });
  }
  return wrap.child(bodyBox);
}

export function renderReplyEntry(t, mono, m, entry, {
  colWidth = 760,
  generation = 0,
  onOpenMenu = null,
} = {}) {
  const idPrefix = entry.kind === "text"
    ? `chat-md-g${generation}-${entry.item.itemKey || `${entry.turn.id}-${entry.index}`}`
    : `chat-md-g${generation}-${entry.turn.id}-reply`;
  const inner = renderBoxesMarkdown(t, mono, m, entry.text, idPrefix, colWidth, { onOpenMenu });
  if (!inner) return null;

  let wrap = div().id(`reply-wrap-${entry.id}`).w_full().min_w(0).py(ROW_PAD_Y).child(inner);
  if (onOpenMenu) {
    wrap = wrap.on_mouse_down("right", (event, cx) => {
      cx.stop_propagation();
      onOpenMenu([{ label: "Copy message", text: entry.text }], event);
    });
  }
  return wrap;
}

export function renderBoxEntry(t, mono, m, entry, {
  colWidth = 760,
  nowMs = Date.now(),
  workingSince = null,
  openGroups = null,
  openCalls = null,
  openNotes = null,
  expandedTools = null,
  generation = 0,
  resolveImage = null,
  onToggleGroup = null,
  onToggleCall = null,
  onToggleToolOutput = null,
  onToggleNote = null,
  onOpenMenu = null,
} = {}) {
  switch (entry.kind) {
    case "time_sep":
      return renderTimeSeparator(t, m, entry.label, `chat-${entry.id}`);
    case "notice":
      return renderNoticeRow(t, m, entry.text, `chat-notice-${entry.turn.id}`);
    case "hc_note":
      return renderAgentNoteEntry(t, mono, m, entry, {
        isOpen: Boolean(openNotes?.has(entry.turn.id)),
        colWidth,
        generation,
        onToggleNote,
        onOpenMenu,
      });
    case "user": {
      const rowId = `chat-user-${entry.turn.id}`;
      const { shownText, images } = splitSentImages(entry.text, resolveImage);
      const imagesNode = renderThreadImages(t, m, images, rowId, colWidth, { align: "start" });
      let band = shownText
        ? renderOwnerBand(t, m, shownText, imagesNode ? `${rowId}-text` : rowId)
        : null;
      if (band && onOpenMenu) {
        band = band.on_mouse_down("right", (event, cx) => {
          cx.stop_propagation();
          onOpenMenu([{ label: "Copy message", text: shownText }], event);
        });
      }
      if (!imagesNode) return band ?? renderOwnerBand(t, m, entry.text, rowId);
      return v_flex().id(rowId).w_full().min_w(0).gap(4)
        .when(Boolean(band), (el) => el.child(band))
        .child(imagesNode);
    }
    case "tool_group":
      return renderToolGroupEntry(t, mono, m, entry, {
        isOpen: Boolean(openGroups?.has(entry.groupKey)),
        openCalls,
        expandedTools,
        onToggleGroup,
        onToggleCall,
        onToggleToolOutput,
      });
    case "text":
    case "reply":
      return renderReplyEntry(t, mono, m, entry, {
        colWidth,
        generation,
        onOpenMenu,
      });
    case "working":
      return renderWorkingRow(t, mono, m, entry.turn, {
        nowMs,
        fallbackStartMs: workingSince,
        id: `chat-working-${entry.turn.id}`,
      });
    case "pending_working":
      return renderWorkingRow(
        t,
        mono,
        m,
        { startedAt: workingSince ?? nowMs, endedAt: nowMs, steps: [] },
        { nowMs, fallbackStartMs: workingSince, id: "chat-turn-pending" },
      );
    default:
      return null;
  }
}

export function renderContextMenuView(t, m, { items = [], overlay = null, handle = null, onCopy = null, onClose = null } = {}) {
  const c = chatTokens(t);
  const list = Array.isArray(items) ? items : [];
  const rowH = m.hairline ? 24 : 28;
  return v_flex().id("chat-context-menu").w_full().min_h(0)
    .when(Boolean(handle), (el) => el.track_focus(handle))
    .p(5).gap(2)
    .on_key_down((e) => {
      if (e.key === "escape" && onClose) onClose(overlay);
    })
    .children(list.map((item, i) => (
      h_flex().id(`chat-menu-item-${i}`).h(rowH).px(10).items_center()
        .rounded(m.hairline ? m.chipRadius : 6)
        .text_size(m.bodySize).text_color(c.hasChat ? c.foreground : t.foreground)
        .cursor_pointer()
        .hover((s) => s.bg(c.hasChat ? c.accent : (t.hover ?? t.raised)))
        .on_click((_e, cx) => {
          if (onCopy) onCopy(item, cx);
          if (onClose) onClose(overlay);
        })
        .child(div().truncate().child(String(item.label ?? "")))
    )));
}
