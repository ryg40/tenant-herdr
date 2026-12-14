// Timeline panel: a right-rail timeline of prompts for the focused Claude Code, Pi, or agy session.
// Uses the shared reader bridge (../_lib/chat-read.js), transcript parser (../_lib/transcript.js),
// Markdown helpers (../_lib/markdown.js), look.js (hairline vs pill), and fold.js (right-rail fold).
import { View, div } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle, TextView } from "gpui-base";
import {
  agents,
  checking,
  focused,
  home,
  layout,
  nextCommand,
  panes,
  props,
  run,
  settings,
  setShared,
  shared,
  terminals,
  theme,
} from "herdr";
import { readTranscript } from "../_lib/chat-read.js";
import { FOLD_KEY, foldCommands, isFolded, railBlock } from "../_lib/fold.js";
import { isHairline, HAIRLINE_SHAPES as S } from "../_lib/look.js";
import { hexColor, imagesAsLinks, openExternalUrl } from "../_lib/markdown.js";
import { formatTokens, withAlpha } from "../_lib/transcript.js";
import {
  TimelineSession,
  commandPreview,
  firstSentence,
  formatHm,
  formatWhen,
  formatWorked,
  headerStatsText,
  promptPreview,
  promptTurns,
  resolveTimelineTarget,
  shortPath,
} from "./timeline-helpers.js";

const FOLD_MOD = "timeline-panel";
const FOLD_HEAD = 42;
const POLL_MS = 2000;

const MISSING_REASON_TEXT = {
  no_claude_session: "No Claude Code session file found for this terminal. Needs desktop-chat hook or props.file.",
  ambiguous_claude_session: "More than one Claude Code session file matched this terminal. Install the desktop-chat hook, then run /compact or restart.",
  claude_fallback_unsupported_system: "No Claude Code session record found, and process lookup is unavailable on this system. Install the desktop-chat hook.",
  no_pi_session: "No Pi session file found for this terminal.",
  ambiguous_pi_session: "More than one Pi session matches this folder.",
  no_agy_session: "No agy session found for this terminal.",
  no_agy_transcript: "No agy transcript yet for this conversation.",
  agy_unsupported_system: "Reading agy sessions is supported on Linux only.",
};

function monoFont() {
  try {
    const f = settings()?.font_family;
    if (typeof f === "string" && f) return f;
  } catch { /* ignore */ }
  return "JetBrains Mono";
}

function markdownStyle(t, hairline) {
  const fg = hexColor(t.foreground);
  const bodySize = hairline ? 12 : 12.5;
  return {
    foreground: fg,
    muted_foreground: hexColor(t.muted),
    link: hexColor(t.ansi4) ?? hexColor(t.accent),
    selection: hexColor(t.selection),
    code_background: hexColor(t.canvas) ?? hexColor(t.surface) ?? hexColor(t.background),
    border: hexColor(t.border),
    heading_color: hexColor(t.blocked) ?? hexColor(t.ansi3) ?? hexColor(t.accent),
    heading_sizes: [bodySize + 2.5, bodySize + 1.5, bodySize + 0.5, bodySize, bodySize, bodySize],
    heading_weight: 600,
    inline_code_color: hexColor(t.ansi6) ?? hexColor(t.accent),
    inline_code_background: hexColor(withAlpha(fg, 0.09)),
    paragraph_gap: 6,
    code_block_radius: hairline ? S.radius.chip : 6,
    code_block_border: 1,
    code_block_padding_x: hairline ? 8 : 10,
    code_text_size: hairline ? S.fontSize.small : 11.5,
    code_line_height: 1.38,
  };
}

export default class TimelinePanel extends View {
  init(_given, cx) {
    this.isCheck = checking();
    this.handle = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    this.session = new TimelineSession();
    this.closed = false;

    if (this.isCheck) {
      this.session.syncTarget({
        mode: "file",
        file: "/check/session.jsonl",
        agent: "claude",
        label: "session.jsonl",
        status: "file",
        key: "check",
      });
      this.session.parser.pushLines([
        JSON.stringify({ type: "user", timestamp: "2026-11-29T07:00:00Z", message: { role: "user", content: "Check the timeline panel layout" } }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-11-29T07:01:00Z",
          message: {
            id: "msg_check",
            role: "assistant",
            model: "claude-sonnet-5-5",
            stop_reason: "end_turn",
            usage: { input_tokens: 100, cache_read_input_tokens: 12000, output_tokens: 450 },
            content: [{ type: "text", text: "Checked the timeline panel layout." }],
          },
        }),
      ]);
      return;
    }

    this.poll(cx);
    cx.timer.every(POLL_MS, (timerCx) => this.poll(timerCx));
    cx.spawn(async () => {
      for (;;) {
        const cmd = await nextCommand();
        if (this.closed) return;
        if (cmd === "focus") this.handle.focus();
      }
    });
  }

  close() {
    this.closed = true;
    try { this.scroll?.release(); } catch { /* ignore */ }
  }

  currentTarget() {
    const p = this.isCheck ? {} : (props() ?? {});
    const resolved = resolveTimelineTarget({
      propFile: p.file ?? null,
      propAgent: p.agent ?? null,
      focused: focused(),
      agents: agents(),
      terminals: terminals(),
      panes: panes(),
      lastAddress: this.session.lastAddress,
    });
    if (resolved.mode === "agent" && resolved.address) {
      this.session.lastAddress = resolved.address;
    }
    return resolved;
  }

  poll(cx) {
    if (this.isCheck || this.closed) return;
    const target = this.currentTarget();
    if (this.session.syncTarget(target)) {
      cx.notify();
    }
    if (target.mode !== "file" && target.mode !== "agent") return;
    if (this.session.reading) return;

    const keyAtStart = target.key;
    cx.spawn(async (spawnCx) => {
      const changed = await this.session.pollTarget(target, readTranscript, {
        isClosed: () => this.closed,
      });
      if (this.closed) return;
      if (changed) spawnCx.notify();
      if (this.session.targetKey !== keyAtStart) this.poll(spawnCx);
    });
  }

  foldClick() {
    const next = foldCommands(layout(), FOLD_MOD, FOLD_HEAD, shared(FOLD_KEY));
    if (!next) return;
    setShared(FOLD_KEY, next.saved);
    for (const [name, args] of next.commands) run(name, args);
  }

  foldMark() {
    const block = railBlock(layout(), FOLD_MOD);
    return block ? (isFolded(block, FOLD_HEAD) ? "▸" : "▾") : null;
  }

  renderHeader(t, mono, hairline, listCount, usage) {
    const statsText = headerStatsText(usage);
    const mark = this.foldMark();

    if (hairline) {
      return h_flex().id("timeline-head").h(FOLD_HEAD).flex_none().px(S.padX).gap(S.gap).items_center()
        .border_b(S.border).border_color(t.border).cursor_pointer().on_click(() => this.foldClick())
        .when(mark !== null, (el) => el.child(div().w(10).flex_none().text_size(S.fontSize.label).text_color(t.dim).child(mark)))
        .child(div().flex_none().text_size(S.fontSize.body).font_semibold().text_color(t.foreground).child("Timeline"))
        .when(listCount > 0, (el) => el.child(
          div().flex_none().px(6).h(18).flex().items_center().rounded(S.radius.badge)
            .border_1().border_color(t.border).font_family(mono)
            .text_size(S.fontSize.label).font_medium().text_color(t.muted).child(String(listCount)),
        ))
        .child(div().flex_1().min_w(0))
        .when(Boolean(statsText), (el) => el.child(
          div().flex_none().font_family(mono).text_size(S.fontSize.small).text_color(t.muted).child(statsText),
        ));
    }

    return h_flex().id("timeline-head").h(FOLD_HEAD).flex_none().px(14).gap(8).items_center()
      .border_b(1).border_color(t.border).cursor_pointer().on_click(() => this.foldClick())
      .when(mark !== null, (el) => el.child(div().w(10).flex_none().text_size(10).text_color(t.dim).child(mark)))
      .child(div().flex_none().font_semibold().child("Timeline"))
      .when(listCount > 0, (el) => el.child(
        div().flex_none().px(7).h(20).flex().items_center().rounded(10)
          .bg(t.surface).border_1().border_color(t.border)
          .font_family(mono).text_size(10.5).text_color(t.muted).child(String(listCount)),
      ))
      .child(div().flex_1().min_w(0))
      .when(Boolean(statsText), (el) => el.child(
        div().flex_none().font_family(mono).text_size(11).text_color(t.dim).child(statsText),
      ));
  }

  renderSubHeader(t, mono, hairline, target, snap) {
    const label = target?.label || "No session";
    const status = target?.status;
    const dotColor = status === "working"
      ? t.working
      : status === "blocked"
        ? t.blocked
        : status === "done"
          ? t.done
          : (target?.mode === "file" ? t.accent : t.dim);
    const rightLabel = snap.model || (target?.mode === "file" || target?.mode === "agent" ? target.agent : "");
    return h_flex().id("timeline-sub").h(24).flex_none()
      .px(hairline ? S.padX : 14).gap(6).items_center()
      .bg(hairline ? t.canvas : t.surface).border_b(1).border_color(t.border)
      .child(div().size(6).flex_none().rounded_full().bg(dotColor))
      .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(10.5).text_color(t.muted).child(label))
      .when(Boolean(rightLabel), (el) => el.child(
        div().flex_none().font_family(mono).text_size(10).text_color(t.dim).child(rightLabel),
      ));
  }

  renderRow(entry, index, total, { t, mono, hairline, nowMs, homeDir, working, gen }) {
    const { turn, number } = entry;
    const on = this.session.openId === turn.id;
    const picked = this.session.at === index;
    const live = index === 0 && working;
    const last = index === total - 1;
    const preview = promptPreview(turn);
    const replySummary = firstSentence(turn.reply);
    const fileCount = turn.changedFiles.length;
    const cmdCount = turn.commands.length;
    const worked = formatWorked(turn.startedAt, live ? nowMs : turn.endedAt);
    const doneAt = !live && turn.endedAt ? `done ${formatHm(turn.endedAt)}` : "";

    const facts = [
      live ? "working" : doneAt,
      worked,
      turn.outputTokens > 0 ? `↓ ${formatTokens(turn.outputTokens)}` : "",
      fileCount > 0 ? `${fileCount} ${fileCount === 1 ? "file" : "files"}` : "",
      cmdCount > 0 ? `${cmdCount} ${cmdCount === 1 ? "cmd" : "cmds"}` : "",
    ].filter(Boolean);

    const stop = (_e, cx) => cx.stop_propagation();
    const toggle = (_e, cx) => {
      this.session.at = index;
      this.session.openId = on ? null : turn.id;
      this.handle.focus();
      cx.notify();
    };

    const dotBg = live ? t.working : (on ? t.accent : (hairline ? t.chrome : t.background));
    const dotBorder = live ? t.working : (on || picked ? t.accent : t.border);
    const lineBg = t.border;
    const bgBlank = hairline ? t.chrome : t.background;
    const cardBg = on ? (hairline ? t.surface : t.raised) : (picked ? (hairline ? t.surface : t.raised) : (hairline ? t.chrome : t.background));
    const cardBorder = on ? t.accent : (picked ? t.input : t.border);
    const cardRadius = hairline ? S.radius.card : 8;
    const promptLines = preview.fullText ? preview.fullText.split("\n").length : 0;
    const promptExpanded = this.session.expandedPrompts.has(turn.id);
    const cmdsExpanded = this.session.expandedCommands.has(turn.id);

    const cardHeader = v_flex().id(`tl-card-head-${turn.id}`).w_full().min_w(0).gap(3).cursor_pointer()
      .on_click(toggle)
      .child(h_flex().gap(6).items_center().min_w(0).font_family(mono).text_size(10).text_color(t.dim)
        .child(div().flex_none().font_semibold().text_color(on || picked ? t.foreground : t.muted).child(`#${number}`))
        .child(div().flex_none().child(formatWhen(turn.startedAt, nowMs)))
        .when(Boolean(preview.sender), (el) => el.child(
          div().min_w(0).max_w(170).truncate().px(4).py(0.5).rounded(hairline ? S.radius.chip : 3)
            .border_1().border_color(t.border)
            .text_size(9.5).text_color(t.muted).child(preview.sender),
        ))
        .child(div().flex_1().min_w(0))
        .child(div().flex_none().text_size(11).text_color(t.muted).child(on ? "▾" : "▸")))
      .child(div().w_full().min_w(0).text_size(hairline ? S.fontSize.body : 12.5).line_height(1.38)
        .font_medium().text_color(t.foreground).truncate().child(preview.firstLine))
      .when(turn.queued.length > 0 && !on, (el) => el.child(
        div().w_full().min_w(0).truncate().text_size(10.5).text_color(t.dim)
          .child(`+ ${turn.queued.length} queued: ${turn.queued.map((q) => q.text).join(" · ")}`),
      ))
      .when(facts.length > 0, (el) => el.child(
        h_flex().w_full().min_w(0).gap(0).font_family(mono).text_size(10.5).text_color(t.dim)
          .when(live, (row) => row
            .child(div().flex_none().text_color(t.working).child(facts[0]))
            .when(facts.length > 1, (r) => r.child(div().flex_1().min_w(0).truncate().child(` · ${facts.slice(1).join(" · ")}`))))
          .when(!live, (row) => row.child(div().flex_1().min_w(0).truncate().child(facts.join(" · ")))),
      ))
      .when(!on && Boolean(replySummary), (el) => el.child(
        div().w_full().min_w(0).truncate().text_size(11).line_height(1.38).text_color(t.muted).child(replySummary),
      ));

    const sectionLabel = (label, rightEl = null) => h_flex().w_full().items_center().justify_between().gap(6)
      .child(div().text_size(S.fontSize.label).font_semibold().text_color(t.dim).child(label))
      .when(Boolean(rightEl), (el) => el.child(rightEl));

    const smallAction = (id, text, onClick) => div().id(id).px(5).py(1).rounded(hairline ? S.radius.chip : 4)
      .border_1().border_color(t.border).text_size(9.5).text_color(t.muted).cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop)
      .on_click((e, cx) => { cx.stop_propagation(); onClick(e, cx); })
      .child(text);

    const visibleCommands = cmdsExpanded ? turn.commands : turn.commands.slice(0, 4);
    const hiddenCommands = turn.commands.length - visibleCommands.length;

    const openedBody = on
      ? v_flex().id(`tl-open-${turn.id}`).w_full().min_w(0).mt(6).pt(8).gap(8)
          .border_t_1().border_color(t.border)
          .on_click(stop)
          // 1. Prompt in a short box with "All N lines"
          .child(v_flex().w_full().min_w(0).gap(4)
            .child(sectionLabel(
              "PROMPT",
              promptLines > 5
                ? smallAction(`tl-prompt-toggle-${turn.id}`, promptExpanded ? "Compact" : `All ${promptLines} lines`, (_e, cx) => {
                    if (promptExpanded) this.session.expandedPrompts.delete(turn.id);
                    else this.session.expandedPrompts.add(turn.id);
                    cx.notify();
                  })
                : null,
            ))
            .child(v_flex().id(`tl-prompt-box-${turn.id}`).w_full().min_w(0)
              .px(8).py(6).rounded(hairline ? S.radius.chip : 6)
              .bg(t.canvas).border_1().border_color(t.border)
              .when(!promptExpanded && promptLines > 5, (el) => el.max_h(88).overflow_y_scrollbar())
              .child(div().w_full().min_w(0).flex_none().whitespace_normal()
                .text_size(11.5).line_height(1.38).text_color(t.foreground)
                .child(preview.fullText || "(empty prompt)"))))
          // Queued messages sent during the turn (when present)
          .when(turn.queued.length > 0, (el) => el.child(v_flex().w_full().min_w(0).gap(4)
            .child(sectionLabel(`QUEUED · ${turn.queued.length}`))
            .child(v_flex().w_full().min_w(0).gap(3).pl(8).border_l(2).border_color(t.border)
              .children(turn.queued.map((q, qi) => h_flex().id(`tl-q-${turn.id}-${qi}`).gap(6).items_start()
                .child(div().flex_none().font_family(mono).text_size(10).text_color(t.dim).child(formatHm(q.at)))
                .child(div().flex_1().min_w(0).whitespace_normal().text_size(11.5).text_color(t.foreground).child(q.text)))))))
          // 2. Changed files
          .when(fileCount > 0, (el) => el.child(v_flex().w_full().min_w(0).gap(3)
            .child(sectionLabel(`CHANGED FILES · ${fileCount}`))
            .child(v_flex().w_full().min_w(0).gap(2).px(8).py(5)
              .rounded(hairline ? S.radius.chip : 6).bg(t.canvas).border_1().border_color(t.border)
              // The file name comes first, so a long folder is the part that a narrow rail cuts.
              .children(turn.changedFiles.map((fp, fi) => {
                const shown = shortPath(fp, homeDir);
                const cut = shown.lastIndexOf("/");
                const name = cut >= 0 ? shown.slice(cut + 1) : shown;
                const folder = cut > 0 ? shown.slice(0, cut) : "";
                return h_flex().id(`tl-file-${turn.id}-${fi}`).w_full().min_w(0).flex_none().gap(6)
                  .font_family(mono).text_size(10.5)
                  .tooltip(fp)
                  .child(div().flex_none().max_w_full().truncate().text_color(t.foreground).child(name || shown))
                  .when(Boolean(folder) && Boolean(name), (row) => row.child(
                    div().flex_1().min_w(0).truncate().text_color(t.dim).child(folder)));
              })))))
          // 3. First 4 commands with "+ N more"
          .when(cmdCount > 0, (el) => el.child(v_flex().w_full().min_w(0).gap(3)
            .child(sectionLabel(
              `COMMANDS · ${cmdCount}`,
              cmdCount > 4
                ? smallAction(`tl-cmd-toggle-${turn.id}`, cmdsExpanded ? "Compact" : `All ${cmdCount}`, (_e, cx) => {
                    if (cmdsExpanded) this.session.expandedCommands.delete(turn.id);
                    else this.session.expandedCommands.add(turn.id);
                    cx.notify();
                  })
                : null,
            ))
            .child(v_flex().id(`tl-cmd-box-${turn.id}`).w_full().min_w(0).gap(2).px(8).py(5)
              .rounded(hairline ? S.radius.chip : 6).bg(t.canvas).border_1().border_color(t.border)
              .children(visibleCommands.map((c, ci) => (
                div().id(`tl-cmd-${turn.id}-${ci}`).w_full().min_w(0).flex_none().truncate()
                  .font_family(mono).text_size(10.5).text_color(t.muted)
                  .tooltip(c.command)
                  .child(`$ ${commandPreview(c.command)}`)
              )))
              .when(hiddenCommands > 0, (el) => el.child(
                div().id(`tl-cmd-more-${turn.id}`).w_full().flex_none().pt(2)
                  .font_family(mono).text_size(10).text_color(t.accent).cursor_pointer()
                  .hover((s) => s.text_color(t.foreground))
                  .on_mouse_down("left", stop)
                  .on_click((_e, cx) => { cx.stop_propagation(); this.session.expandedCommands.add(turn.id); cx.notify(); })
                  .child(`+ ${hiddenCommands} more`),
              )))))
          // 4. Reply as selectable Markdown
          .child(v_flex().w_full().min_w(0).gap(4)
            .child(sectionLabel("REPLY"))
            .child(turn.reply
              ? TextView.markdown(
                  `tl-reply-${gen}-${turn.id}`,
                  imagesAsLinks(turn.reply),
                  markdownStyle(t, hairline),
                ).w_full().min_w(0).text_size(hairline ? 12 : 12.5).line_height(1.42).selectable(true)
                  .on_link_click((url, clickCx) => openExternalUrl(url, clickCx))
              : div().text_size(11.5).text_color(t.dim).child(live ? "Working…" : "(no reply text)")))
      : null;

    return h_flex().id(`tl-row-${turn.id}`).w_full().min_w(0).items_stretch().gap(6)
      // Timeline rail with dot
      .child(v_flex().w(12).flex_none().items_center()
        .child(div().w(2).h(14).bg(index === 0 ? bgBlank : lineBg))
        .child(div().size(8).flex_none().rounded_full().border_2().border_color(dotBorder).bg(dotBg))
        .child(div().w(2).flex_1().bg(last ? bgBlank : lineBg)))
      // Card
      .child(v_flex().flex_1().min_w(0).my(3).px(hairline ? 9 : 10).py(7)
        .rounded(cardRadius).bg(cardBg).border_1().border_color(cardBorder)
        .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
        .child(cardHeader)
        .when(Boolean(openedBody), (el) => el.child(openedBody)));
  }

  render(_cx) {
    const t = theme();
    const hairline = isHairline();
    const mono = monoFont();
    const framed = !props()?.overlay;
    const target = this.isCheck ? this.session.target : this.currentTarget();
    const snap = this.session.snapshot();
    const list = promptTurns(snap.turns);
    if (this.session.at >= list.length) this.session.at = Math.max(0, list.length - 1);
    const working = target?.mode === "agent" && target.status === "working";
    const nowMs = Date.now();
    const homeDir = this.isCheck ? "" : (home() ?? "");

    let note = null;
    if (this.session.error) {
      note = { text: this.session.error, isError: true };
    } else if (target?.mode === "none" || target?.mode === "unsupported") {
      note = { text: target.note, isError: false };
    } else if (this.session.missingReason) {
      note = { text: MISSING_REASON_TEXT[this.session.missingReason] ?? this.session.missingReason, isError: false };
    } else if (list.length === 0) {
      note = { text: this.session.reading ? "Reading transcript…" : "No prompts yet.", isError: false };
    }

    return v_flex().id("timeline-panel").track_focus(this.handle).size_full().min_h(0).overflow_hidden()
      .text_color(t.foreground).text_size(hairline ? S.fontSize.body : 13)
      .when(framed && hairline, (el) => el.rounded(S.radius.panel).bg(t.chrome).border_1().border_color(t.border))
      .when(framed && !hairline, (el) => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .on_key_down((e, keyCx) => {
        if (!list.length) return;
        if (e.key === "down") {
          this.session.at = Math.min(list.length - 1, this.session.at + 1);
          this.scroll.scroll_to_item(this.session.at);
        } else if (e.key === "up") {
          this.session.at = Math.max(0, this.session.at - 1);
          this.scroll.scroll_to_item(this.session.at);
        } else if (e.key === "enter") {
          const id = list[this.session.at]?.turn?.id ?? null;
          this.session.openId = this.session.openId === id ? null : id;
        } else if (e.key === "escape") {
          if (this.session.openId === null) return;
          this.session.openId = null;
        } else {
          return;
        }
        keyCx.stop_propagation();
        keyCx.notify();
      })
      .child(this.renderHeader(t, mono, hairline, list.length, snap.usage))
      .child(this.renderSubHeader(t, mono, hairline, target, snap))
      .when(Boolean(note), (el) => el.child(
        div().mx(hairline ? S.padX : 12).mt(8).px(hairline ? S.padX : 10).py(8)
          .rounded(hairline ? S.radius.card : 8)
          .when(note.isError, (b) => b.bg(withAlpha(t.blocked, 0.1)).border_1().border_color(withAlpha(t.blocked, 0.45)).text_color(t.blocked))
          .when(!note.isError, (b) => b.text_color(t.dim))
          .text_size(hairline ? S.fontSize.small : 12).whitespace_normal()
          .child(note.text),
      ))
      .child(v_flex().id("timeline-scroll").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll)
        .px(hairline ? 8 : 10).py(6)
        .children(list.map((entry, index) => this.renderRow(entry, index, list.length, {
          t,
          mono,
          hairline,
          nowMs,
          homeDir,
          working,
          gen: this.session.parser.generation,
        }))));
  }
}
