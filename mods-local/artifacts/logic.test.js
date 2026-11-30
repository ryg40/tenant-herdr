// node --test mods-local/artifacts/*.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { parseStatus, parseList, nextList, afterRead, owns, runSteps, openTarget, confirmClick, serverId, changedServer, nextRead, commandFailure, STEP_CHARS, shownRows, recentRows, rowCount, listCases } from "./logic.js";
import { countNewPages } from "./new-mark.js";

const RUNNING = JSON.stringify({
  state: "running", url: "http://127.0.0.1:6790/artifactr", schema: 2, pid: 1, port: 6790, host: "127.0.0.1",
  modules: ["artifactr", "walkr"],
  pages: { root: "http://127.0.0.1:6790/", artifactr: "http://127.0.0.1:6790/artifactr", walkr: "http://127.0.0.1:6790/walkr" },
  walkr: { socket: "closed" },
});
const STOPPED = JSON.stringify({
  state: "stopped", url: "http://127.0.0.1:6790/artifactr", schema: 2, port: 6790, host: "127.0.0.1",
  modules: ["artifactr"], pages: { root: "http://127.0.0.1:6790/", artifactr: "http://127.0.0.1:6790/artifactr" },
});

test("the status parser reads schema 2 and gives a typed unknown for anything else", () => {
  const running = parseStatus(RUNNING);
  assert.equal(running.kind, "running");
  assert.equal(running.origin, "http://127.0.0.1:6790");
  assert.equal(running.index, "http://127.0.0.1:6790/artifactr");

  assert.equal(parseStatus(STOPPED).kind, "stopped");

  const oldOnly = { ...JSON.parse(RUNNING), url: "http://127.0.0.1:6790/artifacts", pages: { root: "http://127.0.0.1:6790/", artifacts: "http://127.0.0.1:6790/artifacts" } };
  const { url: _u, ...oldNoUrl } = oldOnly;
  for (const text of [JSON.stringify({ ...JSON.parse(RUNNING), schema: 3 }), '{"state": "running", "schema": 2', JSON.stringify(oldOnly), JSON.stringify(oldNoUrl)]) {
    const status = parseStatus(text);
    assert.equal(status.kind, "unknown", `input ${text.slice(0, 40)}`);
    assert.equal(status.index, undefined);
    assert.equal(typeof status.reason, "string");
  }
});

test("the list parser keeps only pages on the host and port of the status reply", () => {
  const status = parseStatus(RUNNING);
  const good = "A".repeat(16) + "b-_9".repeat(4);
  const text = [good, "@evil.example/".padEnd(32, "x")].map((slug) => `${slug}\tTitle of ${slug}\tnever`).join("\n") + "\n";
  const list = parseList(text, status);
  assert.deepEqual(list.entries.map((e) => e.slug), [good]);
  assert.equal(list.entries[0].url, `http://127.0.0.1:6790/v/${good}`);

  // The guard itself: another host or scheme, a user part, or a port that starts with the right one.
  for (const url of [
    `http://evil.example:6790/v/${good}`,
    `http://127.0.0.1:67900/v/${good}`,
    `https://127.0.0.1:6790/v/${good}`,
    `http://127.0.0.1:6790@evil.example/v/${good}`,
  ]) assert.equal(owns(status.origin, url), false, url);

  // An index page that the server does not own is not offered to open.
  const elsewhere = JSON.parse(RUNNING);
  elsewhere.pages.artifactr = "http://evil.example:6790/artifactr";
  assert.notEqual(parseStatus(JSON.stringify(elsewhere)).index, elsewhere.pages.artifactr);

  // Without a server status, no line is a page.
  assert.equal(parseList(text, parseStatus("not json"))?.entries?.length ?? 0, 0);
});

test("an off that exits 0 with a warning on stderr ends a restart before start", async () => {
  const off = (stderr) => ({ code: 0, stdout: "off: stopped 0 local servers\n", stderr });
  const restart = async (offResult) => {
    const ran = [];
    const reason = await runSteps(["off", "start"], async (step) => {
      ran.push(step);
      return step === "off" ? offResult : { code: 0, stdout: "a server runs already\n", stderr: "" };
    });
    return { ran, reason };
  };

  const refused = await restart(off("the server on port 6790 (pid 7) is not the one of the state file; no signal sent\n"));
  assert.deepEqual(refused.ran, ["off"]);
  assert.match(refused.reason, /no signal sent/);

  // An off with clean output, as on a server that is stopped already, goes on to start.
  assert.deepEqual(await restart(off("")), { ran: ["off", "start"], reason: null });
});

test("a page opens only when it is a page of the running server", () => {
  const running = parseStatus(RUNNING);
  const page = "http://127.0.0.1:6790/v/" + "a".repeat(32);
  assert.equal(openTarget(running, page), page);
  for (const url of ["http://evil.example:6790/artifactr", "http://127.0.0.1:67900/artifactr", "file:///etc/passwd"]) {
    assert.equal(openTarget(running, url), null, url);
  }
  for (const status of [parseStatus(STOPPED), parseStatus("not json"), null]) assert.equal(openTarget(status, page), null);
});

test("Stop and Restart run only on a second click of the same button for the same server", () => {
  const server = "http://127.0.0.1:6790 1";
  for (const kind of ["stop", "restart"]) {
    const first = confirmClick(null, kind, server, 1000, 4000);
    assert.equal(first.run, false, kind);
    const second = confirmClick(first.armed, kind, server, 2000, 4000);
    assert.equal(second.run, true, kind);
    // A run ends the arm: a third click does not run without a new first click.
    assert.equal(confirmClick(second.armed, kind, server, 2500, 4000).run, false, kind);
    // Not a confirm: the other button, another server, too late, or a clock that went back.
    const other = kind === "stop" ? "restart" : "stop";
    for (const [k, s, now] of [[other, server, 2000], [kind, "http://127.0.0.1:6790 2", 2000], [kind, server, 5000], [kind, server, 999]]) {
      assert.equal(confirmClick(first.armed, k, s, now, 4000).run, false, `${kind} then ${k} ${s} ${now}`);
    }
  }
  assert.equal(confirmClick(null, "start", server, 1000, 4000).run, true);
  // The status read again after the second click: a server with another pid gets nothing.
  const confirmed = serverId(parseStatus(RUNNING));
  assert.equal(changedServer(confirmed, parseStatus(RUNNING)), null);
  assert.notEqual(changedServer(confirmed, parseStatus(JSON.stringify({ ...JSON.parse(RUNNING), pid: 2 }))), null);
});

test("a list read with other pages updates the new-page marks, also at the same page count", () => {
  const status = parseStatus(RUNNING);
  const text = (...pages) => pages.map((c) => `${c.repeat(32)}\tPage ${c}\tnever\n`).join("");
  const first = nextList(null, text("b", "a"), status);
  const baseline = countNewPages(first.entries, null, false);
  assert.equal(baseline.count, 0);
  // The same output again changes nothing.
  assert.equal(nextList(text("b", "a"), text("b", "a"), status), null);
  // Page b deleted and page c stored: as many lines as before, and c counts as new.
  const next = nextList(text("b", "a"), text("c", "a"), status);
  assert.notEqual(next, null);
  assert.equal(countNewPages(next.entries, baseline.seen, false).count, 1);
});

test("no automatic read starts while another read or a button runs", () => {
  const waiting = { kind: "running", statusEndedAt: -Infinity, listEndedAt: -Infinity, listFailedAt: null };
  assert.equal(nextRead({ ...waiting, reading: false, busy: null }, 1e6), "status");
  assert.equal(nextRead({ ...waiting, statusEndedAt: 1e6, reading: false, busy: null }, 1e6 + 1), "list");
  for (const [reading, busy] of [[true, null], [false, "stop"]]) {
    assert.equal(nextRead({ ...waiting, reading, busy }, 1e6), null, `reading ${reading}, busy ${busy}`);
    assert.equal(nextRead({ ...waiting, statusEndedAt: 1e6, reading, busy }, 1e6 + 1), null, `list: reading ${reading}, busy ${busy}`);
  }
});

test("a slow read waits its whole interval after it ends, and a due read of the other kind starts", () => {
  const idle = { reading: false, busy: null, listFailedAt: null };
  // A list read from 0 s to 12 s, after a status read that ended 25 s before: the list waits, the status is due.
  const slowList = { ...idle, kind: "running", statusEndedAt: -25000, listEndedAt: 12000 };
  assert.equal(nextRead(slowList, 12001), "status");
  assert.equal(nextRead({ ...slowList, statusEndedAt: 12100 }, 12101), null);
  // A status read that timed out after 15 s: it waits too, and the list that is due starts.
  const slowStatus = { ...idle, kind: "running", statusEndedAt: 15000, listEndedAt: -Infinity };
  assert.equal(nextRead(slowStatus, 15001), "list");
  assert.equal(nextRead({ ...slowStatus, kind: "unknown" }, 15001), null);
});

test("the last line of a long error text, which names the fix, stays whole after long note lines", () => {
  const fix = "no password system can take the admin key: no unlocked Keychain (macOS), vault session or token. Unlock a password system, or choose a store with servr setup --key-store keychain|vault|file; no server started";
  const note = `Vault skipped: helper (/${"a-deep-folder/".repeat(100)}bin/helper) is not a direct Node script and not a native program, so its Node cannot be checked`;
  const stderr = `servr: ${note}\nservr: ${note}\nservr: ${fix}\n`;
  const reason = commandFailure("servr start", { code: 6, stdout: "", stderr }, STEP_CHARS);
  assert.ok(reason.includes(fix), reason);
});

test("the list reader takes the repo and the time from the JSON form, and the text form gives the same entries as before", () => {
  const status = parseStatus(RUNNING);
  const [a, b, c] = ["a", "b", "c"].map((x) => x.repeat(32));
  const foreign = "@evil.example/".padEnd(32, "x");
  const json = JSON.stringify([
    { slug: a, title: "Plan", expires: "never", repo: "demo-repo", created: "2026-11-27T22:02:01Z", fileName: "plan.html" },
    { slug: b, title: "Notes", expires: "2026-12-31T00:00:00Z", repo: null, created: 1764280921000 },
    // A bad repo or time is unknown, not an error; an address of its own is not used.
    { slug: c, title: "Mockup", repo: 7, created: "yesterday", url: `http://evil.example/v/${c}` },
    { slug: foreign, title: "Elsewhere", repo: "demo-repo", created: "2026-11-27T22:02:01Z" },
    { slug: "short", title: "Bad slug" },
    "not an object",
  ]);
  const list = parseList(json, status);
  assert.deepEqual(list.entries.map((e) => [e.slug, e.title, e.repo, e.created, e.expires, e.url]), [
    [a, "Plan", "demo-repo", Date.parse("2026-11-27T22:02:01Z"), "never", `http://127.0.0.1:6790/v/${a}`],
    [b, "Notes", null, 1764280921000, "2026-12-31T00:00:00Z", `http://127.0.0.1:6790/v/${b}`],
    [c, "Mockup", null, null, "", `http://127.0.0.1:6790/v/${c}`],
  ]);
  assert.deepEqual([list.total, list.dropped, list.more], [6, 3, false]);

  // Past the entry cap (5000) the list is cut: `more`, the newest 5000 kept, each item still counted.
  const slugOf = (i) => String(i).padStart(32, "s");
  const many = parseList(JSON.stringify(Array.from({ length: 5002 }, (_, i) => ({ slug: slugOf(i), title: `Page ${i}` }))), status);
  assert.deepEqual([many.entries.length, many.entries.at(-1).slug, many.total, many.dropped, many.more], [5000, slugOf(4999), 5002, 0, true]);

  // The text form of today's CLI, also printed for `--json --here list`: the entries of before, no repo, no time.
  const text = `${a}\tPlan\tnever\n${b}\tNotes\t2026-12-31T00:00:00Z\n${foreign}\tElsewhere\tnever\nshort\tBad slug\tnever\n`;
  const old = parseList(text, status);
  assert.deepEqual(old.entries.map((e) => [e.slug, e.title, e.repo, e.created, e.expires, e.url]), [
    [a, "Plan", null, null, "never", `http://127.0.0.1:6790/v/${a}`],
    [b, "Notes", null, null, "2026-12-31T00:00:00Z", `http://127.0.0.1:6790/v/${b}`],
  ]);
  assert.deepEqual([old.total, old.dropped, old.more], [4, 2, false]);
});

test("the row count: a bad saved value is the default, and the filter runs over all entries before the count", () => {
  for (const bad of [undefined, null, "25", 7, -1, "All", {}]) assert.equal(rowCount(bad), 25, String(bad));
  // Parsed records: only the repo names `demo-repo`, not the title or the slug.
  const slugOf = (i) => String(i).padStart(32, "p");
  const json = JSON.stringify(Array.from({ length: 30 }, (_, i) => ({ slug: slugOf(i), title: `Page ${i}`, repo: i >= 18 ? "demo-repo" : "other-repo" })));
  const { entries } = parseList(json, parseStatus(RUNNING));
  assert.deepEqual([shownRows(entries, "", "bad").rows.length, shownRows(entries, "", "bad").hidden], [25, 5]);
  // The 12 matches are the last entries: a count before the filter would find none of them.
  const ten = shownRows(entries, "demo-repo", 10);
  assert.deepEqual(ten.rows.map((e) => e.slug), Array.from({ length: 10 }, (_, i) => slugOf(18 + i)));
  assert.equal(ten.hidden, 2);
  assert.deepEqual([shownRows(entries, "demo-repo", "all").rows.length, shownRows(entries, "demo-repo", "all").hidden], [12, 0]);
});

test("an answer that is cut, not an array or has no valid page is a failed read, and the rows of the last good read stay", () => {
  const status = parseStatus(RUNNING);
  const [a, b] = ["a", "b"].map((x) => x.repeat(32));
  const rows = (read) => [read.error === null, read.list?.entries.map((e) => e.slug) ?? null, read.list?.total ?? null];
  const good = JSON.stringify([{ slug: a, title: "Plan", repo: "demo-repo", created: "2026-11-27T22:02:01Z" }, { slug: b, title: "Notes" }]);
  const first = afterRead(null, good, status);
  assert.deepEqual(rows(first), [true, [a, b], 2]);
  // A cut array, as exec gives at its 8 MiB output limit, broken JSON, JSON values that are no
  // array, an array whose items are all invalid, and text or a cut scalar that names no page.
  const failed = [
    `[{"slug":"${a}","title":"Pl`, good.slice(0, -1), "[", `{"slug":"${a}","title":"Plan"}`, `{"error":"no store"}\n`, "null", '"Plan"', "7",
    "[null,{}]", `[{"slug":"short","title":"Plan"},"${a}",7,[]]`, "no store\n", "tru", '"cu',
  ];
  let shown = first.list;
  for (const text of failed) {
    const read = afterRead(shown, text, status);
    assert.equal(typeof read.error, "string", text);
    assert.deepEqual(rows(read).slice(1), [[a, b], 2], text);
    assert.equal(parseList(text, status).entries.length, 0, text);
    // Before the first good read there is still no list, not an empty one.
    assert.equal(afterRead(null, text, status).list, null, text);
    shown = read.list;
    // The next answer, the same as the last good one, ends the failure with the same rows.
    assert.deepEqual(rows(afterRead(shown, good, status)), [true, [a, b], 2], text);
  }
  // `[]`, an array of whitespace only and blank output are valid empty lists.
  for (const text of ["[]", " [ ]\n", "[\n\t]", "", "\n", " \n\t\n"]) {
    assert.deepEqual(rows(afterRead(shown, text, status)), [true, [], 0], JSON.stringify(text));
  }
  // Invalid items beside a valid one are skipped and counted, as before.
  const mixed = afterRead(shown, JSON.stringify([null, { slug: a, title: "Plan" }, { slug: "short" }]), status);
  assert.deepEqual([...rows(mixed), mixed.list.dropped], [true, [a], 3, 2]);
  // The text form of an older CLI still parses.
  const legacy = afterRead(shown, `${b}\tNotes\tnever\n${a}\tPlan\t2026-12-31T00:00:00Z\n`, status);
  assert.equal(legacy.error, null);
  assert.deepEqual(legacy.list.entries.map((e) => [e.slug, e.title, e.expires]), [[b, "Notes", "never"], [a, "Plan", "2026-12-31T00:00:00Z"]]);
});

test("the reader removes U+061C and each other Bidi_Control character from the JSON fields and a text title", () => {
  const status = parseStatus(RUNNING);
  const a = "a".repeat(32);
  const alm = "\u061c";
  const json = JSON.stringify([{ slug: a, title: `${alm}Plan${alm}B`, repo: `demo${alm}-repo${alm}`, expires: `${alm}2026-12-31` }]);
  const [entry] = parseList(json, status).entries;
  assert.deepEqual([entry.title, entry.repo, entry.expires], ["Plan B", "demo -repo", "2026-12-31"]);
  assert.equal(parseList(`${a}\t${alm}Plan${alm}\tnever\n`, status).entries[0].title, "Plan");
  // Every Bidi_Control character of Node's Unicode data, in a JSON title and a text title.
  const controls = [];
  for (let c = 0; c <= 0xffff; c++) if (/\p{Bidi_Control}/u.test(String.fromCharCode(c))) controls.push(String.fromCharCode(c));
  assert.ok(controls.length >= 12 && controls.includes(alm), String(controls.length));
  for (const control of controls) {
    const title = `Plan${control}B`;
    const fromJson = parseList(JSON.stringify([{ slug: a, title, repo: title }]), status).entries[0];
    const fromText = parseList(`${a}\t${title}\tnever\n`, status).entries[0];
    for (const value of [fromJson.title, fromJson.repo, fromText.title]) assert.equal(value, "Plan B", control.codePointAt(0).toString(16));
  }
});

test("an impossible creation date is unknown, and a real date beside it still parses", () => {
  const status = parseStatus(RUNNING);
  const [a, b, c, d, e] = ["a", "b", "c", "d", "e"].map((x) => x.repeat(32));
  const json = JSON.stringify([
    { slug: a, title: "February 30", created: "2026-02-30T00:00:00Z" },
    { slug: b, title: "Leap day", created: "2028-02-29T12:00:00Z" },
    { slug: c, title: "February 29 of a common year", created: "2026-02-29T09:30:00Z" },
    { slug: d, title: "April 31", createdAt: "2026-04-31T08:00:00+02:00" },
    { slug: e, title: "Epoch ms", created: 1764280921000 },
  ]);
  assert.deepEqual(parseList(json, status).entries.map((x) => x.created), [null, Date.parse("2028-02-29T12:00:00Z"), null, null, 1764280921000]);
});

test("the JSON form: an archived page gets no row, the filter does not find it, and no count holds it", () => {
  const status = parseStatus(RUNNING);
  const slugOf = (i) => String(i).padStart(32, "q");
  // 17 pages: 6 archived (`Old page`), 11 shown; and an invalid item that is marked archived.
  const pages = Array.from({ length: 17 }, (_, i) => ({ slug: slugOf(i), title: i % 3 ? `Page ${i}` : `Old page ${i}`, archived: i % 3 === 0 }));
  const list = parseList(JSON.stringify([...pages, { slug: "short", title: "Old bad slug", archived: true }]), status);
  const shown = pages.filter((p) => !p.archived).map((p) => p.slug);
  assert.deepEqual(list.entries.map((e) => e.slug), shown);
  assert.deepEqual(list.archived, pages.filter((p) => p.archived).map((p) => p.slug));
  // `total`: the 11 shown pages and the dropped item. `dropped`: the invalid item only.
  assert.deepEqual([list.total, list.dropped, list.more, list.error], [12, 1, false, null]);
  // The filter finds no archived page, and the footer count holds only shown matches.
  assert.deepEqual(shownRows(list.entries, "old", "all"), { rows: [], hidden: 0 });
  assert.deepEqual([shownRows(list.entries, "", 10).rows.length, shownRows(list.entries, "", 10).hidden], [10, 1]);
  // The cap of 5000 valid pages holds the archived pages too, so the seen list stays in its bound.
  const many = Array.from({ length: 5002 }, (_, i) => ({ slug: slugOf(i), title: `Page ${i}`, archived: i < 4999 }));
  const cut = parseList(JSON.stringify(many), status);
  assert.deepEqual([cut.entries.map((e) => e.slug), cut.archived.length, cut.total, cut.dropped, cut.more], [[slugOf(4999)], 4999, 3, 0, true]);
});

test("the text form: the fourth field archived hides a page, as the JSON form does", () => {
  const status = parseStatus(RUNNING);
  const [a, b, c, d] = ["a", "b", "c", "d"].map((x) => x.repeat(32));
  const text = [
    `${a}\tPlan\tnever`,
    `${b}\tOld plan\tnever\tarchived`,
    `${c}\tNotes\t2026-12-31T00:00:00Z`,
    `${d}\tOld notes\t2026-12-31T00:00:00Z\tarchived\r`,
    "short\tOld bad slug\tnever\tarchived",
  ].join("\n") + "\n";
  const list = parseList(text, status);
  assert.deepEqual(list.entries.map((e) => [e.slug, e.title, e.expires]), [[a, "Plan", "never"], [c, "Notes", "2026-12-31T00:00:00Z"]]);
  assert.deepEqual(list.archived, [b, d]);
  assert.deepEqual([list.total, list.dropped, list.more, list.error], [3, 1, false, null]);
  assert.deepEqual(shownRows(list.entries, "old", "all"), { rows: [], hidden: 0 });
});

test("a list of only archived pages is a valid empty list that replaces the rows; only invalid items stay a failed read", () => {
  const status = parseStatus(RUNNING);
  const [a, b] = ["a", "b"].map((x) => x.repeat(32));
  const rows = (read) => [read.error === null, read.list?.entries.map((e) => e.slug) ?? null, read.list?.archived ?? null, read.list?.total ?? null, read.list?.dropped ?? null];
  const first = afterRead(null, JSON.stringify([{ slug: a, title: "Plan" }, { slug: b, title: "Notes" }]), status);
  assert.deepEqual(rows(first), [true, [a, b], [], 2, 0]);
  const json = JSON.stringify([{ slug: a, title: "Plan", archived: true }, { slug: b, title: "Notes", archived: true }]);
  const text = `${a}\tPlan\tnever\tarchived\n${b}\tNotes\tnever\tarchived\n`;
  for (const answer of [json, text]) {
    assert.deepEqual(rows(afterRead(first.list, answer, status)), [true, [], [a, b], 0, 0], answer);
    // Before the first good read too: an empty list, not "no list".
    assert.deepEqual(rows(afterRead(null, answer, status)), [true, [], [a, b], 0, 0], answer);
  }
  // Archived pages beside invalid items: a valid list with no row; the invalid items are skipped and counted.
  assert.deepEqual(rows(afterRead(first.list, JSON.stringify([{ slug: a, archived: true }, null, { slug: "short" }]), status)), [true, [], [a], 2, 2]);
  // Only invalid items, also when they are marked archived: a failed read, and the rows stay.
  for (const answer of [JSON.stringify([{ slug: "short", archived: true }, null]), "short\tPlan\tnever\tarchived\n"]) {
    const read = afterRead(first.list, answer, status);
    assert.equal(typeof read.error, "string", answer);
    assert.equal(read.list, first.list, answer);
  }
});

test("past the cap, each item with the archive mark is out of the total, also with an invalid slug", () => {
  const status = parseStatus(RUNNING);
  const slugOf = (i) => String(i).padStart(32, "q");
  const shown = Array.from({ length: 5000 }, (_, i) => ({ slug: slugOf(i), title: `Page ${i}` }));
  const counts = (list) => [list.entries.length, list.archived.length, list.total, list.dropped, list.more, list.error];
  // 5,000 shown pages, then an archived page: the badge counts the 5,000 rows only.
  assert.deepEqual(counts(parseList(JSON.stringify([...shown, { slug: slugOf(5000), archived: true }]), status)), [5000, 0, 5000, 0, true, null]);
  // Before the next valid page an invalid item is checked, so it is dropped and counted, marked or not.
  // From that page on, the items are not checked: a mark (the boolean true only) leaves an item out, valid or not.
  const tail = [
    { slug: "short", archived: true },
    { slug: slugOf(5000), archived: true }, { slug: "short", archived: true }, null, { slug: slugOf(5001), archived: "true" }, { slug: slugOf(5002) },
  ];
  assert.deepEqual(counts(parseList(JSON.stringify([...shown, ...tail]), status)), [5000, 0, 5004, 1, true, null]);
  // 5,001 archived pages: no row and no count.
  const archived = Array.from({ length: 5001 }, (_, i) => ({ slug: slugOf(i), archived: true }));
  assert.deepEqual(counts(parseList(JSON.stringify(archived), status)), [0, 5000, 0, 0, true, null]);
  // The text form: the same rule with the exact fourth field.
  const text = [...shown.map((p) => `${p.slug}\t${p.title}\tnever`), `${slugOf(5000)}\tOld\tnever\tarchived`, "short\tOld\tnever\tarchived", `${slugOf(5001)}\tNew\tnever\tarchivedx`].join("\n");
  assert.deepEqual(counts(parseList(text, status)), [5000, 0, 5001, 0, true, null]);
});

test("the lines about the list take the archived case only when the kept list holds archived pages", () => {
  const status = parseStatus(RUNNING);
  const slugOf = (i) => String(i).padStart(32, "q");
  const read = (pages) => parseList(JSON.stringify(pages.map(([i, archived]) => ({ slug: slugOf(i), title: `Page ${i}`, archived }))), status);
  const pages = (from, length, archived) => Array.from({ length }, (_, i) => [from + i, archived]);
  const cases = (list) => { const c = listCases(true, false, list); return [c.empty, c.cap]; };
  // No archived page kept: the cases of the version before this one.
  const none = read([]);
  assert.deepEqual([listCases(false, false, none).empty, listCases(false, true, none).empty], ["reading", "unread"]);
  assert.deepEqual(cases(none), ["none", null]);
  assert.deepEqual(cases(read(pages(0, 2, false))), ["unmatched", null]);
  assert.deepEqual(cases(read(pages(0, 5001, false))), ["unmatched", "first"]);
  // An archived page past the cap is not kept: the rows are the first 5,000 pages.
  assert.deepEqual(cases(read([...pages(0, 5000, false), [5000, true]])), ["unmatched", "first"]);
  // Archived pages kept: the empty line says that no unarchived page is in the list, and the cap note names them.
  assert.deepEqual(cases(read(pages(0, 1, true))), ["archived", null]);
  assert.deepEqual(cases(read([...pages(0, 1, true), [1, false]])), ["unmatched", null]);
  assert.deepEqual(cases(read([...pages(0, 5000, true), [5000, false]])), ["archived", "archived"]);
  assert.deepEqual(cases(read([...pages(0, 4999, true), ...pages(4999, 2, false)])), ["unmatched", "archived"]);
  // `more` with no entry is the archived case too.
  assert.deepEqual(cases({ entries: [], archived: [], more: true }), ["archived", "first"]);
});

test("only the JSON boolean true and the exact text field archived hide a page", () => {
  const status = parseStatus(RUNNING);
  const [a, b, c, d] = ["a", "b", "c", "d"].map((x) => x.repeat(32));
  const json = parseList(JSON.stringify([
    { slug: a, title: "String", archived: "true" },
    { slug: b, title: "One", archived: 1 },
    { slug: c, title: "Object", archived: {} },
    { slug: d, title: "False", archived: false },
  ]), status);
  assert.deepEqual([json.entries.map((e) => e.slug), json.archived, json.total], [[a, b, c, d], [], 4]);
  const text = parseList(`${a}\tPlan\tnever\tarchivedx\n${b}\tNotes\tnever\tArchived\n${c}\tMockup\tnever\t archived\n${d}\tDraft\tnever\t\tarchived\n`, status);
  assert.deepEqual([text.entries.map((e) => e.slug), text.archived, text.total], [[a, b, c, d], [], 4]);
});

test("a page that was seen, archived and restored is not new, and an archived page never counts as new", () => {
  const status = parseStatus(RUNNING);
  const [a, b, c] = ["a", "b", "c"].map((x) => x.repeat(32));
  const read = (...pages) => parseList(JSON.stringify(pages.map(([slug, archived]) => ({ slug, title: slug, archived }))), status);
  const mark = (list, seen, open) => countNewPages(list.entries, seen, open, list, list.archived);
  const baseline = mark(read([b, false], [a, false]), null, false);
  // b archived, then the panel opens: b keeps its place in the seen list.
  const opened = mark(read([b, true], [a, false]), baseline.seen, true);
  assert.deepEqual([opened.count, [...opened.seen.slugs].sort()], [0, [a, b]]);
  // c stored and archived while the panel is closed: not new.
  assert.equal(mark(read([c, true], [b, true], [a, false]), opened.seen, false).count, 0);
  // b and c restored: b was seen, so only c counts.
  assert.equal(mark(read([c, false], [b, false], [a, false]), opened.seen, false).count, 1);
  // The baseline of a list with an archived page records it too.
  const first = mark(read([b, true], [a, false]), null, false);
  assert.equal(mark(read([b, false], [a, false]), first.seen, false).count, 0);
});

test("the slim list drops pages older than 12 hours or with no readable time and keeps at most 5 newest first", () => {
  const status = parseStatus(RUNNING);
  const now = Date.parse("2026-11-29T18:00:00Z");
  const slugOf = (c) => c.repeat(32);
  const iso = (ms) => new Date(ms).toISOString();
  const H12 = 12 * 3600_000; // the order of the owner, written here and not read from the code
  // Unsorted input: 6 recent pages (including exact 12-hour edge), 2 older than 12 hours, 3 with unreadable/missing times.
  const json = JSON.stringify([
    { slug: slugOf("a"), title: "3h ago", created: iso(now - 3 * 3600_000) },
    { slug: slugOf("b"), title: "12h+1ms ago", created: iso(now - H12 - 1) },
    { slug: slugOf("c"), title: "1h ago", created: iso(now - 3600_000) },
    { slug: slugOf("d"), title: "missing time" },
    { slug: slugOf("e"), title: "impossible date", created: "2026-02-30T00:00:00Z" },
    { slug: slugOf("f"), title: "unreadable time", created: "yesterday" },
    { slug: slugOf("g"), title: "12h exact", created: iso(now - H12) },
    { slug: slugOf("h"), title: "5m ago", created: now - 5 * 60_000 },
    { slug: slugOf("i"), title: "24h ago", created: iso(now - 24 * 3600_000) },
    { slug: slugOf("j"), title: "2h ago", created: iso(now - 2 * 3600_000) },
    { slug: slugOf("k"), title: "6h ago", created: iso(now - 6 * 3600_000) },
  ]);
  const { entries } = parseList(json, status);
  const slim = recentRows(entries, now);
  // Newest 5 of the 6 recent entries (h, c, j, a, k); g (12h exact) is the 6th and capped out; b, i, d, e, f are dropped.
  assert.deepEqual(slim.rows.map((e) => e.slug), ["h", "c", "j", "a", "k"].map(slugOf));
  assert.equal(slim.hidden, entries.length - 5);

  // With only 4 recent entries (including the exact 12-hour boundary), all 4 show, newest first, and older/untimed stay out.
  const four = recentRows(entries.filter((e) => !["h", "k"].map(slugOf).includes(e.slug)), now);
  assert.deepEqual(four.rows.map((e) => e.slug), ["c", "j", "a", "g"].map(slugOf));

  // Legacy text form has no creation time: none is listed.
  const legacy = parseList(`${slugOf("x")}\tOld CLI page\tnever\n`, status);
  assert.deepEqual(recentRows(legacy.entries, now), { rows: [], hidden: 1 });
});
