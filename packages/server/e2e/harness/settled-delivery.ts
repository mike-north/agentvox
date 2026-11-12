/** Scratch-session framing and transport for comparing conversation delivery with request delivery. */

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

/** Retain the request identity and reply contract while taking the words from the delivered context. */
export function actSignal(envelope: string, sequence: number): string {
  const lines = envelope.split("\n");
  const header = lines[0];
  if (!header?.startsWith("[agentvox · request ")) throw new Error("missing request header");
  return [header, `Act on the user's request in context sequence ${String(sequence)}.`, ...lines.filter((line) => line.startsWith("Reply for voice") || line.startsWith("Reply token for this call:"))].join("\n");
}

/** Modify only the disposable plugin copy, refusing a host shape the probe does not understand. */
export function patchScratchPlugin(source: string, queueDir: string): string {
  const submit = "$.prompt.submit({ text: request.text, asUser: true })";
  const start = '  on("session.start", async ($, e, next) => {';
  if (source.split(submit).length !== 2 || source.split(start).length !== 2) throw new Error("unexpected scratch plugin shape");
  const signal = `((text: string): string => { const lines = text.split("\\n"); return [lines[0], "Act on the user's request in context sequence " + String(probeNext - 1) + ".", ...lines.filter((line) => line.startsWith("Reply for voice") || line.startsWith("Reply token for this call:"))].join("\\n"); })(request.text)`;
  const queue = JSON.stringify(queueDir);
  const reader = `\n    let probeNext = 0;\n    let probeReading = false;\n    let tokenMeasured = false;\n    const readProbe = async (): Promise<void> => {\n      if (probeReading) return;\n      probeReading = true;\n      try {\n        if (probeNext >= 2 && !tokenMeasured) {\n          const sample = await $.process.run(["cat", ${queue} + "/token-rows"]);\n          if (sample.exitCode === 0) {\n            tokenMeasured = true;\n            const model = await $.session.model();\n            const base = "Reply OK.\\n";\n            const before = await $.model.complete({ model, prompt: base, maxTokens: 32, effort: "low", timeoutMs: 30000 });\n            const after = await $.model.complete({ model, prompt: base + sample.stdout, maxTokens: 32, effort: "low", timeoutMs: 30000 });\n            const count = (usage: typeof before.usage): number => usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens;\n            const result = count(before.usage) > 0 && count(after.usage) > 0 ? { before: count(before.usage), after: count(after.usage) } : { error: "token count unavailable" };\n            await $.process.run(["sh", "-c", 'printf "%s" "$1" > "$2"', "sh", JSON.stringify(result), ${queue} + "/token-result"]);\n          }\n        }\n        const name = String(probeNext);\n        const file = ${queue} + "/row-" + name;\n        const row = await $.process.run(["cat", file]);\n        if (row.exitCode !== 0) return;\n        const stored = await $.session.append({ message: { type: "user", content: [{ type: "text", text: row.stdout }] } });\n        if (stored.deny !== undefined || stored.message?.content?.[0]?.type !== "text" || stored.message.content[0].text !== row.stdout) return;\n        probeNext += 1;\n        await $.process.run(["touch", ${queue} + "/ack-" + name]);\n      } finally { probeReading = false; }\n    };\n    $.clock.every(200, () => { void readProbe(); });\n`;
  return source.replace(submit, `$.prompt.submit({ text: ${signal}, asUser: true })`).replace(start, `${start}${reader}`);
}
