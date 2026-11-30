// node --test mods-local/_lib/test/a2ui.test.js
// Moved from mods-local/a2ui/test/a2ui.test.js: tests of _lib/a2ui functions used by owner-rail
// (checkA2uiMessages, checkAddress, and Link.stop during an in-flight dial).
import test from "node:test";
import assert from "node:assert/strict";
import { A2UI_BASIC_CATALOG, A2UI_LIMITS, checkA2uiMessages } from "../a2ui/a2ui-core.js";
import { Link, checkAddress } from "../a2ui/transport.js";

test("the copied check refuses an unknown component, a __proto__ key and a frame over the limits", () => {
  const create = (components, extra = {}) => ({ version: "1.0", createSurface: { surfaceId: "main", catalogId: A2UI_BASIC_CATALOG, components, ...extra } });
  const text = { id: "root", component: "Text", text: "Hello" };
  assert.equal(checkA2uiMessages([create([text])]).ok, true);
  assert.equal(checkA2uiMessages([create([{ id: "root", component: "Chart" }])]).ok, false, "an unknown component");
  const proto = JSON.parse('{"version":"1.0","createSurface":{"surfaceId":"main","components":[{"id":"root","component":"Text","text":"x"}],"dataModel":{"__proto__":{"polluted":true}}}}');
  assert.equal(checkA2uiMessages([proto]).ok, false, "a __proto__ key");
  assert.equal({}.polluted, undefined);
  const big = create([{ id: "root", component: "Text", text: "x".repeat(A2UI_LIMITS.bytes) }]);
  assert.equal(checkA2uiMessages([big]).ok, false, "a frame over 64 KB");
});

test("the address guard takes ws:// on this computer only", () => {
  assert.equal(checkAddress("ws://127.0.0.1:18766/a2ui").ok, true);
  for (const address of ["wss://example.org/", "ws://192.0.2.5/", "http://127.0.0.1/"]) assert.equal(checkAddress(address).ok, false, address);
});

test("Link.stop(deadline) while a dial is in flight closes any late socket, settles stop, and never reconnects", async () => {
  // 1. Late socket resolves before the deadline: closed once, stop settles closed: true, deadline cancelled, no reconnect.
  {
    let resolveDial;
    let dials = 0, sleeps = 0, opens = 0, frames = 0, closeCalls = 0, cancelled = false;
    const states = [];
    const link = new Link("ws://127.0.0.1:18766/a2ui", {
      connect: () => {
        dials += 1;
        return new Promise((resolve) => { resolveDial = resolve; });
      },
    });
    const running = link.run({
      sleep: async () => { sleeps += 1; },
      onOpen: () => { opens += 1; },
      onFrame: () => { frames += 1; },
      onState: (s) => states.push(s.kind),
    });
    await Promise.resolve();
    assert.equal(dials, 1);

    let stopSettled = false;
    const stopping = link.stop(() => {
      const p = new Promise(() => {});
      p.cancel = () => { cancelled = true; };
      return p;
    }).then((end) => { stopSettled = true; return end; });
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
    assert.equal(stopSettled, false, "stop waits while the dial is in flight");

    resolveDial({
      read: () => new Promise(() => {}),
      write: async () => {},
      close: async () => { closeCalls += 1; },
    });
    const end = await stopping;
    await running;
    assert.deepEqual(end, { closed: true });
    assert.equal(closeCalls, 1, "late socket is closed once");
    assert.equal(cancelled, true, "stop deadline is cancelled once confirmed");
    assert.deepEqual([dials, sleeps, opens, frames, states.at(-1)], [1, 0, 0, 0, "stopped"]);
  }

  // 2. Deadline expires while dial still hangs: stop settles closed: false in time, and a late socket is still closed when it arrives.
  {
    let resolveDial, fireDeadline;
    let dials = 0, sleeps = 0, opens = 0, closeCalls = 0;
    const link = new Link("ws://127.0.0.1:18766/a2ui", {
      connect: () => {
        dials += 1;
        return new Promise((resolve) => { resolveDial = resolve; });
      },
    });
    const running = link.run({
      sleep: async () => { sleeps += 1; },
      onOpen: () => { opens += 1; },
    });
    await Promise.resolve();
    const stopping = link.stop(() => {
      const p = new Promise((resolve) => { fireDeadline = resolve; });
      p.cancel = () => {};
      return p;
    });
    fireDeadline();
    const end = await stopping;
    assert.equal(end.closed, false);
    assert.ok(typeof end.reason === "string" && end.reason.length > 0);

    resolveDial({
      read: () => new Promise(() => {}),
      write: async () => {},
      close: async () => { closeCalls += 1; },
    });
    await running;
    assert.equal(closeCalls, 1, "late socket arriving after stop deadline is still closed");
    assert.deepEqual([dials, sleeps, opens], [1, 0, 0]);
  }

  // 3. In-flight dial rejects after stop: stop settles closed: true, deadline cancelled, no reconnect.
  {
    let rejectDial;
    let dials = 0, sleeps = 0, cancelled = false;
    const link = new Link("ws://127.0.0.1:18766/a2ui", {
      connect: () => {
        dials += 1;
        return new Promise((_resolve, reject) => { rejectDial = reject; });
      },
    });
    const running = link.run({ sleep: async () => { sleeps += 1; } });
    await Promise.resolve();
    const stopping = link.stop(() => {
      const p = new Promise(() => {});
      p.cancel = () => { cancelled = true; };
      return p;
    });
    rejectDial(new Error("connect refused"));
    assert.deepEqual(await stopping, { closed: true });
    await running;
    assert.equal(cancelled, true);
    assert.deepEqual([dials, sleeps], [1, 0]);
  }
});
