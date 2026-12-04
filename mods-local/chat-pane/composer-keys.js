// Pure Enter / Shift+Enter / Ctrl+Enter / Cmd+Enter composer key rules shared by
// chat mode (folded-view.js) and Desktop Chat (main.js).
// No import from "gpui-kit", "gpui-base", or "herdr", so Node tests run it directly.

export const COMPOSER_KEY_CONTEXT = "ChatComposer";
export const COMPOSER_SUBMIT_ACTION = "chat-pane.composer-submit";

/**
 * GPUI key bindings installed via `cx.bind_keys` in ChatPane.init().
 * `ChatComposer > Input` uses GPUI's descendant predicate (`>`), matching the wrapper's
 * `ChatComposer` key context around the focused `Textarea`'s `Input` key context (note: `&&`
 * only matches keys on a single `KeyContext` frame). That overrides `Input`'s default `"enter"`
 * and `"secondary-enter"` bindings at the same stack depth so plain Enter, Ctrl+Enter, and
 * Cmd+Enter submit without inserting a newline (including when the composer is empty or
 * blocked). `"shift-enter"` stays unbound here so it reaches `Input`'s own `Enter { shift: true }`
 * action and inserts a newline.
 */
export const COMPOSER_KEY_BINDINGS = Object.freeze([
  Object.freeze({ keystroke: "enter", action: COMPOSER_SUBMIT_ACTION, context: `${COMPOSER_KEY_CONTEXT} > Input` }),
  Object.freeze({ keystroke: "ctrl-enter", action: COMPOSER_SUBMIT_ACTION, context: `${COMPOSER_KEY_CONTEXT} > Input` }),
  Object.freeze({ keystroke: "cmd-enter", action: COMPOSER_SUBMIT_ACTION, context: `${COMPOSER_KEY_CONTEXT} > Input` }),
]);

export function composerSendHint() {
  return "Enter to send · Shift+Enter for new line";
}

export function composerSendTooltip(mac = false) {
  return mac ? "Send (Enter or Cmd+Enter)" : "Send (Enter or Ctrl+Enter)";
}

export function isComposingEvent(event) {
  return Boolean(event?.isComposing || event?.is_composing || event?.composing);
}

/**
 * Classifies a composer key event:
 * - `"submit"`: Enter, Ctrl+Enter, or Cmd+Enter (no Shift, no Alt, not composing)
 * - `"newline"`: Shift+Enter (no Ctrl, Cmd, Alt, not composing)
 * - `"ignore"`: anything else or while an IME composition is active
 */
export function classifyComposerKey(event) {
  if (!event || typeof event !== "object" || isComposingEvent(event)) return "ignore";
  const key = typeof event.key === "string" ? event.key.toLowerCase() : "";
  if (key !== "enter" && key !== "return") return "ignore";
  const mods = event.modifiers && typeof event.modifiers === "object" ? event.modifiers : {};
  const shift = Boolean(mods.shift);
  const ctrl = Boolean(mods.control);
  const cmd = Boolean(mods.platform);
  const alt = Boolean(mods.alt);
  if (alt) return "ignore";
  if (shift) return !ctrl && !cmd ? "newline" : "ignore";
  return "submit";
}

export function safeComposerText(composer) {
  try {
    const val = composer?.value?.();
    return typeof val === "string" ? val : "";
  } catch {
    return "";
  }
}

/**
 * Runs the guarded send callback for a submit action/key.
 * Always marks a non-composing submit attempt as handled so no stray newline is added
 * even when send is disabled or the composer is empty/whitespace.
 * `hasImages`: the composer holds images (ticket 486), so a message without text may go.
 */
export function handleComposerSubmit({
  canSend = false,
  text = "",
  hasImages = false,
  composing = false,
  onSend = null,
  cx = null,
} = {}) {
  if (composing) return { handled: false, sent: false };
  const allowed = typeof canSend === "function" ? Boolean(canSend()) : Boolean(canSend);
  const hasText = (typeof text === "string" && text.trim().length > 0) || Boolean(hasImages);
  if (!allowed || !hasText || typeof onSend !== "function") {
    return { handled: true, sent: false };
  }
  onSend(cx);
  return { handled: true, sent: true };
}

/**
 * Fallback `on_key_down` handler for environments or events that do not route through `on_action`.
 * Stops propagation only for submit chords so Shift+Enter and IME composition pass through untouched.
 */
export function handleComposerKeyDown(event, cx, { canSend = false, getText = null, hasImages = false, onSend = null } = {}) {
  if (classifyComposerKey(event) !== "submit") {
    return { handled: false, sent: false };
  }
  cx?.stop_propagation?.();
  const text = typeof getText === "function" ? getText() : "";
  return handleComposerSubmit({ canSend, text, hasImages, composing: false, onSend, cx });
}
