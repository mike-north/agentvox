/**
 * The bridge's shared redaction pass: strips every secret shape the bridge handles from a value
 * before the value reaches a diagnostic sink or becomes an excerpt for call setup. Shape-based
 * redaction runs at each sink. Provider errors also need literal credential redaction before the
 * call site hands them to the sinks. OpenAI start failures allow only status and validated type
 * and code identifiers at the source. Provider message and param fields are discarded before sink
 * redaction.
 *
 * What it removes: OpenAI key and project-id shapes (including their named environment
 * assignments), AWS access key ids, GitHub tokens, the signing parameters of a presigned URL, a
 * mailbox link's `#m=` fragment (it carries the link's key), the user and password in a URL,
 * assignments to an upper-case name ending in `_TOKEN`, `_SECRET`, `_PASSWORD` or `_KEY`, a call's
 * reply token (`vrt_…`), and anything under a secret-bearing field name (`token`, `link`, `key`,
 * `secret`, …); an SDP body becomes its byte length. An authorization or cookie header takes the
 * rest of its line and any folded lines with it, so other text on that line is lost. What it keeps:
 * everything else, including the user's name, which is not a secret.
 *
 * It can hide ordinary text beside a secret, so it must not word a command the user is asked to
 * approve (see `claude/hooks-receiver.ts`).
 *
 * It never modifies its input and never throws on a value it does not recognise.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-observability-design.md (§3.2, "Redaction")
 * @see https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
 * @see https://www.rfc-editor.org/rfc/rfc8866 (SDP)
 * @see ../../../../docs/superpowers/specs/2026-11-09-reply-token.md (the token's shape)
 */
import { REPLY_TOKEN_IN_TEXT } from "@agtvox/contracts";

/** Redacts exact configured credentials from provider strings before they reach any sink. */
export function providerErrorRedactor(apiKey: string, projectId: string | null): (value: unknown) => string {
  const markers = new Map<string, string>();
  if (apiKey !== "") markers.set(apiKey, "[redacted:openai-key]");
  if (projectId !== null && projectId !== "") markers.set(projectId, "[redacted:openai-project]");
  if (markers.size === 0) return (value) => String(value);
  const patterns = [...markers.keys()]
    .sort((left, right) => right.length - left.length)
    .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(patterns.join("|"), "g");
  return (value) => String(value).replace(pattern, (secret) => markers.get(secret) ?? "[redacted]");
}

/** A string-level rewrite: every match of `pattern` is replaced by `replacement`. */
interface StringRule {
  readonly pattern: RegExp;
  readonly replacement: string;
}

/** The start of a credential header, through its colon; what follows may be secret. */
const CREDENTIAL_HEADER_NAME = /\b(?:(?:Proxy-)?Authorization|(?:Set-)?Cookie)\\?["']?[ \t]*:/gi;

/** What stands in for a credential header and its value. */
const CREDENTIAL_HEADER_MARKER = "[redacted:credential-header]";

/** Names whose assigned value is a secret, by the ending such names conventionally carry. */
const SECRET_ASSIGNMENT_NAME = String.raw`\b(?:OPENAI_PROJECT_ID|[A-Z][A-Z0-9_]*_(?:TOKEN|SECRET|PASSWORD|KEY))\\?["']?`;

/** A value an earlier pass already replaced, which must not be widened by a later one. */
const NOT_YET_REDACTED = String.raw`(?!\[redacted[\]:])`;

/** One quoted or escaped part of a shell word. */
const QUOTED_PART = String.raw`"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|\\.`;

/**
 * An assigned value: an escaped quoted string, or one whole shell word, whose quoted parts may hold
 * spaces and escaped quotes. A quote that never closes takes the rest of the line. After a quoted
 * part, JSON punctuation ends the value, so the object around a quoted field survives.
 */
const ASSIGNED_VALUE =
  String.raw`(?:\\"(?:\\\\(?:\\.|[^\r\n])|(?!\\")[^\r\n])*(?:\\")?` +
  String.raw`|(?:[^\s"'\\]+|${QUOTED_PART})(?:${QUOTED_PART}|[^\s"'\\,}\]])*(?:["'][^\r\n]*)?` +
  String.raw`|["'][^\r\n]*)`;

/**
 * Rules for free text whose match may run past the secret: a credential header hides the rest of
 * its line, and an assigned value runs to whitespace or its closing quote.
 */
const GREEDY_RULES: readonly StringRule[] = [
  // Any parameter in a credential header may be secret. Quotes do not end the value, and a
  // folded continuation is still part of the header.
  { pattern: new RegExp(String.raw`${CREDENTIAL_HEADER_NAME.source}[^\r\n]*(?:\r?\n[ \t][^\r\n]*)*`, "gi"), replacement: CREDENTIAL_HEADER_MARKER },
  {
    pattern: new RegExp(
      String.raw`(${SECRET_ASSIGNMENT_NAME}[ \t]*[=:][ \t]*)${NOT_YET_REDACTED}${ASSIGNED_VALUE}`,
      "g",
    ),
    replacement: "$1[redacted]",
  },
];

/**
 * Secret shapes found inside any text (messages, URLs, commands, error strings). Applied in order;
 * the presigned-URL rule runs before the bare key rule so a whole credential parameter is replaced.
 */
const SECRET_SHAPES: readonly StringRule[] = [
  // Presigned URL signing parameters (SigV4 query-string auth). The value runs to the next `&`,
  // fragment or delimiter; `X-Amz-Expires`, `X-Amz-Date` and the like are not secret and stay.
  { pattern: /(X-Amz-(?:Signature|Credential|Security-Token))=[^&#\s"'<>;|()`$\\]*/g, replacement: "$1=[redacted]" },
  // A mailbox link's fragment is `#m=<version>.<id>.<key>`: the key opens the mailbox.
  { pattern: /#m=[^\s"'&<>;|()`$\\/]+/g, replacement: "#m=[redacted]" },
  // The user and password in a URL. The last `@` before the path ends them, since an unescaped one
  // may stand in the password.
  { pattern: /:\/\/[^\s/?#"':@]*:[^\s/?#"']*@/g, replacement: "://[redacted]@" },
  // A masked OpenAI key, as OpenAI's own error text echoes one (`sk-proj-****…abcd`, `sk-...abcd`):
  // its visible head and tail are still part of the key. The head is bounded because `sk-` can
  // repeat inside it, and an unbounded one would be rescanned from every repeat.
  { pattern: /\bsk-[A-Za-z0-9_-]{0,200}(?:\*+|\.{2,}|…)[A-Za-z0-9_*.…-]*/g, replacement: "[redacted:openai-key]" },
  // OpenAI API keys (`sk-…`, `sk-proj-…`).
  { pattern: /\bsk-[A-Za-z0-9_-]{16,}/g, replacement: "[redacted:openai-key]" },
  // GitHub tokens: classic, OAuth, user, server and refresh tokens, and fine-grained ones. A
  // server token may hold a dotted JWT.
  { pattern: /(?<![A-Za-z0-9])(?:gh[pousr]_|github_pat_)[A-Za-z0-9_.-]{16,}/g, replacement: "[redacted:github-token]" },
  // OpenAI project ids (`proj_…`). Provider errors may embed one inside another identifier.
  { pattern: /proj_[A-Za-z0-9_-]+/g, replacement: "[redacted:openai-project]" },
  // A call's reply token: whoever reads it can speak into that call.
  { pattern: REPLY_TOKEN_IN_TEXT, replacement: "[redacted:reply-token]" },
  // AWS access key ids (long-term `AKIA…`, temporary `ASIA…`).
  { pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replacement: "[redacted:aws-key]" },
];

/**
 * Field names whose string or object values are secrets wholesale: a messaging token, a minted
 * remote link, a mailbox key, an API key. Matched against the whole name (any case) or its last
 * camelCase or snake_case word (`messagingToken`, `remoteLink`, `api_key`), so `monkey` is not
 * caught. Numbers and booleans under these names carry no secret and pass through.
 */
const SECRET_FIELD_WHOLE = /^(?:token|link|key|apikey|api_key|openaiProjectId|openai_project_id|secret|password|(?:proxy-)?authorization|(?:set-)?cookie|credentials?)$/i;
const SECRET_FIELD_SUFFIX = /(?:[a-z0-9](?:Token|Link|Key|Secret|Password|Credentials?)|_(?:token|link|key|secret|password|credentials?))$/;

function isSecretField(name: string): boolean {
  return SECRET_FIELD_WHOLE.test(name) || SECRET_FIELD_SUFFIX.test(name);
}

/** Field names whose string values are SDP bodies, whatever their shape. */
const SDP_FIELD = /sdp/i;

/** A session description always starts with its version line (RFC 8866 §5.1). */
const SDP_BODY = /^v=0\r?\n/;

const REDACTED = "[redacted]";

/** Returns `value` with every secret it holds replaced; the input is left untouched. */
export function redact(value: string): string;
export function redact(value: unknown): unknown;
export function redact(value: unknown): unknown {
  return redactValue(value, new Set());
}

function redactValue(value: unknown, ancestors: Set<object>): unknown {
  if (typeof value === "string") return redactString(value);
  if (typeof value !== "object" || value === null) return value;
  if (ancestors.has(value)) return "[circular]";
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
  if (ArrayBuffer.isView(value)) return `[${String(value.byteLength)} bytes]`;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map((item: unknown) => redactValue(item, ancestors));
    if (value instanceof Error) return { name: value.name, message: redactString(value.message) };
    const out: Record<string, unknown> = {};
    for (const [name, field] of Object.entries(value)) {
      out[name] = redactField(name, field, ancestors);
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

function redactField(name: string, field: unknown, ancestors: Set<object>): unknown {
  const isSecretShaped = typeof field === "string" || (typeof field === "object" && field !== null);
  if (isSecretShaped && isSecretField(name)) return REDACTED;
  if (typeof field === "string" && SDP_FIELD.test(name)) return sdpSummary(field);
  return redactValue(field, ancestors);
}

function redactString(text: string): string {
  if (SDP_BODY.test(text)) return sdpSummary(text);
  let out = text;
  for (const rule of [...GREEDY_RULES, ...SECRET_SHAPES]) out = out.replace(rule.pattern, rule.replacement);
  return out;
}

/** An SDP body names the caller's network candidates and keys; only its size is logged. */
function sdpSummary(sdp: string): string {
  return `[sdp ${String(Buffer.byteLength(sdp, "utf8"))} bytes]`;
}
