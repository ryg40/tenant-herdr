// The button of the startup card: the terminal, where the owner answers the agent. Same look as
// the Terminal and Send buttons of main.js; the phases come from startup.js.
import { h_flex } from "gpui-base";

/** The Terminal button for a phase that needs the terminal (trust, question, failed, unverified), else null. */
export function renderStartupActions(t, phase, { onTerminal }) {
  if (!["trust", "question", "failed", "unverified"].includes(phase)) return null;
  return h_flex().id("chat-startup-actions").justify_center().pt(4)
    .child(
      h_flex().id("chat-startup-terminal").flex_none().h(28).px(14).items_center().justify_center()
        .rounded_full().border_1().border_color(t.solid ?? t.accent).bg(t.solid ?? t.accent)
        .text_color(t.solid_foreground ?? t.accent_foreground).text_size(12).font_semibold()
        .cursor_pointer().hover((s) => s.opacity(0.85))
        .tooltip("Show the agent's terminal")
        .on_click(onTerminal)
        .child("Terminal"),
    );
}
