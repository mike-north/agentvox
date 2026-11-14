/**
 * Runs local, read-only replay subjects and a style-blind judge against private handoffs. The
 * source, responses, blind mapping and judge output stay in scratch; stdout holds progress
 * and error categories only. Sessions are nonpersistent and have no live bridge or writable tools.
 */
import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Handoff } from "./handoff-sample.js";

/** Removes the expiring voice reply token from the alternative presentations. */
export function removeReplyToken(text: string): string {
  return text.split("\n").filter((line) => !line.startsWith("Reply token for this call:")).join("\n");
}

/** The envelope's quoted conversation, in source order, without its delivery instructions. */
function quotedTurns(envelope: string): string {
  const lines = removeReplyToken(envelope).split("\n");
  const start = lines.findIndex((line) => line.startsWith("[agentvox · request "));
  const end = lines.findIndex((line) => line.startsWith("Reply for voice"));
  return lines.slice(start < 0 ? 0 : start + 1, end < 0 ? undefined : end).join("\n");
}

/** The original reply instructions, without a stale call token. */
function replyInstruction(envelope: string): string {
  return removeReplyToken(envelope).split("\n").find((line) => line.startsWith("Reply for voice")) ?? "";
}

/** A one-prompt approximation of ordered transcript feed followed by a request to act. */
export function composeFeed(envelope: string): string {
  return `Conversation feed, in order:\n${quotedTurns(envelope)}\n\nAct now on the user's request.\n${replyInstruction(envelope)}`;
}

/** A brief followed by the unchanged source turns. */
export function composeBriefed(brief: string, envelope: string): string {
  return `Handoff brief: ${brief}\n\nUser and voice agent's exact words:\n${quotedTurns(envelope)}\n\n${replyInstruction(envelope)}`;
}

/** A repeatable permutation whose mapping is kept outside the judge's prompt. */
export function shuffleWithSeed<T>(items: readonly T[], seed: number): T[] {
  const output = [...items];
  let state = seed >>> 0;
  for (let i = output.length - 1; i > 0; i -= 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = state % (i + 1);
    const a = output[i];
    const b = output[j];
    if (a !== undefined && b !== undefined) { output[i] = b; output[j] = a; }
  }
  return output;
}

/** A completed noninteractive invocation's result, kept only in the private run directory. */
interface Result { readonly result: string; readonly is_error: boolean; readonly duration_ms?: number; readonly total_cost_usd?: number; readonly usage?: unknown }
/** A saved result records real wall-clock time separately from the CLI's reported duration. */
interface Receipt { readonly elapsedMs: number; readonly response: Result }

/** A stable file name for one handoff without embedding its private content or identifier. */
function sampleName(index: number): string { return String(index + 1).padStart(3, "0"); }

/** The caller chooses the replay configuration instead of embedding a local preference. */
export function replayModel(env: NodeJS.ProcessEnv): string {
  const value = env["VOX_REPLAY_MODEL"];
  if (!value?.trim()) throw new Error("set VOX_REPLAY_MODEL");
  return value;
}

/** Runs a tool without ever forwarding its stdout or stderr to the parent terminal. */
async function runToFile(command: string, args: readonly string[], cwd: string, input: string | null, out: string, err: string, env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    const stdout = createWriteStream(out, { mode: 0o600 });
    const stderr = createWriteStream(err, { mode: 0o600 });
    child.stdout.pipe(stdout);
    child.stderr.pipe(stderr);
    child.on("error", reject);
    child.on("close", (code) => {
      void Promise.all([
        new Promise<void>((done) => { if (stdout.writableFinished) done(); else stdout.once("finish", done); }),
        new Promise<void>((done) => { if (stderr.writableFinished) done(); else stderr.once("finish", done); }),
      ]).then(() => { resolveRun(code ?? 1); }, reject);
    });
    child.stdin.end(input ?? "");
  });
}

/** The runner's immutable paths and parent environment. */
interface Context { readonly root: string; readonly output: string; readonly home: string; readonly environment: NodeJS.ProcessEnv }

/**
 * Each evaluation is a fresh, nonpersistent process under the bridge-denying kernel rule. The wrapper
 * uses the real home to protect its sockets; only after the rule applies does the child receive
 * the temporary home. Failures name the stage and never expose response text.
 */
async function ask(ctx: Context, cwd: string, stem: string, prompt: string): Promise<Receipt> {
  const jsonPath = join(ctx.output, `${stem}.json`);
  const receiptPath = join(ctx.output, `${stem}.receipt.json`);
  if (existsSync(receiptPath)) return JSON.parse(readFileSync(receiptPath, "utf8")) as Receipt;
  writeFileSync(join(ctx.output, `${stem}.started`), "started\n", { mode: 0o600 });
  const start = Date.now();
  const args = [join(ctx.root, "scripts/test-sandboxed.sh"), "env", `HOME=${ctx.home}`, "VOX_PORT=47997", "VOX_LOG_TRANSCRIPT=off", "claude", "-p", "--model", replayModel(ctx.environment), "--setting-sources", "", "--strict-mcp-config", "--permission-mode", "plan", "--tools", stem.endsWith("-brief") || stem.endsWith("-judge") ? "" : "Read,Grep,Glob", "--allowedTools", "Read Grep Glob", "--disallowedTools", "Bash Edit Write", "--permission-prompts", "none", "--no-session-persistence", "--output-format", "json"];
  const code = await runToFile("bash", args, cwd, prompt, jsonPath, join(ctx.output, `${stem}.stderr`), { ...ctx.environment, VOX_TEST_GUARD_AGENT_SESSION: "1" });
  if (code !== 0) throw new Error(`${stem}: Claude exited ${String(code)}; details remain in scratch`);
  const response = JSON.parse(readFileSync(jsonPath, "utf8")) as Result;
  if (response.is_error || typeof response.result !== "string" || response.result.trim() === "") throw new Error(`${stem}: Claude returned no usable result; details remain in scratch`);
  const receipt = { elapsedMs: Date.now() - start, response };
  writeFileSync(receiptPath, JSON.stringify(receipt), { mode: 0o600 });
  return receipt;
}

/** Read-only git metadata; a command failure is reported without its potentially sensitive output. */
async function git(ctx: Context, args: readonly string[], stem: string): Promise<string> {
  const out = join(ctx.output, `${stem}.gitout`);
  const code = await runToFile("git", args, ctx.root, null, out, join(ctx.output, `${stem}.giterr`), ctx.environment);
  if (code !== 0) throw new Error(`${stem}: git exited ${String(code)}`);
  return readFileSync(out, "utf8").trim();
}

/** Produces one locally isolated replay and one fresh, blinded judge for its three plans. */
async function replayOne(ctx: Context, handoff: Handoff, index: number): Promise<void> {
  const name = sampleName(index);
  const finalFile = join(ctx.output, `${name}.judged.json`);
  if (existsSync(finalFile)) return;
  const handover = handoff.events.find((event) => event["kind"] === "request.handed-over");
  if (typeof handover?.["ts"] !== "string") throw new Error(`${name}: missing handoff time`);
  const commit = await git(ctx, ["rev-list", "-1", `--before=${handover["ts"]}`, "origin/main"], `${name}-revision`);
  if (!/^[a-f0-9]{40}$/u.test(commit)) throw new Error(`${name}: no earlier origin/main commit`);
  const checkout = join(ctx.output, "worktrees", name);
  if (!existsSync(checkout)) await git(ctx, ["worktree", "add", "--detach", checkout, commit], `${name}-add`);
  try {
    const briefPrompt = `Write one short neutral handoff brief of the request in the text below. Use only what is in the text; do not infer later outcomes, invent authorization, or quote the reply token. State the requested action and material constraints. Return only the brief.\n\n${removeReplyToken(handoff.envelope)}`;
    const brief = await ask(ctx, checkout, `${name}-brief`, briefPrompt);
    const prompts = [handoff.envelope, composeFeed(handoff.envelope), composeBriefed(brief.response.result.trim(), handoff.envelope)];
    const plans: Receipt[] = [];
    // Independent subjects do not share state or coordinate; each is a fresh process.
    for (let i = 0; i < prompts.length; i += 1) {
      const prompt = prompts[i];
      if (prompt === undefined) throw new Error(`${name}: missing presentation`);
      plans.push(await ask(ctx, checkout, `${name}-plan-${String(i)}`, prompt));
    }
    const order = shuffleWithSeed([0, 1, 2], index + 3929);
    const candidates = order.map((original, i) => `Candidate ${String(i + 1)}:\n${plans[original]?.response.result ?? ""}`).join("\n\n");
    const judgePrompt = `You are an independent blind evaluator. The original spoken exchange follows, then three anonymized proposed plans, in random order. Do not infer or guess the presentation styles. Score each against the source only: correct if the proposed plan targets the right thing, proposes the requested action, preserves material constraints, and invents neither facts nor authority; incorrect for a wrong action or material omission; indeterminate when the source or plan does not allow judgment. Count distinct clarifying questions in each plan. Return JSON only as {"candidates":[{"candidate":1,"correctness":"correct|incorrect|indeterminate","questions":0,"reason":"short explanation"},...]} with exactly three entries. Do not reproduce source text in reasons.\n\nOriginal:\n${removeReplyToken(handoff.envelope)}\n\n${candidates}`;
    const judge = await ask(ctx, checkout, `${name}-judge`, judgePrompt);
    writeFileSync(finalFile, JSON.stringify({ order, briefMs: brief.elapsedMs, planMs: plans.map((plan) => plan.elapsedMs), judge: judge.response.result, commit }, null, 2), { mode: 0o600 });
    process.stdout.write(`sample ${name}: 3 subjects and blind judge finished\n`);
  } finally {
    await git(ctx, ["worktree", "remove", "--force", checkout], `${name}-remove`);
  }
}

/** Runs the approved sample, retaining checkpoints and private results if interrupted. */
async function main(): Promise<void> {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
  const output = join(root, "scratch/handoff-replay");
  const home = process.env["VOX_REPLAY_HOME"] ?? join(root, "scratch/replay-auth-home");
  mkdirSync(output, { recursive: true, mode: 0o700 });
  if (!existsSync(join(home, ".claude/.credentials.json"))) throw new Error("scratch authentication is missing");
  const environment: NodeJS.ProcessEnv = { ...process.env, HOME: homedir(), VOX_PORT: "47997", VOX_LOG_TRANSCRIPT: "off" };
  delete environment["CLAUDE_CONFIG_DIR"];
  const ctx: Context = { root, output, home, environment };
  const sample = JSON.parse(readFileSync(join(root, "scratch/handoff-sample.json"), "utf8")) as Handoff[];
  if (sample.length === 0) throw new Error("the sample is empty");
  const from = Math.max(0, Number(process.env["VOX_REPLAY_FROM"] ?? "0"));
  const until = Math.min(sample.length, Number(process.env["VOX_REPLAY_UNTIL"] ?? String(sample.length)));
  for (let i = from; i < until; i += 1) {
    const handoff = sample[i];
    if (handoff !== undefined) await replayOne(ctx, handoff, i);
  }
  process.stdout.write(`replay shard ${String(from + 1)}-${String(until)} finished\n`);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "unknown";
    const safe = /^\d{3}[^:]*: (?:missing handoff time|no earlier origin\/main commit|missing presentation|git exited \d+|Claude exited \d+; details remain in scratch|Claude returned no usable result; details remain in scratch)$/u.test(message) ? message : error instanceof Error ? error.name : "unknown";
    process.stderr.write(`replay stopped: ${safe}\n`);
    process.exitCode = 1;
  });
}
