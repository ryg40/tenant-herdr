// A Ctrl-clicked http(s) link in a terminal loads in the browser block.
// A link handler has no view: it runs the command `browser.link:<url>`, and
// the host hands `link:<url>` to nextCommand() of each shown copy. The
// address travels in the command, one command per click; nothing is stored.
// It passes the link to the next handler (at the end, the system browser)
// when the address is not one that the block loads (`linkAddress`:
// credentials, a space, another scheme), and when no live browser view takes
// the command. The window decides which copies are shown and loaded (a
// block, a stack's header, a float, a pane of the shown tab): runResult()
// gives `{ ok: true }` only when one of them got the command. In a build
// without the `servo` feature the view does not load, and it gives an error.
import { runResult } from "herdr";
import { LINK, linkAddress } from "./address.js";

export async function handleLink({ link }) {
  const url = link?.kind === "url" ? linkAddress(link.url) : null;
  if (!url) return "pass";
  try {
    const res = await runResult(`browser.${LINK}${url}`);
    return res?.ok === true ? "handled" : "pass";
  } catch {
    return "pass";
  }
}
