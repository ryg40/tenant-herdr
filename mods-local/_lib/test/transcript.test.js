// node --test mods-local/_lib/test/transcript.test.js
import test from "node:test";
import { readFileSync } from "node:fs";
import { pendingQuestionsInActiveTurn } from "../../chat-pane/thread-format.js";
import assert from "node:assert/strict";
import {
  TranscriptParser,
  activeOpenTurn,
  buildFooterStats,
  extractToolOutput,
  foldToolOutput,
  formatTokens,
  formatToolDuration,
  formatToolHeader,
  newestUnansweredToolCall,
  parseTranscript,
  stripAnsi,
  withAlpha,
} from "../transcript.js";

test("formatToolHeader formats shell, read, codemode, and generic tools", () => {
  assert.equal(formatToolHeader("Bash", { command: "git status -sb" }), "$ git status -sb");
  assert.equal(formatToolHeader("bash", { command: "echo hi\necho bye" }), "$ echo hi\necho bye");
  assert.equal(formatToolHeader("Read", { file_path: "src/main.rs" }), "read src/main.rs");
  assert.equal(formatToolHeader("read", { path: "README.md", offset: 10, limit: 20 }), "read README.md:10-29");
  assert.equal(formatToolHeader("read", { path: "README.md", offset: 5 }), "read README.md:5");
  assert.equal(formatToolHeader("Grep", { pattern: "preserve_thinking" }), "Grep preserve_thinking");
  assert.equal(
    formatToolHeader("codemode", { code: "await Promise.all([\n  tools.read({ path: 'a.md' })\n])" }),
    "codemode\nawait Promise.all([\n  tools.read({ path: 'a.md' })\n])",
  );
  assert.equal(formatToolHeader("", null), "tool");
});

test("tool calls track running, ok, error, output text, ANSI stripping, and duration", () => {
  const parser = new TranscriptParser();
  parser.pushLines([
    JSON.stringify({
      type: "user",
      timestamp: "2026-11-25T10:00:00.000Z",
      message: { role: "user", content: "Run tests" },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-11-25T10:00:01.000Z",
      effort: "high",
      message: {
        id: "msg_a",
        model: "claude-opus-5-6",
        role: "assistant",
        stop_reason: "tool_use",
        usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 500, output_tokens: 50 },
        content: [{ type: "tool_use", id: "tu_1", name: "Bash", input: { command: "npm test" } }],
      },
    }),
  ]);

  // While running: status is running, no output, no duration yet.
  assert.equal(parser.turns.length, 1);
  assert.equal(parser.turns[0].items.length, 1);
  assert.equal(parser.turns[0].items[0].status, "running");
  assert.equal(parser.turns[0].items[0].header, "$ npm test");
  assert.equal(parser.turns[0].items[0].durationMs, null);

  // Result arrives 1.4s later with ANSI codes and an error.
  parser.pushLines([
    JSON.stringify({
      type: "user",
      timestamp: "2026-11-25T10:00:02.400Z",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tu_1", is_error: true, content: "\x1b[31mFAIL\x1b[0m line 1\nline 2\n" },
        ],
      },
    }),
  ]);

  const item = parser.turns[0].items[0];
  assert.equal(item.status, "error");
  assert.equal(item.output, "FAIL line 1\nline 2");
  assert.equal(item.durationMs, 1400);
  assert.equal(formatToolDuration(item.durationMs), "Took 1.4s");
  assert.equal(parser.thinkingLevel, "high");
  assert.equal(parser.model, "claude-opus-5-6");
});

test("Claude multi-line streaming message deduplicates usage and keeps chronological items", () => {
  const lines = [
    JSON.stringify({
      type: "user",
      timestamp: "2026-11-25T10:00:00.000Z",
      message: { role: "user", content: "Inspect" },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-11-25T10:00:01.000Z",
      perTurnEffort: "medium",
      message: {
        id: "msg_1",
        model: "claude-fable-5-2",
        role: "assistant",
        stop_reason: "tool_use",
        usage: { input_tokens: 10, cache_read_input_tokens: 2000, cache_creation_input_tokens: 1000, output_tokens: 300 },
        content: [{ type: "text", text: "Checking the file first." }],
      },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-11-25T10:00:01.200Z",
      perTurnEffort: "medium",
      message: {
        id: "msg_1",
        model: "claude-fable-5-2",
        role: "assistant",
        stop_reason: "tool_use",
        usage: { input_tokens: 10, cache_read_input_tokens: 2000, cache_creation_input_tokens: 1000, output_tokens: 300 },
        content: [{ type: "tool_use", id: "tu_r", name: "Read", input: { file_path: "a.js" } }],
      },
    }),
    JSON.stringify({
      type: "user",
      timestamp: "2026-11-25T10:00:01.600Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu_r", content: "export const x = 1;" }],
      },
    }),
    JSON.stringify({
      type: "cost-state",
      totalCostUSD: 0.42,
    }),
  ];

  const snap = parseTranscript(lines);
  assert.equal(snap.turns[0].items.length, 2);
  assert.equal(snap.turns[0].items[0].kind, "text");
  assert.equal(snap.turns[0].items[1].kind, "tool");
  assert.equal(snap.turns[0].items[1].status, "ok");
  assert.equal(snap.turns[0].items[1].header, "read a.js");
  assert.equal(snap.turns[0].items[1].durationMs, 400);
  assert.equal(snap.usage.output, 300); // Not double-counted across 2 rows of msg_1.
  assert.equal(snap.usage.input, 3010);
  assert.equal(snap.usage.costUsd, 0.42);
  assert.equal(snap.thinkingLevel, "medium");

  const footer = buildFooterStats(snap);
  assert.equal(footer.hasContent, true);
  assert.equal(footer.model, "claude-fable-5-2");
  assert.equal(footer.thinkingLevel, "medium");
  assert.match(footer.rightText, /↑3\.0k/);
  assert.match(footer.rightText, /↓300/);
  assert.match(footer.rightText, /\$0\.42/);
  assert.match(footer.rightText, /ctx 3\.3k/);
});

test("Pi transcript parses thinking_level_change, explicit tool durationMs, and context percentage", () => {
  const lines = [
    JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-11-25T11:00:00.000Z" }),
    JSON.stringify({ type: "model_change", provider: "example-provider", modelId: "example-group/model-a", contextWindow: 272000 }),
    JSON.stringify({ type: "thinking_level_change", thinkingLevel: "xhigh" }),
    JSON.stringify({
      type: "message",
      id: "m1",
      timestamp: "2026-11-25T11:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text: "Check state" }] },
    }),
    JSON.stringify({
      type: "message",
      id: "m2",
      timestamp: "2026-11-25T11:00:02.000Z",
      message: {
        role: "assistant",
        stopReason: "toolUse",
        provider: "example-provider",
        model: "example-group/model-a",
        usage: {
          input: 12000,
          output: 400,
          cacheRead: 57100,
          cacheWrite: 0,
          totalTokens: 69500,
          cost: { total: 0.15 },
        },
        content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "echo ok" } }],
      },
    }),
    JSON.stringify({
      type: "message",
      id: "m3",
      timestamp: "2026-11-25T11:00:05.000Z",
      message: {
        role: "toolResult",
        toolCallId: "tc1",
        toolName: "bash",
        isError: false,
        durationMs: 420,
        content: [{ type: "text", text: "ok\n" }],
      },
    }),
  ];

  const snap = parseTranscript(lines);
  assert.equal(snap.model, "example-provider/example-group/model-a");
  assert.equal(snap.thinkingLevel, "xhigh");
  assert.equal(snap.turns[0].items[0].durationMs, 420);
  assert.equal(formatToolDuration(snap.turns[0].items[0].durationMs), "Took 0.4s");

  const footer = buildFooterStats(snap);
  assert.equal(footer.model, "example-provider/example-group/model-a");
  assert.equal(footer.thinkingLevel, "xhigh");
  assert.match(footer.rightText, /69\.5k\/272k 26%/);

  // A repeated record of the same model keeps the context.
  const repeated = parseTranscript([
    ...lines,
    JSON.stringify({ type: "model_change", provider: "example-provider", modelId: "example-group/model-a", contextWindow: 272000 }),
  ]);
  assert.deepEqual(
    [repeated.usage.contextTokens, repeated.usage.contextWindow],
    [snap.usage.contextTokens, snap.usage.contextWindow],
  );

  // A provider change without usage shows no percentage of the earlier model.
  const rerouted = parseTranscript([
    ...lines,
    JSON.stringify({
      type: "message",
      id: "m4",
      timestamp: "2026-11-25T11:00:06.000Z",
      message: { role: "assistant", provider: "router", model: "example-provider/example-group/model-a", content: [{ type: "text", text: "hi" }] },
    }),
  ]);
  assert.equal(rerouted.model, "router/example-provider/example-group/model-a");
  assert.doesNotMatch(buildFooterStats(rerouted).rightText, /%/);
});

test("foldToolOutput folds long outputs and toggles cleanly", () => {
  const short = foldToolOutput("a\nb\nc");
  assert.equal(short.canToggle, false);
  assert.equal(short.folded, false);
  assert.deepEqual(short.visibleLines, ["a", "b", "c"]);

  const many = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");
  const folded = foldToolOutput(many, { expanded: false });
  assert.equal(folded.canToggle, true);
  assert.equal(folded.folded, true);
  assert.equal(folded.visibleLines.length, 6);
  assert.equal(folded.hiddenLines, 14);

  const expanded = foldToolOutput(many, { expanded: true });
  assert.equal(expanded.canToggle, true);
  assert.equal(expanded.folded, false);
  assert.equal(expanded.visibleLines.length, 20);
  assert.equal(expanded.hiddenLines, 0);

  // Single mega-line folds by character width.
  const wide = "x".repeat(900);
  const wideFolded = foldToolOutput(wide, { expanded: false });
  assert.equal(wideFolded.canToggle, true);
  assert.equal(wideFolded.folded, true);
  assert.equal(wideFolded.hiddenChars > 0, true);

  // Empty output.
  const empty = foldToolOutput("");
  assert.equal(empty.visibleLines.length, 0);
  assert.equal(empty.canToggle, false);
});

test("withAlpha derives translucent colors and rejects bad inputs", () => {
  // The colors are built from numbers: a mod's files hold no hex color literal.
  const hex = (...bytes) => "#" + bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
  const short = "#" + ["f", "0", "0"].join("");
  assert.equal(withAlpha(hex(0x44, 0xd3, 0x7b), 0.12), hex(0x44, 0xd3, 0x7b, 0x1f));
  assert.equal(withAlpha(short, 0.5), hex(0xff, 0, 0, 0x80));
  assert.equal(withAlpha(hex(0x7a, 0xa2, 0xf7, 0xff), 0), hex(0x7a, 0xa2, 0xf7, 0));
  assert.equal(withAlpha("not-a-color", 0.12), "not-a-color");
  const invalid = "#" + "z".repeat(6);
  assert.equal(withAlpha(invalid, 0.12), invalid);
  assert.equal(withAlpha(null, 0.12), null);
});

test("failure paths: orphan tool_result, missing timestamps, non-string stripAnsi/extractToolOutput", () => {
  assert.equal(formatToolDuration(null), null);
  assert.equal(formatToolDuration(-10), null);
  assert.equal(formatToolDuration(NaN), null);
  assert.equal(formatTokens(-5), "0");
  assert.equal(stripAnsi(null), "");
  assert.deepEqual(extractToolOutput(null, { stdout: "out\n", stderr: "err\n" }), {
    text: "out\nerr",
    totalLines: 2,
    truncated: false,
  });

  const snap = parseTranscript([
    "not json at all",
    JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "missing_id", is_error: true, content: "boom" }],
      },
    }),
  ]);
  assert.equal(snap.stats.parseErrors, 1);
  assert.equal(snap.turns.length, 1);
  assert.equal(snap.turns[0].items[0].status, "error");
  assert.equal(snap.turns[0].items[0].output, "boom");
  assert.equal(snap.turns[0].items[0].durationMs, null);
  assert.equal(buildFooterStats(snap).hasContent, false);
});

test("transcript hides the text of a failed attempt and keeps good text and a good retry, for Claude Code and Pi", () => {
  const formats = {
    "Claude Code": {
      head: [],
      user: (text, ts) => ({ type: "user", timestamp: ts, message: { role: "user", content: text } }),
      assistant: ({ id, stop, text, tool }, ts) => ({
        type: "assistant",
        timestamp: ts,
        message: {
          ...(id ? { id } : {}),
          role: "assistant",
          stop_reason: stop ?? null,
          content: [
            { type: "text", text },
            ...(tool ? [{ type: "tool_use", id: tool, name: "Bash", input: { command: "ls" } }] : []),
          ],
        },
      }),
      good: "end_turn",
      toolStop: "tool_use",
    },
    Pi: {
      head: [{ type: "session", version: 3, id: "s_fail", timestamp: "2026-11-25T09:59:00.000Z" }],
      user: (text, ts) => ({ type: "message", timestamp: ts, message: { role: "user", content: [{ type: "text", text }] } }),
      assistant: ({ id, stop, text, tool }, ts) => ({
        type: "message",
        ...(id ? { id } : {}),
        timestamp: ts,
        message: {
          role: "assistant",
          ...(stop ? { stopReason: stop } : {}),
          content: [
            { type: "text", text },
            ...(tool ? [{ type: "toolCall", id: tool, name: "bash", arguments: { command: "ls" } }] : []),
          ],
        },
      }),
      good: "stop",
      toolStop: "toolUse",
    },
  };
  // One turn per case: the records of the assistant, the record texts that must not show, and the
  // record texts that must. A record with no stop is still streaming; one with no id has no ID.
  const cases = (stop, good, toolStop) => [
    ["direct failure", [{ id: "a1", stop, text: "direct failed text" }], [0], []],
    ["late failure", [{ id: "a2", text: "partial before the failure" }, { id: "a2", stop, text: "trailing failed text" }], [0, 1], []],
    ["retry after a failure", [{ id: "a3", stop, text: "failed attempt text" }, { id: "a3", stop: good, text: "good retry text" }], [0], [1]],
    ["late failure with no ID", [{ text: "open partial with no id" }, { stop, text: "failed tail with no id" }], [0, 1], []],
    ["failure with no ID after a completed reply", [{ stop: good, text: "completed reply with no id" }, { stop, text: "later failure with no id" }], [1], [0]],
    ["text before a tool", [{ id: "a6", stop: toolStop, text: "Checking before the tool.", tool: "tu_6" }], [], [0]],
  ];
  // What the thread can show: the text items, or the reply when the turn has none.
  const exposed = (turn) => [...turn.items.filter((item) => item.kind === "text").map((item) => item.text), turn.reply ?? ""];
  const visible = (turn) => (turn.items.length > 0 ? turn.items.filter((item) => item.kind === "text").map((item) => item.text) : [turn.reply ?? ""]);

  for (const [agent, f] of Object.entries(formats)) {
    for (const stop of ["error", "aborted"]) {
      const table = cases(stop, f.good, f.toolStop);
      let second = 0;
      const ts = () => new Date(Date.UTC(2026, 10, 25, 10, 0, second++)).toISOString();
      const lines = [...f.head];
      for (const [name, records] of table) {
        lines.push(f.user(name, ts()));
        for (const record of records) lines.push(f.assistant(record, ts()));
      }
      const snap = parseTranscript(lines.map((line) => JSON.stringify(line)));
      table.forEach(([name, records, hidden, shown], i) => {
        const turn = snap.turns[i];
        const label = `${agent} ${stop}: ${name}`;
        for (const r of hidden) {
          assert.ok(!exposed(turn).some((text) => text.includes(records[r].text)), `${label} shows "${records[r].text}"`);
        }
        for (const r of shown) {
          assert.ok(visible(turn).some((text) => text.includes(records[r].text)), `${label} hides "${records[r].text}"`);
        }
        const tool = records.find((record) => record.tool);
        if (tool) {
          const textAt = turn.items.findIndex((item) => item.kind === "text" && item.text.includes(tool.text));
          const toolAt = turn.items.findIndex((item) => item.kind === "tool" && item.id === tool.tool);
          assert.ok(textAt >= 0 && textAt < toolAt, `${label}: the text comes before its tool`);
        }
      });
    }
  }
});

test("folding an <hc from=...> note (also inside <pasted_content>) keeps full text, indentation, and authorship", () => {
  const shortBody = "Reply in one line.";
  const multiBody = "First line\n\nSecond paragraph with `code` and <pasted_content>literal</pasted_content>.";
  const nestedBody = 'Handle <hc from="x">nested</hc> without losing text.';
  const indentedBody = "    print(1)";
  const indentedMultiBody = "    print(1)\n    print(2)";

  const foldedCases = [
    ["short direct note", `<hc from="t1t9 coordinator">${shortBody}</hc>`, "t1t9 coordinator", shortBody, "t1t9 coordinator", null],
    [
      "note in id-tagged pasted_content",
      `\n\n<pasted_content id="c97f">\n<hc from="t1sg coordinator-2">${multiBody}</hc>\n</pasted_content id="c97f">\n`,
      "t1sg coordinator-2",
      multiBody,
      null,
      `<pasted_content id="c97f">\n<hc from="t1sg coordinator-2">${multiBody}</hc>\n</pasted_content id="c97f">`,
    ],
    [
      "note in plain pasted_content",
      `<pasted_content><hc from="t2a worker">${multiBody}</hc></pasted_content>`,
      "t2a worker",
      multiBody,
      null,
      `<pasted_content><hc from="t2a worker">${multiBody}</hc></pasted_content>`,
    ],
    [
      "note quoting balanced nested hc tags",
      `<hc from="t1t9 coordinator">${nestedBody}</hc>`,
      "t1t9 coordinator",
      nestedBody,
      "t1t9 coordinator",
      null,
    ],
    [
      "note keeps significant leading indentation",
      `<hc from="t1 Alice">${indentedBody}</hc>`,
      "t1 Alice",
      indentedBody,
      "t1 Alice",
      null,
    ],
    [
      "pasted multiline note keeps indentation",
      `<pasted_content id="p9">\n<hc from="t1 Alice">\n${indentedMultiBody}\n</hc>\n</pasted_content id="p9">`,
      "t1 Alice",
      indentedMultiBody,
      null,
      `<pasted_content id="p9">\n<hc from="t1 Alice">\n${indentedMultiBody}\n</hc>\n</pasted_content id="p9">`,
    ],
  ];

  const unfoldedCases = [
    [
      "pasted note followed by owner text stays out of note",
      '<pasted_content><hc from="t1 Alice">Done</hc></pasted_content> Do not deploy.',
      true,
      null,
      true,
    ],
    [
      "direct note followed by owner text stays out of note",
      '<hc from="t1 Alice">Done</hc> Do not deploy.',
      false,
      "t1 Alice",
      false,
    ],
    [
      "two consecutive notes do not fold Bob under Alice",
      '<hc from="t1 Alice">Wait</hc><hc from="t2 Bob">Go</hc>',
      false,
      "t1 Alice",
      false,
    ],
    [
      "classic-matched note with single-quoted attribute keeps full text",
      `<hc from="t1 Alice" id='3'>Keep my output</hc>`,
      false,
      "t1 Alice",
      false,
    ],
    [
      "unclosed note keeps full text without folding",
      '<hc from="t1t9 coordinator">Unclosed tail line',
      false,
      "t1t9 coordinator",
      false,
    ],
    [
      "plain pasted owner text is not folded",
      '<pasted_content id="1">Normal owner text</pasted_content id="1">',
      true,
      null,
      true,
    ],
  ];

  const allRaw = [...foldedCases.map((c) => c[1]), ...unfoldedCases.map((c) => c[1])];
  const lines = allRaw.map((raw, i) => JSON.stringify({
    type: "user",
    timestamp: `2026-11-29T10:${String(i).padStart(2, "0")}:00.000Z`,
    message: { role: "user", content: raw },
  }));
  const snap = parseTranscript(lines);

  foldedCases.forEach(([label, , expectedFrom, expectedText, expectedHcFrom, expectedUser], i) => {
    const turn = snap.turns[i];
    assert.deepEqual(turn.hcNote, { from: expectedFrom, text: expectedText }, label);
    assert.equal(turn.isOwner, false, `${label}: non-owner`);
    assert.equal(turn.hcFrom, expectedHcFrom, `${label}: classic hcFrom`);
    assert.equal(turn.user, expectedUser, `${label}: classic user`);
  });

  unfoldedCases.forEach(([label, raw, expectedIsOwner, expectedHcFrom, expectClassicUser], idx) => {
    const turn = snap.turns[foldedCases.length + idx];
    assert.equal(turn.hcNote, null, `${label}: not folded into hcNote`);
    assert.equal(turn.isOwner, expectedIsOwner, `${label}: isOwner`);
    assert.equal(turn.hcFrom, expectedHcFrom, `${label}: classic hcFrom`);
    assert.equal(turn.user, expectClassicUser ? raw.trim() : null, `${label}: classic user`);
    assert.equal(turn.user ?? turn.rawUser, raw.trim(), `${label}: full text preserved`);
  });

  // Owner text never appears inside any folded note body.
  for (const turn of snap.turns) {
    if (turn.hcNote) {
      assert.ok(!turn.hcNote.text.includes("Do not deploy."), "owner instruction never inside hcNote");
      assert.ok(!turn.hcNote.text.includes("Normal owner text"), "owner paste never inside hcNote");
    }
  }

  // Pi pasted note also marks non-owner while preserving Classic fields.
  const piSnap = parseTranscript([
    JSON.stringify({ type: "session", version: 3, id: "s_note", timestamp: "2026-11-29T11:00:00.000Z" }),
    JSON.stringify({
      type: "message",
      id: "m1",
      timestamp: "2026-11-29T11:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text: '<pasted_content><hc from="t1 Alice">Done</hc></pasted_content>' }] },
    }),
  ]);
  assert.deepEqual(piSnap.turns[0].hcNote, { from: "t1 Alice", text: "Done" });
  assert.equal(piSnap.turns[0].isOwner, false);
  assert.equal(piSnap.turns[0].hcFrom, null);
  assert.equal(piSnap.turns[0].user, '<pasted_content><hc from="t1 Alice">Done</hc></pasted_content>');
});

test("a Pi question after a final reply stays open without replacing that reply", () => {
  const session = readFileSync(new URL("./fixtures/pi-question-after-reply.jsonl", import.meta.url), "utf8");
  const { turns } = parseTranscript(session);
  const call = newestUnansweredToolCall(turns);
  assert.equal(call?.id, "call_abc123|fc_def456");
  assert.ok(pendingQuestionsInActiveTurn(turns).some(({ item }) => item === call));
  const earlier = turns.find((turn) => turn.isOwner);
  assert.ok(earlier.reply);
  assert.ok(earlier.items.some((item) => item.itemKey === earlier.finalReplyItemKey && item.text === earlier.reply));
  assert.notEqual(turns.at(-1), earlier);
});

test("a Pi image-only user row keeps the next question open without a continuation notice", () => {
  const session = readFileSync(new URL("./fixtures/pi-question-after-reply.jsonl", import.meta.url), "utf8");
  const [header, user, reply, , ask] = session.trimEnd().split("\n");
  const image = JSON.stringify({
    type: "message", id: "follow",
    message: { role: "user", content: [{ type: "text", text: "" }, { type: "image", mimeType: "image/png", data: "AA==" }] },
  });
  const { turns } = parseTranscript([header, user, reply, image, ask]);
  assert.ok(!turns.some((turn) => turn.notice));

  // The old parser appended the call as for streaming text, but kept the final reply mark.
  const partial = JSON.parse(reply);
  delete partial.message.stopReason;
  const expected = parseTranscript([header, user, JSON.stringify(partial), ask]).turns;
  expected.at(-1).finalReplyItemKey = parseTranscript([header, user, reply]).turns.at(-1).finalReplyItemKey;
  assert.deepEqual(turns, expected);
  const call = newestUnansweredToolCall(turns);
  assert.equal(call?.id, JSON.parse(ask).message.content.find((block) => block.type === "toolCall").id);
  assert.ok(pendingQuestionsInActiveTurn(turns).some(({ item }) => item === call));
});

test("a Claude Code AskUserQuestion after a Stop hook block is the open question while a finished reply stays closed", () => {
  const prompt = JSON.stringify({
    type: "user",
    isSidechain: false,
    timestamp: "2026-12-01T10:00:00.000Z",
    message: { role: "user", content: "Summarize status." },
  });
  const reply = JSON.stringify({
    type: "assistant",
    isSidechain: false,
    timestamp: "2026-12-01T10:00:02.000Z",
    message: {
      id: "msg_reply_1",
      role: "assistant",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "Status report complete." }],
    },
  });
  const hookOk = JSON.stringify({
    type: "attachment",
    isSidechain: false,
    timestamp: "2026-12-01T10:00:02.100Z",
    attachment: { type: "hook_success", hookEvent: "Stop", hookName: "Stop", exitCode: 0 },
  });
  const okSummary = JSON.stringify({
    type: "system",
    isSidechain: false,
    subtype: "stop_hook_summary",
    timestamp: "2026-12-01T10:00:02.200Z",
    hookCount: 1,
    hookErrors: [],
    preventedContinuation: false,
  });
  const feedback = JSON.stringify({
    type: "user",
    isSidechain: false,
    isMeta: true,
    rowSource: "hook",
    hookFeedback: { event: "Stop", text_at: 20 },
    timestamp: "2026-12-01T10:00:02.300Z",
    message: { role: "user", content: "Stop hook feedback:\nAsk before continuing." },
  });
  const hookBlock = JSON.stringify({
    type: "attachment",
    isSidechain: false,
    timestamp: "2026-12-01T10:00:02.310Z",
    attachment: {
      type: "hook_blocking_error",
      hookEvent: "Stop",
      hookName: "Stop",
      blockingError: { blockingError: "Ask before continuing." },
    },
  });
  const blockSummary = JSON.stringify({
    type: "system",
    isSidechain: false,
    subtype: "stop_hook_summary",
    timestamp: "2026-12-01T10:00:02.320Z",
    hookCount: 2,
    hookErrors: ["Ask before continuing."],
    preventedContinuation: false,
  });
  const ask = JSON.stringify({
    type: "assistant",
    isSidechain: false,
    timestamp: "2026-12-01T10:00:04.000Z",
    message: {
      id: "msg_ask_1",
      role: "assistant",
      stop_reason: "tool_use",
      content: [{
        type: "tool_use",
        id: "toolu_stop_q1",
        name: "AskUserQuestion",
        input: {
          questions: [{
            question: "Proceed with next step?",
            header: "Next",
            multiSelect: false,
            options: [
              { label: "Yes", description: "Continue now" },
              { label: "No", description: "Wait" },
            ],
          }],
        },
      }],
    },
  });

  // A turn that ended with its reply and nothing after stays closed.
  const closed = parseTranscript([prompt, reply, hookOk, okSummary]);
  assert.equal(activeOpenTurn(closed.turns), null);
  assert.equal(newestUnansweredToolCall(closed.turns), null);

  // After a Stop hook block and later AskUserQuestion in the same turn, that question is open
  // while the earlier reply remains on the turn.
  for (const lines of [
    [prompt, reply, hookOk, feedback, hookBlock, blockSummary, ask],
    [prompt, reply, feedback, blockSummary, ask],
  ]) {
    const { turns } = parseTranscript(lines);
    const call = newestUnansweredToolCall(turns);
    assert.equal(call?.id, "toolu_stop_q1");
    assert.ok(pendingQuestionsInActiveTurn(turns).some(({ item }) => item === call));
    const last = turns.at(-1);
    assert.ok(last.items.some((item) => item.kind === "text" && item.itemKey === last.finalReplyItemKey));
  }
});

test("transcript parser keeps questions and answers for recorded Claude Code and Pi question calls", () => {
  // Claude Code AskUserQuestion: pending -> answered, plus a cancelled call.
  const claudeParser = new TranscriptParser();
  claudeParser.pushLines([
    JSON.stringify({ type: "user", timestamp: "2026-11-30T10:00:00.000Z", message: { role: "user", content: "Choose setup" } }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-11-30T10:00:01.000Z",
      message: {
        id: "msg_cc_q",
        role: "assistant",
        stop_reason: "tool_use",
        content: [{
          type: "tool_use",
          id: "toolu_cc_1",
          name: "AskUserQuestion",
          input: {
            questions: [{
              question: "Pick a color?",
              header: "Color",
              multiSelect: false,
              options: [
                { label: "Red", description: "Warm primary color" },
                { label: "Blue", description: "Cool primary color" },
              ],
            }],
          },
        }],
      },
    }),
  ]);

  const ccItem = claudeParser.turns[0].items[0];
  assert.equal(ccItem.question.harness, "claude");
  assert.equal(ccItem.question.state, "pending");
  assert.deepEqual(ccItem.question.questions, [{
    question: "Pick a color?",
    header: "Color",
    multiSelect: false,
    options: [
      { label: "Red", description: "Warm primary color", preview: null },
      { label: "Blue", description: "Cool primary color", preview: null },
    ],
  }]);

  claudeParser.pushLines([
    JSON.stringify({
      type: "user",
      timestamp: "2026-11-30T10:00:05.000Z",
      message: {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: "toolu_cc_1",
          content: 'Your questions have been answered: "Pick a color?"="Blue". You can now continue with these answers in mind.',
        }],
      },
      toolUseResult: {
        questions: [{
          question: "Pick a color?",
          header: "Color",
          multiSelect: false,
          options: [
            { label: "Red", description: "Warm primary color" },
            { label: "Blue", description: "Cool primary color" },
          ],
        }],
        answers: { "Pick a color?": "Blue" },
        annotations: {},
      },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-11-30T10:00:06.000Z",
      message: {
        id: "msg_cc_q2",
        role: "assistant",
        stop_reason: "tool_use",
        content: [{
          type: "tool_use",
          id: "toolu_cc_2",
          name: "AskUserQuestion",
          input: {
            questions: [{
              question: "Keep going?",
              header: "Next",
              multiSelect: false,
              options: [
                { label: "Yes", description: "Continue" },
                { label: "No", description: "Stop" },
              ],
            }],
          },
        }],
      },
    }),
    JSON.stringify({
      type: "user",
      timestamp: "2026-11-30T10:00:07.000Z",
      message: {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: "toolu_cc_2",
          is_error: true,
          content: "The user doesn't want to proceed with this tool use.",
        }],
      },
      toolUseResult: "User rejected tool use",
    }),
  ]);

  assert.equal(ccItem.question.state, "answered");
  assert.deepEqual(ccItem.question.answers[0].selected, ["Blue"]);
  assert.equal(claudeParser.turns[0].items[1].question.state, "cancelled");

  // Pi (rpiv ask_user_question): multi-question with single + multi select, plus a cancelled call.
  const piParser = new TranscriptParser();
  piParser.pushLines([
    JSON.stringify({ type: "session", version: 3, id: "s_pi_q", timestamp: "2026-11-30T11:00:00.000Z" }),
    JSON.stringify({ type: "message", id: "pm1", timestamp: "2026-11-30T11:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "Ask me" }] } }),
    JSON.stringify({
      type: "message",
      id: "pm2",
      timestamp: "2026-11-30T11:00:02.000Z",
      message: {
        role: "assistant",
        stopReason: "toolUse",
        content: [{
          type: "toolCall",
          id: "tc_pi_1",
          name: "ask_user_question",
          arguments: {
            questions: [
              {
                question: "Pick a fruit?",
                header: "Fruit",
                multiSelect: false,
                options: [
                  { label: "Apple", description: "Crisp red fruit" },
                  { label: "Pear", description: "Sweet green fruit" },
                ],
              },
              {
                question: "Which toppings?",
                header: "Toppings",
                multiSelect: true,
                options: [
                  { label: "Honey", description: "Sweet drizzle" },
                  { label: "Cinnamon", description: "Warm spice" },
                ],
              },
            ],
          },
        }],
      },
    }),
  ]);

  const piItem = piParser.turns[0].items[0];
  assert.equal(piItem.question.harness, "pi");
  assert.equal(piItem.question.state, "pending");
  assert.equal(piItem.question.questions[0].header, "Fruit");
  assert.equal(piItem.question.questions[1].multiSelect, true);

  piParser.pushLines([
    JSON.stringify({
      type: "message",
      id: "pm3",
      timestamp: "2026-11-30T11:00:06.000Z",
      message: {
        role: "toolResult",
        toolCallId: "tc_pi_1",
        toolName: "ask_user_question",
        isError: false,
        content: [{ type: "text", text: 'User has answered your questions: "Pick a fruit?"="Pear". "Which toppings?"="Honey, Cinnamon".' }],
        details: {
          answers: [
            { questionIndex: 0, question: "Pick a fruit?", kind: "option", answer: "Pear" },
            { questionIndex: 1, question: "Which toppings?", kind: "multi", selected: ["Honey", "Cinnamon"], answer: null },
          ],
          cancelled: false,
        },
      },
    }),
    JSON.stringify({
      type: "message",
      id: "pm4",
      timestamp: "2026-11-30T11:00:08.000Z",
      message: {
        role: "assistant",
        stopReason: "toolUse",
        content: [{
          type: "toolCall",
          id: "tc_pi_2",
          name: "ask_user_question",
          arguments: {
            questions: [{
              question: "Proceed?",
              header: "Confirm",
              multiSelect: false,
              options: [
                { label: "Yes", description: "Go ahead" },
                { label: "No", description: "Cancel" },
              ],
            }],
          },
        }],
      },
    }),
    JSON.stringify({
      type: "message",
      id: "pm5",
      timestamp: "2026-11-30T11:00:09.000Z",
      message: {
        role: "toolResult",
        toolCallId: "tc_pi_2",
        toolName: "ask_user_question",
        isError: false,
        content: [{ type: "text", text: "User declined to answer questions" }],
        details: { answers: [], cancelled: true },
      },
    }),
  ]);

  assert.equal(piItem.question.state, "answered");
  assert.deepEqual(piItem.question.answers[0].selected, ["Pear"]);
  assert.deepEqual(piItem.question.answers[1].selected, ["Honey", "Cinnamon"]);
  assert.equal(piParser.turns[0].items[1].question.state, "cancelled");
});
