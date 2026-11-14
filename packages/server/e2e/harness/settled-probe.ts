/**
 * Scratch-plugin transport for the scripted conversation comparison. It appends rows in order,
 * acknowledges only the row the host actually stored, and turns a request into a sequence signal.
 * The queue is private to one test session; it is not a production delivery mechanism.
 */

/** The input counts returned by one session request, including cache activity. */
interface InputUsage {
  readonly input_tokens: number;
  readonly cache_read_input_tokens: number;
  readonly cache_creation_input_tokens: number;
}

/** The host operations the scratch probe uses; checked against the host in the plugin test. */
export interface ProbeHost {
  readonly fs: {
    readonly exists: (path: string) => Promise<boolean>;
    readonly read: (path: string) => Promise<string>;
    readonly write: (path: string, text: string) => Promise<void>;
  };
  readonly clock: { readonly every: (ms: number, fn: () => void) => { readonly cancel: () => void } };
  readonly session: {
    readonly model: () => Promise<string>;
    readonly append: (args: { readonly message: { readonly type: "user"; readonly content: { readonly type: "text"; readonly text: string }[] } }) => Promise<unknown>;
  };
  readonly model: {
    readonly complete: (args: { readonly model: string; readonly prompt: string; readonly maxTokens: number; readonly effort: "low"; readonly timeoutMs: number }) => Promise<{ readonly usage: InputUsage }>;
  };
}

/** Whether the append's returned row contains the text that was offered. */
function storedText(result: unknown, text: string): boolean {
  if (typeof result !== "object" || result === null || !("message" in result) || result.message === undefined) return false;
  const message = result.message;
  if (typeof message !== "object" || message === null || !("content" in message) || !Array.isArray(message.content)) return false;
  const first: unknown = message.content[0];
  return typeof first === "object" && first !== null && "type" in first && first.type === "text" && "text" in first && first.text === text;
}

/** Counts all input tokens, whether uncached, cache-read or cache-written. */
function inputTokens(usage: InputUsage): number {
  return usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens;
}

/** Starts ordered polling and returns the request framing used by this scratch session. */
export function startSettledProbe($: ProbeHost, queueDir: string): { readonly poll: () => Promise<void>; readonly actSignal: (envelope: string) => string } {
  let next = 0;
  let reading = false;
  let measured = false;
  const poll = async (): Promise<void> => {
    if (reading) return;
    reading = true;
    try {
      const samplePath = `${queueDir}/token-rows`;
      if (next >= 2 && !measured && await $.fs.exists(samplePath)) {
        measured = true;
        const sample = await $.fs.read(samplePath);
        const model = await $.session.model();
        const base = "Reply OK.\n";
        const before = await $.model.complete({ model, prompt: base, maxTokens: 32, effort: "low", timeoutMs: 30_000 });
        const after = await $.model.complete({ model, prompt: base + sample, maxTokens: 32, effort: "low", timeoutMs: 30_000 });
        const first = inputTokens(before.usage);
        const second = inputTokens(after.usage);
        await $.fs.write(`${queueDir}/token-result`, JSON.stringify(first > 0 && second > 0 ? { before: first, after: second } : { error: "token count unavailable" }));
      }
      const name = String(next);
      const rowPath = `${queueDir}/row-${name}`;
      if (!await $.fs.exists(rowPath)) return;
      const row = await $.fs.read(rowPath);
      const result = await $.session.append({ message: { type: "user", content: [{ type: "text", text: row }] } });
      if (!storedText(result, row)) return;
      next += 1;
      await $.fs.write(`${queueDir}/ack-${name}`, "stored\n");
    } finally {
      reading = false;
    }
  };
  $.clock.every(200, () => { void poll().catch(() => undefined); });
  return {
    poll,
    actSignal: (envelope) => {
      const lines = envelope.split("\n");
      const header = lines[0];
      if (!header?.startsWith("[agentvox · request ") || next === 0) throw new Error("request has no delivered context");
      return [header, `Act on the user's request in context sequence ${String(next - 1)}.`, ...lines.filter((line) => line.startsWith("Reply for voice") || line.startsWith("Reply token for this call:"))].join("\n");
    },
  };
}
