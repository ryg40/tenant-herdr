// Shared by the chat reader and the launch menu. Keep host and target lookup out of this file.
export function chatAgentKind(key) {
  switch (String(key ?? "").toLowerCase()) {
    case "claude": case "claude-code": return "claude";
    case "pi": case "pi-bolt": case "pi-coding-agent": return "pi";
    default: return null;
  }
}
