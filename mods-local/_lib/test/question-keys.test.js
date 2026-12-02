// node --test mods-local/_lib/test/question-keys.test.js
// Guarded question-answer key sending and blocked non-question prompt safety.
import test from "node:test";
import assert from "node:assert/strict";
import { parseTranscript } from "../transcript.js";
import {
  classifyQuestionCard,
  deliverQuestionAnswers,
  deliverQuestionKey,
  probeKeysConditionsSupport,
  sendQuestionKeySequence,
  sendQuestionKeys,
  verifyQuestionScreenStep,
} from "../question-keys.js";
import { nodes } from "../a2ui/tree.js";
import { buildTurnBoxItems } from "../../chat-pane/folded-history.js";
import {
  JUMP_TERMINAL_BUTTON_ID,
  SUBMIT_ANSWERS_BUTTON_ID,
  buildQuestionCardSurface,
} from "../../chat-pane/question-card.js";

const SID = "3b7c8d9e-1a2b-4c5d-8e9f-0123456789ab";
const SESSION = { ok: true, path: "/sessions/demo.jsonl", file_id: "7:99", guessed: false, reset: false, eof: true };
const EXPECT = { path: SESSION.path, fileId: SESSION.file_id };
const RULE = "─".repeat(60);

function hcReadJson(text, over = {}) {
  return {
    code: 0,
    stdout: JSON.stringify({ complete: true, how: "screen", text, ...over }),
    stderr: "",
  };
}

// Short copies of real screens recorded in sandbox `qguard` (`real-screens-probe.json` & round-5 3Q mixed).
const REAL_SCREENS = {
  claude2qStart: [
    RULE,
    "←  ☐ Color  ☐ Size  ✔ Submit  →",
    "",
    "Pick a color?",
    "",
    "❯ 1. Red",
    "     Warm primary",
    "  2. Blue",
    "     Cool primary",
    "  3. Type something.",
    RULE,
    "  4. Chat about this",
    "",
    "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
  ].join("\n"),
  claude2qStartNoDesc: [
    RULE,
    "←  ☐ Color  ☐ Size  ✔ Submit  →",
    "",
    "Pick a color?",
    "",
    "❯ 1. Red",
    "  2. Blue",
    "  3. Type something.",
    RULE,
    "  4. Chat about this",
    "",
    "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
  ].join("\n"),
  claude2qCursorDown: [
    RULE,
    "←  ☐ Color  ☐ Size  ✔ Submit  →",
    "",
    "Pick a color?",
    "",
    "  1. Red",
    "     Warm primary",
    "❯ 2. Blue",
    "     Cool primary",
    "  3. Type something.",
    RULE,
    "  4. Chat about this",
    "",
    "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
  ].join("\n"),
  claude2qAfterQ1: [
    RULE,
    "←  ☒ Color  ☐ Size  ✔ Submit  →",
    "",
    "Pick a size?",
    "",
    "❯ 1. Small",
    "     Compact",
    "  2. Medium",
    "     Standard",
    "  3. Large",
    "     Spacious",
    "  4. Type something.",
    RULE,
    "  5. Chat about this",
    "",
    "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
  ].join("\n"),
  claude2qAfterQ1NoDesc: [
    RULE,
    "←  ☒ Color  ☐ Size  ✔ Submit  →",
    "",
    "Pick a size?",
    "",
    "❯ 1. Small",
    "  2. Medium",
    "  3. Large",
    "  4. Type something.",
    RULE,
    "  5. Chat about this",
    "",
    "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
  ].join("\n"),
  claude2qBackOnQ1Answered: [
    RULE,
    "←  ☒ Color  ☐ Size  ✔ Submit  →",
    "",
    "Pick a color?",
    "",
    "  1. Red",
    "     Warm primary",
    "❯ 2. Blue ✔",
    "     Cool primary",
    "  3. Type something.",
    RULE,
    "  4. Chat about this",
    "",
    "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
  ].join("\n"),
  claude2qReview: [
    RULE,
    "←  ☒ Color  ☒ Size  ✔ Submit  →",
    "",
    "Review your answers",
    "",
    " ● Pick a color?",
    "   → Blue",
    " ● Pick a size?",
    "   → Large",
    "",
    "❯ 1. Submit answers",
    "  2. Cancel",
  ].join("\n"),
  claudeMultiStart: [
    RULE,
    "←  ☐ Features  ✔ Submit  →",
    "",
    "Enable features?",
    "",
    "❯ 1. [ ] Cache",
    "         Faster reads",
    "  2. [ ] Audit",
    "         Log actions",
    "  3. [ ] Tracing",
    "         Collect spans",
    "  4. [ ] Type something",
    "     Submit",
    RULE,
    "  5. Chat about this",
    "",
    "Enter to select · ↑/↓ to navigate · Esc to cancel",
  ].join("\n"),
  claudeMultiStartNoDesc: [
    RULE,
    "←  ☐ Features  ✔ Submit  →",
    "",
    "Enable features?",
    "",
    "❯ 1. [ ] Cache",
    "  2. [ ] Audit",
    "  3. [ ] Tracing",
    "  4. [ ] Type something",
    "     Submit",
    RULE,
    "  5. Chat about this",
    "",
    "Enter to select · ↑/↓ to navigate · Esc to cancel",
  ].join("\n"),
  claudeMultiCursorDown: [
    RULE,
    "←  ☐ Features  ✔ Submit  →",
    "",
    "Enable features?",
    "",
    "  1. [ ] Cache",
    "         Faster reads",
    "❯ 2. [ ] Audit",
    "         Log actions",
    "  3. [ ] Tracing",
    "         Collect spans",
    "  4. [ ] Type something",
    "     Submit",
    RULE,
    "  5. Chat about this",
    "",
    "Enter to select · ↑/↓ to navigate · Esc to cancel",
  ].join("\n"),
  claudeMultiAfterToggle1: [
    RULE,
    "←  ☒ Features  ✔ Submit  →",
    "",
    "Enable features?",
    "",
    "❯ 1. [✔] Cache",
    "         Faster reads",
    "  2. [ ] Audit",
    "         Log actions",
    "  3. [ ] Tracing",
    "         Collect spans",
    "  4. [ ] Type something",
    "     Submit",
    RULE,
    "  5. Chat about this",
    "",
    "Enter to select · ↑/↓ to navigate · Esc to cancel",
  ].join("\n"),
  claudeMultiReview: [
    RULE,
    "←  ☒ Features  ✔ Submit  →",
    "",
    "Review your answers",
    "",
    " ● Enable features?",
    "   → Cache, Tracing",
    "",
    "❯ 1. Submit answers",
    "  2. Cancel",
  ].join("\n"),
  claudeMixed3qStart: [
    RULE,
    "←  ☐ Features  ☐ Color  ☐ Targets  ✔ Submit  →",
    "Enable features?",
    "❯ 1. [ ] Cache",
    "  2. [ ] Audit",
    "  3. [ ] Tracing",
    "  4. [ ] Type something",
    "     Next",
    RULE,
    "  5. Chat about this",
    "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
  ].join("\n"),
  claudeMixed3qQ2: [
    RULE,
    "←  ☒ Features  ☐ Color  ☐ Targets  ✔ Submit  →",
    "Pick a color?",
    "❯ 1. Red",
    "  2. Blue",
    "  3. Type something.",
    RULE,
    "  4. Chat about this",
    "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
  ].join("\n"),
  claudeMixed3qQ3: [
    RULE,
    "←  ☒ Features  ☒ Color  ☐ Targets  ✔ Submit  →",
    "Target platforms?",
    "❯ 1. [ ] Linux",
    "  2. [ ] macOS",
    "  3. [ ] Type something",
    "     Next",
    RULE,
    "  4. Chat about this",
    "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
  ].join("\n"),
  claudeMixed3qReview: [
    RULE,
    "←  ☒ Features  ☒ Color  ☒ Targets  ✔ Submit  →",
    "Review your answers",
    " ● Enable features?",
    "   → Cache, Tracing",
    " ● Pick a color?",
    "   → Blue",
    " ● Target platforms?",
    "   → macOS",
    "❯ 1. Submit answers",
    "  2. Cancel",
  ].join("\n"),
  pi2qStart: [
    RULE,
    " ←  □ Color   □ Size   ✓ Submit  →",
    "",
    " Pick a color?",
    "",
    "❯ 1. Red",
    "     Warm primary",
    "  2. Blue",
    "     Cool primary",
    "  3. Type something.",
    "",
    RULE,
    "",
    " Enter to select · ↑/↓ to navigate · n to add notes · Tab to switch questions · Esc to cancel · Ctrl+] to collapse",
    "openai-codex/gpt-6-luna · xhigh",
  ].join("\n"),
  pi2qStartNoDesc: [
    RULE,
    " ←  □ Color   □ Size   ✓ Submit  →",
    "",
    " Pick a color?",
    "",
    "❯ 1. Red",
    "  2. Blue",
    "  3. Type something.",
    "",
    RULE,
    "",
    " Enter to select · ↑/↓ to navigate · n to add notes · Tab to switch questions · Esc to cancel · Ctrl+] to collapse",
  ].join("\n"),
  pi2qCursorDown: [
    RULE,
    " ←  □ Color   □ Size   ✓ Submit  →",
    "",
    " Pick a color?",
    "",
    "  1. Red",
    "     Warm primary",
    "❯ 2. Blue",
    "     Cool primary",
    "  3. Type something.",
    "",
    RULE,
    "",
    " Enter to select · ↑/↓ to navigate · n to add notes · Tab to switch questions · Esc to cancel · Ctrl+] to collapse",
  ].join("\n"),
  pi2qAfterQ1: [
    RULE,
    " ←  ■ Color   □ Size   ✓ Submit  →",
    "",
    " Pick a size?",
    "",
    "❯ 1. Small",
    "     Compact",
    "  2. Medium",
    "     Standard",
    "  3. Large",
    "     Spacious",
    "  4. Type something.",
    "",
    RULE,
    "",
    " Enter to select · ↑/↓ to navigate · n to add notes · Tab to switch questions · Esc to cancel · Ctrl+] to collapse",
  ].join("\n"),
  pi2qAfterQ1NoDesc: [
    RULE,
    " ←  ■ Color   □ Size   ✓ Submit  →",
    "",
    " Pick a size?",
    "",
    "❯ 1. Small",
    "  2. Medium",
    "  3. Large",
    "  4. Type something.",
    "",
    RULE,
    "",
    " Enter to select · ↑/↓ to navigate · n to add notes · Tab to switch questions · Esc to cancel · Ctrl+] to collapse",
  ].join("\n"),
  pi2qBackOnQ1Answered: [
    RULE,
    " ←  ■ Color   □ Size   ✓ Submit  →",
    "",
    " Pick a color?",
    "",
    "  1. Red",
    "     Warm primary",
    "❯ 2. Blue ✔",
    "     Cool primary",
    "  3. Type something.",
    "",
    RULE,
    "",
    " Enter to select · ↑/↓ to navigate · n to add notes · Tab to switch questions · Esc to cancel · Ctrl+] to collapse",
  ].join("\n"),
  pi2qReview: [
    RULE,
    " ←  ■ Color   ■ Size   ✓ Submit  →",
    "",
    " Review your answers",
    "",
    "  ● Color",
    "    → Blue",
    "  ● Size",
    "    → Large",
    "",
    RULE,
    "",
    " Ready to submit your answers?",
    "❯ 1. Submit answers",
    "  2. Cancel",
    " Enter to select · ↑/↓ to navigate · n to add a note · Esc to cancel",
  ].join("\n"),
  piMultiStart: [
    RULE,
    "",
    "  Features",
    "",
    " Enable features?",
    "",
    "❯ 1. [ ] Cache",
    "  Faster reads",
    "  2. [ ] Audit",
    "  Log actions",
    "  3. [ ] Tracing",
    "  Collect spans",
    "  4. [ ] Type something.",
    "  Submit",
    "",
    RULE,
    "",
    " Enter to select · ↑/↓ to navigate · Space to toggle · n to add notes · Esc to cancel · Ctrl+] to collapse",
  ].join("\n"),
  piMultiStartNoDesc: [
    RULE,
    "",
    "  Features",
    "",
    " Enable features?",
    "",
    "❯ 1. [ ] Cache",
    "  2. [ ] Audit",
    "  3. [ ] Tracing",
    "  4. [ ] Type something.",
    "  Submit",
    "",
    RULE,
    "",
    " Enter to select · ↑/↓ to navigate · Space to toggle · n to add notes · Esc to cancel · Ctrl+] to collapse",
  ].join("\n"),
  piMultiCursorDown: [
    RULE,
    "",
    "  Features",
    "",
    " Enable features?",
    "",
    "  1. [ ] Cache",
    "  Faster reads",
    "❯ 2. [ ] Audit",
    "  Log actions",
    "  3. [ ] Tracing",
    "  Collect spans",
    "  4. [ ] Type something.",
    "  Submit",
    "",
    RULE,
    "",
    " Enter to select · ↑/↓ to navigate · Space to toggle · n to add notes · Esc to cancel · Ctrl+] to collapse",
  ].join("\n"),
  piMultiAfterToggle1: [
    RULE,
    "",
    "  Features",
    "",
    " Enable features?",
    "",
    "❯ 1. [✔] Cache",
    "  Faster reads",
    "  2. [ ] Audit",
    "  Log actions",
    "  3. [ ] Tracing",
    "  Collect spans",
    "  4. [ ] Type something.",
    "  Submit",
    "",
    RULE,
    "",
    " Enter to select · ↑/↓ to navigate · Space to toggle · n to add notes · Esc to cancel · Ctrl+] to collapse",
  ].join("\n"),
  piMultiSubmitFocused: [
    RULE,
    "",
    "  Features",
    "",
    " Enable features?",
    "",
    "  1. [✔] Cache",
    "  Faster reads",
    "  2. [ ] Audit",
    "  Log actions",
    "  3. [✔] Tracing",
    "  Collect spans",
    "  4. [ ] Type something.",
    "❯ Submit",
    "",
    RULE,
    "",
    " Enter to select · ↑/↓ to navigate · Space to toggle · n to add notes · Esc to cancel · Ctrl+] to collapse",
  ].join("\n"),
  piMultiSubmitFocusedNoDesc: [
    RULE,
    "",
    "  Features",
    "",
    " Enable features?",
    "",
    "  1. [✔] Cache",
    "  2. [ ] Audit",
    "  3. [✔] Tracing",
    "  4. [ ] Type something.",
    "❯ Submit",
    "",
    RULE,
    "",
    " Enter to select · ↑/↓ to navigate · Space to toggle · n to add notes · Esc to cancel · Ctrl+] to collapse",
  ].join("\n"),
  piMixed3qStart: [
    RULE,
    " ←  □ Features   □ Color   □ Targets   ✓ Submit  →",
    " Enable features?",
    "❯ 1. [ ] Cache",
    "  2. [ ] Audit",
    "  3. [ ] Tracing",
    "  4. [ ] Type something.",
    "  Next",
    RULE,
    " Enter to select · ↑/↓ to navigate · Space to toggle · n to add notes · Tab to switch questions · Esc to cancel · Ctrl+] to collapse",
  ].join("\n"),
  piMixed3qQ2: [
    RULE,
    " ←  ■ Features   □ Color   □ Targets   ✓ Submit  →",
    " Pick a color?",
    "❯ 1. Red",
    "  2. Blue",
    "  3. Type something.",
    RULE,
    " Enter to select · ↑/↓ to navigate · n to add notes · Tab to switch questions · Esc to cancel · Ctrl+] to collapse",
  ].join("\n"),
  piMixed3qQ3: [
    RULE,
    " ←  ■ Features   ■ Color   □ Targets   ✓ Submit  →",
    " Target platforms?",
    "❯ 1. [ ] Linux",
    "  2. [ ] macOS",
    "  3. [ ] Type something.",
    "  Next",
    RULE,
    " Enter to select · ↑/↓ to navigate · Space to toggle · n to add notes · Tab to switch questions · Esc to cancel · Ctrl+] to collapse",
  ].join("\n"),
  piMixed3qReview: [
    RULE,
    " ←  ■ Features   ■ Color   ■ Targets   ✓ Submit  →",
    " Review your answers",
    "  ● Features",
    "    → Cache, Tracing",
    "  ● Color",
    "    → Blue",
    "  ● Targets",
    "    → macOS",
    RULE,
    " Ready to submit your answers?",
    "❯ 1. Submit answers",
    "  2. Cancel",
    " Enter to select · ↑/↓ to navigate · n to add a note · Esc to cancel",
  ].join("\n"),
};

// Dialog part of real Claude Code 2.1.334 screens (`hc read --json --lines 0`) recorded in sandbox `qbar`
// (tenant-pi ticket 485). Claude Code draws `│ ` before each line of a question text over 80 cells.
const RULE_100 = "─".repeat(100);
const RULE_200 = "─".repeat(200);
const BAR_LONG_A = "[A] The nightly build of the demo project finished, but the new report page is not live yet. An install replaces the report folder in the config directory of the app and needs a closed main window (all panes of the window close for some seconds; a backup is made; the reverse step is the rollback command of the tool). Install the new page now?";
const BAR_LONG_B = "[B] The release of the sample library waits for one more check. The check reads each test file of the library again and writes a short record of the result (it takes about two minutes; nothing is sent to another computer; the old record stays in place; a failed check stops the release). Run the check before the release?";
const BAR_LONG_M = "Which parts of the demo project should the next nightly build include? Each part adds some minutes to the build, and a part that is not picked keeps its last good copy from the earlier build (the copies stay on this computer; nothing is deleted; a later build can pick the part again, and the list can change).";
const BAR_MEDIUM = "The nightly build of the demo project finished and the new report page is ready; should the install run now while the main window is open?";
const BAR_SCREENS = {
  claudeBar2qStart200: [
    RULE_200,
    "←  ☐ Install  ☐ Check  ✔ Submit  →",
    "",
    "│ [A] The nightly build of the demo project finished, but the new report page is not live yet. An install replaces the report folder in the config directory of the app and needs a closed main window",
    "│ (all panes of the window close for some seconds; a backup is made; the reverse step is the rollback command of the tool). Install the new page now?",
    "",
    "❯ 1. Install now",
    "     The window closes and opens again.",
    "  2. Not now",
    "     The report page stays as it is.",
    "  3. I close it myself",
    "     You close the window, then the install runs.",
    "  4. Type something.",
    RULE_200,
    "  5. Chat about this",
    "",
    "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
  ].join("\n"),
  claudeBar2qQ2At200: [
    RULE_200,
    "←  ☒ Install  ☐ Check  ✔ Submit  →",
    "",
    "│ [B] The release of the sample library waits for one more check. The check reads each test file of the library again and writes a short record of the result (it takes about two minutes; nothing is",
    "│ sent to another computer; the old record stays in place; a failed check stops the release). Run the check before the release?",
    "",
    "❯ 1. Run the check",
    "     About two minutes.",
    "  2. Skip it",
    "     The release goes on without it.",
    "  3. Type something.",
    RULE_200,
    "  4. Chat about this",
    "",
    "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
  ].join("\n"),
  claudeBar2qReview200: [
    RULE_200,
    "←  ☒ Install  ☒ Check  ✔ Submit  →",
    "",
    "Review your answers",
    "",
    " │ ● [A] The nightly build of the demo project finished, but the new report page is not live yet. An install replaces the report folder in the config directory of the app and needs a closed main",
    " │   window (all panes of the window close for some seconds; a backup is made; the reverse step is the rollback command of the tool). Install the new page now?",
    "   → Not now",
    " │ ● [B] The release of the sample library waits for one more check. The check reads each test file of the library again and writes a short record of the result (it takes about two minutes; nothing is",
    " │   sent to another computer; the old record stays in place; a failed check stops the release). Run the check before the release?",
    "   → Run the check",
    "",
    "❯ 1. Submit answers",
    "  2. Cancel",
  ].join("\n"),
  claudeBar2qStart100: [
    RULE_100,
    "←  ☐ Install  ☐ Check  ✔ Submit  →",
    "",
    "│ [A] The nightly build of the demo project finished, but the new report page is not live yet. An",
    "│ install replaces the report folder in the config directory of the app and needs a closed main",
    "│ window (all panes of the window close for some seconds; a backup is made; the reverse step is the",
    "│ rollback command of the tool). Install the new page now?",
    "",
    "❯ 1. Install now",
    "     The window closes and opens again.",
    "  2. Not now",
    "     The report page stays as it is.",
    "  3. I close it myself",
    "     You close the window, then the install runs.",
    "  4. Type something.",
    RULE_100,
    "  5. Chat about this",
    "",
    "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
  ].join("\n"),
  claudeBar2qQ2At100: [
    RULE_100,
    "←  ☒ Install  ☐ Check  ✔ Submit  →",
    "",
    "│ [B] The release of the sample library waits for one more check. The check reads each test file of",
    "│ the library again and writes a short record of the result (it takes about two minutes; nothing is",
    "│ sent to another computer; the old record stays in place; a failed check stops the release). Run",
    "│ the check before the release?",
    "",
    "❯ 1. Run the check",
    "     About two minutes.",
    "  2. Skip it",
    "     The release goes on without it.",
    "  3. Type something.",
    RULE_100,
    "  4. Chat about this",
    "",
    "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
  ].join("\n"),
  claudeBar2qReview100: [
    RULE_100,
    "←  ☒ Install  ☒ Check  ✔ Submit  →",
    "",
    "Review your answers",
    "",
    " │ ● [A] The nightly build of the demo project finished, but the new report page is not live yet. An",
    " │   install replaces the report folder in the config directory of the app and needs a closed main",
    " │   window (all panes of the window close for some seconds; a backup is made; the reverse step is",
    " │   the rollback command of the tool). Install the new page now?",
    "   → Not now",
    " │ ● [B] The release of the sample library waits for one more check. The check reads each test file",
    " │   of the library again and writes a short record of the result (it takes about two minutes;",
    " │   nothing is sent to another computer; the old record stays in place; a failed check stops the",
    " │   release). Run the check before the release?",
    "   → Run the check",
    "",
    "❯ 1. Submit answers",
    "  2. Cancel",
  ].join("\n"),
  claudeBarMultiStart100: [
    RULE_100,
    "←  ☐ Parts  ✔ Submit  →",
    "",
    "│ Which parts of the demo project should the next nightly build include? Each part adds some minutes",
    "│ to the build, and a part that is not picked keeps its last good copy from the earlier build (the",
    "│ copies stay on this computer; nothing is deleted; a later build can pick the part again, and the",
    "│ list can change).",
    "",
    "❯ 1. [ ] Reports",
    "         The report pages.",
    "  2. [ ] Docs",
    "         The manual and the guide.",
    "  3. [ ] Samples",
    "         The sample programs.",
    "  4. [ ] Type something",
    "     Submit",
    RULE_100,
    "  5. Chat about this",
    "",
    "Enter to select · ↑/↓ to navigate · Esc to cancel",
  ].join("\n"),
  claudeBarMultiReview100: [
    RULE_100,
    "←  ☒ Parts  ✔ Submit  →",
    "",
    "Review your answers",
    "",
    " │ ● Which parts of the demo project should the next nightly build include? Each part adds some",
    " │   minutes to the build, and a part that is not picked keeps its last good copy from the earlier",
    " │   build (the copies stay on this computer; nothing is deleted; a later build can pick the part",
    " │   again, and the list can change).",
    "   → Reports, Samples",
    "",
    "❯ 1. Submit answers",
    "  2. Cancel",
  ].join("\n"),
  claudeBarMediumStart200: [
    RULE_200,
    "←  ☐ Medium  ☐ Size  ✔ Submit  →",
    "",
    "│ The nightly build of the demo project finished and the new report page is ready; should the install run now while the main window is open?",
    "",
    "❯ 1. Install now",
    "     The window closes and opens again.",
    "  2. Not now",
    "     Nothing changes.",
    "  3. Type something.",
    RULE_200,
    "  4. Chat about this",
    "",
    "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
  ].join("\n"),
  claudeBarMediumQ2At200: [
    RULE_200,
    "←  ☒ Medium  ☐ Size  ✔ Submit  →",
    "",
    "Pick a size?",
    "",
    "❯ 1. Small",
    "     Compact",
    "  2. Large",
    "     Spacious",
    "  3. Type something.",
    RULE_200,
    "  4. Chat about this",
    "",
    "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
  ].join("\n"),
  claudeBarMediumReview200: [
    RULE_200,
    "←  ☒ Medium  ☒ Size  ✔ Submit  →",
    "",
    "Review your answers",
    "",
    " │ ● The nightly build of the demo project finished and the new report page is ready; should the install run now while the main window is open?",
    "   → Install now",
    " ● Pick a size?",
    "   → Large",
    "",
    "❯ 1. Submit answers",
    "  2. Cancel",
  ].join("\n"),
};

function claudePendingLines({ questions, extraAfter = [] } = {}) {
  const qs = questions ?? [{
    question: "Pick a color?",
    header: "Color",
    multiSelect: false,
    options: [
      { label: "Red", description: "Warm" },
      { label: "Blue", description: "Cool" },
    ],
  }];
  return [
    JSON.stringify({ type: "user", timestamp: "2026-11-30T10:00:00Z", message: { role: "user", content: "Ask me" } }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-11-30T10:00:01Z",
      message: {
        id: "msg_q1",
        role: "assistant",
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "tu_q1", name: "AskUserQuestion", input: { questions: qs } }],
      },
    }),
    ...extraAfter,
  ];
}

function piPendingLines({ questions, extraAfter = [] } = {}) {
  const qs = questions ?? [{
    question: "Pick a fruit?",
    header: "Fruit",
    multiSelect: false,
    options: [
      { label: "Apple", description: "Crisp" },
      { label: "Pear", description: "Sweet" },
    ],
  }];
  return [
    JSON.stringify({ type: "session", version: 3, id: "pi-s1", timestamp: "2026-11-30T10:00:00Z" }),
    JSON.stringify({ type: "message", id: "m1", timestamp: "2026-11-30T10:00:01Z", message: { role: "user", content: [{ type: "text", text: "Ask me" }] } }),
    JSON.stringify({
      type: "message",
      id: "m2",
      timestamp: "2026-11-30T10:00:02Z",
      message: {
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "tc_q1", name: "ask_user_question", arguments: { questions: qs } }],
      },
    }),
    ...extraAfter,
  ];
}

function targetOf(agent, over = {}) {
  const app = agent === "claude" ? "claude-code" : agent === "pi" ? "pi" : "antigravity";
  return {
    kind: "ready",
    address: "t8",
    agent,
    status: "blocked",
    reportedState: "blocked",
    reportedApp: app,
    report: { state: "blocked", kind: "question", app, msg: "Waiting for your answer" },
    sessionId: agent === "claude" ? SID : "pi-s1",
    recordTitle: agent === "claude" ? SID : "pi-s1",
    instanceKey: `ready:t8|${agent}`,
    ...over,
  };
}

test("question key guard sends option keys only when all conditions hold, refuses each missing condition, and never targets another terminal or sends Esc", async () => {
  // Proven harnesses (Pi and Claude Code) with all conditions met send the exact 1-based digit key.
  for (const [agent, lines] of [["pi", piPendingLines()], ["claude", claudePendingLines()]]) {
    const snap = parseTranscript(lines);
    const cardItem = snap.turns[0].items[0];
    const target = targetOf(agent);
    const calls = [];
    const out = await deliverQuestionKey({
      boundAddress: "t8",
      expectedInstanceKey: target.instanceKey,
      expectedSession: EXPECT,
      cardItemKey: cardItem.itemKey,
      cardCallId: cardItem.id,
      optionIndex: 1,
      readFresh: async () => ({ target, verifiedSession: SESSION, turns: snap.turns }),
      hcFn: async (args) => {
        calls.push(args);
        return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 1 }), stderr: "" };
      },
    });
    assert.equal(out.sent, true, `${agent} positive control`);
    const expectedApp = agent === "claude" ? "claude-code" : "pi";
    const expectedRec = agent === "claude" ? SID : "pi-s1";
    assert.deepEqual(
      calls,
      [["keys", "--json", "--if-blocked", "question", "--if-app", expectedApp, "--if-record", `desktop-chat=${expectedRec}`, "--", "t8", "2"]],
      `${agent} sends guarded option 2 digit`,
    );
  }

  // Missing any single condition blocks all key delivery.
  const baseSnap = parseTranscript(claudePendingLines());
  const baseCard = baseSnap.turns[0].items[0];
  const baseTarget = targetOf("claude");

  const answeredSnap = parseTranscript(claudePendingLines({
    extraAfter: [JSON.stringify({
      type: "user",
      timestamp: "2026-11-30T10:00:05Z",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_q1", content: "answered" }] },
      toolUseResult: { answers: { "Pick a color?": "Blue" } },
    })],
  }));

  const newerToolSnap = parseTranscript(claudePendingLines({
    extraAfter: [JSON.stringify({
      type: "assistant",
      timestamp: "2026-11-30T10:00:03Z",
      message: {
        id: "msg_b",
        role: "assistant",
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "tu_bash", name: "Bash", input: { command: "ls" } }],
      },
    })],
  }));

  const interruptedSnap = parseTranscript(claudePendingLines({
    extraAfter: [JSON.stringify({
      type: "user",
      timestamp: "2026-11-30T10:00:04Z",
      message: { role: "user", content: "[Request interrupted by user]" },
    })],
  }));

  const multiQuestionSnap = parseTranscript(claudePendingLines({
    questions: [
      { question: "First?", header: "One", multiSelect: false, options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] },
      { question: "Second?", header: "Two", multiSelect: false, options: [{ label: "C", description: "c" }, { label: "D", description: "d" }] },
    ],
  }));

  const multiSelectSnap = parseTranscript(piPendingLines({
    questions: [
      { question: "Pick many?", header: "Many", multiSelect: true, options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] },
    ],
  }));

  const agySnap = parseTranscript([
    JSON.stringify({ type: "USER_INPUT", step_index: 0, created_at: "2026-11-30T10:00:00Z", content: "<USER_REQUEST>Ask</USER_REQUEST>" }),
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      step_index: 1,
      created_at: "2026-11-30T10:00:01Z",
      content: "",
      tool_calls: [{ name: "ask_question", args: { questions: [{ question: "Pick?", options: ["Yes", "No"], is_multi_select: false }] } }],
    }),
  ]);

  const refusals = [
    ["not blocked (idle)", { target: targetOf("claude", { status: "idle", reportedState: "idle" }) }],
    ["report kind permission", { target: targetOf("claude", { report: { state: "blocked", kind: "permission", app: "claude-code" } }) }],
    ["report kind missing", { target: targetOf("claude", { report: { state: "blocked", app: "claude-code" } }) }],
    ["different terminal address", { boundAddress: "t8", target: targetOf("claude", { address: "t9" }) }],
    ["instance changed", { expectedInstanceKey: "ready:t8|old" }],
    ["session file changed", { verifiedSession: { ...SESSION, file_id: "7:100" } }],
    ["transcript not read to its end", { verifiedSession: { ...SESSION, eof: false } }],
    ["guessed Pi session", { target: targetOf("pi"), turns: parseTranscript(piPendingLines()).turns, cardItemKey: "tool:tc_q1", cardCallId: "tc_q1", verifiedSession: { ...SESSION, guessed: true } }],
    ["missing Claude session record", { target: targetOf("claude", { recordTitle: null }) }],
    ["already answered card", { turns: answeredSnap.turns }],
    ["newer unanswered tool call exists", { turns: newerToolSnap.turns }],
    ["interrupted session", { turns: interruptedSnap.turns }],
    ["multi-question form", { turns: multiQuestionSnap.turns, cardItemKey: multiQuestionSnap.turns[0].items[0].itemKey, cardCallId: "tu_q1" }],
    ["multi-select form", { target: targetOf("pi"), turns: multiSelectSnap.turns, cardItemKey: multiSelectSnap.turns[0].items[0].itemKey, cardCallId: "tc_q1" }],
    ["unproven harness (agy)", { target: targetOf("agy"), turns: agySnap.turns, cardItemKey: agySnap.turns[0].items[0].itemKey, cardCallId: agySnap.turns[0].items[0].id }],
    ["out-of-range option index", { optionIndex: 5 }],
    ["second click while in flight", { inFlight: true }],
  ];

  for (const [label, override] of refusals) {
    const calls = [];
    const target = override.target ?? baseTarget;
    const turns = override.turns ?? baseSnap.turns;
    const verifiedSession = override.verifiedSession ?? SESSION;
    const out = await deliverQuestionKey({
      boundAddress: override.boundAddress ?? "t8",
      expectedInstanceKey: override.expectedInstanceKey ?? target.instanceKey,
      expectedSession: EXPECT,
      cardItemKey: override.cardItemKey ?? baseCard.itemKey,
      cardCallId: override.cardCallId ?? baseCard.id,
      optionIndex: override.optionIndex ?? 0,
      inFlight: override.inFlight ?? false,
      readFresh: async () => ({ target, verifiedSession, turns }),
      hcFn: async (args) => {
        calls.push(args);
        return { code: 0, stdout: "{}", stderr: "" };
      },
    });
    assert.equal(out.sent, false, label);
    assert.deepEqual(calls, [], label);
  }

  // Esc and non-digit keys are always refused even at the low-level key sender.
  const directCalls = [];
  for (const badKeys of [["esc"], ["0"], ["1", "esc"], []]) {
    const res = await sendQuestionKeys({
      address: "t8",
      keys: badKeys,
      hcFn: async (args) => { directCalls.push(args); return { code: 0, stdout: "", stderr: "" }; },
    });
    assert.equal(res.ok, false, JSON.stringify(badKeys));
  }
  assert.deepEqual(directCalls, []);
});

test("permission prompts and blocked states without a pending question call produce no answer buttons", async () => {
  // Permission prompt on a Bash tool call: no question card in the turn, no keys sent.
  const bashSnap = parseTranscript([
    JSON.stringify({ type: "user", timestamp: "2026-11-30T10:00:00Z", message: { role: "user", content: "Run tests" } }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-11-30T10:00:01Z",
      message: {
        id: "m_perm",
        role: "assistant",
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "tu_bash", name: "Bash", input: { command: "rm -rf /tmp/x" } }],
      },
    }),
  ]);
  const bashBoxItems = buildTurnBoxItems(bashSnap.turns[0]);
  assert.equal(bashBoxItems.some((item) => item.kind === "question"), false);

  // Blocked MCP/auth prompt reporting kind "question" without any question tool call: no question card, no keys.
  const mcpSnap = parseTranscript([
    JSON.stringify({ type: "user", timestamp: "2026-11-30T10:00:00Z", message: { role: "user", content: "Check mail" } }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-11-30T10:00:01Z",
      message: {
        id: "m_mcp",
        role: "assistant",
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "tu_mcp", name: "mcp__demo__confirm", input: { action: "send" } }],
      },
    }),
  ]);
  assert.equal(buildTurnBoxItems(mcpSnap.turns[0]).some((item) => item.kind === "question"), false);

  const calls = [];
  const mcpOut = await deliverQuestionKey({
    boundAddress: "t8",
    expectedInstanceKey: "ready:t8|claude",
    expectedSession: EXPECT,
    cardItemKey: "tool:tu_mcp",
    cardCallId: "tu_mcp",
    optionIndex: 0,
    readFresh: async () => ({ target: targetOf("claude"), verifiedSession: SESSION, turns: mcpSnap.turns }),
    hcFn: async (args) => { calls.push(args); return { code: 0, stdout: "", stderr: "" }; },
  });
  assert.equal(mcpOut.sent, false);
  assert.deepEqual(calls, []);

  // Earlier answered question while a later permission prompt blocks the terminal: card stays read-only with no buttons.
  const answeredThenPermSnap = parseTranscript(claudePendingLines({
    extraAfter: [
      JSON.stringify({
        type: "user",
        timestamp: "2026-11-30T10:00:02Z",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_q1", content: "answered" }] },
        toolUseResult: { answers: { "Pick a color?": "Blue" } },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-11-30T10:00:03Z",
        message: {
          id: "m_bash2",
          role: "assistant",
          stop_reason: "tool_use",
          content: [{ type: "tool_use", id: "tu_bash2", name: "Bash", input: { command: "git status" } }],
        },
      }),
    ],
  }));
  const permTarget = targetOf("claude", {
    report: { state: "blocked", kind: "permission", app: "claude-code", msg: "Allow Bash?" },
  });
  const earlierQ = answeredThenPermSnap.turns[0].items[0];
  const mode = classifyQuestionCard({
    item: earlierQ,
    target: permTarget,
    boundAddress: "t8",
    expectedInstanceKey: permTarget.instanceKey,
    turns: answeredThenPermSnap.turns,
    sessionVerified: true,
  });
  const built = buildQuestionCardSurface({ item: earlierQ, mode });
  const allNodes = [...nodes(built.tree)];
  assert.equal(allNodes.some((n) => n.kind === "button"), false);
  assert.equal(allNodes.some((n) => n.kind === "choicePicker" && !n.readOnly), false);

  // Multi-select live question renders CheckBoxes and no interactive ChoicePicker.
  const multiSnap = parseTranscript(piPendingLines({
    questions: [{
      question: "Enable features?",
      header: "Features",
      multiSelect: true,
      options: [
        { label: "Cache", description: "Faster reads" },
        { label: "Audit", description: "Log actions" },
      ],
    }],
  }));
  const multiItem = multiSnap.turns[0].items[0];
  const piTarget = targetOf("pi");
  const multiMode = classifyQuestionCard({
    item: multiItem,
    target: piTarget,
    boundAddress: "t8",
    expectedInstanceKey: piTarget.instanceKey,
    turns: multiSnap.turns,
    sessionVerified: true,
  });
  const multiBuilt = buildQuestionCardSurface({ item: multiItem, mode: multiMode });
  const multiNodes = [...nodes(multiBuilt.tree)];
  assert.equal(multiNodes.some((n) => n.kind === "checkBox"), true);
  assert.equal(multiNodes.some((n) => n.kind === "choicePicker"), false);
});

test("every hc keys call carries core conditions and no path sends keys without them", async () => {
  // Pi without desktop-chat record still requires --if-blocked question and --if-app pi (omits --if-record).
  const piSnap = parseTranscript(piPendingLines());
  const piCard = piSnap.turns[0].items[0];
  const piNoRec = targetOf("pi", { recordTitle: null, sessionId: null });
  const piCalls = [];
  const piOut = await deliverQuestionKey({
    boundAddress: "t8",
    expectedInstanceKey: piNoRec.instanceKey,
    expectedSession: EXPECT,
    cardItemKey: piCard.itemKey,
    cardCallId: piCard.id,
    optionIndex: 0,
    readFresh: async () => ({ target: piNoRec, verifiedSession: SESSION, turns: piSnap.turns }),
    hcFn: async (args) => {
      piCalls.push(args);
      return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 1 }), stderr: "" };
    },
  });
  assert.equal(piOut.sent, true);
  assert.deepEqual(piCalls, [["keys", "--json", "--if-blocked", "question", "--if-app", "pi", "--", "t8", "1"]]);

  // Low-level senders refuse every missing or invalid condition even for valid keys.
  const badConditions = [
    null,
    undefined,
    {},
    { app: "claude-code" },
    { blocked: "permission", app: "claude-code" },
    { blocked: "question", app: "" },
    { blocked: "question", app: "claude-code\n" },
    { blocked: "question", app: "claude-code", record: "bad\nrecord" },
  ];
  const badCalls = [];
  const spyHc = async (args) => { badCalls.push(args); return { code: 0, stdout: "{}", stderr: "" }; };
  for (const condition of badConditions) {
    const r1 = await sendQuestionKeys({ address: "t8", keys: ["1"], condition, hcFn: spyHc });
    assert.equal(r1.ok, false, `sendQuestionKeys refuses ${JSON.stringify(condition)}`);
    const r2 = await sendQuestionKeySequence({ address: "t8", keys: ["1", "enter"], condition, hcFn: spyHc });
    assert.equal(r2.ok, false, `sendQuestionKeySequence refuses ${JSON.stringify(condition)}`);
  }
  assert.deepEqual(badCalls, []);
});

test("core without keys conditions (probe, exit 2, needs_update) sends no key and renders read-only card", async () => {
  // Proactive hc --help probe detects old hc (missing --if-blocked) vs guarded hc.
  const oldProbe = await probeKeysConditionsSupport(async () => ({
    code: 0,
    stdout: "Usage: hc keys [OPTIONS] <TERMINAL> <KEYS>...\nOptions:\n  --json\n",
    stderr: "",
  }));
  assert.equal(oldProbe.supported, false);

  const newProbe = await probeKeysConditionsSupport(async () => ({
    code: 0,
    stdout: "Options:\n  --json\n  --if-blocked <KIND>\n  --if-app <APP>\n  --if-record <ID=TITLE>\n",
    stderr: "",
  }));
  assert.equal(newProbe.supported, true);

  // When keysSupported is false, cards render read-only with only jump-terminal and deliver refuses with zero calls.
  const snap = parseTranscript(claudePendingLines({
    questions: [
      { question: "Pick a color?", header: "Color", multiSelect: false, options: [{ label: "Red" }, { label: "Blue" }] },
      { question: "Pick a size?", header: "Size", multiSelect: false, options: [{ label: "Small" }, { label: "Large" }] },
    ],
  }));
  const card = snap.turns[0].items[0];
  const target = targetOf("claude");
  const mode = classifyQuestionCard({
    item: card,
    target,
    boundAddress: "t8",
    expectedInstanceKey: target.instanceKey,
    turns: snap.turns,
    sessionVerified: true,
    keysSupported: false,
  });
  assert.equal(mode, "live_terminal");
  const built = buildQuestionCardSurface({ item: card, mode });
  const allNodes = [...nodes(built.tree)];
  assert.equal(allNodes.some((n) => n.kind === "choicePicker" && !n.readOnly), false);
  assert.equal(allNodes.some((n) => n.kind === "button" && n.id === SUBMIT_ANSWERS_BUTTON_ID), false);
  assert.equal(allNodes.some((n) => n.kind === "button" && n.id === JUMP_TERMINAL_BUTTON_ID), true);

  const zeroCalls = [];
  const blockedOut = await deliverQuestionAnswers({
    boundAddress: "t8",
    expectedInstanceKey: target.instanceKey,
    expectedSession: EXPECT,
    cardItemKey: card.itemKey,
    cardCallId: card.id,
    picks: [1, 0],
    keysSupported: false,
    readFresh: async () => ({ target, verifiedSession: SESSION, turns: snap.turns }),
    hcFn: async (args) => { zeroCalls.push(args); return { code: 0, stdout: "{}", stderr: "" }; },
  });
  assert.equal(blockedOut.sent, false);
  assert.equal(blockedOut.unsupportedCore, true);
  assert.deepEqual(zeroCalls, []);

  // Runtime exit 2 (old hc) and needs_update (old remote core) stop at step 0 with unsupportedCore=true.
  for (const [label, res, expectedScope] of [
    ["exit 2 old hc", { code: 2, stdout: "", stderr: "error: unexpected argument '--if-blocked'" }, "hc"],
    ["needs_update old core", { code: 1, stdout: "", stderr: JSON.stringify({ error: { kind: "needs_update", message: "core lacks keys_conditions" } }) }, "machine"],
  ]) {
    const keyCalls = [];
    const out = await deliverQuestionAnswers({
      boundAddress: "t8",
      expectedInstanceKey: target.instanceKey,
      expectedSession: EXPECT,
      cardItemKey: card.itemKey,
      cardCallId: card.id,
      picks: [1, 0],
      keysSupported: true,
      readFresh: async () => ({ target, verifiedSession: SESSION, turns: snap.turns }),
      hcFn: async (args) => {
        if (args[0] === "read") return hcReadJson(REAL_SCREENS.claude2qStartNoDesc);
        keyCalls.push(args);
        return res;
      },
    });
    assert.equal(out.sent, false, label);
    assert.equal(out.unsupportedCore, true, label);
    assert.equal(out.unsupportedScope, expectedScope, label);
    assert.equal(out.stoppedMidSequence, false, label);
    assert.equal(keyCalls.length, 1, `${label} stops on first refusal`);
  }
});

test("sender refuses every key outside the hard allowlist and Esc always", async () => {
  const validCondition = { blocked: "question", app: "claude-code", record: SID };
  const calls = [];
  const spyHc = async (args) => { calls.push(args); return { code: 0, stdout: "{}", stderr: "" }; };
  const disallowed = [
    ["esc"],
    ["Esc"],
    ["ESC"],
    ["space"],
    [" "],
    ["down"],
    ["left"],
    ["right"],
    ["0"],
    ["10"],
    ["a"],
    ["ctrl+c"],
    ["1", "esc"],
    ["tab", "space"],
    ["1", "down", "enter"],
    [],
  ];
  for (const keys of disallowed) {
    const r1 = await sendQuestionKeys({ address: "t8", keys, condition: validCondition, hcFn: spyHc });
    assert.equal(r1.ok, false, `sendQuestionKeys refuses ${JSON.stringify(keys)}`);
    const r2 = await sendQuestionKeySequence({ address: "t8", keys, condition: validCondition, hcFn: spyHc });
    assert.equal(r2.ok, false, `sendQuestionKeySequence refuses ${JSON.stringify(keys)}`);
  }
  assert.deepEqual(calls, []);
});

test("multi-step sequence stops at the first refused or failed step, sends no further key, and locks card to Finish in the terminal", async () => {
  const snap = parseTranscript(claudePendingLines({
    questions: [
      { question: "Pick a color?", header: "Color", multiSelect: false, options: [{ label: "Red" }, { label: "Blue" }] },
      { question: "Pick a size?", header: "Size", multiSelect: false, options: [{ label: "Small" }, { label: "Medium" }, { label: "Large" }] },
    ],
  }));
  const card = snap.turns[0].items[0];
  const target = targetOf("claude");

  // Step 0 succeeds ("2"), step 1 is refused by core with exit 10 (status_mismatch): step 2 ("enter") never runs.
  const calls1 = [];
  let reads1 = 0;
  const out1 = await deliverQuestionAnswers({
    boundAddress: "t8",
    expectedInstanceKey: target.instanceKey,
    expectedSession: EXPECT,
    cardItemKey: card.itemKey,
    cardCallId: card.id,
    picks: [1, 2],
    readFresh: async () => ({ target, verifiedSession: SESSION, turns: snap.turns }),
    hcFn: async (args) => {
      if (args[0] === "read") {
        reads1 += 1;
        return hcReadJson(reads1 === 1 ? REAL_SCREENS.claude2qStartNoDesc : REAL_SCREENS.claude2qAfterQ1NoDesc);
      }
      calls1.push(args);
      if (calls1.length === 1) return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 1 }), stderr: "" };
      return { code: 10, stdout: "", stderr: JSON.stringify({ error: { kind: "status_mismatch", message: "not blocked" } }) };
    },
  });
  assert.equal(out1.sent, false);
  assert.equal(out1.sentCount, 1);
  assert.equal(out1.failedStep, 1);
  assert.equal(out1.stoppedMidSequence, true);
  assert.equal(calls1.length, 2);
  assert.deepEqual(calls1.map((c) => c[c.length - 1]), ["2", "3"]);

  // Mid-sequence checkBetween failure after step 0 stops before step 1 without calling hc keys again.
  const calls2 = [];
  const out2 = await deliverQuestionAnswers({
    boundAddress: "t8",
    expectedInstanceKey: target.instanceKey,
    expectedSession: EXPECT,
    cardItemKey: card.itemKey,
    cardCallId: card.id,
    picks: [1, 2],
    readFresh: async () => ({ target, verifiedSession: SESSION, turns: snap.turns }),
    checkBetween: () => ({ ok: false, reason: "mid_sequence_state_changed" }),
    hcFn: async (args) => {
      if (args[0] === "read") return hcReadJson(REAL_SCREENS.claude2qStartNoDesc);
      calls2.push(args);
      return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 1 }), stderr: "" };
    },
  });
  assert.equal(out2.sent, false);
  assert.equal(out2.sentCount, 1);
  assert.equal(out2.stoppedMidSequence, true);
  assert.equal(calls2.length, 1);
  assert.equal(calls2[0][calls2[0].length - 1], "2");

  // Stopped card locks all controls read-only and offers only Finish in the terminal (no Submit, no retry).
  const stoppedMode = classifyQuestionCard({
    item: card,
    target,
    boundAddress: "t8",
    expectedInstanceKey: target.instanceKey,
    turns: snap.turns,
    sessionVerified: true,
    keysSupported: true,
    stopped: true,
  });
  assert.equal(stoppedMode, "live_stopped");
  const built = buildQuestionCardSurface({ item: card, mode: stoppedMode, draftPicks: [1, 2], errorText: out1.error });
  const allNodes = [...nodes(built.tree)];
  const buttons = allNodes.filter((n) => n.kind === "button");
  assert.deepEqual(buttons.map((b) => b.id), [JUMP_TERMINAL_BUTTON_ID]);
  assert.equal(allNodes.some((n) => n.kind === "choicePicker" && !n.readOnly), false);
});

test("proven key sequences for multi-question and multi-select forms on Claude Code and Pi", async () => {
  const twoSingleQs = [
    { question: "Pick a color?", header: "Color", multiSelect: false, options: [{ label: "Red" }, { label: "Blue" }] },
    { question: "Pick a size?", header: "Size", multiSelect: false, options: [{ label: "Small" }, { label: "Medium" }, { label: "Large" }] },
  ];
  const oneMultiQs = [
    { question: "Enable features?", header: "Features", multiSelect: true, options: [{ label: "Cache" }, { label: "Audit" }, { label: "Tracing" }] },
  ];
  const mixedThreeQs = [
    { question: "Enable features?", header: "Features", multiSelect: true, options: [{ label: "Cache" }, { label: "Audit" }, { label: "Tracing" }] },
    { question: "Pick a color?", header: "Color", multiSelect: false, options: [{ label: "Red" }, { label: "Blue" }] },
    { question: "Target platforms?", header: "Targets", multiSelect: true, options: [{ label: "Linux" }, { label: "macOS" }] },
  ];

  const cases = [
    ["claude 2-question single-select", "claude", claudePendingLines({ questions: twoSingleQs }), [1, 2], ["2", "3", "enter"], [REAL_SCREENS.claude2qStartNoDesc, REAL_SCREENS.claude2qAfterQ1NoDesc, REAL_SCREENS.claude2qReview]],
    ["pi 2-question single-select", "pi", piPendingLines({ questions: twoSingleQs }), [1, 2], ["2", "3", "enter"], [REAL_SCREENS.pi2qStartNoDesc, REAL_SCREENS.pi2qAfterQ1NoDesc, REAL_SCREENS.pi2qReview]],
    ["claude 1-question multi-select", "claude", claudePendingLines({ questions: oneMultiQs }), [[2, 0]], ["1", "3", "tab", "enter"], [REAL_SCREENS.claudeMultiStartNoDesc, REAL_SCREENS.claudeMultiReview]],
    ["pi 1-question multi-select", "pi", piPendingLines({ questions: oneMultiQs }), [[2, 0]], ["1", "3", "up", "enter"], [REAL_SCREENS.piMultiStartNoDesc, REAL_SCREENS.piMultiSubmitFocusedNoDesc]],
    ["claude 3-question mixed", "claude", claudePendingLines({ questions: mixedThreeQs }), [[0, 2], 1, [1]], ["1", "3", "tab", "2", "2", "tab", "enter"], [REAL_SCREENS.claudeMixed3qStart, REAL_SCREENS.claudeMixed3qQ2, REAL_SCREENS.claudeMixed3qQ3, REAL_SCREENS.claudeMixed3qReview]],
    ["pi 3-question mixed", "pi", piPendingLines({ questions: mixedThreeQs }), [[0, 2], 1, [1]], ["1", "3", "tab", "2", "2", "tab", "enter"], [REAL_SCREENS.piMixed3qStart, REAL_SCREENS.piMixed3qQ2, REAL_SCREENS.piMixed3qQ3, REAL_SCREENS.piMixed3qReview]],
  ];

  for (const [label, agent, lines, picks, expectedKeys, screens] of cases) {
    const snap = parseTranscript(lines);
    const card = snap.turns[0].items[0];
    const target = targetOf(agent);
    const expectedApp = agent === "claude" ? "claude-code" : "pi";
    const expectedRec = agent === "claude" ? SID : "pi-s1";
    const keyCalls = [];
    let readIdx = 0;
    const out = await deliverQuestionAnswers({
      boundAddress: "t8",
      expectedInstanceKey: target.instanceKey,
      expectedSession: EXPECT,
      cardItemKey: card.itemKey,
      cardCallId: card.id,
      picks,
      readFresh: async () => ({ target, verifiedSession: SESSION, turns: snap.turns }),
      hcFn: async (args) => {
        if (args[0] === "read") {
          const text = screens[Math.min(readIdx, screens.length - 1)];
          readIdx += 1;
          return hcReadJson(text);
        }
        keyCalls.push(args);
        return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 1 }), stderr: "" };
      },
    });
    assert.equal(out.sent, true, label);
    assert.deepEqual(
      keyCalls,
      expectedKeys.map((k) => [
        "keys", "--json", "--if-blocked", "question", "--if-app", expectedApp, "--if-record", `desktop-chat=${expectedRec}`, "--", "t8", k,
      ]),
      label,
    );
  }

  // Unproven forms (>9 options, 0 options, empty multi-select pick, agy multi-question) send nothing and stay read-only.
  const tenOptionsSnap = parseTranscript(claudePendingLines({
    questions: [{
      question: "Pick one?",
      header: "Many",
      multiSelect: false,
      options: Array.from({ length: 10 }, (_, i) => ({ label: `Opt ${i + 1}` })),
    }],
  }));
  const zeroOptionsSnap = parseTranscript(claudePendingLines({
    questions: [{ question: "Write anything?", header: "Free", multiSelect: false, options: [] }],
  }));
  const oneMultiSnap = parseTranscript(claudePendingLines({ questions: oneMultiQs }));
  const target = targetOf("claude");

  for (const [label, snap, picks] of [
    [">9 options", tenOptionsSnap, [0]],
    ["0 options (free text)", zeroOptionsSnap, [0]],
    ["empty multi-select pick", oneMultiSnap, [[]]],
  ]) {
    const card = snap.turns[0].items[0];
    const calls = [];
    const out = await deliverQuestionAnswers({
      boundAddress: "t8",
      expectedInstanceKey: target.instanceKey,
      expectedSession: EXPECT,
      cardItemKey: card.itemKey,
      cardCallId: card.id,
      picks,
      readFresh: async () => ({ target, verifiedSession: SESSION, turns: snap.turns }),
      hcFn: async (args) => { calls.push(args); return { code: 0, stdout: "{}", stderr: "" }; },
    });
    assert.equal(out.sent, false, label);
    assert.deepEqual(calls, [], label);
  }
  assert.equal(
    classifyQuestionCard({
      item: tenOptionsSnap.turns[0].items[0],
      target,
      boundAddress: "t8",
      expectedInstanceKey: target.instanceKey,
      turns: tenOptionsSnap.turns,
      sessionVerified: true,
    }),
    "live_terminal",
  );
});

test("screen guard sends no hc keys when dialog is not at its start across Claude Code and Pi forms", async () => {
  const twoSingleDescQs = [
    { question: "Pick a color?", header: "Color", multiSelect: false, options: [{ label: "Red", description: "Warm primary" }, { label: "Blue", description: "Cool primary" }] },
    { question: "Pick a size?", header: "Size", multiSelect: false, options: [{ label: "Small", description: "Compact" }, { label: "Medium", description: "Standard" }, { label: "Large", description: "Spacious" }] },
  ];
  const oneMultiDescQs = [
    { question: "Enable features?", header: "Features", multiSelect: true, options: [{ label: "Cache", description: "Faster reads" }, { label: "Audit", description: "Log actions" }, { label: "Tracing", description: "Collect spans" }] },
  ];

  const nonStartCases = [
    // Claude Code 2-question single-select
    ["claude 2q after q1 pick (q2 active)", "claude", claudePendingLines({ questions: twoSingleDescQs }), [1, 2], REAL_SCREENS.claude2qAfterQ1],
    ["claude 2q back on q1 answered", "claude", claudePendingLines({ questions: twoSingleDescQs }), [1, 2], REAL_SCREENS.claude2qBackOnQ1Answered],
    ["claude 2q review step", "claude", claudePendingLines({ questions: twoSingleDescQs }), [1, 2], REAL_SCREENS.claude2qReview],
    ["claude 2q cursor moved down", "claude", claudePendingLines({ questions: twoSingleDescQs }), [1, 2], REAL_SCREENS.claude2qCursorDown],
    // Claude Code 1-question multi-select
    ["claude multi box checked", "claude", claudePendingLines({ questions: oneMultiDescQs }), [[0, 2]], REAL_SCREENS.claudeMultiAfterToggle1],
    ["claude multi review step", "claude", claudePendingLines({ questions: oneMultiDescQs }), [[0, 2]], REAL_SCREENS.claudeMultiReview],
    ["claude multi cursor moved down", "claude", claudePendingLines({ questions: oneMultiDescQs }), [[0, 2]], REAL_SCREENS.claudeMultiCursorDown],
    // Pi + rpiv 2-question single-select
    ["pi 2q after q1 pick (q2 active)", "pi", piPendingLines({ questions: twoSingleDescQs }), [1, 2], REAL_SCREENS.pi2qAfterQ1],
    ["pi 2q back on q1 answered", "pi", piPendingLines({ questions: twoSingleDescQs }), [1, 2], REAL_SCREENS.pi2qBackOnQ1Answered],
    ["pi 2q review step", "pi", piPendingLines({ questions: twoSingleDescQs }), [1, 2], REAL_SCREENS.pi2qReview],
    ["pi 2q cursor moved down", "pi", piPendingLines({ questions: twoSingleDescQs }), [1, 2], REAL_SCREENS.pi2qCursorDown],
    // Pi + rpiv 1-question multi-select
    ["pi multi box checked", "pi", piPendingLines({ questions: oneMultiDescQs }), [[0, 2]], REAL_SCREENS.piMultiAfterToggle1],
    ["pi multi submit focused", "pi", piPendingLines({ questions: oneMultiDescQs }), [[0, 2]], REAL_SCREENS.piMultiSubmitFocused],
    ["pi multi cursor moved down", "pi", piPendingLines({ questions: oneMultiDescQs }), [[0, 2]], REAL_SCREENS.piMultiCursorDown],
  ];

  for (const [label, agent, lines, picks, screenText] of nonStartCases) {
    const snap = parseTranscript(lines);
    const card = snap.turns[0].items[0];
    const target = targetOf(agent);
    const keyCalls = [];
    const readCalls = [];
    const out = await deliverQuestionAnswers({
      boundAddress: "t8",
      expectedInstanceKey: target.instanceKey,
      expectedSession: EXPECT,
      cardItemKey: card.itemKey,
      cardCallId: card.id,
      picks,
      readFresh: async () => ({ target, verifiedSession: SESSION, turns: snap.turns }),
      hcFn: async (args) => {
        if (args[0] === "read") {
          readCalls.push(args);
          return hcReadJson(screenText);
        }
        keyCalls.push(args);
        return { code: 0, stdout: "{}", stderr: "" };
      },
    });
    assert.equal(out.sent, false, label);
    assert.equal(out.stoppedMidSequence, false, `${label} does not lock stopped`);
    assert.deepEqual(readCalls, [["read", "--json", "--lines", "0", "--", "t8"]], `${label} reads screen`);
    assert.deepEqual(keyCalls, [], `${label} sends zero hc keys`);
  }
});

test("screen guard fails closed and sends no hc keys on unknown, unreadable, cut, another-program, or wrong-question screens", async () => {
  const twoSingleDescQs = [
    { question: "Pick a color?", header: "Color", multiSelect: false, options: [{ label: "Red", description: "Warm primary" }, { label: "Blue", description: "Cool primary" }] },
    { question: "Pick a size?", header: "Size", multiSelect: false, options: [{ label: "Small", description: "Compact" }, { label: "Medium", description: "Standard" }, { label: "Large", description: "Spacious" }] },
  ];
  const otherCallQs = [
    { question: "Pick a drink?", header: "Drink", multiSelect: false, options: [{ label: "Tea", description: "Hot" }, { label: "Coffee", description: "Strong" }] },
    { question: "Pick a cup?", header: "Cup", multiSelect: false, options: [{ label: "Small", description: "8 oz" }, { label: "Large", description: "16 oz" }] },
  ];

  const badReads = [
    ["empty screen", hcReadJson("")],
    ["hc read exit 1", { code: 1, stdout: "", stderr: "no screen" }],
    ["invalid json", { code: 0, stdout: "not json", stderr: "" }],
    ["incomplete read", hcReadJson(REAL_SCREENS.claude2qStart, { complete: false })],
    ["non-screen fallback", hcReadJson(REAL_SCREENS.claude2qStart, { how: "log" })],
    ["alternate screen / another program", hcReadJson("ALT SCREEN ACTIVE")],
    ["shell prompt", hcReadJson("user@host:~/proj$ git status\nnothing to commit")],
    ["cut claude screen (missing top border & tab bar)", hcReadJson("Pick a color?\n\n❯ 1. Red\n  2. Blue\n  3. Type something.\n" + RULE + "\nEnter to select · Tab/Arrow keys to navigate · Esc to cancel")],
    ["clipped tab bar (narrow terminal)", hcReadJson(REAL_SCREENS.claude2qStart.replace("✔ Submit  →", "✔ Sub…"))],
    ["clipped option label (narrow terminal)", hcReadJson(REAL_SCREENS.pi2qStart.replace("2. Blue", "2. Blu…"))],
    ["pi notes editor open", hcReadJson(REAL_SCREENS.pi2qStart.replace("  3. Type something.", "  3. Type something.\n  Notes:\n  draft"))],
    ["wrong harness screen on claude", hcReadJson(REAL_SCREENS.pi2qStart)],
    ["wrong harness screen on pi", hcReadJson(REAL_SCREENS.claude2qStart)],
  ];

  for (const [agent, lines] of [
    ["claude", claudePendingLines({ questions: twoSingleDescQs })],
    ["pi", piPendingLines({ questions: twoSingleDescQs })],
  ]) {
    const snap = parseTranscript(lines);
    const card = snap.turns[0].items[0];
    const target = targetOf(agent);
    for (const [label, readRes] of badReads) {
      if (label === "wrong harness screen on claude" && agent !== "claude") continue;
      if (label === "wrong harness screen on pi" && agent !== "pi") continue;
      const keyCalls = [];
      const out = await deliverQuestionAnswers({
        boundAddress: "t8",
        expectedInstanceKey: target.instanceKey,
        expectedSession: EXPECT,
        cardItemKey: card.itemKey,
        cardCallId: card.id,
        picks: [1, 2],
        readFresh: async () => ({ target, verifiedSession: SESSION, turns: snap.turns }),
        hcFn: async (args) => {
          if (args[0] === "read") return readRes;
          keyCalls.push(args);
          return { code: 0, stdout: "{}", stderr: "" };
        },
      });
      assert.equal(out.sent, false, `${agent}: ${label}`);
      assert.equal(out.stoppedMidSequence, false, `${agent}: ${label} not stopped`);
      assert.deepEqual(keyCalls, [], `${agent}: ${label} sends no hc keys`);
    }

    // Text of another question call on screen sends no hc keys.
    const otherSnap = parseTranscript(agent === "claude" ? claudePendingLines({ questions: otherCallQs }) : piPendingLines({ questions: otherCallQs }));
    const otherCard = otherSnap.turns[0].items[0];
    const wrongCallKeys = [];
    const wrongCallOut = await deliverQuestionAnswers({
      boundAddress: "t8",
      expectedInstanceKey: target.instanceKey,
      expectedSession: EXPECT,
      cardItemKey: otherCard.itemKey,
      cardCallId: otherCard.id,
      picks: [0, 1],
      readFresh: async () => ({ target, verifiedSession: SESSION, turns: otherSnap.turns }),
      hcFn: async (args) => {
        if (args[0] === "read") return hcReadJson(agent === "claude" ? REAL_SCREENS.claude2qStart : REAL_SCREENS.pi2qStart);
        wrongCallKeys.push(args);
        return { code: 0, stdout: "{}", stderr: "" };
      },
    });
    assert.equal(wrongCallOut.sent, false, `${agent}: other question call`);
    assert.deepEqual(wrongCallKeys, [], `${agent}: other question call sends no hc keys`);
  }

  // Mid-sequence screen mismatch (dialog stays on Q1 after key 0) stops before key 1 and never sends Esc.
  const cSnap = parseTranscript(claudePendingLines({ questions: twoSingleDescQs }));
  const cCard = cSnap.turns[0].items[0];
  const cTarget = targetOf("claude");
  const midKeys = [];
  const midOut = await deliverQuestionAnswers({
    boundAddress: "t8",
    expectedInstanceKey: cTarget.instanceKey,
    expectedSession: EXPECT,
    cardItemKey: cCard.itemKey,
    cardCallId: cCard.id,
    picks: [1, 2],
    readFresh: async () => ({ target: cTarget, verifiedSession: SESSION, turns: cSnap.turns }),
    hcFn: async (args) => {
      if (args[0] === "read") return hcReadJson(REAL_SCREENS.claude2qStart);
      midKeys.push(args);
      return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 1 }), stderr: "" };
    },
  });
  assert.equal(midOut.sent, false);
  assert.equal(midOut.stoppedMidSequence, true);
  assert.equal(midOut.sentCount, 1);
  assert.deepEqual(midKeys.map((a) => a[a.length - 1]), ["2"]);
});

test("recorded start screens let proven Claude Code and Pi key sequences run and allow retry once dialog returns to start", async () => {
  const twoSingleDescQs = [
    { question: "Pick a color?", header: "Color", multiSelect: false, options: [{ label: "Red", description: "Warm primary" }, { label: "Blue", description: "Cool primary" }] },
    { question: "Pick a size?", header: "Size", multiSelect: false, options: [{ label: "Small", description: "Compact" }, { label: "Medium", description: "Standard" }, { label: "Large", description: "Spacious" }] },
  ];
  const oneMultiDescQs = [
    { question: "Enable features?", header: "Features", multiSelect: true, options: [{ label: "Cache", description: "Faster reads" }, { label: "Audit", description: "Log actions" }, { label: "Tracing", description: "Collect spans" }] },
  ];

  const cases = [
    ["claude 2q", "claude", claudePendingLines({ questions: twoSingleDescQs }), [1, 2], ["2", "3", "enter"], [REAL_SCREENS.claude2qStart, REAL_SCREENS.claude2qAfterQ1, REAL_SCREENS.claude2qReview]],
    ["pi 2q", "pi", piPendingLines({ questions: twoSingleDescQs }), [1, 2], ["2", "3", "enter"], [REAL_SCREENS.pi2qStart, REAL_SCREENS.pi2qAfterQ1, REAL_SCREENS.pi2qReview]],
    ["claude multi", "claude", claudePendingLines({ questions: oneMultiDescQs }), [[0, 2]], ["1", "3", "tab", "enter"], [REAL_SCREENS.claudeMultiStart, REAL_SCREENS.claudeMultiReview]],
    ["pi multi", "pi", piPendingLines({ questions: oneMultiDescQs }), [[0, 2]], ["1", "3", "up", "enter"], [REAL_SCREENS.piMultiStart, REAL_SCREENS.piMultiSubmitFocused]],
  ];

  for (const [label, agent, lines, picks, expectedKeys, screens] of cases) {
    const snap = parseTranscript(lines);
    const card = snap.turns[0].items[0];
    const target = targetOf(agent);
    const keyCalls = [];
    let readIdx = 0;
    const out = await deliverQuestionAnswers({
      boundAddress: "t8",
      expectedInstanceKey: target.instanceKey,
      expectedSession: EXPECT,
      cardItemKey: card.itemKey,
      cardCallId: card.id,
      picks,
      readFresh: async () => ({ target, verifiedSession: SESSION, turns: snap.turns }),
      hcFn: async (args) => {
        if (args[0] === "read") {
          const text = screens[Math.min(readIdx, screens.length - 1)];
          readIdx += 1;
          return hcReadJson(text);
        }
        keyCalls.push(args);
        return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 1 }), stderr: "" };
      },
    });
    assert.equal(out.sent, true, label);
    assert.deepEqual(keyCalls.map((a) => a[a.length - 1]), expectedKeys, label);
  }

  // First Submit refused on a toggled multi-select dialog; after restoring start screen, retry passes.
  const mSnap = parseTranscript(claudePendingLines({ questions: oneMultiDescQs }));
  const mCard = mSnap.turns[0].items[0];
  const mTarget = targetOf("claude");
  let currentScreens = [REAL_SCREENS.claudeMultiAfterToggle1];
  let screenPtr = 0;
  const retryKeys = [];
  const runSubmit = () => deliverQuestionAnswers({
    boundAddress: "t8",
    expectedInstanceKey: mTarget.instanceKey,
    expectedSession: EXPECT,
    cardItemKey: mCard.itemKey,
    cardCallId: mCard.id,
    picks: [[0, 2]],
    readFresh: async () => ({ target: mTarget, verifiedSession: SESSION, turns: mSnap.turns }),
    hcFn: async (args) => {
      if (args[0] === "read") {
        const text = currentScreens[Math.min(screenPtr, currentScreens.length - 1)];
        screenPtr += 1;
        return hcReadJson(text);
      }
      retryKeys.push(args);
      return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 1 }), stderr: "" };
    },
  });
  const firstTry = await runSubmit();
  assert.equal(firstTry.sent, false);
  assert.equal(firstTry.stoppedMidSequence, false);
  assert.deepEqual(retryKeys, []);

  currentScreens = [REAL_SCREENS.claudeMultiStart, REAL_SCREENS.claudeMultiReview];
  screenPtr = 0;
  const secondTry = await runSubmit();
  assert.equal(secondTry.sent, true);
  assert.deepEqual(retryKeys.map((a) => a[a.length - 1]), ["1", "3", "tab", "enter"]);

  // Single-question single-select keeps its 1-click path with no hc read call.
  const singleSnap = parseTranscript(claudePendingLines());
  const singleCard = singleSnap.turns[0].items[0];
  const singleCalls = [];
  const singleOut = await deliverQuestionKey({
    boundAddress: "t8",
    expectedInstanceKey: mTarget.instanceKey,
    expectedSession: EXPECT,
    cardItemKey: singleCard.itemKey,
    cardCallId: singleCard.id,
    optionIndex: 1,
    readFresh: async () => ({ target: mTarget, verifiedSession: SESSION, turns: singleSnap.turns }),
    hcFn: async (args) => {
      singleCalls.push(args);
      return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 1 }), stderr: "" };
    },
  });
  assert.equal(singleOut.sent, true);
  assert.equal(singleCalls.some((a) => a[0] === "read"), false);
});

const BAR_INSTALL_QUESTION = {
  question: BAR_LONG_A,
  header: "Install",
  multiSelect: false,
  options: [
    { label: "Install now", description: "The window closes and opens again." },
    { label: "Not now", description: "The report page stays as it is." },
    { label: "I close it myself", description: "You close the window, then the install runs." },
  ],
};
const BAR_TWO_LONG_QS = [
  BAR_INSTALL_QUESTION,
  {
    question: BAR_LONG_B,
    header: "Check",
    multiSelect: false,
    options: [
      { label: "Run the check", description: "About two minutes." },
      { label: "Skip it", description: "The release goes on without it." },
    ],
  },
];

test("Claude Code bar before a question text over 80 cells passes at the start, at question switches and on Review, and the card sends its key plan", async () => {
  const longMultiQs = [{
    question: BAR_LONG_M,
    header: "Parts",
    multiSelect: true,
    options: [
      { label: "Reports", description: "The report pages." },
      { label: "Docs", description: "The manual and the guide." },
      { label: "Samples", description: "The sample programs." },
    ],
  }];
  const mediumThenShortQs = [
    {
      question: BAR_MEDIUM,
      header: "Medium",
      multiSelect: false,
      options: [
        { label: "Install now", description: "The window closes and opens again." },
        { label: "Not now", description: "Nothing changes." },
      ],
    },
    {
      question: "Pick a size?",
      header: "Size",
      multiSelect: false,
      options: [{ label: "Small", description: "Compact" }, { label: "Large", description: "Spacious" }],
    },
  ];
  const cases = [
    ["2 long questions, 200 columns", BAR_TWO_LONG_QS, [1, 0], ["2", "1", "enter"], [BAR_SCREENS.claudeBar2qStart200, BAR_SCREENS.claudeBar2qQ2At200, BAR_SCREENS.claudeBar2qReview200]],
    ["2 long questions, 100 columns (4 lines each)", BAR_TWO_LONG_QS, [1, 0], ["2", "1", "enter"], [BAR_SCREENS.claudeBar2qStart100, BAR_SCREENS.claudeBar2qQ2At100, BAR_SCREENS.claudeBar2qReview100]],
    ["1 long multi-select, 100 columns", longMultiQs, [[0, 2]], ["1", "3", "tab", "enter"], [BAR_SCREENS.claudeBarMultiStart100, BAR_SCREENS.claudeBarMultiReview100]],
    ["1 barred line, then a question with no bar, 200 columns", mediumThenShortQs, [0, 1], ["1", "2", "enter"], [BAR_SCREENS.claudeBarMediumStart200, BAR_SCREENS.claudeBarMediumQ2At200, BAR_SCREENS.claudeBarMediumReview200]],
  ];

  for (const [label, questions, picks, expectedKeys, screens] of cases) {
    const snap = parseTranscript(claudePendingLines({ questions }));
    const card = snap.turns[0].items[0];
    const target = targetOf("claude");
    const keyCalls = [];
    let readIdx = 0;
    const out = await deliverQuestionAnswers({
      boundAddress: "t8",
      expectedInstanceKey: target.instanceKey,
      expectedSession: EXPECT,
      cardItemKey: card.itemKey,
      cardCallId: card.id,
      picks,
      readFresh: async () => ({ target, verifiedSession: SESSION, turns: snap.turns }),
      hcFn: async (args) => {
        if (args[0] === "read") {
          const text = screens[Math.min(readIdx, screens.length - 1)];
          readIdx += 1;
          return hcReadJson(text);
        }
        keyCalls.push(args);
        return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 1 }), stderr: "" };
      },
    });
    assert.equal(out.sent, true, label);
    assert.equal(readIdx, screens.length, `${label} reads each step`);
    assert.deepEqual(
      keyCalls,
      expectedKeys.map((k) => [
        "keys", "--json", "--if-blocked", "question", "--if-app", "claude-code", "--if-record", `desktop-chat=${SID}`, "--", "t8", k,
      ]),
      label,
    );
  }
});

test("Claude Code bar before an option row, on only some lines of a question text, on a Review answer line, or on a Pi screen is refused", async () => {
  const snap = parseTranscript(claudePendingLines({ questions: BAR_TWO_LONG_QS }));
  const card = snap.turns[0].items[0];
  const target = targetOf("claude");
  const start = BAR_SCREENS.claudeBar2qStart200;
  for (const [label, screenText] of [
    ["bar before option row 1", start.replace("❯ 1. Install now", "│ ❯ 1. Install now")],
    ["bar before option row 2", start.replace("  2. Not now", "│   2. Not now")],
    ["bar on only the first question line", start.replace("│ (all panes", "(all panes")],
  ]) {
    const keyCalls = [];
    const out = await deliverQuestionAnswers({
      boundAddress: "t8",
      expectedInstanceKey: target.instanceKey,
      expectedSession: EXPECT,
      cardItemKey: card.itemKey,
      cardCallId: card.id,
      picks: [1, 0],
      readFresh: async () => ({ target, verifiedSession: SESSION, turns: snap.turns }),
      hcFn: async (args) => {
        if (args[0] === "read") return hcReadJson(screenText);
        keyCalls.push(args);
        return { code: 0, stdout: "{}", stderr: "" };
      },
    });
    assert.notEqual(screenText, start, label);
    assert.equal(out.sent, false, label);
    assert.equal(out.stoppedMidSequence, false, label);
    assert.deepEqual(keyCalls, [], `${label} sends zero hc keys`);
  }

  const review = BAR_SCREENS.claudeBar2qReview200;
  const reviewStep = { kind: "review", picks: [1, 0] };
  for (const [label, screenText] of [
    ["bar before a Review answer line", review.replace("   → Not now", " │ → Not now")],
    ["bar on only the first line of a Review heading", review.replace(" │   window (all panes", "     window (all panes")],
  ]) {
    assert.notEqual(screenText, review, label);
    const res = verifyQuestionScreenStep({ harness: "claude", question: { questions: BAR_TWO_LONG_QS }, screenText, step: reviewStep });
    assert.equal(res.reason, "screen_review_mismatch", label);
  }

  // The bar is accepted for Claude Code only: the same bar on a Pi screen stays a mismatch.
  const piQs = [
    { question: "Pick a color?", header: "Color", multiSelect: false, options: [{ label: "Red", description: "Warm primary" }, { label: "Blue", description: "Cool primary" }] },
    { question: "Pick a size?", header: "Size", multiSelect: false, options: [{ label: "Small", description: "Compact" }, { label: "Medium", description: "Standard" }, { label: "Large", description: "Spacious" }] },
  ];
  const piBarred = REAL_SCREENS.pi2qStart.replace(" Pick a color?", "│ Pick a color?");
  assert.notEqual(piBarred, REAL_SCREENS.pi2qStart);
  assert.equal(verifyQuestionScreenStep({ harness: "pi", question: { questions: piQs }, screenText: REAL_SCREENS.pi2qStart }).ok, true);
  assert.equal(verifyQuestionScreenStep({ harness: "pi", question: { questions: piQs }, screenText: piBarred }).reason, "screen_question_mismatch");
});

// Dialog part of a real Claude Code 2.1.334 screen of the owner's pane while the chat view was shown:
// the terminal was 70 columns wide, and the question text takes 5 lines (tenant-pi ticket 485).
test("Claude Code question text of 5 lines in a 70-column terminal passes at the start, and 13 lines are refused", () => {
  const RULE_70 = "─".repeat(70);
  const questions = [
    {
      question: "[A] The capture of the last dialog did not run, so this dialog repeats it: a background command now reads the screen of this pane while the dialog is open. Its question text is wider than 80 cells, as in the dialogs that the card refused. Press Send answer in the card first, then tell me here what the card did?",
      header: "Card test 3",
      multiSelect: false,
      options: [
        { label: "The card showed the error", description: "The red line \"Could not confirm this dialog is at its start on screen\" came again, and you answered in the terminal." },
        { label: "The card sent the answers", description: "No error line came, and the dialog closed after Send answer." },
      ],
    },
    {
      question: "Pick a size?",
      header: "Capture",
      multiSelect: false,
      options: [{ label: "Yes", description: "Yes." }, { label: "No", description: "No." }],
    },
  ];
  const screen = (questionLines) => [
    RULE_70,
    "←  ☐ Card test 3  ☐ Capture  ✔ Submit  →",
    "",
    ...questionLines,
    "",
    "❯ 1. The card showed the error",
    "     The red line \"Could not confirm this dialog is at its start on",
    "     screen\" came again, and you answered in the terminal.",
    "  2. The card sent the answers",
    "     No error line came, and the dialog closed after Send answer.",
    "  3. Type something.",
    RULE_70,
    "  4. Chat about this",
    "",
    "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
  ].join("\n");
  const captured = [
    "│ [A] The capture of the last dialog did not run, so this dialog",
    "│ repeats it: a background command now reads the screen of this pane",
    "│ while the dialog is open. Its question text is wider than 80 cells,",
    "│ as in the dialogs that the card refused. Press Send answer in the",
    "│ card first, then tell me here what the card did?",
  ];
  const step = { kind: "question", questionIndex: 0 };
  assert.deepEqual(
    verifyQuestionScreenStep({ harness: "claude", question: { questions }, screenText: screen(captured), step }),
    { ok: true },
  );
  const words = questions[0].question.split(" ");
  const thirteen = Array.from({ length: 13 }, (_, i) => `│ ${words.slice(i * 5, i === 12 ? undefined : i * 5 + 5).join(" ")}`);
  assert.equal(thirteen.map((l) => l.slice(2)).join(" "), questions[0].question);
  assert.equal(
    verifyQuestionScreenStep({ harness: "claude", question: { questions }, screenText: screen(thirteen), step }).reason,
    "screen_unrecognized",
  );
});
