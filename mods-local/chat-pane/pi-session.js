// Loaded only by Pi's Desktop Chat row (-e). A child OSC record leaves Pi's
// working/blocked/idle root record alone. Pi replaces the session even on /new.
// It also loads the question publisher (pi-requests.js) of the chat bridge.
import publishPiRequests from "./pi-requests.js";

export default function reportChatSession(pi) {
  const report = (fields) => process.stdout.write(`\x1b]7501;id=desktop-chat:${fields}\x1b\\`);
  const b64 = (value) => Buffer.from(value, "utf8").toString("base64");
  pi.on("session_start", (_event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    const path = ctx.sessionManager.getSessionFile();
    if (id && path) report(`state=idle:app=pi:title=${b64(id)}:msg=${b64(path)}`);
    else report("state=clear");
  });
  pi.on("session_shutdown", () => { report("state=clear"); });
  try { publishPiRequests(pi); } catch { /* the questions stay terminal-only */ }
}
