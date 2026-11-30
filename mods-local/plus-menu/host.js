import { runResult } from "herdr";

// The window runs the command and gives its reply, the one `herdr-app do` prints.
export async function appCommand(command, args) {
  const reply = await runResult(command, args);
  if (!reply || typeof reply !== "object" || reply.error) {
    throw new Error(reply?.error || `No confirmed ${command} reply. Check the tab before starting again.`);
  }
  return reply;
}
