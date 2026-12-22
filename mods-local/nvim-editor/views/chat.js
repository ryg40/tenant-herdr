// views/chat.js: foldable Mini chat section of the right-rail Editor block (spec section 7).
// Manages its retained `TextareaState` composer strictly outside `render()` (in `initChat`,
// `syncChat`, and `closeChat`), binds Enter to send while leaving Shift+Enter to insert a
// newline, and acts exclusively through `copy.chat(action)`.
import { div } from "gpui-kit";
import { OUTDATED_NOTICE } from "../store.js";
import { v_flex, h_flex, Textarea, TextareaState, TextView } from "gpui-base";
import { HAIRLINE_SHAPES as S } from "../../_lib/look.js";
import { hexColor, imagesAsLinks, literalMarkdown, openExternalUrl } from "../../_lib/markdown.js";
import { DEFAULT_MODEL_CHOICE } from "../../_lib/editor/model-choice.js";
import {
  CHAT_COMPOSER_KEY_BINDINGS,
  CHAT_COMPOSER_KEY_CONTEXT,
  CHAT_COMPOSER_SUBMIT_ACTION,
  formatAttachedSnippetsHint,
  formatCompactTokens,
  handleChatComposerKeyDown,
  handleChatComposerSubmit,
  splitFoldedChatHistory,
} from "../../_lib/editor/chat-request.js";

const COMPOSER_HEIGHT = 48;

function ownOf(copy) {
  if (!copy.own.chat) {
    copy.own.chat = {
      composer: null,
      focused: false,
      hasText: false,
      syncing: false,
      spaceKey: null,
      open: true,
      historyOpen: false,
      expandedDiffs: new Set(),
      drafts: new Map(),
      draftRevs: new Map(),
      errors: new Map(),
      submitting: new Set(),
      asyncCx: null,
      keysBound: false,
    };
  }
  return copy.own.chat;
}

/** Records a space-scoped Mini chat error so switching spaces never shows another space's error. */
export function setChatSpaceError(copy, spaceKey, message) {
  if (!spaceKey || typeof message !== "string" || !message) return;
  ownOf(copy).errors.set(spaceKey, message);
}

/** Clears any view-local Mini chat error for `spaceKey`. */
export function clearChatSpaceError(copy, spaceKey) {
  if (!spaceKey || !copy.own?.chat?.errors) return;
  copy.own.chat.errors.delete(spaceKey);
}

function safeReadValue(state, fallback = "") {
  try {
    const val = state?.value?.();
    return typeof val === "string" ? val : fallback;
  } catch {
    return fallback;
  }
}

function safeSetValue(own, state, nextText) {
  own.syncing = true;
  try { state?.set_value?.(nextText); } catch { /* state released */ } finally {
    own.syncing = false;
  }
}

function safeRelease(state) {
  try { state?.release?.(); } catch { /* ignore */ }
}

function ensureComposerState(copy, own) {
  if (own.composer) return own.composer;
  const st = TextareaState.new({
    placeholder: "Ask about scratch.md…",
    value: "",
    rows: 2,
  });
  st.set_soft_wrap?.(true);
  st.on("focus", (_ev, focusCx) => {
    if (own.composer !== st) return;
    if (!own.focused) {
      own.focused = true;
      focusCx?.notify?.();
    }
  });
  st.on("blur", (_ev, blurCx) => {
    if (own.composer !== st) return;
    if (own.focused) {
      own.focused = false;
      blurCx?.notify?.();
    }
  });
  st.on("change", (_ev, changeCx) => {
    if (own.syncing || own.composer !== st) return;
    const text = safeReadValue(st, "");
    if (own.spaceKey) {
      own.drafts.set(own.spaceKey, text);
      own.draftRevs.set(own.spaceKey, (own.draftRevs.get(own.spaceKey) ?? 0) + 1);
    }
    const nextHasText = text.trim().length > 0;
    if (nextHasText !== own.hasText) {
      own.hasText = nextHasText;
      changeCx?.notify?.();
    }
  });
  own.composer = st;
  return st;
}

/** Initializes Mini chat composer state and key bindings (called from `views/side.js` `init`). */
export function initChat(copy, cx) {
  const own = ownOf(copy);
  own.asyncCx = cx;
  if (!copy.checking && !own.keysBound) {
    own.keysBound = true;
    try { cx?.bind_keys?.(CHAT_COMPOSER_KEY_BINDINGS); } catch { /* fallback to on_key_down */ }
  }
  syncChat(copy, cx);
}

/** Reconciles composer draft state across space switches outside `render()`. */
export function syncChat(copy, cx) {
  const own = ownOf(copy);
  if (cx) own.asyncCx = cx;
  const editor = copy.editor ?? {};
  const nextKey = typeof editor.key === "string" && editor.key ? editor.key : null;

  if (!copy.checking && !own.keysBound && cx?.bind_keys) {
    own.keysBound = true;
    try { cx.bind_keys(CHAT_COMPOSER_KEY_BINDINGS); } catch { /* fallback */ }
  }

  if (nextKey) {
    const comp = ensureComposerState(copy, own);
    if (nextKey !== own.spaceKey) {
      if (own.spaceKey) {
        own.drafts.set(own.spaceKey, safeReadValue(comp, ""));
      }
      own.spaceKey = nextKey;
      own.historyOpen = false;
      own.expandedDiffs.clear();
      const restored = own.drafts.get(nextKey) ?? "";
      safeSetValue(own, comp, restored);
      own.hasText = restored.trim().length > 0;
    }
  } else {
    if (own.spaceKey && own.composer) {
      own.drafts.set(own.spaceKey, safeReadValue(own.composer, ""));
    }
    own.spaceKey = null;
    own.historyOpen = false;
    own.expandedDiffs.clear();
    if (own.composer) {
      safeRelease(own.composer);
      own.composer = null;
      own.focused = false;
      own.hasText = false;
    }
  }
}

/** Releases retained composer `TextareaState` on view close. */
export function closeChat(copy) {
  const own = copy.own?.chat;
  if (!own) return;
  if (own.composer) {
    safeRelease(own.composer);
    own.composer = null;
  }
  own.focused = false;
  own.hasText = false;
}

function submitComposer(copy, own, editor, ui, cx) {
  if (copy.checking || !editor.key || !own.composer) return;
  const targetKey = editor.key;
  if (own.submitting.has(targetKey)) return;
  const rawText = safeReadValue(own.composer, "");
  const text = rawText.trim();
  if (!text) return;

  safeSetValue(own, own.composer, "");
  own.hasText = false;
  own.drafts.set(targetKey, "");
  const submitRev = (own.draftRevs.get(targetKey) ?? 0) + 1;
  own.draftRevs.set(targetKey, submitRev);
  own.errors.delete(targetKey);
  own.submitting.add(targetKey);
  cx?.notify?.();

  Promise.resolve(copy.chat?.({ type: "send", text, spaceKey: targetKey }))
    .catch((err) => ({ ok: false, error: String(err?.message ?? err) }))
    .then((res) => {
      own.submitting.delete(targetKey);
      const failedBeforeStart = Boolean(
        res && res.ok === false && !res.userMessage && !res.assistantMessage,
      );
      if (failedBeforeStart) {
        if (typeof res.error === "string" && res.error) {
          own.errors.set(targetKey, res.error);
        }
        // Restore into the originating space's draft ONLY if it has not been edited since submit.
        const draftUnchanged = own.draftRevs.get(targetKey) === submitRev
          && !(own.drafts.get(targetKey) ?? "").trim();
        if (draftUnchanged) {
          own.drafts.set(targetKey, rawText);
          if (own.composer && own.spaceKey === targetKey) {
            safeSetValue(own, own.composer, rawText);
            own.hasText = rawText.trim().length > 0;
          }
        }
        (own.asyncCx ?? cx)?.notify?.();
      } else if (res && res.ok === false && typeof res.error === "string" && res.error) {
        own.errors.set(targetKey, res.error);
        (own.asyncCx ?? cx)?.notify?.();
      }
    });
}

// The text of a message: the mouse selects it, and the copy key of the app copies it.
function messageText(id, markdown, { t, hairline }) {
  const size = hairline ? S.fontSize.small : 11.5;
  return TextView.markdown(id, markdown, {
    foreground: hexColor(t.foreground), muted_foreground: hexColor(t.muted), link: hexColor(t.ansi4),
    heading_color: hexColor(t.foreground), border: hexColor(t.border), code_background: hexColor(t.canvas),
    inline_code_background: hexColor(t.raised), code_block_radius: hairline ? S.radius.chip : 6,
    heading_sizes: Array(6).fill(size), code_text_size: size, paragraph_gap: 6,
  })
    .w_full().min_w(0).text_size(size).line_height(1.4).text_color(t.foreground)
    .selectable(true)
    .on_link_click((url, cx) => openExternalUrl(url, cx));
}

function renderDiffBox(msg, { t, mono, hairline }) {
  const diff = msg.diff;
  if (!diff || !Array.isArray(diff.lines) || diff.lines.length === 0) return null;
  const addColor = t.done ?? t.ansi2 ?? t.accent;
  const delColor = t.ansi1 ?? t.blocked ?? t.foreground;

  const rows = diff.lines.map((line, idx) => {
    let prefix = "  ";
    let color = t.dim;
    if (line.type === "add") {
      prefix = "+ ";
      color = addColor;
    } else if (line.type === "del") {
      prefix = "- ";
      color = delColor;
    } else if (line.type === "gap") {
      prefix = "";
      color = t.muted;
    }
    return div()
      .id(`editor-chat-diff-line-${msg.id}-${idx}`)
      .w_full().min_w(0).whitespace_normal()
      .font_family(mono).text_size(hairline ? S.fontSize.label : 10.5).line_height(1.35)
      .text_color(color)
      .child(`${prefix}${line.text}`);
  });

  if (diff.truncated) {
    rows.push(
      div().w_full().min_w(0).pt(2)
        .font_family(mono).text_size(hairline ? S.fontSize.label : 10).text_color(t.muted)
        .child(`… showing ${diff.lines.length} of ${diff.totalDiffLines} lines`),
    );
  }

  return v_flex()
    .id(`editor-chat-diff-${msg.id}`)
    .w_full().min_w(0).mt(2).px(7).py(5).gap(1)
    .rounded(hairline ? S.radius.chip : 6)
    .bg(t.canvas).border_1().border_color(t.border)
    .children(rows);
}

function renderUserMessage(msg, { t, mono, hairline, ui }) {
  const snippetBadge = msg.snippetCount > 0
    ? `+${msg.snippetCount} ${msg.snippetCount === 1 ? "snippet" : "snippets"}`
    : null;

  return v_flex()
    .id(`editor-chat-msg-${msg.id}`)
    .w_full().min_w(0).pl(20)
    .child(
      v_flex().w_full().min_w(0).px(hairline ? 8 : 10).py(5).gap(2)
        .rounded(hairline ? S.radius.card : 9)
        .bg(ui.alpha(t.accent, hairline ? "18" : "24"))
        .border_1().border_color(ui.alpha(t.accent, "55"))
        .child(
          messageText(`editor-chat-text-${msg.id}`, literalMarkdown(msg.text), { t, hairline }),
        )
        .when(Boolean(snippetBadge), (el) => el.child(
          div().w_full().min_w(0).font_family(mono)
            .text_size(hairline ? S.fontSize.label : 10).text_color(t.accent)
            .child(snippetBadge),
        )),
    );
}

function renderAssistantMessage(msg, { copy, own, t, mono, hairline, editor, ui, scratchFile, actionsDisabled }) {
  const doneColor = t.done ?? t.ansi2 ?? t.accent;
  const warnColor = t.blocked ?? t.ansi3 ?? t.accent;
  const errColor = t.ansi1 ?? t.blocked ?? t.foreground;
  const isPending = Boolean(msg.pending);
  const diffOpen = Boolean(msg.hasDiff && (typeof msg.diffOpen === "boolean" ? msg.diffOpen : own.expandedDiffs.has(msg.id)));
  const summarySuffix = msg.changeSummary ? ` · ${msg.changeSummary}` : "";

  let statusLine = null;
  let statusColor = t.dim;
  if (isPending) {
    statusLine = `⚠ ${scratchFile} changed during run${msg.pending.summary ? ` · ${msg.pending.summary}` : ""}`;
    statusColor = warnColor;
  } else if (msg.applied && !msg.undone) {
    statusLine = `✓ ${scratchFile} edited${summarySuffix}`;
    statusColor = doneColor;
  } else if (msg.undone) {
    statusLine = `↺ Undone${summarySuffix}`;
    statusColor = t.muted;
  } else if (msg.dropped) {
    statusLine = "Change dropped";
    statusColor = t.muted;
  } else if (msg.refusalReason) {
    statusLine = `⚠ ${msg.refusalReason}`;
    statusColor = msg.status === "capped" ? warnColor : errColor;
  } else if (msg.status === "capped" || msg.status === "stopped" || msg.status === "failed") {
    statusLine = msg.status === "capped" ? "Stopped at token cap" : (msg.status === "stopped" ? "Stopped" : "Failed");
    statusColor = msg.status === "failed" ? errColor : warnColor;
  }

  const noticeText = msg.notice || (isPending ? msg.pending.reason : null);
  const showActions = isPending || msg.hasDiff || msg.canUndo;
  const diffEl = diffOpen ? renderDiffBox(msg, { t, mono, hairline }) : null;

  return v_flex()
    .id(`editor-chat-msg-${msg.id}`)
    .w_full().min_w(0).pr(10)
    .child(
      v_flex().w_full().min_w(0).px(hairline ? 8 : 10).py(6).gap(4)
        .rounded(hairline ? S.radius.card : 9)
        .bg(isPending ? ui.alpha(warnColor, hairline ? "10" : "18") : t.surface)
        .border_1().border_color(isPending ? ui.alpha(warnColor, "77") : t.border)
        .when(Boolean(statusLine), (el) => el.child(
          div().id(`editor-chat-status-${msg.id}`).w_full().min_w(0).whitespace_normal()
            .font_family(mono).text_size(hairline ? S.fontSize.label : 10.5).font_medium()
            .text_color(statusColor)
            .child(statusLine),
        ))
        .when(Boolean(msg.text) && msg.text !== msg.refusalReason, (el) => el.child(
          messageText(`editor-chat-text-${msg.id}`, imagesAsLinks(msg.text), { t, hairline }),
        ))
        .when(Boolean(noticeText), (el) => el.child(
          div().id(`editor-chat-notice-${msg.id}`).w_full().min_w(0).whitespace_normal()
            .text_size(hairline ? S.fontSize.label : 10.5).text_color(msg.undoBlocked ? warnColor : t.muted)
            .child(noticeText),
        ))
        .when(showActions, (el) => {
          const btns = [];
          if (isPending) {
            btns.push(ui.subtleButton({
              id: `editor-chat-apply-${msg.id}`,
              label: "Apply",
              t,
              hairline,
              active: true,
              disabled: actionsDisabled,
              tip: "Review against the current scratch page and apply",
              onClick: (clickCx) => ui.runChat(copy, clickCx, { type: "apply", spaceKey: editor.key, messageId: msg.id }),
            }));
          }
          if (msg.hasDiff) {
            btns.push(ui.subtleButton({
              id: `editor-chat-diff-toggle-${msg.id}`,
              label: diffOpen ? "Hide change" : "Show change",
              t,
              hairline,
              active: diffOpen,
              disabled: isPending && !diffOpen && actionsDisabled,
              tip: diffOpen ? "Hide scratch page diff" : "Show scratch page diff against the current page",
              onClick: (clickCx) => {
                const nextOpen = !diffOpen;
                if (nextOpen) own.expandedDiffs.add(msg.id);
                else own.expandedDiffs.delete(msg.id);
                clickCx.notify();
                ui.runChat(copy, clickCx, {
                  type: "toggleDiff",
                  spaceKey: editor.key,
                  messageId: msg.id,
                  open: nextOpen,
                });
              },
            }));
          }
          if (isPending) {
            btns.push(ui.subtleButton({
              id: `editor-chat-drop-${msg.id}`,
              label: "Drop",
              t,
              hairline,
              disabled: actionsDisabled,
              tip: "Discard this pending scratch page change",
              onClick: (clickCx) => ui.runChat(copy, clickCx, { type: "drop", spaceKey: editor.key, messageId: msg.id }),
            }));
          } else if (msg.canUndo) {
            btns.push(ui.subtleButton({
              id: `editor-chat-undo-${msg.id}`,
              label: "Undo",
              t,
              hairline,
              disabled: actionsDisabled,
              tip: "Undo this scratch page edit (refuses if later edits exist)",
              onClick: (clickCx) => ui.runChat(copy, clickCx, { type: "undo", spaceKey: editor.key, messageId: msg.id }),
            }));
          }
          return el.child(h_flex().w_full().min_w(0).pt(1).gap(5).flex_wrap().items_center().children(btns));
        })
        .when(Boolean(diffEl), (el) => el.child(diffEl)),
    );
}

export function renderChat(copy, { t, mono, hairline, editor, ui }) {
  const own = ownOf(copy);
  const features = editor.features ?? {};
  const remoteOnly = Boolean(editor.space && !editor.key);
  const enabled = features.enabled !== false;
  const canUseChat = !remoteOnly && Boolean(editor.key) && enabled;
  const chat = editor.chat ?? {
    messages: [],
    running: null,
    busyAction: null,
    historyOpen: undefined,
    error: null,
    loaded: false,
    scratchFile: null,
  };
  const messages = Array.isArray(chat.messages) ? chat.messages : [];
  const running = chat.running ?? null;
  const isRunning = Boolean(running);
  const busyAction = typeof chat.busyAction === "string" && chat.busyAction ? chat.busyAction : null;
  const actionsDisabled = isRunning || Boolean(busyAction);
  const choice = editor.model?.choice ?? DEFAULT_MODEL_CHOICE;
  const scratchFile = chat.scratchFile || "scratch.md";
  const open = own.open !== false;
  const chevron = open ? "▾" : "▸";
  const stopProp = (_e, cx) => cx.stop_propagation();

  const attachedHint = canUseChat
    ? formatAttachedSnippetsHint(editor.snippets?.items)
    : {
        totalChecked: 0,
        includedCount: 0,
        omittedCount: 0,
        shortenedCount: 0,
        truncatedBodyCount: 0,
        hitCountLimit: false,
        hitCharLimit: false,
        chip: "",
        detail: "",
      };

  const subtitle = isRunning
    ? `${scratchFile} · ${running.applying ? "applying…" : (running.stopping ? "stopping…" : `${Math.floor(running.seconds ?? 0)}s · ${formatCompactTokens(running.tokens ?? 0)}`)}`
    : `${scratchFile} · ${choice.model} ${choice.thinking}`;

  const { earlier, recent } = splitFoldedChatHistory(messages);
  const historyOpen = typeof chat.historyOpen === "boolean" ? chat.historyOpen : own.historyOpen;
  const shownMessages = historyOpen ? [...earlier, ...recent] : recent;
  const composerHasText = own.composer ? safeReadValue(own.composer, "").trim().length > 0 : false;
  const isSubmitting = Boolean(editor.key && own.submitting.has(editor.key));
  const canSend = canUseChat && !actionsDisabled && !isSubmitting && Boolean(own.composer);
  const spaceError = editor.key ? (own.errors.get(editor.key) ?? null) : null;
  const chatError = (typeof chat.error === "string" && chat.error) ? chat.error : spaceError;

  const runningLine = isRunning
    ? [
        running.applying ? "Applying…" : (running.stopping ? "Stopping…" : (running.stopFailed ? "Stop failed" : "Running")),
        `${Math.max(0, Math.round(running.seconds ?? 0))} s`,
        `${formatCompactTokens(running.tokens ?? 0)} / ${formatCompactTokens(running.tokenCap ?? 75000)} tokens`,
        running.lastTool ? running.lastTool : null,
      ].filter(Boolean).join(" · ")
    : null;

  const header = h_flex().id("editor-chat-header").w_full().min_w(0).gap(6).items_center()
    .cursor_pointer()
    .tooltip(remoteOnly ? "Available on local spaces only" : (open ? "Fold Chat" : "Expand Chat"))
    .on_click((_e, clickCx) => {
      own.open = !open;
      clickCx.notify();
    })
    .child(div().w(10).flex_none().text_size(hairline ? S.fontSize.label : 10).text_color(t.dim).child(chevron))
    .child(div().flex_none().text_size(hairline ? S.fontSize.label : 11).font_semibold().text_color(t.dim)
      .child(hairline ? "CHAT" : "Chat"))
    .child(div().flex_1().min_w(0).truncate().font_family(mono)
      .text_size(hairline ? S.fontSize.label : 10.5).text_color(isRunning ? (t.working ?? t.accent) : t.dim)
      .child(subtitle))
    .child(ui.subtleButton({
      id: "editor-chat-new",
      label: "New",
      t,
      hairline,
      disabled: !canUseChat || actionsDisabled || messages.length === 0,
      tip: remoteOnly
        ? "Available on local spaces only"
        : actionsDisabled
          ? "Wait for the current request or action to finish first"
          : "Clear chat history for this space",
      onClick: (clickCx) => {
        clickCx.stop_propagation();
        const targetKey = editor.key;
        Promise.resolve(ui.runChat(copy, clickCx, { type: "clear", spaceKey: targetKey })).then((res) => {
          if (res?.ok && own.spaceKey === targetKey) {
            own.historyOpen = false;
            own.expandedDiffs.clear();
            (own.asyncCx ?? clickCx)?.notify?.();
          }
        });
      },
    }).on_mouse_down("left", stopProp));

  if (!open) {
    return v_flex().id("editor-chat-section").w_full().min_w(0).gap(6).child(header);
  }

  if (remoteOnly) {
    return v_flex().id("editor-chat-section").w_full().min_w(0).gap(6)
      .child(header)
      .child(
        div().id("editor-chat-remote").w_full().min_w(0).px(8).py(6)
          .rounded(hairline ? S.radius.card : 8).border_1().border_color(t.border).bg(t.surface)
          .whitespace_normal().text_size(hairline ? S.fontSize.small : 11.5).text_color(t.dim)
          .child("Available on local spaces only."),
      );
  }

  const section = v_flex().id("editor-chat-section").w_full().min_w(0).gap(6)
    .child(header);

  // The panel already shows this error with the Restart editor action.
  if (typeof chatError === "string" && chatError && !chatError.includes(OUTDATED_NOTICE)) {
    section.child(
      div().id("editor-chat-error").w_full().min_w(0).px(8).py(5)
        .rounded(hairline ? S.radius.card : 8).border_1()
        .border_color(ui.alpha(t.ansi1 ?? t.blocked ?? t.foreground, "66"))
        .bg(ui.alpha(t.ansi1 ?? t.blocked ?? t.foreground, hairline ? "12" : "1c"))
        .whitespace_normal().text_size(hairline ? S.fontSize.label : 11)
        .text_color(t.ansi1 ?? t.blocked ?? t.foreground)
        .child(chatError),
    );
  }

  if (earlier.length > 0) {
    const label = historyOpen
      ? `▾ Hide ${earlier.length} earlier ${earlier.length === 1 ? "message" : "messages"}`
      : `▸ ${earlier.length} earlier ${earlier.length === 1 ? "message" : "messages"}`;
    section.child(
      h_flex().id("editor-chat-history-toggle").w_full().min_w(0).py(2).px(4)
        .rounded(hairline ? S.radius.chip : 6).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .text_size(hairline ? S.fontSize.label : 11).text_color(t.muted)
        .on_click((_e, clickCx) => {
          const nextOpen = !historyOpen;
          own.historyOpen = nextOpen;
          clickCx.notify();
          ui.runChat(copy, clickCx, { type: "toggleHistory", spaceKey: editor.key, open: nextOpen });
        })
        .child(label),
    );
  }

  for (const msg of shownMessages) {
    if (msg.role === "user") {
      section.child(renderUserMessage(msg, { t, mono, hairline, ui }));
    } else {
      section.child(renderAssistantMessage(msg, { copy, own, t, mono, hairline, editor, ui, scratchFile, actionsDisabled }));
    }
  }

  if (isRunning && runningLine) {
    const runColor = t.working ?? t.accent;
    section.child(
      h_flex().id("editor-chat-running").w_full().min_w(0).px(8).py(5).gap(6).items_center()
        .rounded(hairline ? S.radius.card : 8).border_1().border_color(ui.alpha(runColor, "66"))
        .bg(ui.alpha(runColor, hairline ? "12" : "1c"))
        .child(div().size(6).flex_none().rounded_full().bg(runColor))
        .child(
          div().flex_1().min_w(0).truncate().font_family(mono)
            .text_size(hairline ? S.fontSize.label : 10.5).text_color(runColor)
            .child(runningLine),
        ),
    );
  }

  if (attachedHint.totalChecked > 0) {
    const hasTrim = attachedHint.omittedCount > 0 || attachedHint.shortenedCount > 0;
    const hintAccent = hasTrim ? (t.blocked ?? t.ansi3 ?? t.accent) : t.accent;
    section.child(
      h_flex().id("editor-chat-snippets-hint").w_full().min_w(0).gap(6).items_center()
        .tooltip(attachedHint.detail)
        .child(
          div().flex_none().px(6).h(18).flex().items_center()
            .rounded(hairline ? S.radius.chip : 999).border_1().border_color(hintAccent)
            .bg(ui.alpha(hintAccent, hairline ? "18" : "24"))
            .font_family(mono).text_size(hairline ? S.fontSize.label : 10).font_medium().text_color(t.foreground)
            .child(attachedHint.chip),
        )
        .child(
          div().flex_1().min_w(0).truncate()
            .text_size(hairline ? S.fontSize.label : 10.5)
            .text_color(hasTrim ? hintAccent : t.dim)
            .child(attachedHint.detail),
        ),
    );
  }

  const composerEl = own.composer && canUseChat
    ? div()
        .id("editor-chat-composer-box")
        .flex_1().min_w(0).overflow_hidden()
        .rounded(hairline ? S.radius.card : 8).border_1()
        .border_color(own.focused ? t.accent : t.input)
        .bg(t.surface)
        .key_context(CHAT_COMPOSER_KEY_CONTEXT)
        .on_action(CHAT_COMPOSER_SUBMIT_ACTION, (_event, actionCx) => {
          actionCx?.stop_propagation?.();
          handleChatComposerSubmit({
            canSend,
            text: safeReadValue(own.composer, ""),
            onSend: (sendCx) => submitComposer(copy, own, editor, ui, sendCx),
            cx: actionCx,
          });
        })
        .on_key_down((event, keyCx) => {
          handleChatComposerKeyDown(event, keyCx, {
            canSend,
            getText: () => safeReadValue(own.composer, ""),
            onSend: (sendCx) => submitComposer(copy, own, editor, ui, sendCx),
          });
        })
        .child(
          Textarea.new(own.composer)
            .w_full().h(COMPOSER_HEIGHT).px(6).py(4)
            .text_size(hairline ? S.fontSize.small : 11.5)
            .text_color(t.foreground),
        )
    : div()
        .id("editor-chat-composer-disabled")
        .flex_1().min_w(0).h(COMPOSER_HEIGHT).px(7).py(5)
        .rounded(hairline ? S.radius.card : 8).border_1().border_color(t.border)
        .bg(hairline ? t.canvas : t.surface).opacity(0.6)
        .text_size(hairline ? S.fontSize.small : 11.5).text_color(t.dim)
        .child(enabled ? "Ask about scratch.md…" : "Editor is off.");

  const stopFailed = running?.stopFailed === true;
  const submitButton = isRunning
    ? ui.actionButton({
        id: "editor-chat-stop",
        label: running.applying ? "Applying" : (running.stopping ? "Stopping" : (stopFailed ? "Retry stop" : "Stop")),
        t,
        hairline,
        active: true,
        disabled: running.stopping === true || running.applying === true,
        tip: running.applying
          ? "Applying scratch edit…"
          : running.stopping
            ? "Stopping chat request…"
            : stopFailed
              ? (running.stopError || "Stop failed; click to retry")
              : "Stop running chat request",
        onClick: (clickCx) => ui.runChat(copy, clickCx, { type: "stop", spaceKey: editor.key }),
      })
    : ui.actionButton({
        id: "editor-chat-send",
        label: "Send",
        t,
        hairline,
        primary: true,
        disabled: !canSend || !composerHasText,
        tip: canUseChat ? "Send (Enter · Shift+Enter for new line)" : "Editor is off",
        onClick: (clickCx) => submitComposer(copy, own, editor, ui, clickCx),
      });

  section.child(
    h_flex().id("editor-chat-composer-row").w_full().min_w(0).gap(6).items_end()
      .child(composerEl)
      .child(submitButton),
  );

  return section;
}
