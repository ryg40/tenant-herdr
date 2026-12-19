// views/marks.js: Marks section of the right-rail Editor block (`views/side.js`).
// Displays Pickr toggle, Clear, Add to Snippets, the model picker button, and mark rows.
import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { HAIRLINE_SHAPES as S } from "../../_lib/look.js";
import {
  DEFAULT_MODEL_CHOICE,
  formatModelButtonLabel,
  formatModelShort,
} from "../../_lib/editor/model-choice.js";
import { toggleModelOverlay } from "./model.js";

function relativePath(filePath, cwd) {
  const path = typeof filePath === "string" ? filePath : "";
  if (!path) return "(no file)";
  const base = typeof cwd === "string" ? cwd.replace(/\/+$/, "") : "";
  if (!base) return path;
  if (path === base) return ".";
  if (path.startsWith(`${base}/`)) return path.slice(base.length + 1);
  return path;
}

function lineRange(from, to) {
  const start = Number.isInteger(from) && from > 0 ? from : 0;
  const end = Number.isInteger(to) && to > 0 ? to : 0;
  if (!start) return "";
  return end > start ? `:${start}-${end}` : `:${start}`;
}

function renderMarkRow(mark, index, { cwd, copy, t, mono, hairline, ui }) {
  const rel = relativePath(mark.path, cwd);
  const loc = `${rel}${lineRange(mark.from, mark.to)}`;
  const comment = typeof mark.comment === "string" ? mark.comment.trim() : "";
  const excerpt = typeof mark.text === "string" ? mark.text.replace(/\s+/g, " ").trim() : "";
  const canJump = Boolean(mark.path);
  const rowId = `editor-mark-${mark.id || index}`;

  return v_flex().id(rowId).w_full().min_w(0).px(hairline ? 8 : 10).py(5).gap(2)
    .rounded(hairline ? S.radius.card : 8).bg(t.surface).border_1().border_color(t.border)
    .when(canJump, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => ui.runCall(copy, cx, {
        op: "open",
        path: mark.path,
        line: Number.isInteger(mark.from) && mark.from > 0 ? mark.from : 1,
      })))
    .child(h_flex().w_full().min_w(0).gap(6).items_center()
      .child(div().flex_1().min_w(0).truncate().font_family(mono)
        .text_size(hairline ? S.fontSize.small : 11).font_medium().text_color(t.accent)
        .when(Boolean(mark.path), (el) => el.tooltip(mark.path))
        .child(loc))
      .child(ui.removeIconButton(`editor-mark-del-${mark.id || index}`, "Remove mark", t, hairline, (cx) => {
        ui.runCall(copy, cx, { op: "mark_remove", id: mark.id });
      })))
    .when(Boolean(comment), (el) => el.child(
      div().w_full().min_w(0).whitespace_normal()
        .text_size(hairline ? S.fontSize.body : 12).line_height(1.35).text_color(t.foreground)
        .child(comment),
    ))
    .when(Boolean(excerpt) && excerpt !== comment, (el) => el.child(
      div().w_full().min_w(0).truncate().font_family(mono)
        .text_size(hairline ? S.fontSize.label : 10.5).text_color(comment ? t.dim : t.muted)
        .child(excerpt),
    ));
}

export function renderMarks(copy, { t, mono, hairline, editor, ui }) {
  const features = editor.features ?? {};
  const status = editor.status ?? "off";
  const state = editor.state ?? null;
  const cwd = typeof state?.cwd === "string" ? state.cwd : "";
  const pickrOn = state?.pickr?.on === true;
  const marks = Array.isArray(state?.pickr?.marks) ? state.pickr.marks : [];
  const remoteOnly = Boolean(editor.space && !editor.key);
  const editorLive = status === "live" && !remoteOnly;
  const pickrFeatureOn = features.pickr !== false;

  const marksEmptyText = remoteOnly
    ? "Available on local spaces only."
    : !editorLive
      ? (status === "starting" ? "Starting editor…" : status === "off" ? "Editor is off." : "No editor open in this space.")
      : (pickrOn ? "Pickr is on. Select a block in Neovim to add a mark." : "No marks yet. Turn Pickr on to mark blocks.");

  const addTip = remoteOnly
    ? "Available on local spaces only"
    : !editorLive
      ? "Open the editor in this space first"
      : (marks.length > 0
        ? "Turn marks into snippets at the top of the list"
        : "Turn the current selection or Pickr block into a snippet");

  const modelChoice = editor.model?.choice ?? DEFAULT_MODEL_CHOICE;
  const modelDisabled = remoteOnly || !editor.key || features.enabled === false;
  const modelTip = remoteOnly
    ? "Available on local spaces only"
    : !editor.key || features.enabled === false
      ? "Editor is off"
      : `Model for chat and Enhance (${modelChoice.harness} · ${formatModelShort(modelChoice)})`;

  return v_flex().id("editor-marks-section").w_full().min_w(0).gap(6)
    .child(h_flex().w_full().min_w(0).gap(6).items_center()
      .child(div().flex_none().text_size(hairline ? S.fontSize.label : 11).font_semibold().text_color(t.dim)
        .child(hairline ? "MARKS" : "Marks"))
      .child(div().flex_none().font_family(mono).text_size(hairline ? S.fontSize.label : 10.5).text_color(t.muted)
        .child(String(marks.length)))
      .child(div().flex_1().min_w(0))
      .child(ui.subtleButton({
        id: "editor-pickr-toggle",
        label: pickrOn ? "Pickr: On" : "Pickr",
        t,
        hairline,
        active: pickrOn && editorLive,
        disabled: remoteOnly || !editorLive || !pickrFeatureOn,
        dot: pickrOn && editorLive ? t.accent : t.dim,
        tip: remoteOnly
          ? "Available on local spaces only"
          : !pickrFeatureOn
            ? "Pickr is off in Settings"
            : (!editorLive ? "Open the editor in this space first" : (pickrOn ? "Turn Pickr selection off" : "Turn Pickr selection on")),
        onClick: (clickCx) => ui.runCall(copy, clickCx, { op: "pickr", on: !pickrOn }),
      }))
      .child(ui.subtleButton({
        id: "editor-marks-clear",
        label: "Clear",
        t,
        hairline,
        disabled: remoteOnly || !editorLive || marks.length === 0,
        tip: remoteOnly ? "Available on local spaces only" : "Remove all marks",
        onClick: (clickCx) => ui.runCall(copy, clickCx, { op: "marks_clear" }),
      })))
    .child(h_flex().w_full().min_w(0).gap(6).items_center()
      .child(ui.actionButton({
        id: "editor-add-snippets",
        label: "Add to Snippets",
        t,
        hairline,
        primary: true,
        full: true,
        disabled: !editorLive,
        tip: addTip,
        onClick: (clickCx) => ui.runSnippets(copy, clickCx, { type: "add-from-marks" }),
      }))
      .child(ui.actionButton({
        id: "editor-model-chip",
        label: formatModelButtonLabel(modelChoice),
        t,
        hairline,
        full: true,
        disabled: modelDisabled,
        tip: modelTip,
        onClick: (_clickCx, event) => toggleModelOverlay(copy, editor, event),
      })))
    .when(marks.length === 0, (el) => el.child(
      div().py(4).whitespace_normal().text_size(hairline ? S.fontSize.small : 11.5).text_color(t.dim)
        .child(marksEmptyText),
    ))
    .children(marks.map((mark, index) => renderMarkRow(mark, index, { cwd, copy, t, mono, hairline, ui })));
}
