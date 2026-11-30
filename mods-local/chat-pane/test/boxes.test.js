// node --test mods-local/chat-pane/test/boxes.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { parseTranscript } from "../../_lib/transcript.js";
import {
  CHAT_VIEW_BOXES,
  CHAT_VIEW_CLASSIC,
  CHAT_VIEW_KEY,
  buildBoxEntries,
  readChatView,
  writeChatView,
} from "../boxes.js";

test("stored view switch keeps Classic, switches back to Boxes in the same store, and defaults to Boxes on missing or damaged storage", () => {
  const store = {};
  const setShared = (k, v) => { store[k] = v; };
  const readShared = (k) => store[k];

  assert.equal(readChatView(readShared), CHAT_VIEW_BOXES);

  // Classic persists in the store, and switching back to Boxes overwrites it in the same store.
  writeChatView(setShared, CHAT_VIEW_CLASSIC);
  assert.equal(readChatView(readShared), CHAT_VIEW_CLASSIC);
  writeChatView(setShared, CHAT_VIEW_BOXES);
  assert.equal(readChatView(readShared), CHAT_VIEW_BOXES);

  // Unreadable or damaged stored values fall back to Boxes.
  assert.equal(readChatView(() => { throw new Error("storage unavailable"); }), CHAT_VIEW_BOXES);
  for (const damaged of [null, "", "   ", "unknown", "virtual", 42, true, false, {}, [], [CHAT_VIEW_CLASSIC]]) {
    assert.equal(readChatView((k) => (k === CHAT_VIEW_KEY ? damaged : undefined)), CHAT_VIEW_BOXES, `readChatView(${JSON.stringify(damaged)})`);
  }
});

test("a prompt of another agent that does not fold shows whole under its sender, not as an owner prompt", () => {
  const prompt = '<hc from="t1 Alice">Wait</hc><hc from="t2 Bob">Go</hc>';
  const line = JSON.stringify({ type: "user", timestamp: "2026-11-29T10:00:00Z", message: { role: "user", content: prompt } });
  const { turns } = parseTranscript(line + "\n");
  const prompts = buildBoxEntries(turns).filter((e) => e.kind === "user" || e.kind === "hc_note");
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].kind, "hc_note");
  assert.equal(prompts[0].note.from, "t1 Alice");
  assert.equal(prompts[0].text, prompt);
});
