// node --test mods-local/chat-pane/
import test from "node:test";
import assert from "node:assert/strict";
import { sendMessage } from "../../_lib/send.js";
import { bindTarget, resolveBoundTarget } from "../target.js";

test("Send goes to the bound target after focus changes, once, and empty text sends nothing", async () => {
  const spaces = [
    { id: "s1", active: true, tabs: [{ id: "tab1" }] },
    { id: "s2", active: false, tabs: [{ id: "tab2" }] },
  ];
  const panes = [
    { pane: "p1", tab: "tab1", terminal: "t10a" },
    { pane: "p2", tab: "tab2", terminal: "t20b" },
  ];
  const terminals = [
    { address: "t10a", state: "live", pid: 1001, created_ms: 1000, labels: { "skill.role": "coordinator" }, report: { app: "claude-code" } },
    { address: "t20b", state: "live", pid: 2002, created_ms: 2000, labels: { "skill.role": "coordinator" }, report: { app: "claude-code" } },
  ];

  // Bind while space s1 is focused.
  const binding = bindTarget({ terminals, spaces, panes, focused: { space: "s1" } });

  // Focus moves to space s2; resolving the bound target must still return t10a.
  const target = resolveBoundTarget(binding, {
    terminals,
    panes,
    agents: [],
    spaces: [
      { id: "s1", active: false, tabs: [{ id: "tab1" }] },
      { id: "s2", active: true, tabs: [{ id: "tab2" }] },
    ],
    focused: { space: "s2" },
  });
  assert.equal(target.kind, "ready");
  assert.equal(target.address, "t10a");

  const calls = [];
  const hcOk = async (args) => {
    calls.push(args);
    // The receipt that herdr-core prints for a send (SendResult).
    return { code: 0, stdout: JSON.stringify({ held_ms: 0, hold_reason: null, started: true, status: "idle", turn: 1 }), stderr: "" };
  };

  const condition = { state: "idle", app: "claude-code" };
  const empty = await sendMessage({ address: target.address, text: "   \n\t ", hcFn: hcOk, condition });
  assert.equal(empty.ok, false);
  assert.equal(empty.skipped, true);
  assert.equal(calls.length, 0);

  const exactText = "  hello world  ";
  const sent = await sendMessage({ address: target.address, text: exactText, hcFn: hcOk, condition });
  assert.equal(sent.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].includes("t10a"), true);
  assert.equal(calls[0].includes("t20b"), false);
  assert.equal(calls[0][calls[0].length - 1], exactText);
});

test("With two coordinator terminals in the space and no prop, the target is none", () => {
  const spaces = [{ id: "s1", active: true, tabs: [{ id: "tab1" }] }];
  const panes = [
    { pane: "p1", tab: "tab1", terminal: "t1" },
    { pane: "p2", tab: "tab1", terminal: "t2" },
  ];
  const terminals = [
    { address: "t1", state: "live", labels: { "skill.role": "coordinator" }, report: { app: "claude-code" } },
    { address: "t2", state: "live", labels: { "skill.role": "coordinator" }, report: { app: "claude-code" } },
  ];

  const binding = bindTarget({ terminals, spaces, panes, focused: { space: "s1" } });
  const target = resolveBoundTarget(binding, { terminals, panes, agents: [] });
  assert.equal(target.kind, "none");
});
