// node --test mods-local/todo-panel/test/todo-panel.test.js
// Tests only the data-loss, scope-isolation, and send-refusal invariants of todo-panel.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AGENT_CHANGED_LINE } from "../../_lib/send.js";
import {
  BLOCKED_LINE,
  listFileMatchesProject,
  listRunningAgents,
  mutateProjectList,
  parseTodoMarkdown,
  projectFileName,
  resolveMainCheckout,
  sendTodoToAgent,
  serializeTodoMarkdown,
  targetKey,
  todoTarget,
} from "../logic.js";

function makeFsStore() {
  let writes = 0;
  return {
    get writes() { return writes; },
    async readFile(filePath) {
      try {
        return fs.readFileSync(filePath, "utf8");
      } catch (err) {
        if (err?.code === "ENOENT") return null;
        throw err;
      }
    },
    async writeFile(filePath, text, expected) {
      let current = null;
      try {
        current = fs.readFileSync(filePath, "utf8");
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
      }
      if (current !== expected) {
        throw new Error("The file changed outside Herdr. Reload before saving; your draft is still here.");
      }
      writes += 1;
      fs.writeFileSync(filePath, text, "utf8");
    },
  };
}

test("a read and a write keep each line, each date, each Done mark, and lines the panel does not understand", () => {
  const project = "/tmp/example-alpha";
  const raw = [
    "<!-- todo-panel -->",
    `<!-- project: ${project} -->`,
    "# Project notes",
    "",
    "Plain paragraph outside checkboxes.",
    "- Plain bullet note",
    "  - Indented sub-note",
    "<!-- unknown-header: keep-me -->",
    "- [ ] Fix build <!-- due: 2026-12-01 -->",
    "- [ ] Audit logs <!-- due: 2026-11-20 --> <!-- custom: tag-1 -->",
    "- [ ] Compare a --> b <!-- due: 2026-12-03 -->",
    "- [x] Keep bad done <!-- done: 2025-02-31 -->",
    "- [x] Ship release <!-- due: 2026-11-10 --> <!-- done: 2026-11-11 --> <!-- done: 2026-11-12 -->",
    "- [X] Close old issue <!-- done: 2026-11-15 -->",
    "- [ ] ",
    "",
    "Footer text to preserve.",
    "",
  ].join("\n");

  // Unchanged read -> write keeps every byte and every parsed field.
  const first = parseTodoMarkdown(raw);
  assert.equal(first.project, project);
  const unchanged = serializeTodoMarkdown(project, first.items, first.lines);
  assert.equal(unchanged, raw);

  // Changing other to-dos keeps unknown lines, `-->` text, and unusable comments byte-for-byte.
  const mutated = first.items.map((item) => ({ ...item, extraComments: [...item.extraComments] }));
  mutated[0] = { ...mutated[0], done: true, doneOn: "2026-11-29" };
  mutated[1] = { ...mutated[1], text: "Audit security logs" };
  mutated.push({ done: false, text: "Write release notes", due: "2026-12-05", doneOn: null });

  const written = serializeTodoMarkdown(project, mutated, first.lines);
  const lines = written.split("\n");
  for (const kept of [
    "# Project notes",
    "Plain paragraph outside checkboxes.",
    "- Plain bullet note",
    "  - Indented sub-note",
    "<!-- unknown-header: keep-me -->",
    "- [ ] Compare a --> b <!-- due: 2026-12-03 -->",
    "- [x] Keep bad done <!-- done: 2025-02-31 -->",
    "- [x] Ship release <!-- due: 2026-11-10 --> <!-- done: 2026-11-11 --> <!-- done: 2026-11-12 -->",
    "- [X] Close old issue <!-- done: 2026-11-15 -->",
    "- [ ] ",
    "Footer text to preserve.",
  ]) {
    assert.ok(lines.includes(kept), `missing preserved line: ${kept}`);
  }
  assert.ok(written.includes("<!-- custom: tag-1 -->"), "unknown comment on edited task is preserved");

  // Editing the `-->` to-do and the unusable-comment to-dos still keeps `-->` and every unconsumed comment.
  const second = parseTodoMarkdown(written);
  const editedItems = second.items.map((item) => ({ ...item, extraComments: [...item.extraComments] }));
  editedItems[2] = { ...editedItems[2], text: "Compare x --> y" };
  editedItems[3] = { ...editedItems[3], text: "Keep bad done edited" };
  editedItems[4] = { ...editedItems[4], text: "Ship release edited" };
  // Delete Close old issue
  editedItems.splice(5, 1);

  const edited = serializeTodoMarkdown(project, editedItems, second.lines);
  const editedLines = edited.split("\n");
  assert.ok(editedLines.includes("- [ ] Compare x --> y <!-- due: 2026-12-03 -->"));
  assert.ok(editedLines.includes("- [x] Keep bad done edited <!-- done: 2025-02-31 -->"));
  assert.ok(editedLines.includes("- [x] Ship release edited <!-- due: 2026-11-10 --> <!-- done: 2026-11-11 --> <!-- done: 2026-11-12 -->"));

  const reread = parseTodoMarkdown(edited);
  assert.equal(reread.project, project);
  assert.deepEqual(
    reread.items.map(({ done, text, due, doneOn, extraComments }) => ({ done, text, due, doneOn, extraComments })),
    [
      { done: true, text: "Fix build", due: "2026-12-01", doneOn: "2026-11-29", extraComments: [] },
      { done: false, text: "Audit security logs", due: "2026-11-20", doneOn: null, extraComments: ["<!-- custom: tag-1 -->"] },
      { done: false, text: "Compare x --> y", due: "2026-12-03", doneOn: null, extraComments: [] },
      { done: true, text: "Keep bad done edited", due: null, doneOn: null, extraComments: ["<!-- done: 2025-02-31 -->"] },
      { done: true, text: "Ship release edited", due: "2026-11-10", doneOn: "2026-11-11", extraComments: ["<!-- done: 2026-11-12 -->"] },
      { done: false, text: "Write release notes", due: "2026-12-05", doneOn: null, extraComments: [] },
    ],
  );
});

test("a change in one project never changes the list of another project", async () => {
  // Two distinct projects with the same basename, plus a linked worktree of the first.
  const projectA = "/tmp/team-a/service";
  const projectB = "/tmp/team-b/service";
  const worktreeA = resolveMainCheckout(
    "/tmp/worktrees/service-wt",
    "/tmp/worktrees/service-wt",
    "/tmp/team-a/service/.git",
  );
  assert.equal(worktreeA.project, projectA);

  const fileA = projectFileName(projectA);
  const fileB = projectFileName(projectB);
  assert.equal(projectFileName(worktreeA.project), fileA);
  assert.notEqual(fileA, fileB);
  assert.equal(listFileMatchesProject(fileA, projectA), true);
  assert.equal(listFileMatchesProject(fileA, projectB), false);

  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "todo-panel-iso-"));
  try {
    const store = makeFsStore();
    const addA1 = await mutateProjectList({
      storageDir,
      project: projectA,
      action: { type: "add", text: "Task A1", due: "2026-12-01" },
      readFile: store.readFile,
      writeFile: store.writeFile,
    });
    assert.equal(addA1.ok, true);
    const addB1 = await mutateProjectList({
      storageDir,
      project: projectB,
      action: { type: "add", text: "Task B1", due: "2026-12-02" },
      readFile: store.readFile,
      writeFile: store.writeFile,
    });
    assert.equal(addB1.ok, true);

    const pathA = path.join(storageDir, fileA);
    const pathB = path.join(storageDir, fileB);
    const initialB = fs.readFileSync(pathB, "utf8");

    // Mutate project A through its linked worktree root via mutateProjectList.
    const addA2 = await mutateProjectList({
      storageDir,
      project: worktreeA.project,
      cachedEntry: addA1.entry,
      action: { type: "add", text: "Task A2", due: null },
      readFile: store.readFile,
      writeFile: store.writeFile,
    });
    assert.equal(addA2.ok, true);
    assert.equal(fs.readFileSync(pathB, "utf8"), initialB);
    assert.deepEqual(
      parseTodoMarkdown(fs.readFileSync(pathA, "utf8")).items.map((x) => x.text),
      ["Task A1", "Task A2"],
    );

    // If project B's file occupies project A's filename, an action for A is refused with 0 writes.
    fs.writeFileSync(pathA, initialB, "utf8");
    const writesBefore = store.writes;
    const mismatchDisk = await mutateProjectList({
      storageDir,
      project: projectA,
      action: { type: "add", text: "Should not append to B", due: null },
      readFile: store.readFile,
      writeFile: store.writeFile,
    });
    assert.equal(mismatchDisk.ok, false);
    assert.equal(store.writes, writesBefore);
    assert.equal(fs.readFileSync(pathA, "utf8"), initialB);

    // A mismatched cached entry is also refused before any write.
    const mismatchCache = await mutateProjectList({
      storageDir,
      project: projectA,
      cachedEntry: { fileName: fileA, project: projectB, raw: initialB },
      action: { type: "add", text: "Should not write via cache", due: null },
      readFile: store.readFile,
      writeFile: store.writeFile,
    });
    assert.equal(mismatchCache.ok, false);
    assert.equal(store.writes, writesBefore);

    // An existing file at A's path without a matching project header is also refused.
    const stray = "# Notes without header\n- [ ] Stray\n";
    fs.writeFileSync(pathA, stray, "utf8");
    const noHeader = await mutateProjectList({
      storageDir,
      project: projectA,
      action: { type: "add", text: "Should not touch stray", due: null },
      readFile: store.readFile,
      writeFile: store.writeFile,
    });
    assert.equal(noHeader.ok, false);
    assert.equal(store.writes, writesBefore);
    assert.equal(fs.readFileSync(pathA, "utf8"), stray);
  } finally {
    fs.rmSync(storageDir, { recursive: true, force: true });
  }
});

test("after a reload that removed, moved, or duplicated a to-do, an old target changes only that to-do or is refused", async () => {
  const project = "/tmp/example-retarget";
  const fileName = projectFileName(project);
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "todo-panel-target-"));
  try {
    const store = makeFsStore();
    const filePath = path.join(storageDir, fileName);
    const initialRaw = [
      "<!-- todo-panel -->",
      `<!-- project: ${project} -->`,
      "- [ ] Task A",
      "- [ ] Task B",
      "- [ ] Task C",
      "",
    ].join("\n");
    fs.writeFileSync(filePath, initialRaw, "utf8");

    const initial = parseTodoMarkdown(initialRaw);
    const targetA = todoTarget(initial.items[0]);
    const targetB = todoTarget(initial.items[1]);
    const targetC = todoTarget(initial.items[2]);
    const sentKeyB = targetKey(fileName, initial.items[1]);

    // External edit removes Task A so Task B moves from index 1 to 0 and Task C moves to 1.
    const afterDeleteA = [
      "<!-- todo-panel -->",
      `<!-- project: ${project} -->`,
      "- [ ] Task B",
      "- [ ] Task C",
      "",
    ].join("\n");
    fs.writeFileSync(filePath, afterDeleteA, "utf8");

    // Sent mark key follows Task B and never lands on Task C.
    const reloaded = parseTodoMarkdown(afterDeleteA);
    assert.equal(targetKey(fileName, reloaded.items[0]), sentKeyB);
    assert.notEqual(targetKey(fileName, reloaded.items[1]), sentKeyB);

    // An action using removed Task A's old target is refused and leaves B and C untouched.
    const writesBeforeRemoved = store.writes;
    const removedRes = await mutateProjectList({
      storageDir,
      project,
      action: { type: "edit", target: targetA, text: "Task A edited", due: null },
      readFile: store.readFile,
      writeFile: store.writeFile,
    });
    assert.equal(removedRes.ok, false);
    assert.equal(store.writes, writesBeforeRemoved);
    assert.equal(fs.readFileSync(filePath, "utf8"), afterDeleteA);

    // An open edit on moved Task B still updates Task B, never Task C.
    const movedEditRes = await mutateProjectList({
      storageDir,
      project,
      action: { type: "edit", target: targetB, text: "Task B edited", due: null },
      readFile: store.readFile,
      writeFile: store.writeFile,
    });
    assert.equal(movedEditRes.ok, true);
    assert.deepEqual(
      parseTodoMarkdown(fs.readFileSync(filePath, "utf8")).items.map(({ text, done }) => ({ text, done })),
      [
        { text: "Task B edited", done: false },
        { text: "Task C", done: false },
      ],
    );

    // A toggle using Task C's old target still toggles Task C, leaving Task B edited open.
    const movedToggleRes = await mutateProjectList({
      storageDir,
      project,
      action: { type: "toggle", target: targetC, today: "2026-11-29" },
      readFile: store.readFile,
      writeFile: store.writeFile,
    });
    assert.equal(movedToggleRes.ok, true);
    assert.deepEqual(
      parseTodoMarkdown(fs.readFileSync(filePath, "utf8")).items.map(({ text, done, doneOn }) => ({ text, done, doneOn })),
      [
        { text: "Task B edited", done: false, doneOn: null },
        { text: "Task C", done: true, doneOn: "2026-11-29" },
      ],
    );

    // External edit duplicates an existing task: the old unique target is refused and its sent key clears.
    const singleRaw = `<!-- todo-panel -->\n<!-- project: ${project} -->\n- [ ] Repeat me\n`;
    const singleItem = parseTodoMarkdown(singleRaw).items[0];
    const uniqueTarget = todoTarget(singleItem);
    const uniqueSentKey = targetKey(fileName, singleItem);
    const duplicatedRaw = `<!-- todo-panel -->\n<!-- project: ${project} -->\n- [ ] Repeat me\n- [ ] Repeat me\n`;
    fs.writeFileSync(filePath, duplicatedRaw, "utf8");

    const dupParsed = parseTodoMarkdown(duplicatedRaw);
    assert.ok(dupParsed.items.every((item) => targetKey(fileName, item) !== uniqueSentKey));

    const writesBeforeDup = store.writes;
    const dupRes = await mutateProjectList({
      storageDir,
      project,
      action: { type: "delete", target: uniqueTarget },
      readFile: store.readFile,
      writeFile: store.writeFile,
    });
    assert.equal(dupRes.ok, false);
    assert.equal(store.writes, writesBeforeDup);
    assert.equal(fs.readFileSync(filePath, "utf8"), duplicatedRaw);
  } finally {
    fs.rmSync(storageDir, { recursive: true, force: true });
  }
});

test("sends to a blocked agent or an agent whose state changed are refused with the chat-pane message", async () => {
  // 1. Blocked agent: refused through shared deliveryPlan before hc runs.
  const blockedAgent = { address: "t5", status: "blocked", app: "claude-code", space: "s1", pane: "p5" };
  const blockedTerm = { address: "t5", state: "live", status: "blocked", report: { state: "blocked", app: "claude-code" } };
  const listed = listRunningAgents({ agents: [blockedAgent], terminals: [blockedTerm] });
  assert.equal(listed[0].sendable, false);
  assert.equal(listed[0].reason, BLOCKED_LINE);

  let blockedCalls = 0;
  const blockedRes = await sendTodoToAgent({
    address: "t5",
    text: "Check the failing build",
    agent: blockedAgent,
    terminal: blockedTerm,
    hcFn: async () => { blockedCalls += 1; return { code: 0, stdout: "{}", stderr: "" }; },
  });
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.unconfirmed, false);
  assert.equal(blockedRes.error, BLOCKED_LINE);
  assert.equal(blockedCalls, 0);

  // 2. Agent state changed before hc runs (captured idle, now working): refused with chat-pane message, no hc call.
  const workingTerm = { address: "t6", state: "live", status: "working", report: { state: "working", app: "claude-code" } };
  let preflightCalls = 0;
  const preflightRes = await sendTodoToAgent({
    address: "t6",
    text: "Run tests",
    terminal: workingTerm,
    condition: { state: "idle", app: "claude-code" },
    hcFn: async () => { preflightCalls += 1; return { code: 0, stdout: "{}", stderr: "" }; },
  });
  assert.equal(preflightRes.ok, false);
  assert.equal(preflightRes.unconfirmed, false);
  assert.equal(preflightRes.error, AGENT_CHANGED_LINE);
  assert.equal(preflightCalls, 0);

  // 3. Agent state changed at typing time in core (exit 10 status_mismatch via shared sendMessage): refused with chat-pane message.
  const idleTerm = { address: "t7", state: "live", status: "idle", report: { state: "idle", app: "claude-code" } };
  const calls = [];
  const mismatchRes = await sendTodoToAgent({
    address: "t7",
    text: "Run tests",
    terminal: idleTerm,
    condition: { state: "idle", app: "claude-code" },
    hcFn: async (args) => {
      calls.push(args);
      return {
        code: 10,
        stdout: "",
        stderr: JSON.stringify({ error: { kind: "status_mismatch", message: "t7 is working, not idle" } }),
      };
    },
  });
  assert.equal(mismatchRes.ok, false);
  assert.equal(mismatchRes.unconfirmed, false);
  assert.equal(mismatchRes.error, AGENT_CHANGED_LINE);
});
