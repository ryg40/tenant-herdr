// node --test mods-local/_lib/test/stop.test.js
// The stop of a turn (stop.js), with a fake `hc` function: the stop key goes only to an agent that a
// new read shows `working` with the desktop-chat record of the chat's session.
import test from "node:test";
import assert from "node:assert/strict";
import { stopTurn } from "../stop.js";

const SID = "0d5c4e6a-2f1b-4c9e-9a57-3b2f8e1c7d40";
const OTHER_SID = "5e2a1c7d-9b40-4f3e-8d21-6a7b8c9d0e13";

// stopTurn for the session SID, while `hc get` gives the agent in `state` with the record of `sid`.
// True when it ran `hc interrupt`.
async function interrupts(state, sid = SID) {
  const calls = [];
  const hcFn = async (args) => {
    calls.push(args);
    if (args[0] === "get") {
      const now = {
        address: "t8", state: "live", status: { app: "claude-code", state },
        records: { "desktop-chat": { app: "claude-code", state: "idle", title: sid, msg: "/s/a.jsonl" } },
      };
      return { code: 0, stdout: JSON.stringify(now), stderr: "" };
    }
    return { code: 0, stdout: JSON.stringify({ outcome: "stopped", key: "esc" }), stderr: "" };
  };
  await stopTurn({ address: "t8", record: SID, app: "claude-code", hcFn });
  return calls.some((args) => args[0] === "interrupt");
}

test("no hc interrupt runs unless the agent works, and none when the record names another session", async () => {
  assert.equal(await interrupts("working"), true, "the key goes while it works with the record of the chat");
  for (const state of ["idle", "done", "blocked", "error"]) assert.equal(await interrupts(state), false, state);
  assert.equal(await interrupts("working", OTHER_SID), false, "another session");
});
