/**
 * HTTP endpoints the plugin's hooks POST to (through `scripts/bridge-hook.sh`) (Stop, PostToolUse, PermissionRequest,
 * Notification, UserPromptSubmit), converted into {@link ClaudeEvent}s for the Claude Code adapter
 * (`adapter.ts`), which translates them for the delegation router. UserPromptSubmit says a turn is
 * under way and, for a prompt that carries a spoken request's envelope tag, that the request
 * entered the session.
 *
 * Hooks fire in *every* Claude Code session where the plugin is enabled (with a user-scope install,
 * every session of that user), so each
 * endpoint first checks that the payload's `session_id` belongs to the bound session and silently
 * acknowledges everything else. Payloads are validated defensively: a malformed or unexpected
 * payload must never produce an error response that Claude Code would surface to the user. That
 * holds for a payload over the router's body cap too: it is discarded unread and acknowledged,
 * never refused with 413, and the loss is logged once so it can be diagnosed.
 *
 * Every hook that is read, from any session, is also reported through `onHookReceived` once its
 * reply is sent (a held PermissionRequest once its hold starts), so diagnosing a session that
 * sends no hooks never waits on the hook path. A payload over the body cap is not read, so it is
 * not reported.
 *
 * Only PermissionRequest holds its HTTP response open (to wait for a spoken verdict); every other
 * hook is acknowledged immediately. When this receiver's deadline settles a held request with no
 * decision, or the client closes it before it was answered, that is reported as
 * `permission_withdrawn`. The adapter forgets the hold and the router stops waiting for a verdict
 * nobody needs. Answering the
 * terminal dialog first did not close the held request when it was recorded with `http` hooks on
 * Claude Code 2.1.317 (the hook stayed open until this receiver's own hold ran out); it has not
 * been re-recorded with the command hooks that run now. The adapter is correct in both orders: if
 * the client closes the request on the dialog answer, `permission_withdrawn` arrives first; if it
 * stays open, the call runs and its PostToolUse follows, so both hooks carry a
 * {@link toolCallKey} that lets the adapter match the two.
 *
 * @see https://code.claude.com/docs/en/hooks
 */
import { isRecord } from "../util/record.js";
import { oneLine, truncate } from "../util/text.js";
import { randomInt } from "node:crypto";
import type { ServerResponse } from "node:http";
import { basename, dirname } from "node:path";
import { sendJson, type Handler, type RouteOptions, type Router } from "../http/router.js";
import { delegationIdOfPrompt } from "./envelope.js";
import type { ClaudeEvent } from "./events.js";
import type { HookName } from "../observability/event-types.js";
import type { EventSink } from "../observability/events.js";
import { redact } from "../observability/redact.js";
import { maskReplyTokens, type PermissionDecision } from "@agtvox/contracts";

/** Default time a PermissionRequest response is held awaiting a voice verdict. */
export const DEFAULT_PERMISSION_HOLD_MS = 60_000;

/** Max characters of a command/pattern/query included in a one-line summary. */
const SUMMARY_MAX_CHARS = 60;

/** Only the start of a typed request can be retained as topic context for a future call. */
const WORK_PROMPT_MAX_CHARS = 240;

/**
 * Alphabet for permission request ids: a-z without `l` (visually ambiguous with `i`/`1` and
 * easy to mishear when spoken).
 */
const REQUEST_ID_ALPHABET = "abcdefghijkmnopqrstuvwxyz";
const REQUEST_ID_LENGTH = 5;

/** Collaborators the hook endpoints need; supplied by the server wiring (and fakes in tests). */
export interface HookRouteDeps {
  /**
   * True when `sessionId` is the session this server is bound to. `cwd` is the payload's working
   * directory (null when absent), which lets a bound session whose id is unknown be recognised.
   */
  isBoundSession(sessionId: string, cwd: string | null): boolean;
  /** Receives every event from the bound session. Must not throw; failures are contained. */
  onEvent(event: ClaudeEvent): void;
  /** How long to hold a PermissionRequest response before falling through. */
  permissionHoldMs?: number;
  /** Records what the receiver itself observed, such as a hook payload too large to read. */
  emit?: EventSink;
  /**
   * Told of every hook payload that was read, after its reply: which endpoint, the payload's
   * `session_id` (null when it names none or is not a JSON object) and whether that is the bound
   * session. Failures are contained, like {@link onEvent}'s.
   */
  onHookReceived?: (hook: HookName, sessionId: string | null, bound: boolean) => void;
}

type JsonObject = Record<string, unknown>;

function str(obj: JsonObject, key: string): string | null {
  const value = obj[key];
  return typeof value === "string" ? value : null;
}

/** Generates a short, speakable correlation id for a pending permission request. */
export function generateRequestId(): string {
  let id = "";
  for (let i = 0; i < REQUEST_ID_LENGTH; i++) {
    id += REQUEST_ID_ALPHABET.charAt(randomInt(REQUEST_ID_ALPHABET.length));
  }
  return id;
}

/** Last directory plus file name, e.g. `/a/b/src/foo.ts` -> `src/foo.ts`. */
function shortPath(raw: string, hide: Hide): string {
  const path = hide(raw);
  const parent = basename(dirname(path));
  const name = basename(path);
  return parent === "" || parent === "." || parent === "/" || parent === name ? name : `${parent}/${name}`;
}

/**
 * Longest tool name a summary or description names. Tool names come from the payload, and an MCP
 * server chooses its own, so a name is bounded like any other text from outside the bridge.
 */
const TOOL_NAME_MAX_CHARS = 64;

/**
 * Deepest container nesting accepted when deriving a tool call key. Hook bodies are byte-bounded,
 * but nesting depth is an independent limit needed to keep normalization within the JavaScript
 * stack; legitimate tool inputs are far shallower than this boundary.
 */
const TOOL_CALL_KEY_MAX_DEPTH = 100;

/** Hides what must not leave the bridge from a tool's input, before any cut that could split it. */
type Hide = (text: string) => string;

/**
 * How each wording hides secrets. A question the user approves masks reply tokens only: credential
 * redaction can take the command around the credential with it, and the user would then approve
 * something they were not told about. A finished step is background, so losing text is harmless.
 */
const HIDE: Record<Tense, Hide> = {
  present: maskReplyTokens,
  past: (text) => redact(maskReplyTokens(text)),
};

/**
 * `text` as one line of at most `max` characters, without control or format characters. Hiding
 * comes first: a cut that lands inside a secret would leave its start in the line, where a pass
 * applied later no longer finds it.
 */
function summaryLine(text: string, hide: Hide, max = SUMMARY_MAX_CHARS): string {
  return truncate(oneLine(hide(text), true), max);
}

/** The start of a typed prompt as the work brief quotes it: background, so redaction may be greedy. */
function promptExcerpt(prompt: string): string {
  return summaryLine(prompt, HIDE.past, WORK_PROMPT_MAX_CHARS);
}

/**
 * A slash command as a prompt carries it, typed (`/name args`) or expanded. A command's name has
 * no further slash or dot, so a prompt that opens with a path (`/src/login.ts crashes`) is not one.
 */
const COMMAND_PROMPT = /^\s*(?:\/(?<typed>[A-Za-z0-9][\w:-]*)(?=\s|$)|<command-(?:name|message)>\s*\/?(?<expanded>[\w:-]*))/u;

/** Commands that place or move a call. They carry on the work under way. */
const CALL_COMMANDS: ReadonlySet<string> = new Set(["vox", "agentvox:vox", "agentvox:link"]);

/** Prompts the session received from a program: task and system notices and peers. */
const PROGRAM_PROMPT = /^\s*(?:<(?:task-notification|system-reminder)>|Another Claude session sent a message:)/u;

/** A bridge row's tag opening any line, since another session's relay may wrap the row. */
const BRIDGE_ROW = /^\s*\[agentvox · /mu;

/** What a prompt says about the user's work: new words, a command in place of them, or nothing. */
function workInPrompt(prompt: string, fromSystem: boolean): { readonly userPrompt?: string; readonly userCommand?: true } {
  if (fromSystem || PROGRAM_PROMPT.test(prompt) || BRIDGE_ROW.test(prompt)) return {};
  const command = COMMAND_PROMPT.exec(prompt)?.groups;
  if (command !== undefined) return CALL_COMMANDS.has(command["typed"] ?? command["expanded"] ?? "") ? {} : { userCommand: true };
  const userPrompt = promptExcerpt(prompt);
  return userPrompt === "" ? {} : { userPrompt };
}

function urlHost(value: string, hide: Hide): string {
  try {
    return new URL(value).host;
  } catch {
    return summaryLine(value, hide);
  }
}

type Tense = "past" | "present";

/** Verb phrases per tense, so one table drives both notifications and permission prompts. */
const VERBS = {
  edit: { past: "edited", present: "edit" },
  read: { past: "read", present: "read" },
  run: { past: "ran", present: "run" },
  search: { past: "searched for", present: "search for" },
  lookup: { past: "looked up", present: "look up" },
  delegate: { past: "delegated to a subagent", present: "delegate to a subagent" },
  use: { past: "used", present: "use" },
} as const;

function describe(toolName: string, toolInput: unknown, tense: Tense): string {
  const input = isRecord(toolInput) ? toolInput : {};
  const hide = HIDE[tense];
  const verb = (key: keyof typeof VERBS): string => VERBS[key][tense];
  switch (toolName) {
    case "Edit":
    case "Write":
    case "MultiEdit":
    case "NotebookEdit": {
      const path = str(input, "file_path") ?? str(input, "notebook_path");
      return path === null ? `${verb("edit")} a file` : `${verb("edit")} ${shortPath(path, hide)}`;
    }
    case "Read": {
      const path = str(input, "file_path");
      return path === null ? `${verb("read")} a file` : `${verb("read")} ${shortPath(path, hide)}`;
    }
    case "Bash": {
      const command = str(input, "command");
      return command === null ? `${verb("run")} a command` : `${verb("run")} \`${summaryLine(command, hide)}\``;
    }
    case "Grep":
    case "Glob": {
      const pattern = str(input, "pattern");
      return pattern === null ? verb("search") : `${verb("search")} ${summaryLine(pattern, hide)}`;
    }
    case "WebFetch": {
      const url = str(input, "url");
      return url === null ? `${verb("lookup")} a web page` : `${verb("lookup")} ${urlHost(url, hide)}`;
    }
    case "WebSearch": {
      const query = str(input, "query");
      return query === null ? `${verb("lookup")} the web` : `${verb("lookup")} ${summaryLine(query, hide)}`;
    }
    case "Agent":
    case "Task":
      return verb("delegate");
    default: {
      if (toolName.startsWith("mcp__")) {
        const [, server, ...tool] = toolName.split("__");
        if (server !== undefined && tool.length > 0) return `${verb("use")} ${summaryLine(`${server} ${tool.join("__")}`, hide, TOOL_NAME_MAX_CHARS)}`;
      }
      return `${verb("use")} ${summaryLine(toolName, hide, TOOL_NAME_MAX_CHARS)}`;
    }
  }
}

/** One-line, past-tense summary of a completed tool call, e.g. "edited src/foo.ts". */
export function summarizeToolUse(toolName: string, toolInput: unknown): string {
  return describe(toolName, toolInput, "past");
}

/** One-line, present-tense description of a requested tool call, e.g. "run `pnpm test`". */
export function describeToolRequest(toolName: string, toolInput: unknown): string {
  return describe(toolName, toolInput, "present");
}

/**
 * Identifies one tool call across hooks: the tool's name and its input, serialized with object
 * keys sorted. Claude Code sends the same `tool_input` in a call's PermissionRequest and in its
 * PostToolUse, so the two carry equal keys; two calls with identical input are indistinguishable,
 * which costs at most a hold released to the terminal early.
 *
 * @see ../../test/fixtures/agent/README.md (the recordings this relies on)
 */
export function toolCallKey(toolName: string, toolInput: unknown): string {
  return JSON.stringify([toolName, canonical(toolInput)]);
}

/**
 * `value` with every object's keys in sorted order, so equal inputs serialize equally. Throws
 * when nested containers exceed {@link TOOL_CALL_KEY_MAX_DEPTH}, making untrusted input unusable
 * before it can exhaust the JavaScript stack.
 */
function canonical(value: unknown, depth = 0): unknown {
  if (Array.isArray(value)) {
    if (depth >= TOOL_CALL_KEY_MAX_DEPTH) throw new RangeError("tool input exceeds maximum nesting depth");
    return value.map((item) => canonical(item, depth + 1));
  }
  if (!isRecord(value)) return value;
  if (depth >= TOOL_CALL_KEY_MAX_DEPTH) throw new RangeError("tool input exceeds maximum nesting depth");
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key], depth + 1)]),
  );
}

/** The JSON body that tells Claude Code how a held PermissionRequest was decided. */
export function permissionResponseBody(decision: PermissionDecision): JsonObject {
  switch (decision.behavior) {
    case "allow":
      return { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } };
    case "deny":
      return {
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: { behavior: "deny", message: decision.message },
        },
      };
    case "passthrough":
      return {};
  }
}

/**
 * Reads the body as a JSON object and applies the bound-session filter. A body that is not JSON
 * is acknowledged like any other payload the bridge cannot use: an error status would surface in
 * Claude Code as a hook failure. A payload that is not the bound session's is acknowledged here
 * and then reported as an unbound arrival.
 */
async function readBoundPayload(
  hook: HookName,
  ctx: Parameters<Handler>[2],
  res: ServerResponse,
  deps: HookRouteDeps,
): Promise<{ payload: JsonObject; sessionId: string } | null> {
  let body: unknown;
  try {
    body = await ctx.json();
  } catch {
    body = undefined;
  }
  const sessionId = isRecord(body) ? str(body, "session_id") : null;
  if (!isRecord(body) || sessionId === null || !deps.isBoundSession(sessionId, str(body, "cwd"))) {
    sendJson(res, 200, {});
    reportArrival(deps, hook, sessionId, false);
    return null;
  }
  return { payload: body, sessionId };
}

/** Tells the arrival observer about a hook, containing its failures: a hook ack must never fail. */
function reportArrival(deps: HookRouteDeps, hook: HookName, sessionId: string | null, bound: boolean): void {
  try {
    deps.onHookReceived?.(hook, sessionId, bound);
  } catch {
    // Reporting is diagnostics only; the hook has already been acknowledged.
  }
}

/** Delivers an event to the consumer, containing its failures: a hook ack must never fail. */
function containedEmit(deps: HookRouteDeps, event: ClaudeEvent): void {
  try {
    deps.onEvent(event);
  } catch {
    // The consumer owns its own error reporting; the hook has already been acknowledged.
  }
}

/**
 * Builds a handler for hooks that are observed and acknowledged immediately. Acknowledgment and
 * arrival reporting precede event conversion, because input unusable as an event is still a
 * successfully delivered hook.
 */
function observeHandler(
  hook: HookName,
  deps: HookRouteDeps,
  toEvent: (payload: JsonObject, sessionId: string) => ClaudeEvent | null,
): Handler {
  return async (_req, res, ctx) => {
    const bound = await readBoundPayload(hook, ctx, res, deps);
    if (bound === null) return;
    sendJson(res, 200, {});
    reportArrival(deps, hook, bound.sessionId, true);
    try {
      const event = toEvent(bound.payload, bound.sessionId);
      if (event) containedEmit(deps, event);
    } catch {
      return;
    }
  };
}

function permissionHandler(deps: HookRouteDeps): Handler {
  const holdMs = deps.permissionHoldMs ?? DEFAULT_PERMISSION_HOLD_MS;
  return async (_req, res, ctx) => {
    const bound = await readBoundPayload("permission-request", ctx, res, deps);
    if (bound === null) return;
    const toolName = str(bound.payload, "tool_name");
    if (toolName === null) {
      sendJson(res, 200, {});
      reportArrival(deps, "permission-request", bound.sessionId, true);
      return;
    }
    // The response is held for a verdict, so the arrival is reported as the hold starts.
    reportArrival(deps, "permission-request", bound.sessionId, true);

    const requestId = generateRequestId();
    let answered = false;
    const timer = setTimeout(() => {
      if (answer({ behavior: "passthrough" })) {
        containedEmit(deps, { kind: "permission_withdrawn", sessionId: bound.sessionId, requestId, terminalPrompt: true });
      }
    }, holdMs);
    /** Answers the held response exactly once and reports whether this call settled it. */
    function answer(decision: PermissionDecision): boolean {
      if (answered) return false;
      answered = true;
      clearTimeout(timer);
      sendJson(res, 200, permissionResponseBody(decision));
      return true;
    }
    // The client went away before an answer (hook timeout or session exit): nothing left to
    // answer, and the router must stop waiting for a verdict.
    res.on("close", () => {
      if (answered) return;
      answered = true;
      clearTimeout(timer);
      containedEmit(deps, { kind: "permission_withdrawn", sessionId: bound.sessionId, requestId });
    });

    const toolInput = bound.payload["tool_input"];
    try {
      deps.onEvent({
        kind: "permission_request",
        sessionId: bound.sessionId,
        requestId,
        toolName,
        description: describeToolRequest(toolName, toolInput),
        callKey: toolCallKey(toolName, toolInput),
        resolve: answer,
      });
    } catch {
      answer({ behavior: "passthrough" });
    }
  };
}

/**
 * The route policy every hook endpoint registers with: a payload over the body cap is
 * acknowledged like any other payload the bridge cannot use. The bridge logs the first such loss
 * and stays quiet about the rest, since one oversized payload is a sign worth reading and a
 * stream of them is noise.
 */
function acknowledgeOversizedHookPayloads(deps: HookRouteDeps): RouteOptions {
  let reported = false;
  return {
    onOversizedBody: (res) => {
      sendJson(res, 200, {});
      if (reported) return;
      reported = true;
      deps.emit?.({
        level: "warn",
        src: "hooks",
        kind: "hooks.payload-dropped",
        msg: "a hook payload over the request body cap was discarded unread; later ones are discarded silently",
        data: {},
      });
    },
  };
}

/**
 * Registers `POST /hooks/{stop,post-tool-use,permission-request,notification,user-prompt-submit}`
 * on `router`. Payloads from unbound sessions, with missing required fields, or over the body cap
 * are acknowledged with `{}` and produce no event.
 */
export function registerHookRoutes(router: Router, deps: HookRouteDeps): void {
  const policy = acknowledgeOversizedHookPayloads(deps);
  router.on(
    "POST",
    "/hooks/user-prompt-submit",
    observeHandler("user-prompt-submit", deps, (p, sessionId) => {
      const prompt = str(p, "prompt");
      if (prompt === null) return null;
      const requestId = delegationIdOfPrompt(prompt);
      // Relayed requests get their original words from the request record.
      const work = requestId === null ? workInPrompt(prompt, p["source"] === "system") : {};
      return { kind: "prompt_submitted", sessionId, requestId, ...work };
    }),
    policy,
  );
  router.on(
    "POST",
    "/hooks/stop",
    observeHandler("stop", deps, (p, sessionId) => ({
      kind: "stop",
      sessionId,
      lastAssistantMessage: str(p, "last_assistant_message") ?? "",
      stopHookActive: p["stop_hook_active"] === true,
    })),
    policy,
  );
  router.on(
    "POST",
    "/hooks/post-tool-use",
    observeHandler("post-tool-use", deps, (p, sessionId) => {
      const toolName = str(p, "tool_name");
      if (toolName === null) return null;
      return {
        kind: "tool_used",
        sessionId,
        toolName,
        summary: summarizeToolUse(toolName, p["tool_input"]),
        callKey: toolCallKey(toolName, p["tool_input"]),
        // Claude Code adds `agent_id` to a tool hook that fires inside a subagent or in-process
        // teammate; `agent_type` alone (a session started with `--agent`) is the session's own
        // thread, and an empty id names no agent.
        bySubagent: (str(p, "agent_id") ?? "") !== "",
      };
    }),
    policy,
  );
  router.on(
    "POST",
    "/hooks/notification",
    observeHandler("notification", deps, (p, sessionId) => {
      const message = str(p, "message");
      if (message === null) return null;
      return {
        kind: "notification",
        sessionId,
        notificationType: str(p, "notification_type") ?? "unknown",
        message,
      };
    }),
    policy,
  );
  router.on("POST", "/hooks/permission-request", permissionHandler(deps), policy);
}
