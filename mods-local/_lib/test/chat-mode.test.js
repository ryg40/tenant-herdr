// node --test mods-local/_lib/test/chat-mode.test.js
// Chat mode safety tests: blocked/wrong-target send refusal and zoom-preserving flip-back invariants.
import test from "node:test";
import assert from "node:assert/strict";
import { enterChatModePlan, exitChatModeCommands } from "../chat-mode.js";
import { deliverChecked } from "../deliver.js";
import { sendMessage } from "../send.js";
import { bindTarget, resolveBoundTarget } from "../../chat-pane/target.js";

const SID = "4e9b6f1a-7c3d-4b2a-9a10-22b8c7d1e501";
const FILE = { ok: true, path: "/sessions/t1.jsonl", file_id: "10:20", reason: null, guessed: false };
const EXPECT = { path: FILE.path, fileId: FILE.file_id };

function claudeTerminal(address, { state = "idle", record = true } = {}) {
  return {
    address,
    state: "live",
    pid: 100,
    created_ms: 1000,
    status: state ? { state, app: "claude-code" } : null,
    report: state ? { state, app: "claude-code" } : null,
    foreground: { argv: ["claude"], pid: 101 },
    ...(record ? { records: { "desktop-chat": { app: "claude-code", title: SID, msg: FILE.path } } } : {}),
  };
}

test("chat mode refuses sending to a blocked or read-only agent and never targets a terminal other than the bound one", async () => {
  const panes = [
    { pane: "p1", tab: "tab1", terminal: "t1", focused: false, zoomed: false },
    { pane: "p2", tab: "tab2", terminal: "t2", focused: true, zoomed: false },
  ];
  const plan = enterChatModePlan({ termPane: panes[0], panes });

  const binding = bindTarget({ propTerminal: plan.props.terminal });
  const calls = [];
  const hcFn = async (args) => {
    calls.push(args);
    return {
      code: 0,
      stdout: JSON.stringify({ held_ms: 0, hold_reason: null, started: true, status: "idle", turn: 1 }),
      stderr: "",
    };
  };

  // Blocked agent (waiting on a question or approval): delivery is refused before hc send runs.
  for (const blockedTerm of [
    claudeTerminal("t1", { state: "blocked" }),
    { ...claudeTerminal("t1", { state: "idle" }), status: "blocked" },
  ]) {
    const blockedTarget = resolveBoundTarget(binding, {
      terminals: [blockedTerm, claudeTerminal("t2", { state: "idle" })],
      panes,
      agents: [],
      allowAgy: true,
      expectedPaneId: plan.props.termPane,
    });
    assert.equal(blockedTarget.kind, "ready");
    const blockedOut = await deliverChecked({
      target: blockedTarget,
      text: "do not send",
      expect: EXPECT,
      verify: async () => FILE,
      current: () => blockedTarget,
      send: (address, text, condition) => sendMessage({ address, text, condition, hcFn }),
    });
    assert.equal(blockedOut.sent, false);
    assert.equal(calls.length, 0);
  }

  // Read-only agy terminal in chat mode: resolves for reading, but sending is refused.
  const agyTarget = resolveBoundTarget(bindTarget({ propTerminal: "t3" }), {
    terminals: [{
      address: "t3",
      state: "live",
      pid: 300,
      created_ms: 3000,
      status: { state: "idle", app: "antigravity" },
      report: { state: "idle", app: "antigravity" },
      foreground: { argv: ["agy"], pid: 301 },
    }],
    panes: [{ pane: "p3", tab: "tab3", terminal: "t3" }],
    agents: [],
    allowAgy: true,
    expectedPaneId: "p3",
  });
  assert.equal(agyTarget.kind, "ready");
  const agyOut = await deliverChecked({
    target: agyTarget,
    text: "read only",
    expect: EXPECT,
    verify: async () => FILE,
    current: () => agyTarget,
    send: (address, text, condition) => sendMessage({ address, text, condition, hcFn }),
  });
  assert.equal(agyOut.sent, false);
  assert.equal(calls.length, 0);

  // Ready bound terminal while another terminal (t2) is focused: sends only to bound t1.
  const liveTerms = [claudeTerminal("t1", { state: "idle" }), claudeTerminal("t2", { state: "idle" })];
  const readyTarget = resolveBoundTarget(binding, {
    terminals: liveTerms,
    panes,
    agents: [],
    allowAgy: true,
    expectedPaneId: plan.props.termPane,
  });
  assert.equal(readyTarget.kind, "ready");
  assert.equal(readyTarget.address, "t1");
  const okOut = await deliverChecked({
    target: readyTarget,
    text: "run checks",
    expect: EXPECT,
    verify: async () => FILE,
    current: () => readyTarget,
    send: (address, text, condition) => sendMessage({ address, text, condition, hcFn }),
  });
  assert.equal(okOut.sent, true);
  assert.equal(okOut.result.ok, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(calls[0].indexOf("--")), ["--", "t1", "run checks"]);
  assert.equal(calls[0].includes("t2"), false);

  // If the bound terminal pane was replaced by a different pane holding the address, resolve refuses it.
  const movedTarget = resolveBoundTarget(binding, {
    terminals: liveTerms,
    panes: [{ pane: "p9", tab: "tab9", terminal: "t1" }],
    agents: [],
    allowAgy: true,
    expectedPaneId: plan.props.termPane,
  });
  assert.equal(movedTarget.kind, "none");
});

test("flip back returns commands that show the same terminal pane, restores zoom, and never closes a terminal pane or a lone pane", () => {
  const liveTerms = [claudeTerminal("t1"), claudeTerminal("t3")];

  // 1-pane tab: closes chat pane and focuses the original terminal pane.
  const onePaneAfterSplit = [
    { pane: "p1", tab: "tab1", terminal: "t1", mod: null, focused: false, zoomed: false },
    { pane: "pChat", tab: "tab1", terminal: null, mod: "chat-pane", focused: true, zoomed: true },
  ];
  assert.deepEqual(
    exitChatModeCommands({
      chatPaneId: "pChat",
      termPaneId: "p1",
      terminal: "t1",
      wasZoomed: false,
      panes: onePaneAfterSplit,
      terminals: liveTerms,
    }),
    [["pane.close", { pane: "pChat" }], ["pane.focus", { pane: "p1" }]],
  );

  // 2-pane tab that was unzoomed before flip: closes chat pane and focuses p1 without zooming.
  const twoPanesBefore = [
    { pane: "p1", tab: "tab1", terminal: "t1", mod: null, focused: true, zoomed: false },
    { pane: "p3", tab: "tab1", terminal: "t3", mod: null, focused: false, zoomed: false },
  ];
  const unzoomedPlan = enterChatModePlan({ termPane: twoPanesBefore[0], panes: twoPanesBefore });
  assert.equal(unzoomedPlan.wasZoomed, false);
  const twoPanesInChat = [
    { pane: "p1", tab: "tab1", terminal: "t1", mod: null, focused: false, zoomed: false },
    { pane: "p3", tab: "tab1", terminal: "t3", mod: null, focused: false, zoomed: false },
    { pane: "pChat", tab: "tab1", terminal: null, mod: "chat-pane", focused: true, zoomed: true },
  ];
  assert.deepEqual(
    exitChatModeCommands({
      chatPaneId: "pChat",
      termPaneId: "p1",
      terminal: "t1",
      wasZoomed: unzoomedPlan.wasZoomed,
      panes: twoPanesInChat,
      terminals: liveTerms,
    }),
    [["pane.close", { pane: "pChat" }], ["pane.focus", { pane: "p1" }]],
  );

  // 2-pane tab that was zoomed on p1 before flip: closes chat pane, focuses p1, and restores zoom on p1.
  const zoomedBefore = [
    { pane: "p1", tab: "tab1", terminal: "t1", mod: null, focused: true, zoomed: true },
    { pane: "p3", tab: "tab1", terminal: "t3", mod: null, focused: false, zoomed: false },
  ];
  const zoomedPlan = enterChatModePlan({ termPane: zoomedBefore[0], panes: zoomedBefore });
  assert.equal(zoomedPlan.wasZoomed, true);
  assert.deepEqual(
    exitChatModeCommands({
      chatPaneId: "pChat",
      termPaneId: "p1",
      terminal: "t1",
      wasZoomed: zoomedPlan.wasZoomed,
      panes: twoPanesInChat,
      terminals: liveTerms,
    }),
    [["pane.close", { pane: "pChat" }], ["pane.focus", { pane: "p1" }], ["pane.zoom", { pane: "p1" }]],
  );

  // Never closes a terminal pane even if a caller passes a terminal pane id as chatPaneId.
  const wrongIdCmds = exitChatModeCommands({
    chatPaneId: "p1",
    termPaneId: "p1",
    terminal: "t1",
    panes: twoPanesBefore,
    terminals: liveTerms,
  });
  assert.equal(wrongIdCmds.some(([name]) => name === "pane.close"), false);

  // Never closes the only pane of a tab (for example, after the paired terminal exited or was parked).
  const loneChat = [{ pane: "pChat", tab: "tab1", terminal: null, mod: "chat-pane", focused: true, zoomed: false }];
  const loneExited = exitChatModeCommands({
    chatPaneId: "pChat",
    termPaneId: "p1",
    terminal: "t1",
    panes: loneChat,
    terminals: [],
  });
  assert.equal(loneExited.some(([name]) => name === "pane.close"), false);

  const loneParked = exitChatModeCommands({
    chatPaneId: "pChat",
    termPaneId: "p1",
    terminal: "t1",
    panes: loneChat,
    terminals: liveTerms,
  });
  assert.equal(loneParked.some(([name]) => name === "pane.close"), false);
});
