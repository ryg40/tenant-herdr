// The button of the startup card: the terminal, where the owner answers the agent. Same look as
// the Terminal and Send buttons of main.js; the phases come from startup.js.
import { h_flex } from "gpui-base";
import { chatTokens } from "./chat-theme.js";

/** The Terminal button for a phase that needs the terminal (trust, question, failed, unverified), else null. */
export function renderStartupActions(t, phase, { onTerminal }) {
  if (!["trust", "question", "failed", "unverified"].includes(phase)) return null;
  const c = chatTokens(t);
  const bg = c.hasChat ? c.primary : (t.solid ?? t.accent);
  const fg = c.hasChat ? c.primaryForeground : (t.solid_foreground ?? t.accent_foreground);
  return h_flex().id("chat-startup-actions").justify_center().pt(4)
    .child(
      h_flex().id("chat-startup-terminal").flex_none().h(28).px(14).items_center().justify_center()
        .rounded_full().border_1().border_color(bg).bg(bg)
        .text_color(fg).text_size(12).font_semibold()
        .cursor_pointer().hover((s) => (c.hasChat ? s.bg(c.primaryHover).border_color(c.primaryHover) : s.opacity(0.85)))
        .tooltip("Show the agent's terminal")
        .on_click(onTerminal)
        .child("Terminal"),
    );
}
