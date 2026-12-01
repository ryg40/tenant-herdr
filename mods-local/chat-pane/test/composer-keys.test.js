// node --test mods-local/chat-pane/test/composer-keys.test.js
// Tests Enter / Shift+Enter / Ctrl+Enter / Cmd+Enter / IME / blocked / empty behavior
// through the guarded send path (deliver.js + send.js).
import test from "node:test";
import assert from "node:assert/strict";
import { deliverChecked, deliveryPlan } from "../../_lib/deliver.js";
import { sendMessage } from "../../_lib/send.js";
import {
  COMPOSER_KEY_BINDINGS,
  handleComposerKeyDown,
  handleComposerSubmit,
} from "../composer-keys.js";

function guardedHarness({ target, text }) {
  const hcCalls = [];
  const hcOk = async (args) => {
    hcCalls.push(args);
    return {
      code: 0,
      stdout: JSON.stringify({ held_ms: 0, hold_reason: null, started: true, status: target.reportedState, turn: 1 }),
      stderr: "",
    };
  };
  let sendPromise = null;
  const canSend = () => deliveryPlan(target) !== null;
  const onSend = () => {
    sendPromise = deliverChecked({
      target,
      text,
      expect: { path: "/tmp/session.jsonl", fileId: "dev:1" },
      verify: async () => ({ ok: true, path: "/tmp/session.jsonl", file_id: "dev:1", guessed: false }),
      current: () => target,
      send: (addr, body, cond) => sendMessage({ address: addr, text: body, condition: cond, hcFn: hcOk }),
    });
  };
  return { hcCalls, canSend, onSend, wait: () => sendPromise };
}

test("Enter sends through the guarded send path, Shift+Enter does not send, Ctrl/Cmd+Enter send", async () => {
  const readyTarget = {
    kind: "ready",
    address: "t10a",
    agent: "pi",
    reportedState: "idle",
    reportedApp: "pi",
    status: "idle",
  };

  // Plain Enter sends through deliverChecked -> sendMessage.
  {
    const h = guardedHarness({ target: readyTarget, text: "hello agent" });
    let stopped = false;
    const res = handleComposerKeyDown(
      { key: "enter", modifiers: {} },
      { stop_propagation: () => { stopped = true; } },
      { canSend: h.canSend, getText: () => "hello agent", onSend: h.onSend },
    );
    assert.equal(res.sent, true);
    assert.equal(stopped, true);
    const delivered = await h.wait();
    assert.equal(delivered.sent, true);
    assert.equal(delivered.result.ok, true);
    assert.equal(h.hcCalls.length, 1);
  }

  // Shift+Enter does not send and leaves propagation open for Textarea newline insertion.
  {
    const h = guardedHarness({ target: readyTarget, text: "line one" });
    let stopped = false;
    const res = handleComposerKeyDown(
      { key: "enter", modifiers: { shift: true } },
      { stop_propagation: () => { stopped = true; } },
      { canSend: h.canSend, getText: () => "line one", onSend: h.onSend },
    );
    assert.equal(res.sent, false);
    assert.equal(res.handled, false);
    assert.equal(stopped, false);
    assert.equal(h.hcCalls.length, 0);
  }

  // Ctrl+Enter and Cmd+Enter still send through the guarded path.
  for (const modifiers of [{ control: true }, { platform: true }]) {
    const h = guardedHarness({ target: readyTarget, text: "hello" });
    let stopped = false;
    const res = handleComposerKeyDown(
      { key: "enter", modifiers },
      { stop_propagation: () => { stopped = true; } },
      { canSend: h.canSend, getText: () => "hello", onSend: h.onSend },
    );
    assert.equal(res.sent, true);
    assert.equal(stopped, true);
    const delivered = await h.wait();
    assert.equal(delivered.sent, true);
    assert.equal(h.hcCalls.length, 1);
  }

  // Keybindings intercept Enter, Ctrl+Enter, Cmd+Enter using GPUI's descendant context (`>`),
  // and leave Shift+Enter to Input.
  const strokes = COMPOSER_KEY_BINDINGS.map((b) => b.keystroke);
  assert.ok(strokes.includes("enter"));
  assert.ok(strokes.includes("ctrl-enter"));
  assert.ok(strokes.includes("cmd-enter"));
  assert.equal(strokes.includes("shift-enter"), false);
  // The context is a parent and its focused input: `&&` matches one frame only and never fires.
  for (const b of COMPOSER_KEY_BINDINGS) assert.equal(b.context.includes("&&"), false);
});

test("Enter does not send during IME composition, for a blocked agent, or for empty text", () => {
  const readyTarget = {
    kind: "ready",
    address: "t10a",
    agent: "pi",
    reportedState: "idle",
    reportedApp: "pi",
    status: "idle",
  };
  const blockedTarget = {
    ...readyTarget,
    reportedState: "blocked",
    status: "blocked",
  };

  // IME composition active: does not send and does not swallow the key.
  {
    const h = guardedHarness({ target: readyTarget, text: "nihongo" });
    let stopped = false;
    const res = handleComposerKeyDown(
      { key: "enter", modifiers: {}, isComposing: true },
      { stop_propagation: () => { stopped = true; } },
      { canSend: h.canSend, getText: () => "nihongo", onSend: h.onSend },
    );
    assert.equal(res.sent, false);
    assert.equal(res.handled, false);
    assert.equal(stopped, false);
    assert.equal(h.hcCalls.length, 0);
  }

  // Blocked agent: does not send, and handles the submit so no stray newline is added.
  {
    const h = guardedHarness({ target: blockedTarget, text: "hello" });
    let stopped = false;
    const res = handleComposerKeyDown(
      { key: "enter", modifiers: {} },
      { stop_propagation: () => { stopped = true; } },
      { canSend: h.canSend, getText: () => "hello", onSend: h.onSend },
    );
    assert.equal(res.sent, false);
    assert.equal(res.handled, true);
    assert.equal(stopped, true);
    assert.equal(h.hcCalls.length, 0);

    const act = handleComposerSubmit({ canSend: h.canSend, text: "hello", onSend: h.onSend });
    assert.equal(act.sent, false);
    assert.equal(act.handled, true);
  }

  // Empty or whitespace-only text: does not send, and handles the submit so no stray newline is added.
  for (const blank of ["", "   ", "\n\t  "]) {
    const h = guardedHarness({ target: readyTarget, text: blank });
    let stopped = false;
    const res = handleComposerKeyDown(
      { key: "enter", modifiers: {} },
      { stop_propagation: () => { stopped = true; } },
      { canSend: h.canSend, getText: () => blank, onSend: h.onSend },
    );
    assert.equal(res.sent, false);
    assert.equal(res.handled, true);
    assert.equal(stopped, true);
    assert.equal(h.hcCalls.length, 0);
  }
});
