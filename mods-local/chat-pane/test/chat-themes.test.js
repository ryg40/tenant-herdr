// node --test mods-local/chat-pane/test/chat-themes.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

test("chat theme files agree with the copy of the chat token values", () => {
  verifyChatThemeFiles();
});
