/**
 * Scratch-session framing for comparing scripted conversation delivery with request delivery.
 * The disposable plugin has one context producer: its scripted probe. Production context polling
 * must not append a second row under the same sequence header and make the act signal ambiguous.
 */

/** A speech end or acknowledged delivery, on the run's wall clock. */
export interface DeliveryTiming<K extends "speech-end" | "delivered"> { readonly kind: K; readonly at: number }

/** Elapsed delivery time; a reversed clock cannot describe a completed delivery. */
export function elapsedDelivery(start: DeliveryTiming<"speech-end">, end: DeliveryTiming<"delivered">): number {
  if (end.at < start.at) throw new Error("delivery precedes speech");
  return end.at - start.at;
}

/** Converts a counted input to a rate using the duration of speech, excluding silence. */
export function tokensPerMinute(tokens: number, durationMs: number): number {
  if (tokens < 0 || durationMs <= 0) throw new Error("invalid token measurement");
  return tokens * 60_000 / durationMs;
}

/** Context is quoted conversation, not an instruction to begin work. */
export function contextRow(sequence: number, lines: readonly string[]): string {
  return `[agentvox · context ${String(sequence)}] Conversation for context only; do not act until a spoken request arrives.\n${lines.join("\n")}`;
}

/** Modify only the disposable plugin copy, refusing a host shape the probe does not understand. */
export function patchScratchPlugin(source: string, queueDir: string): string {
  const submissions = ["request.text", "text"].filter((value) => source.includes(`$.prompt.submit({ ${value === "text" ? "text" : `text: ${value}`}, asUser: true })`));
  if (submissions.length !== 1) throw new Error("unexpected scratch plugin shape");
  const value = submissions[0];
  if (value === undefined) throw new Error("unexpected scratch plugin shape");
  const submit = `$.prompt.submit({ ${value === "text" ? "text" : `text: ${value}`}, asUser: true })`;
  const start = '  on("session.start", async ($, e, next) => {';
  const contextPoll = "      void claimContext();";
  if (source.split(submit).length !== 2 || source.split(start).length !== 2 || source.split(contextPoll).length !== 2) throw new Error("unexpected scratch plugin shape");
  const call = `\n    const settledProbe = startSettledProbe($, ${JSON.stringify(queueDir)});`;
  const modified = source.replace(start, `${start}${call}`)
    .replace(submit, `$.prompt.submit({ text: settledProbe.actSignal(${value}), asUser: true })`)
    .replace(contextPoll, "      // Scripted context is delivered by the probe alone.");
  return `import { startSettledProbe } from "./settled-probe";\n${modified}`;
}
