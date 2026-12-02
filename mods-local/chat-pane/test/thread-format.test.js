// node --test mods-local/chat-pane/test/thread-format.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { buildChatThreadRows, computeThreadWindow, parseDiffLines } from "../thread-format.js";

test("parseDiffLines parses unified diffs with @@ hunks", () => {
  const diff = parseDiffLines([
    "--- a/src/retry.ts",
    "+++ b/src/retry.ts",
    "@@ -41,2 +41,3 @@",
    " const base = 50 * 2 ** attempt;",
    "-const wait = base * (1 + Math.random() * 0.4);",
    "+const jitter = 1 + random() * 0.4;",
    "+const wait = base * jitter;",
  ].join("\n"));

  assert.equal(diff.isDiff, true);
  assert.equal(diff.added, 2);
  assert.equal(diff.removed, 1);
  assert.deepEqual(
    diff.lines.map((l) => [l.kind, l.lineNo, l.sign, l.text]),
    [
      ["ctx", 41, " ", "const base = 50 * 2 ** attempt;"],
      ["del", 42, "\u2212", "const wait = base * (1 + Math.random() * 0.4);"],
      ["add", 42, "+", "const jitter = 1 + random() * 0.4;"],
      ["add", 43, "+", "const wait = base * jitter;"],
    ],
  );
});

test("parseDiffLines keeps ordinary signed or numbered output plain and parses explicit diffs with visible values", () => {
  const numbered = parseDiffLines([
    "41   const base = 50 * 2 ** attempt;",
    "42 - const wait = base * (1 + Math.random() * 0.4);",
    "42 + const jitter = 1 + random() * 0.4;",
    "43 + const wait = base * jitter;",
  ].join("\n"), { explicit: true });
  assert.equal(numbered.isDiff, true);
  assert.equal(numbered.added, 2);
  assert.equal(numbered.removed, 1);
  assert.deepEqual(
    numbered.lines.map((l) => [l.kind, l.lineNo, l.sign, l.text]),
    [
      ["ctx", 41, " ", "const base = 50 * 2 ** attempt;"],
      ["del", 42, "\u2212", "const wait = base * (1 + Math.random() * 0.4);"],
      ["add", 42, "+", "const jitter = 1 + random() * 0.4;"],
      ["add", 43, "+", "const wait = base * jitter;"],
    ],
  );

  const bareExplicit = parseDiffLines("--- old\n+++ new\n-keep\n+replacement", { explicit: true });
  assert.equal(bareExplicit.isDiff, true);
  assert.equal(bareExplicit.added, 2);
  assert.equal(bareExplicit.removed, 2);
  assert.deepEqual(
    bareExplicit.lines.map((l) => [l.kind, l.lineNo, l.sign, l.text]),
    [
      ["del", null, "\u2212", "-- old"],
      ["add", null, "+", "++ new"],
      ["del", null, "\u2212", "keep"],
      ["add", null, "+", "replacement"],
    ],
  );

  for (const plain of [
    "+44 20 7123 4567\n-4  tests failed",
    "Update refused\n5 - retries\n10 + retries\n11   diagnostic detail\nNo changes were written",
    "-old\n+new",
    "41   const base = 50;\n42 - old\n42 + new",
    "Diagnostic example only; nothing was applied.\n@@ -2,2 +2,2 @@\n-old\n+new\nNo changes were written",
    "--- a/one\n+++ b/one\n@@ -1,2 +1,2 @@\n-old\n+new\n--- a/two\n+++ b/two\n@@ -10 +10 @@\n-left\n+right",
    "Copied literal text: The score was (+2 -1).",
  ]) {
    const res = parseDiffLines(plain);
    assert.equal(res.isDiff, false);
    assert.equal(res.added, 0);
    assert.equal(res.removed, 0);
  }

  const hint = parseDiffLines("Updated src/retry.ts (+2 -1)");
  assert.equal(hint.isDiff, false);
  assert.equal(hint.added, 2);
  assert.equal(hint.removed, 1);
});

test("parseDiffLines keeps hunk body lines that look like file headers, file boundaries, and trailing plain text", () => {
  const realHunk = parseDiffLines([
    "--- a/f",
    "+++ b/f",
    "@@ -20,3 +20,3 @@",
    "--- old",
    "+++ new",
    " keep",
    "-old",
    "+new",
    "",
    "  unrelated note",
    "+ unrelated trailer",
  ].join("\n"));

  assert.equal(realHunk.isDiff, true);
  assert.equal(realHunk.added, 2);
  assert.equal(realHunk.removed, 2);
  assert.deepEqual(
    realHunk.lines.map((l) => [l.kind, l.lineNo, l.sign, l.text]),
    [
      ["del", 20, "\u2212", "-- old"],
      ["add", 20, "+", "++ new"],
      ["ctx", 21, " ", "keep"],
      ["del", 22, "\u2212", "old"],
      ["add", 22, "+", "new"],
    ],
  );
  assert.deepEqual(realHunk.plainLines, ["  unrelated note", "+ unrelated trailer"]);

  const multi = parseDiffLines([
    "diff --git a/x b/x",
    "--- a/x",
    "+++ b/x",
    "@@ -8 +8 @@",
    "-a",
    "+b",
    "diff --git a/y b/y",
    "--- a/y",
    "+++ b/y",
    "@@ -8 +8 @@",
    "-c",
    "+d",
  ].join("\n"));

  assert.equal(multi.isDiff, true);
  assert.equal(multi.added, 2);
  assert.equal(multi.removed, 2);
  assert.deepEqual(multi.files, ["x", "y"]);
  assert.deepEqual(
    multi.lines.map((l) => (l.kind === "file" ? ["file", l.text] : [l.kind, l.lineNo, l.sign, l.text])),
    [
      ["file", "x"],
      ["del", 8, "\u2212", "a"],
      ["add", 8, "+", "b"],
      ["file", "y"],
      ["del", 8, "\u2212", "c"],
      ["add", 8, "+", "d"],
    ],
  );

  const noNewline = parseDiffLines([
    "--- a/f",
    "+++ b/f",
    "@@ -1 +1 @@",
    "-same",
    "\\ No newline at end of file",
    "+same",
  ].join("\n"));
  assert.equal(noNewline.isDiff, true);
  assert.equal(noNewline.added, 1);
  assert.equal(noNewline.removed, 1);
  assert.deepEqual(
    noNewline.lines.map((l) => (l.kind === "meta" ? ["meta", l.text] : [l.kind, l.lineNo, l.sign, l.text])),
    [
      ["del", 1, "\u2212", "same"],
      ["meta", "\\ No newline at end of file"],
      ["add", 1, "+", "same"],
    ],
  );

  const modeAndText = parseDiffLines([
    "diff --git a/x b/x",
    "old mode 100644",
    "new mode 100755",
    "diff --git a/y b/y",
    "--- a/y",
    "+++ b/y",
    "@@ -1 +1 @@",
    "-c",
    "+d",
  ].join("\n"));
  assert.equal(modeAndText.isDiff, true);
  assert.equal(modeAndText.added, 1);
  assert.equal(modeAndText.removed, 1);
  assert.deepEqual(modeAndText.files, ["x", "y"]);
  assert.deepEqual(
    modeAndText.lines.map((l) => (
      l.kind === "file" || l.kind === "meta" ? [l.kind, l.text] : [l.kind, l.lineNo, l.sign, l.text]
    )),
    [
      ["file", "x"],
      ["meta", "old mode 100644"],
      ["meta", "new mode 100755"],
      ["file", "y"],
      ["del", 1, "\u2212", "c"],
      ["add", 1, "+", "d"],
    ],
  );

  const headerTrailer = parseDiffLines([
    "--- a/f",
    "+++ b/f",
    "@@ -1 +1 @@",
    "-a",
    "+b",
    "diff --git command example",
    "index document contents",
    "--- label one",
    "+++ label two",
    "done",
  ].join("\n"));
  assert.equal(headerTrailer.isDiff, true);
  assert.equal(headerTrailer.added, 1);
  assert.equal(headerTrailer.removed, 1);
  assert.deepEqual(headerTrailer.files, ["f"]);
  assert.deepEqual(headerTrailer.plainLines, [
    "diff --git command example",
    "index document contents",
    "--- label one",
    "+++ label two",
    "done",
  ]);

  const unpairedTail = parseDiffLines([
    "--- a/one",
    "+++ b/one",
    "@@ -9 +9 @@ validate retry budget",
    "-old",
    "+new",
    "diff --git a/config b/config",
    "new mode 100755",
    "These were command examples.",
  ].join("\n"));
  assert.equal(unpairedTail.isDiff, true);
  assert.deepEqual(unpairedTail.files, ["one"]);
  assert.deepEqual(unpairedTail.plainLines, [
    "diff --git a/config b/config",
    "new mode 100755",
    "These were command examples.",
  ]);
});

test("parseDiffLines marks capped or externally truncated patches as partial", () => {
  const capped = parseDiffLines(
    `@@ -0,0 +1,1600 @@\n${Array.from({ length: 1600 }, (_, i) => `+x${i}`).join("\n")}`,
  );
  assert.equal(capped.isDiff, true);
  // The size of the cap can change; a cut patch must say that it is cut, and its counts must agree.
  assert.equal(capped.truncated, true);
  assert.ok(capped.added < 1600);
  assert.equal(capped.added + capped.omittedLines, 1600);

  const cutByReader = parseDiffLines(
    "@@ -1,2 +1,2 @@\n-old\n+new",
    { truncated: true, totalLines: 200 },
  );
  assert.equal(cutByReader.isDiff, true);
  assert.equal(cutByReader.truncated, true);
  assert.equal(cutByReader.omittedLines, 197);

  // A trailing final newline does not fabricate a context row to complete an incomplete hunk.
  const incompleteWithNewline = parseDiffLines("@@ -1,2 +1,2 @@\n-old\n+new\n");
  assert.equal(incompleteWithNewline.isDiff, false);
  assert.equal(incompleteWithNewline.added, 0);
  assert.equal(incompleteWithNewline.removed, 0);

  const cutWithNewline = parseDiffLines("@@ -1,2 +1,2 @@\n-old\n+new\n", { truncated: true });
  assert.equal(cutWithNewline.isDiff, true);
  assert.equal(cutWithNewline.truncated, true);
  assert.deepEqual(
    cutWithNewline.lines.map((l) => [l.kind, l.lineNo, l.sign, l.text]),
    [
      ["del", 1, "\u2212", "old"],
      ["add", 1, "+", "new"],
    ],
  );
});

test("unpinned reader keeps rows above its anchor unchanged when a new turn arrives", () => {
  const makeEntry = (id, stepCount) => ({
    kind: "turn",
    turn: {
      id,
      user: `Prompt ${id}`,
      reply: `Reply ${id}`,
      startedAt: 1_700_000_000_000 + id * 1000,
      items: Array.from({ length: stepCount }, (_, i) => ({
        kind: "thinking",
        itemKey: `t${id}-th-${i}`,
        text: `Checking package ${i}`,
      })),
    },
    hasReply: true,
    isRunning: false,
  });

  const turn1 = makeEntry(1, 117);
  const beforeRows = buildChatThreadRows([turn1], [], { latestTurnId: 1 });
  const beforeWin = computeThreadWindow(beforeRows, { pinnedToBottom: true, windowSize: 120, maxWindow: 160 });
  const anchorOffset = 50;
  const anchorRow = beforeWin.visible[anchorOffset];
  const anchor = { id: anchorRow.id, turnId: 1, index: beforeWin.start + anchorOffset, offset: anchorOffset };
  const prefixBefore = beforeWin.visible.slice(0, anchorOffset).map((r) => r.id);

  // Turn 2 arrives while reader is unpinned in Turn 1 (preservedTurns keeps Turn 1 open without inserting older_head).
  const turn2 = makeEntry(2, 2);
  const afterRows = buildChatThreadRows([turn1, turn2], [], {
    latestTurnId: 2,
    preservedTurns: new Set([1]),
  });
  const afterWin = computeThreadWindow(afterRows, {
    pinnedToBottom: false,
    anchor,
    windowSize: 120,
    maxWindow: 160,
  });
  const anchorIndexAfter = afterWin.visible.findIndex((r) => r.id === anchor.id);
  const prefixAfter = anchorIndexAfter < 0 ? null : afterWin.visible.slice(0, anchorIndexAfter).map((r) => r.id);
  assert.deepEqual(prefixAfter, prefixBefore);
});
