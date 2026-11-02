// Q2-Q5 spike: drive a thread that an open Codex TUI holds on a shared app-server.
//
//   node spike.mjs [--url ws://127.0.0.1:7788] [--thread ID] [--tmux voxspike:codex:tui]
//                  <step> [args]
//   steps:
//     post "text"           Q2/Q3  turn/start as the user, stream deltas, wait for turn/completed
//     steer "text"          Q2     turn/steer into the running turn (needs a running turn)
//     interrupt "text"      Q4     turn/start a long task, then turn/interrupt after first delta
//     approve allow|deny    Q5     turn/start a command needing approval; answer the server request
//     watch [seconds]              just print notifications (e.g. while typing in the TUI)
//
// The thread is picked from thread/loaded/list unless --thread is given. Every
// notification is echoed to stderr; TUI snapshots (tmux capture-pane) go to
// stdout so the transcript is self-contained evidence. Throwaway spike code.

import { execFileSync } from "node:child_process";
import { connect } from "./client.mjs";

const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf(name);
  if (i < 0) return dflt;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v;
};
const threadOpt = opt("--thread");
const tmuxTarget = opt("--tmux", "voxspike:codex:tui"); // "<socket-name>:<session>:<window>"
opt("--url"); // consumed by client.mjs via process.argv
const [step, ...rest] = argv;

function snapshot(label) {
  const [sockName, ...t] = tmuxTarget.split(":");
  try {
    const out = execFileSync("tmux", ["-L", sockName, "capture-pane", "-p", "-t", t.join(":")], {
      encoding: "utf8",
    });
    const lines = out
      .split("\n")
      .filter((l) => l.trim())
      .slice(-14);
    console.log(`\n--- TUI snapshot: ${label} ---\n${lines.join("\n")}\n--- end snapshot ---\n`);
  } catch (e) {
    console.log(`(no tmux snapshot: ${e.message})`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (t) => ({ type: "text", text: t, text_elements: [] });

const approvalMode = step === "approve" ? (rest[0] ?? "allow") : null;

const client = await connect({
  log: (...a) => console.error("[rpc]", ...a),
  onServerRequest: async (method, params) => {
    console.log(`SERVER REQUEST ${method}: ${JSON.stringify(params)}`);
    await sleep(3000); // give the TUI time to render its own prompt, if it gets one
    snapshot(`while ${method} is pending`);
    if (method === "item/commandExecution/requestApproval") {
      if (approvalMode === "tui") {
        // The user answers in the terminal instead; watch what this client sees.
        const [sockName, ...t] = tmuxTarget.split(":");
        const resolved = client.waitFor(
          (m, p) => m === "serverRequest/resolved" && p.threadId === params.threadId,
          30_000,
          "serverRequest/resolved",
        );
        execFileSync("tmux", ["-L", sockName, "send-keys", "-t", t.join(":"), "y"]);
        console.log(`pressed 'y' in the TUI; waiting for serverRequest/resolved`);
        const r = await resolved;
        console.log(
          `saw ${r.method} ${JSON.stringify(r.params)}; now answering late with decline to see what the server does`,
        );
        return { decision: "decline" };
      }
      const decision = approvalMode === "deny" ? "decline" : "accept";
      console.log(`answering ${method} with ${JSON.stringify({ decision })}`);
      return { decision };
    }
    if (method === "item/fileChange/requestApproval") {
      return { decision: approvalMode === "deny" ? "decline" : "accept" };
    }
    throw new Error(`unhandled server request ${method}`);
  },
});

client.onNotification((method, params) => {
  const short =
    method === "item/agentMessage/delta"
      ? JSON.stringify(params.delta)
      : JSON.stringify(params).slice(0, 220);
  console.error(`[notif] ${method} ${short}`);
});

await client.initialize("vox-spike");

let threadId = threadOpt;
if (!threadId) {
  const loaded = await client.request("thread/loaded/list", {});
  threadId = loaded.data[0];
  if (!threadId)
    throw new Error("no loaded thread on this app-server; open a TUI with --remote first");
}
console.log(`thread: ${threadId}`);

// Finding: a TUI thread that has not completed a turn yet is "loaded" but has
// no rollout on disk, and thread/resume rejects it. turn/start on the loaded id
// still works, so resume is optional for an already-loaded thread.
try {
  const resumed = await client.request("thread/resume", { threadId });
  console.log(
    `thread/resume -> status=${JSON.stringify(resumed.thread.status)} turns=${resumed.thread.turns.length} ` +
      `approvalPolicy=${JSON.stringify(resumed.approvalPolicy)} approvalsReviewer=${resumed.approvalsReviewer} ` +
      `model=${resumed.model} cwd=${resumed.cwd}`,
  );
} catch (e) {
  console.log(`thread/resume failed (continuing without it): ${e.message}`);
}

async function runTurn(input, extra = {}, { afterFirstDelta } = {}) {
  let turnId = null;
  let sawDelta = false;
  const deltas = [];
  const done = client.waitFor(
    (m, p) =>
      m === "turn/completed" && p.threadId === threadId && (!turnId || p.turn.id === turnId),
    180_000,
    "turn/completed",
  );
  const offDelta = client.onNotification((m, p) => {
    if (m === "item/agentMessage/delta" && p.threadId === threadId) {
      deltas.push(p.delta);
      if (!sawDelta) {
        sawDelta = true;
        afterFirstDelta?.(turnId);
      }
    }
  });
  const started = await client.request("turn/start", { threadId, input: [text(input)], ...extra });
  turnId = started.turn.id;
  console.log(`turn/start -> turnId=${turnId} status=${started.turn.status}`);
  await sleep(1500);
  snapshot("just after turn/start");
  const { params } = await done;
  offDelta();
  console.log(
    `turn/completed -> status=${params.turn.status} items=${params.turn.items.map((i) => i.type).join(",")}`,
  );
  console.log(`agent text (from deltas): ${JSON.stringify(deltas.join(""))}`);
  await sleep(1000);
  snapshot("after turn/completed");
  return { turnId, status: params.turn.status };
}

switch (step) {
  case "post": {
    await runTurn(rest[0] ?? "Reply with exactly the single word: pong");
    break;
  }
  case "steer": {
    const loaded = await client
      .request("thread/read", { threadId, includeTurns: true })
      .catch(() => null);
    const running = loaded?.thread?.turns?.find((t) => t.status === "inProgress");
    if (!running)
      throw new Error("no running turn to steer into; start a long task in the TUI first");
    const r = await client.request("turn/steer", {
      threadId,
      input: [text(rest[0] ?? "Also say: steered")],
      expectedTurnId: running.id,
    });
    console.log(`turn/steer -> ${JSON.stringify(r)}`);
    await sleep(2000);
    snapshot("after turn/steer");
    break;
  }
  case "interrupt": {
    await runTurn(
      rest[0] ?? "Count slowly from 1 to 300, one number per line, no commentary.",
      {},
      {
        afterFirstDelta: async (turnId) => {
          await sleep(1500);
          console.log(`sending turn/interrupt for ${turnId}`);
          const r = await client.request("turn/interrupt", { threadId, turnId });
          console.log(`turn/interrupt -> ${JSON.stringify(r)}`);
        },
      },
    );
    break;
  }
  case "approve": {
    await runTurn(
      // Finding: under approvalPolicy "untrusted", read-only commands on the
      // built-in trusted list (uname, ls, cat...) run without any approval
      // request, so the probe command has to write a file.
      rest[1] ??
        "Run exactly this shell command and report its output: printf 'vox-spike\\n' > approval-test.txt && cat approval-test.txt. Do not do anything else.",
      { approvalPolicy: "untrusted", approvalsReviewer: "user" },
    );
    break;
  }
  case "watch": {
    const secs = Number(rest[0] ?? 30);
    console.log(`watching notifications for ${secs}s (type in the TUI now)`);
    await sleep(secs * 1000);
    break;
  }
  default:
    console.error("unknown step", step);
    process.exit(2);
}

client.close();
process.exit(0);
