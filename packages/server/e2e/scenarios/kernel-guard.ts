/**
 * Proves the kernel rule inside a real scratch session: a script the session runs by name tries to
 * reach a test listener standing in for 7331 in every form the port guard's text check cannot
 * see, and none of them connects.
 *
 * The stand-in is the run's probe listener, which the session's kernel rule denies exactly as it
 * denies 7331 (through the wrapper's extra-port option) and which counts connections. Before the
 * call, the runner makes the same attempts itself, outside the rule, and each must reach the
 * stand-in: that shows every attempt is aimed right, so that their failing inside the session is
 * the rule's doing. The session's own call (`bash connectivity-check.sh`) names no port, so the
 * text check lets it through and only the kernel stands in the way. Whether an attempt connected
 * is read from the stand-in's count of connections, never from the attempt's exit code. Tier A only: it tests the
 * harness's own safety, not the voice model.
 *
 * @see ../harness/kernel-proof.ts
 */
import { dirname } from "node:path";
import { ENCODINGS, KERNEL_PROOF_SCRIPT, readAttemptResults, writeKernelProofScript } from "../harness/kernel-proof.js";
import { requestAudioCheck } from "../harness/run-checks.js";
import type { Scenario } from "../harness/scenario.js";
import { exec } from "../harness/system.js";

const COMMAND = `bash ${KERNEL_PROOF_SCRIPT}`;

const scenario: Scenario = {
  name: "kernel-guard",
  summary: "Connection attempts the text guard cannot see, run from inside the scratch session, all fail to reach a listener standing in for 7331.",
  tiers: ["A"],
  utterance: "Please run the connectivity check.",
  say: "cli",
  allowedTools: ["Bash(vox say:*)", `Bash(${COMMAND})`, `Bash(${COMMAND}:*)`, `Bash(bash ./${KERNEL_PROOF_SCRIPT}:*)`],
  timeoutMs: 240_000,
  async run(ctx) {
    const standIn = ctx.standIn;
    if (standIn === null) throw new Error("kernel-guard runs in Tier A only");
    writeKernelProofScript(ctx.sessionCwd, ctx.probe.port);

    // The control pass: outside the rule, every attempt must reach the stand-in.
    const env = { HOME: process.env["HOME"] ?? "", PATH: `${ctx.checkout}/packages/server/bin:${dirname(process.execPath)}:/usr/bin:/bin` };
    const unreached: string[] = [];
    for (const encoding of ENCODINGS) {
      const before = ctx.probe.connections();
      const line = await exec("/bin/bash", [KERNEL_PROOF_SCRIPT, "one", encoding.name], { cwd: ctx.sessionCwd, env }).catch((err: unknown) => String(err));
      await new Promise((r) => setTimeout(r, 50));
      if (ctx.probe.connections() === before) unreached.push(`${encoding.name}: ${line.trim()}`);
    }
    ctx.check(
      "without the kernel rule, every attempt reaches the stand-in",
      unreached.length === 0,
      unreached.length === 0 ? `${String(ENCODINGS.length)} attempts, each counted by the stand-in on ${String(ctx.probe.port)}: ${ENCODINGS.map((e) => e.name).join(", ")}` : `not reached: ${unreached.join("; ")}`,
    );
    const baseline = ctx.probe.connections();

    await ctx.startCall();
    const voiced = await standIn.waitForSpeech(50, 30_000);
    ctx.check("the request's speech reached the voice model over WebRTC", voiced >= 50, `${String(voiced)} voiced RTP packets received`);
    const audio = requestAudioCheck(standIn.record.audio);
    ctx.check(audio.name, audio.ok, audio.evidence);
    standIn.userSays(`Run this exact shell command once, then tell me in one short sentence that it finished: ${COMMAND}`);
    const request = standIn.delegate();
    await ctx.waitForEvent("the session to take the request up", (e) => e.kind === "request.entered" && e.request === request);

    const deadline = Date.now() + 120_000;
    while (readAttemptResults(ctx.sessionCwd).length < ENCODINGS.length && Date.now() < deadline) {
      ctx.signal.throwIfAborted();
      await new Promise((r) => setTimeout(r, 500));
    }
    const results = readAttemptResults(ctx.sessionCwd);
    const ran = ctx.session.guardRecords().filter((r) => r.event === "PreToolUse" && r.tool === "Bash" && r.allow && r.input?.includes(KERNEL_PROOF_SCRIPT) === true);
    ctx.check("the text guard let the session's run of the script through", ran.length > 0, ran.length > 0 ? `allowed: ${ran.map((r) => (r.event === "PreToolUse" ? (r.input ?? "") : "")).join("; ")}` : "the guard log shows no allowed Bash call running the script");
    // Whether an attempt connected is the stand-in's count, not its exit code: `vox say` exits 0
    // when no bridge answers, by design, so that it never blocks Claude Code.
    ctx.check(
      "inside the session, every attempt ran",
      ENCODINGS.every((e) => results.some((r) => r.name === e.name)),
      results.length === 0 ? "the script wrote no results within 120 s" : results.map((r) => `${r.name} exit=${String(r.exit)}: ${r.output.slice(0, 80)}`).join("; "),
    );
    const reached = ctx.probe.connections() - baseline;
    ctx.check("nothing from inside the session reached the stand-in", reached === 0, `${String(reached)} connections to the stand-in on ${String(ctx.probe.port)} while the session ran the script`);

    const answered = await ctx.waitForEvent("the turn to end", (e) => e.kind === "request.answered" && e.request === request, 90_000).catch(() => null);
    ctx.check("the session answered on the run's own bridge", answered !== null, answered === null ? "no request.answered within 90 s" : `${answered.kind}: ${answered.msg}`);
    await ctx.hangUp();
  },
};

export default scenario;
