// node --test mods-local/owner-rail/
// A rail with two sources (props.sources, sources.js). Tests only these behaviors:
// 1. A card of the source with no machine maps to the local terminal address, a card of the source
//    with a machine maps to `<machine>/<id>`, and a local card with the same producer ID as a remote
//    card stays apart from it (its own space, its own delete, its own socket loss).
// 2. An answer to a card goes on the socket of the producer that sent the card, with the surface ID
//    of that producer, never on the other socket.
import test from "node:test";
import assert from "node:assert/strict";
import { A2UI_BASIC_CATALOG } from "../../_lib/a2ui/a2ui-core.js";
import { Rail, startOf, surfaceTerminal } from "../rail.js";
import { SourcesLink } from "../sources.js";

// No socket opens: connect() gives a stand-in for each address.
const LOCAL = "ws://127.0.0.1:19101/a2ui";
const REMOTE = "ws://127.0.0.1:19102/a2ui";
const MACHINE = "server-1";

const msg = (kind, surfaceId, body = {}) => ({ version: "1.0", [kind]: { surfaceId, ...body } });

function card(surfaceId, answer) {
  return JSON.stringify(msg("createSurface", surfaceId, {
    catalogId: A2UI_BASIC_CATALOG,
    components: [
      { id: "root", component: "Column", children: ["ask", "send"] },
      { id: "ask", component: "Text", text: `Question ${answer}` },
      { id: "send", component: "Button", child: "send_label", action: { event: { name: "answer", context: { answer } } } },
      { id: "send_label", component: "Text", text: "Send" },
    ],
  }));
}

function fakeSocket() {
  const incoming = [];
  const waiters = [];
  const writes = [];
  let error = null;
  return {
    writes,
    push(data) {
      if (waiters.length > 0) waiters.shift().resolve(data);
      else incoming.push(data);
    },
    drop(reason = "WebSocket closed by peer") {
      error = new Error(reason);
      while (waiters.length > 0) waiters.shift().reject(error);
    },
    read() {
      if (incoming.length > 0) return Promise.resolve(incoming.shift());
      if (error) return Promise.reject(error);
      return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
    },
    async write(text) {
      writes.push(JSON.parse(text));
    },
    close() {
      this.drop("WebSocket connection is closed");
      return Promise.resolve();
    },
  };
}

async function until(pred, what) {
  for (let i = 0; i < 500; i += 1) {
    if (pred()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`no ${what}`);
}

// Space `here` holds the local terminal t1, space `there` the terminal t1 of MACHINE.
function context(active) {
  return {
    spaces: [
      { id: "here", active: active === "here", tabs: [{ id: "here-tab", active: true }] },
      { id: "there", active: active === "there", tabs: [{ id: "there-tab", active: true }] },
    ],
    panes: [
      { pane: "p1", terminal: "t1", tab: "here-tab" },
      { pane: "p2", terminal: `${MACHINE}/t1`, tab: "there-tab" },
    ],
    agents: [],
    focused: { space: active, tab: `${active}-tab` },
  };
}

// The rail and its link as main.js makes them from the props of the host block.
async function openRail() {
  const start = startOf(false, () => ({
    block: "owner-rail",
    sources: [{ address: LOCAL }, { address: REMOTE, machine: MACHINE }],
  }));
  assert.equal(start.kind, "connect");
  let space = "here";
  const rail = new Rail({
    block: start.block,
    machine: start.machine,
    machineProp: start.machineProp,
    sources: start.sources.length,
    readContext: () => context(space),
  });
  const sockets = new Map();
  const link = new SourcesLink(start.sources, {
    connect: async (url) => {
      const socket = fakeSocket();
      sockets.set(url, socket);
      return socket;
    },
  });
  rail.attachLink(link, new Map());
  const running = rail.runLink(link, {
    sleep: () => new Promise(() => {}),
    deadline: () => new Promise(() => {}),
  });
  await until(() => sockets.has(LOCAL) && sockets.has(REMOTE) && rail.open, "open sockets");
  return {
    rail,
    local: sockets.get(LOCAL),
    remote: sockets.get(REMOTE),
    show: (next) => { space = next; },
    shownIds: () => rail.shownSurfaces().map((surface) => surface.id),
    async end() {
      await rail.close();
      await running;
    },
  };
}

test("a local card maps to the local terminal, a remote card to <machine>/<id>, and the two stay apart", async () => {
  const r = await openRail();
  r.local.push(card("owner-tasks:t1", "local"));
  r.remote.push(card("owner-tasks:t1", "remote"));
  await until(() => r.rail.surfaces.list().length > 1, "card of each source");

  const all = r.rail.surfaces.list();
  const localCard = all.find((s) => s.components.get("ask").text === "Question local");
  const remoteCard = all.find((s) => s.components.get("ask").text === "Question remote");
  assert.ok(localCard && remoteCard, "the same producer ID from two sources makes two cards");
  assert.notEqual(localCard.id, remoteCard.id);
  assert.equal(surfaceTerminal(localCard.id, r.rail.machine), "t1");
  assert.equal(surfaceTerminal(remoteCard.id, r.rail.machine), `${MACHINE}/t1`);

  r.show("here");
  assert.deepEqual(r.shownIds(), [localCard.id], "the space of the local terminal shows only the local card");
  r.show("there");
  assert.deepEqual(r.shownIds(), [remoteCard.id], "the space of the remote terminal shows only the remote card");

  // A delete of the remote producer deletes only its own card.
  r.remote.push(JSON.stringify(msg("deleteSurface", "owner-tasks:t1")));
  await until(() => !r.rail.surfaces.get(remoteCard.id), "delete of the remote card");
  assert.equal(r.rail.surfaces.get(localCard.id)?.token, localCard.token, "the local card stays");

  // A loss of the remote socket drops only the cards of that source; the local socket stays open.
  r.remote.push(card("owner-tasks:t1", "remote"));
  await until(() => r.rail.surfaces.list().length > 1, "remote card again");
  r.remote.drop();
  await until(() => r.rail.surfaces.list().every((s) => s.id === localCard.id), "drop of the remote cards");
  r.show("here");
  assert.deepEqual(r.shownIds(), [localCard.id], "the local card still shows after the remote socket closed");
  assert.equal(r.rail.state.kind, "connected");

  await r.end();
});

test("an answer goes on the socket of the producer that sent the card, never on the other", async () => {
  const r = await openRail();
  r.local.push(card("owner-tasks:t1", "local"));
  r.remote.push(card("owner-tasks:t1", "remote"));
  await until(() => r.rail.surfaces.list().length > 1, "card of each source");
  const cx = { notify() {} };

  r.show("here");
  const [localCard] = r.rail.shownSurfaces();
  await r.rail.pressButton({ surfaceId: localCard.id, token: localCard.token }, "send", localCard.generation, cx);
  assert.deepEqual(r.local.writes.map((w) => [w.action.surfaceId, w.action.context.answer]), [["owner-tasks:t1", "local"]]);
  assert.deepEqual(r.remote.writes, [], "an answer to the local card never goes to the remote producer");

  r.show("there");
  const [remoteCard] = r.rail.shownSurfaces();
  await r.rail.pressButton({ surfaceId: remoteCard.id, token: remoteCard.token }, "send", remoteCard.generation, cx);
  assert.deepEqual(r.remote.writes.map((w) => [w.action.surfaceId, w.action.context.answer]), [["owner-tasks:t1", "remote"]]);
  assert.equal(r.local.writes.length, 1, "an answer to the remote card never goes to the local producer");

  await r.end();
});
