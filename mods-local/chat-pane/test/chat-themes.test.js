// node --test mods-local/chat-pane/test/chat-themes.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { nodes } from "../../_lib/a2ui/tree.js";
import { chatTokens } from "../chat-theme.js";
import { buildQuestionCardSurface } from "../question-card.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const THEMES_DIR = path.resolve(HERE, "../../../themes-local");
const COPY_PATH = path.join(THEMES_DIR, "sources", "chat-tokens.json");

export function verifyChatThemeFiles(themesDir = THEMES_DIR, copyPath = COPY_PATH) {
  const copy = JSON.parse(readFileSync(copyPath, "utf8"));
  for (const [themeId, entry] of Object.entries(copy.themes)) {
    const themePath = path.join(themesDir, entry.file);
    const theme = JSON.parse(readFileSync(themePath, "utf8"));
    const colors = theme.colors ?? {};
    const expected = Object.fromEntries(
      Object.entries(entry.tokens).map(([k, v]) => [`chat_${k}`, v]),
    );
    const actual = Object.fromEntries(
      Object.entries(colors).filter(([k]) => k.startsWith("chat_")),
    );
    assert.deepEqual(actual, expected, `${themeId} (${entry.file}) chat_* tokens must match ${path.basename(copyPath)}`);
  }
}

test("only a live Pi or Claude request on a chat theme has an editable field for each question", () => {
  const questions = [false, true].map((multiSelect) => ({ multiSelect, question: "Which?", options: [{ label: "A" }] }));
  const chat = ["torch-light", "statue-light", "statue-dark", "soft-day"];
  for (const name of [...chat, "tokyo-pill", "slate-glass", "obsidian-hairline"]) {
    const theme = JSON.parse(readFileSync(path.join(THEMES_DIR, name + ".json"), "utf8"));
    const picked = chatTokens(theme.colors).hasChat;
    const fields = (harness, draftTexts, mode = "live_interactive") => {
      const card = buildQuestionCardSurface({ item: { question: { harness, questions } }, picked, draftTexts, mode });
      return [...nodes(card.tree)].filter((n) => n.kind === "textField" && !n.readOnly).map((n) => n.binding);
    };
    const bindings = fields("pi", ["", ""]);
    assert.equal(bindings.length, chat.includes(name) ? questions.length : 0);
    assert.ok(bindings.every(Boolean));
    assert.equal(new Set(bindings).size, bindings.length);
    assert.deepEqual(fields("pi", null), []);
    assert.deepEqual(fields("pi", ["", ""], "live_terminal"), []);
    assert.deepEqual(fields("claude", ["", ""]), bindings);
    assert.deepEqual(fields("claude", null), []);
    assert.deepEqual(fields("claude", ["", ""], "live_terminal"), []);
  }
});

test("chat theme files agree with the copy of the chat token values", () => {
  verifyChatThemeFiles();
});
