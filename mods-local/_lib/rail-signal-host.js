// Shared state and queued commands for the two panel timers and the rail controls.
import { layout, notify, props, run, setShared, shared } from "herdr";
import { FOLD_KEY, railBlock } from "./fold.js";
import { RAIL_RESIZE_KEY, findRightContext } from "./rail-resize.js";
import { blockOwners, newRequest, requestState, takeRequest } from "./rail-open.js";
import {
  PEEK_KEY, RAIL_DRAG_KEY, SIGNAL_SETTINGS_KEY, encodeSignalOpen, isModPeeked, isPanelOpenByLayout,
  isRailDragging, planOpenSignal, signalSettings,
} from "./rail-signal.js";

// Keep the single-record form when only one layout has a peek. Only replace the current layout.
function records() {
  const raw = shared(PEEK_KEY);
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
}

export function currentPeek() {
  const name = shared("layout");
  return records().find(p => p?.layoutName === name) ?? null;
}

export function savePeek(peek) {
  const name = shared("layout");
  const others = records().filter(p => p?.layoutName && p.layoutName !== name);
  if (peek) others.push(peek);
  setShared(PEEK_KEY, others.length > 1 ? others : others[0] ?? null);
}

// run() queues commands. Either timer can retire the peek before layout() shows the change.
// Keep the badge protected until a snapshot actually hides/folds Artifactr, or the owner acts.
const RESTORING = "rail.signal-restoring";
function restoring() {
  const names = shared(RESTORING);
  return new Set(Array.isArray(names) ? names : []);
}

function release(name) {
  const names = restoring();
  if (names.delete(name)) setShared(RESTORING, [...names]);
}

// Only the cancellation token crosses mod boundaries. A reload cannot replay a private request.
const DEFERRED = "rail.signal-deferred";
export function cancelDeferredPeeks() {
  if (shared(DEFERRED)) setShared(DEFERRED, null);
}

export function deferPeek(now) {
  let token = shared(DEFERRED);
  if (!token) {
    token = newRequest(now, "right").id;
    setShared(DEFERRED, token);
  }
  return { token, layoutName: shared("layout"), until: now + 15_000, rail: JSON.stringify(findRightContext(layout())?.right) };
}

export function retryPeek(view, mod, now) {
  const pending = view.pendingPeek;
  if (!pending) return;
  if (pending.token !== shared(DEFERRED) || now > pending.until || pending.layoutName !== shared("layout")) {
    view.pendingPeek = null;
    return;
  }
  if (currentPeek()?.dragging || isRailDragging(shared(RAIL_DRAG_KEY), now)) return;
  view.pendingPeek = null;
  // A native resize or a layout command can also intervene without a panel button click.
  if (pending.rail !== JSON.stringify(findRightContext(layout())?.right)) return;
  const cfg = signalSettings(shared(SIGNAL_SETTINGS_KEY), mod);
  if (cfg.peek) view.triggerRailPeek(cfg.peekMs, now);
}

export function claimPeek() {
  cancelDeferredPeeks();
  if (currentPeek()) savePeek(null);
  release(shared("layout"));
}

export function finishAutomaticPeek() {
  const name = shared("layout");
  if (isModPeeked(currentPeek(), name, "artifacts") && isPanelOpenByLayout(layout(), "artifacts")) {
    setShared(RESTORING, [...restoring().add(name)]);
  }
  savePeek(null);
}

export function waitingForRestore() {
  const name = shared("layout");
  if (!restoring().has(name)) return false;
  if (isPanelOpenByLayout(layout(), "artifacts")) return true;
  release(name);
  return false;
}

// Native dividers consume the press. Passively hold this peek on left-button motion anywhere
// in the window, including a sibling divider. As in the native tracker, a non-left move also
// ends the drag. Both panel timers see the hold, even through a pause in movement.
export function watchPeekDrag(el, view) {
  const peek = currentPeek();
  if (!peek?.id) return el;
  const hold = dragging => {
    const active = currentPeek();
    if (active?.id !== peek.id || Boolean(active.dragging) === dragging) return;
    if (!dragging) setShared(RAIL_DRAG_KEY, { at: Date.now() });
    savePeek({ ...active, dragging });
  };
  el = el.on_size_change(({ height }) => {
    const viewport = window.viewport_size();
    const prev = view.peekSize;
    view.peekSize = { id: peek.id, height, viewport };
    if (prev?.id !== peek.id || prev.height === height || prev.viewport.height !== viewport.height
      || prev.viewport.width !== viewport.width || currentPeek()?.id !== peek.id) return;
    // Older hosts omit pressed_button. Also report live panel motion before layout() changes.
    const now = Date.now();
    if (now - (shared(RAIL_DRAG_KEY)?.at ?? 0) >= 200) setShared(RAIL_DRAG_KEY, { at: now });
  });
  if (typeof el.on_window_mouse_move !== "function" || typeof el.on_window_mouse_up !== "function") return el;
  return el.on_window_mouse_move(event => {
    if (event.pressed_button !== undefined) hold(event.pressed_button === "left");
  }).on_window_mouse_up("left", () => hold(false));
}

export function signalOpenFailed(mod) {
  notify({ title: mod === "walkr" ? "Could not open the Walkr session" : "Could not open the artifact", level: "warning" });
  return false;
}

// A hidden panel cannot receive nextCommand(). Ask its existing reader for a fresh membership
// check. This is separate from the rail button's open request; a miss cannot replace that request.
export const checkKey = mod => `${mod}.signal-check`;
export function checkSignal({ mod, item }) {
  if (!encodeSignalOpen(mod, item)) return;
  const block = railBlock(layout(), mod);
  cancelDeferredPeeks();
  if (!block) return signalOpenFailed(mod);
  setShared(checkKey(mod), { ...newRequest(Date.now(), block.id, Math.random, item), layoutName: shared("layout") });
}

export function takeSignalCheck(mod, requests, others) {
  const key = checkKey(mod), value = shared(key);
  if (!value) return null;
  const step = takeRequest(value, Date.now(), requests,
    block => blockOwners(layout(), block, mod, props(), others),
    item => ({ target: value.layoutName === shared("layout") && encodeSignalOpen(mod, item) ? item : null }));
  if (step.clear) {
    setShared(key, null);
    if (!step.target && step.state !== "taken" && step.state !== "none") signalOpenFailed(mod);
  }
  return step.target ? { ...value, item: step.target } : null;
}

// Only a matching row in a successful read started after the click permits a reveal.
export function revealCheckedSignal(mod, check, startedAt, others, matched) {
  const root = layout(), layoutName = shared("layout"), now = Date.now();
  if (!matched || check.layoutName !== layoutName || requestState(check, now, startedAt) !== "fresh"
    || blockOwners(root, check.block, mod, props(), others) !== 1) return signalOpenFailed(mod);
  const plan = planOpenSignal({ root, layoutName, mod, item: check.item, now,
    rawRailResize: shared(RAIL_RESIZE_KEY), rawFolds: shared(FOLD_KEY) });
  if (!plan || plan.request.value.block !== check.block) return signalOpenFailed(mod);
  claimPeek();
  setShared(plan.request.key, plan.request.value);
  if (plan.folds) setShared(FOLD_KEY, plan.folds);
  if (plan.railResizeSaved) setShared(RAIL_RESIZE_KEY, plan.railResizeSaved);
  for (const [name, args] of plan.commands) run(name, args);
  return true;
}
