import { errorMonitor, once } from "node:events";

const GRACE_MS = 10_000;
const KILL_MS = 5_000;

// Does nothing for a child that never started or that ended.
async function signalAndWait(child, signal, ms) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const ended = once(child, "exit", { signal: AbortSignal.timeout(ms) });
  child.kill(signal);
  await ended;
}

/**
 * The child processes of a test that write below its folder until their exit. `end` stops each one that still runs
 * and waits for its exit, so that the folder can go. It never waits for ever: a child that survives SIGKILL is an error.
 * With `term`, a child first gets SIGTERM and time to stop its own children.
 */
export function trackChildren({ term = false } = {}) {
  const running = new Set();
  const endOne = async (child) => {
    const stopped = term && await signalAndWait(child, "SIGTERM", GRACE_MS).then(() => true, () => false);
    if (!stopped) await signalAndWait(child, "SIGKILL", KILL_MS);
    running.delete(child);
  };
  return {
    add(child) {
      running.add(child);
      // errorMonitor sees a failed start and leaves the error to the test.
      for (const event of ["exit", errorMonitor]) child.once(event, () => running.delete(child));
      return child;
    },
    async end() {
      // A child can start while another one ends.
      while (running.size) await Promise.all([...running].map(endOne));
    },
  };
}
