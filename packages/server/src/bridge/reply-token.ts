/**
 * The live call's reply token: minted when a call becomes the bridge's live call, checked on every
 * `say`, retired when that call ends, is replaced, or the bridge is bound to another session. Each
 * mint is counted: the count ({@link ReplyTokens.generation}) is the token's public, non-secret
 * name, so a plugin can tell its session holds an old token without ever seeing the new one. Holding it is how a
 * `say` shows it came through the bound session's main-agent context (it is handed only there),
 * so the bridge speaks only says that carry it.
 *
 * Responsible for the token's lifetime and comparison only. Who receives it (the call-start row and
 * the request envelope) and where a refusal is answered belong to the server and the adapter. The
 * token is never logged, published in surface state, put in a notice or sent to the page or the
 * voice model; this class exposes it only through {@link ReplyTokens.current}, for those handoffs.
 *
 * It proves possession, not identity: whoever reads the token from the conversation can use it
 * until the call ends.
 * @see ../../../../docs/superpowers/specs/2026-11-09-reply-token.md
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { REPLY_TOKEN_BYTES, REPLY_TOKEN_PATTERN, REPLY_TOKEN_PREFIX } from "@agtvox/contracts";

/** A fresh token: the prefix and 24 random bytes spelled in base64url (32 characters). */
export function mintReplyToken(): string {
  return `${REPLY_TOKEN_PREFIX}${randomBytes(REPLY_TOKEN_BYTES).toString("base64url")}`;
}

export class ReplyTokens {
  readonly #mint: () => string;
  #current: string | null = null;
  #minted = 0;

  constructor(mint: () => string = mintReplyToken) {
    this.#mint = mint;
  }

  /** The live call's token, or null while no call is live. Only the handoffs read it. */
  get current(): string | null {
    return this.#current;
  }

  /**
   * How many tokens this bridge run has minted: the current token's number while one is live,
   * the last one's after it is retired. Never the token, and nothing can be learned of it from this.
   */
  get generation(): number {
    return this.#minted;
  }

  /** A call became the live call: it gets a new token, and any earlier one stops working. */
  begin(): string {
    this.#current = this.#mint();
    this.#minted += 1;
    return this.#current;
  }

  /** The call ended, was replaced or the bridge was bound to another session: no token works until the next one. */
  retire(): void {
    this.#current = null;
  }

  /**
   * Whether `candidate` is the live call's token. Missing, malformed, wrong or retired all answer
   * false; the comparison takes the same time wherever two well-formed tokens differ.
   */
  accepts(candidate: string | null | undefined): boolean {
    const current = this.#current;
    if (current === null || candidate === null || candidate === undefined) return false;
    if (!REPLY_TOKEN_PATTERN.test(candidate)) return false;
    const a = Buffer.from(candidate, "utf8");
    const b = Buffer.from(current, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  }
}
