// node --test mods-local/_lib/test/editor-snippets.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SNIPPET_HEIGHT,
  MAX_SNIPPETS,
  MAX_SNIPPET_CHARS,
  MAX_SNIPPET_HEIGHT,
  MAX_STORE_BYTES,
  MIN_SNIPPET_HEIGHT,
  TRUNCATION_NOTE,
  applySnippetOp,
  applySpaceSnippetOp,
  backtickFenceFor,
  clampSnippetHeight,
  clampSnippetText,
  codePointLength,
  createSnippet,
  formatMarkSnippet,
  joinCheckedSnippets,
  parseSnippetsDoc,
  serializeSnippetsDoc,
  snippetsForSpace,
  utf8ByteLength,
} from "../editor/snippets.js";

test("formatMarkSnippet formats relative/abs paths, single vs range lines, dynamic backtick fences, and 400-line truncation", () => {
  // Single line, inside cwd, no comment -> no blank comment line, 3-backtick fence.
  const single = formatMarkSnippet(
    { path: "/repo/src/app.js", from: 12, to: 12, comment: "", text: "const x = 1;", truncated: false },
    "/repo",
  );
  assert.equal(single, "src/app.js:12\n```\nconst x = 1;\n```");

  // Multi-line range, outside cwd, with comment and triple backticks inside text -> 4-backtick fence.
  const fenced = formatMarkSnippet(
    {
      path: "/other/doc.md",
      from: 5,
      to: 9,
      comment: "Check the code fence.",
      text: "Example:\n```js\nconsole.log('hi');\n```",
      truncated: false,
    },
    "/repo",
  );
  assert.equal(
    fenced,
    "/other/doc.md:5-9\nCheck the code fence.\n````\nExample:\n```js\nconsole.log('hi');\n```\n````",
  );
  assert.equal(backtickFenceFor("plain"), "```");
  assert.equal(backtickFenceFor("````four````"), "`````");

  // 400-line mark with short lines fits completely without truncation note.
  const short400 = Array.from({ length: 400 }, (_, i) => `line ${i + 1}`).join("\n");
  const shortFormatted = formatMarkSnippet(
    { path: "/repo/big.txt", from: 1, to: 400, comment: "Review all lines.", text: short400, truncated: false },
    "/repo",
  );
  assert.ok(shortFormatted.includes("line 1\n"));
  assert.ok(shortFormatted.includes("\nline 400\n"));
  assert.equal(shortFormatted.includes(TRUNCATION_NOTE), false);
  assert.ok(codePointLength(shortFormatted) <= MAX_SNIPPET_CHARS);

  // 400-line mark exceeding 20,000 chars (long lines + backticks) gets truncated <= 20,000 code points with note.
  const long400 = Array.from({ length: 400 }, (_, i) => `line ${String(i + 1).padStart(3, "0")}: ${"x".repeat(70)}`).join("\n");
  const longFormatted = formatMarkSnippet(
    { path: "/repo/huge.txt", from: 1, to: 400, comment: "Big block", text: long400, truncated: false },
    "/repo",
  );
  assert.ok(codePointLength(longFormatted) <= MAX_SNIPPET_CHARS);
  assert.ok(longFormatted.startsWith("huge.txt:1-400\nBig block\n```\nline 001:"));
  assert.ok(longFormatted.endsWith(`\n\`\`\`\n${TRUNCATION_NOTE}`));

  // Mark already flagged truncated by Lua still gets the truncation note even if short text was passed.
  const preCut = formatMarkSnippet(
    { path: "/repo/cut.txt", from: 1, to: 400, comment: "", text: "😀".repeat(20_000), truncated: true },
    "/repo",
  );
  assert.ok(codePointLength(preCut) <= MAX_SNIPPET_CHARS);
  assert.ok(preCut.endsWith(`\n\`\`\`\n${TRUNCATION_NOTE}`));
});

test("height clamping, text clamping, and 100-snippet cap refuse cleanly without dropping snippets", () => {
  assert.equal(clampSnippetHeight(undefined), DEFAULT_SNIPPET_HEIGHT);
  assert.equal(clampSnippetHeight(NaN), DEFAULT_SNIPPET_HEIGHT);
  assert.equal(clampSnippetHeight(10), MIN_SNIPPET_HEIGHT);
  assert.equal(clampSnippetHeight(44), 44);
  assert.equal(clampSnippetHeight(150.6), 151);
  assert.equal(clampSnippetHeight(9999), MAX_SNIPPET_HEIGHT);

  // Code-point clamping never splits surrogate pairs.
  const emoji = "🚀".repeat(MAX_SNIPPET_CHARS + 50);
  const clamped = clampSnippetText(emoji);
  assert.equal(clamped.truncated, true);
  assert.equal(codePointLength(clamped.text), MAX_SNIPPET_CHARS);
  assert.equal(clamped.text.endsWith("🚀"), true);

  // Prepending past 100 snippets refuses and keeps existing snippets intact.
  const full = Array.from({ length: MAX_SNIPPETS }, (_, i) => createSnippet({ id: `s-${i}`, text: `item ${i}` }));
  const refusedPrepend = applySnippetOp(full, {
    type: "prepend",
    items: [createSnippet({ id: "s-new", text: "overflow", checked: true })],
  });
  assert.equal(refusedPrepend.ok, false);
  assert.equal(refusedPrepend.code, "cap");

  const refusedInsert = applySnippetOp(full, {
    type: "insert-below",
    afterId: "s-0",
    item: createSnippet({ id: "s-new2", text: "" }),
  });
  assert.equal(refusedInsert.ok, false);
  assert.equal(refusedInsert.code, "cap");

  // 99 snippets + 2 new refuses cleanly (never silently drops the oldest snippet).
  const almostFull = full.slice(0, MAX_SNIPPETS - 1);
  const refusedTwo = applySnippetOp(almostFull, {
    type: "prepend",
    items: [
      createSnippet({ id: "a", text: "a", checked: true }),
      createSnippet({ id: "b", text: "b", checked: true }),
    ],
  });
  assert.equal(refusedTwo.ok, false);
  assert.equal(refusedTwo.code, "cap");
});

test("snippet operations preserve original/run, insert below, edit, toggle, resize, delete, uncheck, and join in list order", () => {
  const s1 = createSnippet({ id: "s1", text: "first", checked: true, height: 80, original: "orig1", run: { state: "done" } });
  const s2 = createSnippet({ id: "s2", text: "second", checked: false, height: 120 });
  const s3 = createSnippet({ id: "s3", text: "third", checked: true, height: 100 });

  // Prepend puts new checked snippets at the top.
  let res = applySnippetOp([s2, s3], { type: "prepend", items: [s1] });
  assert.equal(res.ok, true);
  assert.deepEqual(res.snippets.map((s) => s.id), ["s1", "s2", "s3"]);
  assert.equal(res.snippets[0].original, "orig1");
  assert.deepEqual(res.snippets[0].run, { state: "done" });

  // Insert empty snippet directly below s1.
  res = applySnippetOp(res.snippets, {
    type: "insert-below",
    afterId: "s1",
    item: createSnippet({ id: "s1b", text: "", checked: false }),
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.snippets.map((s) => s.id), ["s1", "s1b", "s2", "s3"]);

  // Edit text and resize clamp to limits while preserving original/run.
  res = applySnippetOp(res.snippets, { type: "update-text", id: "s1", text: "first edited" });
  assert.equal(res.snippets[0].text, "first edited");
  assert.equal(res.snippets[0].original, "orig1");
  assert.deepEqual(res.snippets[0].run, { state: "done" });

  res = applySnippetOp(res.snippets, { type: "resize", id: "s1", height: 900 });
  assert.equal(res.snippets[0].height, 600);

  // Join checked snippets in list order separated by one empty line.
  const joined = joinCheckedSnippets(res.snippets);
  assert.deepEqual(joined, { ids: ["s1", "s3"], text: "first edited\n\nthird" });

  // Uncheck only the exact inserted ids (leaving any other checked snippet checked).
  res = applySnippetOp(res.snippets, { type: "toggle-checked", id: "s2", checked: true });
  res = applySnippetOp(res.snippets, { type: "uncheck-ids", ids: ["s1", "s3"] });
  assert.deepEqual(
    res.snippets.map((s) => [s.id, s.checked]),
    [["s1", false], ["s1b", false], ["s2", true], ["s3", false]],
  );

  // Delete by id.
  res = applySnippetOp(res.snippets, { type: "delete", id: "s1b" });
  assert.deepEqual(res.snippets.map((s) => s.id), ["s1", "s2", "s3"]);
});

test("parseSnippetsDoc and applySpaceSnippetOp refuse invalid JSON and preserve file, chat, and other spaces", () => {
  for (const broken of [
    "{bad json",
    "[]",
    '{"v":2,"spaces":{}}',
    '{"v":1,"spaces":[]}',
    '{"v":1,"spaces":{"sp1":"bad"}}',
    '{"v":1,"spaces":{"sp1":{"snippets":"not-array"}}}',
    '{"v":1,"spaces":{"sp1":{"snippets":[{"text":"no-id"}]}}}',
  ]) {
    const parsed = parseSnippetsDoc(broken);
    assert.equal(parsed.ok, false, broken);
    assert.equal(parsed.invalid, true, broken);
  }

  // Valid doc with another space, file, chat, and external snippet.
  const raw = JSON.stringify({
    v: 1,
    spaces: {
      sp1: {
        name: "Alpha",
        file: "scratch-alpha.md",
        snippets: [{ id: "ext1", text: "from outside", checked: false, height: 110, original: null, run: null }],
        chat: [{ role: "user", text: "hello" }],
      },
      sp2: {
        name: "Beta",
        file: "scratch-beta.md",
        snippets: [{ id: "b1", text: "keep beta", checked: true, height: 96, original: null, run: null }],
        chat: [],
      },
    },
  });
  const parsed = parseSnippetsDoc(raw);
  assert.equal(parsed.ok, true);

  // Re-applying one local prepend onto the fresh doc preserves ext1, file, chat, and sp2.
  const applied = applySpaceSnippetOp(parsed.doc, {
    spaceKey: "sp1",
    spaceName: "Alpha",
    op: { type: "prepend", items: [createSnippet({ id: "loc1", text: "from app", checked: true })] },
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.changed, true);

  const roundTrip = parseSnippetsDoc(serializeSnippetsDoc(applied.doc));
  assert.equal(roundTrip.ok, true);
  assert.equal(roundTrip.doc.spaces.sp1.file, "scratch-alpha.md");
  assert.deepEqual(roundTrip.doc.spaces.sp1.chat, [{ role: "user", text: "hello" }]);
  assert.deepEqual(snippetsForSpace(roundTrip.doc, "sp1").map((s) => s.id), ["loc1", "ext1"]);
  assert.deepEqual(snippetsForSpace(roundTrip.doc, "sp2").map((s) => s.id), ["b1"]);
});

test("parseSnippetsDoc rejects duplicate snippet IDs within the same space but allows reuse across different spaces", () => {
  const dupSameSpace = JSON.stringify({
    v: 1,
    spaces: {
      sp1: {
        name: "Alpha",
        snippets: [
          { id: "dup-1", text: "first" },
          { id: "dup-1", text: "second" },
        ],
      },
    },
  });
  const bad = parseSnippetsDoc(dupSameSpace);
  assert.equal(bad.ok, false);
  assert.equal(bad.invalid, true);
  assert.match(bad.error, /duplicate snippet id/i);

  const sameAcrossSpaces = JSON.stringify({
    v: 1,
    spaces: {
      sp1: { name: "Alpha", snippets: [{ id: "shared-id", text: "in sp1" }] },
      sp2: { name: "Beta", snippets: [{ id: "shared-id", text: "in sp2" }] },
    },
  });
  const ok = parseSnippetsDoc(sameAcrossSpaces);
  assert.equal(ok.ok, true);
});

test("update-text preserves concurrent external edits by forking, preserves external name, and rescues edits to deleted rows", () => {
  const doc = {
    v: 1,
    spaces: {
      k: {
        name: "External Name",
        file: "scratch-k.md",
        snippets: [createSnippet({ id: "x", text: "external edit", checked: true, height: 140 })],
        chat: [],
      },
    },
  };

  // 1. Concurrent same-row edit (baseText !== target.text): keeps external row intact and inserts draft below.
  const forked = applySpaceSnippetOp(doc, {
    spaceKey: "k",
    spaceName: "Local Name",
    op: { type: "update-text", id: "x", baseText: "original text", text: "local draft", conflictId: "s-fork" },
  });
  assert.equal(forked.ok, true);
  assert.equal(forked.changed, true);
  assert.equal(forked.conflict, "forked");
  assert.equal(forked.createdId, "s-fork");
  assert.match(forked.notice, /both versions/i);
  assert.equal(forked.doc.spaces.k.name, "External Name");
  assert.deepEqual(
    forked.items.map((s) => [s.id, s.text, s.checked, s.height]),
    [
      ["x", "external edit", true, 140],
      ["s-fork", "local draft", true, 140],
    ],
  );

  // Idempotent retry with same conflictId does not insert a second copy.
  const retryFork = applySpaceSnippetOp(forked.doc, {
    spaceKey: "k",
    spaceName: "Local Name",
    op: { type: "update-text", id: "x", baseText: "original text", text: "local draft", conflictId: "s-fork" },
  });
  assert.equal(retryFork.ok, true);
  assert.equal(retryFork.changed, false);
  assert.equal(retryFork.items.length, 2);

  // 2. Externally deleted row with non-empty local draft is saved as a new snippet with notice.
  const recreated = applySpaceSnippetOp(doc, {
    spaceKey: "k",
    spaceName: "Local Name",
    op: {
      type: "update-text",
      id: "gone-id",
      baseText: "before delete",
      text: "rescued text",
      checked: true,
      height: 150,
      conflictId: "s-rescued",
    },
  });
  assert.equal(recreated.ok, true);
  assert.equal(recreated.changed, true);
  assert.equal(recreated.conflict, "recreated");
  assert.equal(recreated.createdId, "s-rescued");
  assert.match(recreated.notice, /removed outside/i);
  assert.equal(recreated.doc.spaces.k.name, "External Name");
  assert.deepEqual(
    recreated.items.map((s) => [s.id, s.text]),
    [
      ["s-rescued", "rescued text"],
      ["x", "external edit"],
    ],
  );

  // Empty draft on deleted row is a no-op.
  const emptyGone = applySpaceSnippetOp(doc, {
    spaceKey: "k",
    spaceName: "Local Name",
    op: { type: "update-text", id: "gone-id", baseText: "old", text: "" },
  });
  assert.equal(emptyGone.ok, true);
  assert.equal(emptyGone.changed, false);

  // 3. New space entry or missing/blank name populates spaceName.
  const newSpace = applySpaceSnippetOp({ v: 1, spaces: {} }, {
    spaceKey: "fresh",
    spaceName: "Fresh Space",
    op: { type: "prepend", items: [createSnippet({ id: "s1", text: "hi" })] },
  });
  assert.equal(newSpace.doc.spaces.fresh.name, "Fresh Space");

  const blankName = applySpaceSnippetOp({ v: 1, spaces: { k: { name: "   ", snippets: [] } } }, {
    spaceKey: "k",
    spaceName: "Filled",
    op: { type: "prepend", items: [createSnippet({ id: "s1", text: "hi" })] },
  });
  assert.equal(blankName.doc.spaces.k.name, "Filled");

  // 4. Conflict fork or deleted-row rescue at 100-snippet cap refuses cleanly without overwriting external text.
  const fullList = Array.from({ length: MAX_SNIPPETS }, (_, i) => createSnippet({ id: `s-${i}`, text: `ext-${i}` }));
  const capFork = applySnippetOp(fullList, { type: "update-text", id: "s-0", baseText: "old", text: "local" });
  assert.equal(capFork.ok, false);
  assert.equal(capFork.code, "cap");
  assert.equal(capFork.conflict, true);

  const capRescue = applySnippetOp(fullList, { type: "update-text", id: "missing", baseText: "old", text: "local" });
  assert.equal(capRescue.ok, false);
  assert.equal(capRescue.code, "cap");
  assert.equal(capRescue.conflict, true);
});

test("utf8ByteLength matches Buffer.byteLength and serializeSnippetsDoc falls back to compact JSON near 1 MiB", () => {
  for (const sample of ["", "ascii", "café", "日本語", "🚀✨", "lone \ud800 surrogate"]) {
    assert.equal(utf8ByteLength(sample), Buffer.byteLength(sample, "utf8"), sample);
  }
  assert.equal(MAX_STORE_BYTES, 1024 * 1024);

  // Build a doc whose pretty JSON exceeds 1 MiB but compact JSON fits under 1 MiB.
  const manySmall = Array.from({ length: 100 }, (_, i) =>
    createSnippet({ id: `s-${i}`, text: "a".repeat(10_400), checked: true, height: 100 }));
  const doc = { v: 1, spaces: { k: { name: "Space", snippets: manySmall, chat: [] } } };
  const prettyBytes = utf8ByteLength(`${JSON.stringify(doc, null, 2)}\n`);
  const compactBytes = utf8ByteLength(`${JSON.stringify(doc)}\n`);
  assert.ok(prettyBytes > MAX_STORE_BYTES, `expected pretty (${prettyBytes}) > 1 MiB`);
  assert.ok(compactBytes <= MAX_STORE_BYTES, `expected compact (${compactBytes}) <= 1 MiB`);

  const out = serializeSnippetsDoc(doc);
  assert.equal(out.includes("\n  "), false);
  assert.ok(utf8ByteLength(out) <= MAX_STORE_BYTES);
  assert.equal(parseSnippetsDoc(out).ok, true);
});
