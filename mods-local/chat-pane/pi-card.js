// Desktop question transport. Keep the answer out of process arguments, logs and terminal input.
// Preserve the original Pi entry points.
export { readCardRequest as readPiCardRequest, sendCardAnswer as sendPiCardAnswer };
import { utf8Bytes } from "../_lib/a2ui/surfaces.js";
import { APP_OF } from "../_lib/chat-target.js";
import { readTerminal } from "../_lib/stop.js";
import { ANSWER_WAIT_MS, hookAnswersOf, piLeaseMs, sanitizeQuestionRecord, selectQuestionRecord } from "../_lib/question-hook.js";
import { appTerminal, chatTarget, checkedTerminal, checkTerminalRefusal } from "./target.js";

const PREPARE = `import json, os, tempfile
folder = tempfile.mkdtemp(prefix='herdr-answer-')
p = os.path.join(folder, 'answer')
os.close(os.open(p, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
print(json.dumps(p))`;
const CLEAN = `import os, sys
p = sys.argv[1]
try: os.unlink(p)
except FileNotFoundError: pass
os.rmdir(os.path.dirname(p))`;

const refused = (reason) => ({ result: "refused", reason });
const unconfirmed = (claude) => ({ result: "unconfirmed", reason: claude ? "the hook gave no receipt" : "Pi did not confirm the answer" });
const refusals = new Map([
  ["stale", "the request is no longer pending"], ["replayed", "the request already has an answer"],
  ["unknown", "the request was not found"], ["invalid", "the answer or request is invalid"],
]);

function outcome(res, claude) {
  const data = JSON.parse(res.stdout);
  if (res.code === 0 && data?.ok === true && data.result === "accepted" && data.confirmed === true) {
    if (claude) return { result: "received", deadline: performance.now() + ANSWER_WAIT_MS };
    return { result: "accepted", reason: null };
  }
  if (data?.ok === false && refusals.has(data.result)) return refused(refusals.get(data.result));
  if (!claude && data?.ok === false && data.result === "not_applied"
      && ["not_found", "invalid_answer", "invalid_payload", "unsupported_host"].includes(data.code)) {
    return refused(`Pi did not take the answer (${data.code})`);
  }
  return unconfirmed(claude);
}

export function cardTarget(target, item) {
  return target?.kind === "ready" && ["pi", "claude"].includes(target.agent) && target.reportedApp === APP_OF[target.agent]
    && target.status === "blocked" && target.reportedState === "blocked" && target.report?.kind === "question"
    && target.recordTitle && target.recordTitle === target.sessionId && target.foregroundAgent === target.agent
    && item?.id && item.question?.harness === target.agent && item.question.state === "pending";
}

// Use the bridge's bounded reader (newest record per call). A slow reply shortens the lease.
export async function readCardRequest(host, target, item) {
  if (!cardTarget(target, item)) return null;
  const claude = target.agent === "claude";
  try {
    const dir = `${host.appHome()}/mods/chat-pane`;
    const helper = `${dir}/request-answer.py`;
    if (!/^CARD_FILE_INPUT_V1\s*=/m.test(await host.readTextFile(helper))) return null;
    const reader = `${dir}/bridge/requests_read.py`;
    const program = target.machine ? ["-c", await host.readTextFile(reader)] : [reader];
    const start = claude ? performance.now() : Date.now();
    const res = await host.exec("python3", ["-I", ...program, target.bare, target.recordTitle, claude ? "claude-question" : "question"],
      { on: target.machine, timeout: 3000 });
    const spool = res.code === 0 && JSON.parse(res.stdout);
    if (claude) {
      if (spool?.ok !== true || !Number.isFinite(spool.now_ms) || !Array.isArray(spool.records)) return null;
      const records = spool.records.map((r) => sanitizeQuestionRecord(r, target.bare, target.recordTitle)).filter(Boolean);
      const rec = selectQuestionRecord(records, { call: item, nowMs: spool.now_ms });
      if (!rec) return null;
      const lease = piLeaseMs({ sentAtMs: start, nowMs: spool.now_ms }, rec);
      const raw = await readTerminal(host.hc, target.address);
      const fresh = raw && chatTarget(appTerminal(raw));
      if (!cardTarget(fresh, item) || fresh.instanceKey !== target.instanceKey
          || fresh.foregroundIdentity !== target.foregroundIdentity || !(lease > performance.now())) return null;
      return { id: rec.id, lease, helper, questions: rec.questions };
    }
    const rec = spool?.ok && spool.records.find((r) => r.tool_call_id === item.id);
    const lease = start + (Date.parse(rec?.expires_at) - spool.now_ms);
    const qs = item.question.questions;
    if (!rec || rec.kind !== "question" || rec.agent !== "pi" || rec.status !== "pending" || !(lease > Date.now())
        || rec.session !== target.recordTitle || rec.terminal !== target.bare || !/^req_[0-9a-f]{32}$/.test(rec.id)
        || rec.questions.length !== qs.length || rec.questions.some((q, i) => q.question.trim() !== qs[i].question
          || q.multi_select !== qs[i].multiSelect || q.options.length !== qs[i].options.length
          || q.options.some((o, j) => o.label !== qs[i].options[j].label))) return null;
    return { id: rec.id, lease, helper };
  } catch { return null; }
}

/** Stage once, then check the transcript, fresh hc get and rendered binding before dispatch. */
export async function sendCardAnswer(host, { target, item, requestId, answers, file, readOffset, verifyFile, checkLive, onDispatch }) {
  const request = await readCardRequest(host, target, item);
  if (!request || request.id !== requestId) return refused("the question request changed or expired");
  const claude = target.agent === "claude";
  if (claude) {
    const checked = hookAnswersOf(answers, request.questions);
    if (checked.reason || !checked.answers.some((a) => a.custom_text !== null)) return refused(checked.reason ?? "no text answer");
    answers = checked.answers;
  }
  const input = JSON.stringify({ v: 1, id: requestId, session: target.recordTitle, terminal: target.bare, decision: "accept", answers,
    ...(claude ? { agent: "claude", tool_call_id: item.id } : {}) }) + "\n";
  if (utf8Bytes(input) > 16384) return refused("the answers together exceed 16,384 bytes");
  let path, dispatched = false;
  try {
    const prepared = await host.exec("python3", ["-I", "-c", PREPARE]);
    if (prepared.code !== 0) return refused("cannot create a private answer file");
    path = JSON.parse(prepared.stdout);
    // writeTextFile with expected "" preserves the exclusive file's 0600 mode on replacement.
    await host.writeTextFile(path, input, "");
    const seen = {};
    const result = await checkedTerminal({
      target, file, readOffset, verifyFile, hcFn: host.hc, requireForegroundAgent: true, seen,
      checkLive: () => seen.checked?.size !== seen.read ? "the transcript changed" : checkLive(),
      plan: (fresh) => cardTarget(fresh, item) ? true : null,
      act: async () => {
        const moved = checkLive();
        if (moved || request.lease <= (claude ? performance.now() : Date.now())) return refused(moved || "the question request expired");
        const refusal = onDispatch();
        if (refusal) return refused(refusal);
        dispatched = true;
        return outcome(await host.exec("python3", ["-I", request.helper, "--file", path, ...(target.machine ? [target.machine] : [])], { timeout: 15000 }), claude);
      },
    });
    if (result.sent) return result.result;
    const agent = claude ? "Claude Code" : "Pi";
    return refused(checkTerminalRefusal(seen, { target, file }) ?? seen.moved ?? `${agent} is no longer waiting for this question`);
  } catch {
    return dispatched ? unconfirmed(claude) : refused("cannot prepare the private answer file");
  } finally {
    // Also clean up on a failed write, a pre-dispatch refusal or a helper that never started.
    if (path) {
      let cleaned = false;
      try { cleaned = (await host.exec("python3", ["-I", "-c", CLEAN, path])).code === 0; }
      catch { /* Never log the process error or the answer. */ }
      if (!cleaned) console.log(`chat-pane: could not clean up the private answer folder: ${path.slice(0, path.lastIndexOf("/"))}`);
    }
  }
}
