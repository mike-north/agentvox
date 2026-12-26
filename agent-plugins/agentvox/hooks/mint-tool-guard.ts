/**
 * Refuses ordinary explicit phone-link mints, call placements and pickups in the model's Bash tool. The user's
 * command uses engine-origin checks and process primitives instead, so this guard
 * never blocks its mint or the band's transport. Leading shell redirections
 * preserve the command's identity for this check. This recognizes visible command
 * expressions; it is not authentication against deliberately disguised same-user
 * code, shell aliases or data reconstructed at execution time.
 */
import { SHELL_INVITATION_PATH } from "./contracts.generated.js";
import { SURFACE_COMMANDS_URL } from "./surface";

/** The user action that can supply a phone invitation without a model tool call. */
export const MINT_TOOL_REFUSAL = "Phone links must be requested by typing /agentvox:link yourself in the session.";

/** Both mint capabilities return a credential, regardless of their transport. */
const MINT_NAME = /\bremoteLink\.mint(?:ForSession)?\b/;

/** The ordinary one-request transport, including bodies supplied through a pipe. */
const COMMAND_PATH = new URL(SURFACE_COMMANDS_URL).pathname;
/** The invitation route as a whole path segment, wherever it appears in a request. */
const SHELL_INVITATION = new RegExp(`${SHELL_INVITATION_PATH}\\b`);

/** Programs commonly used to send an explicit HTTP, socket or WebSocket request. */
const REQUEST_PROGRAMS = new Set(["curl", "wget", "http", "https", "httpie", "xh", "node", "nodejs", "python", "python3", "ruby", "perl", "php", "deno", "bun", "nc", "ncat", "socat", "websocat", "wscat"]);

/** Socket clients whose request bodies normally come from stdin, including a visible pipe. */
const STDIN_REQUEST_PROGRAMS = new Set(["nc", "ncat", "socat", "websocat"]);

/** Shells that may carry a visible nested command in their command-string argument. */
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

/**
 * Bash redirection operators, including an adjacent file descriptor where allowed.
 *
 * @see https://www.gnu.org/software/bash/manual/html_node/Redirections.html
 */
const REDIRECTION_OPERATOR = /(?:[0-9]*(?:<<<|<<-?|<[>&]?|>[>&|]?)|&>>?)/;

/** Only a complete, unquoted operator can introduce a redirection operand. */
const REDIRECTION_TOKEN = new RegExp(`^${REDIRECTION_OPERATOR.source}$`);

/**
 * Keeps quoted arguments together and separates redirection operators from their
 * operands, preserving the executable's position within each command. This
 * is a spelling recognizer, not a shell evaluator: quoted source is inspected only
 * for a shell's -c argument, command substitution, or an explicit request program.
 */
function commandWords(source: string): readonly (readonly string[])[] {
  const groups: string[][] = [];
  let words: string[] = [];
  const parts = new RegExp(
    String.raw`${REDIRECTION_OPERATOR.source}|(?:(?:\\[^\n]|[^\s'";|&()<>\\])|"(?:\\[\s\S]|[^"\\])*"|'[^']*')+|&&|[;|&()\n]`,
    "g",
  );
  for (const match of source.replace(/\\\n/g, "").matchAll(parts)) {
    const part = match[0];
    if (/^(?:&&|[;|&()\n])$/.test(part)) {
      if (words.length > 0) groups.push(words);
      words = [];
    } else words.push(part);
  }
  if (words.length > 0) groups.push(words);
  return groups;
}

/** Quoting does not change the ordinary executable, argument or capability spelling. */
function wordValue(word: string): string {
  return word.replace(/["']/g, "").replace(/\\([\s\S])/g, "$1");
}

/** The first visible program after ordinary environment and command wrappers. */
function programAt(words: readonly string[]): number {
  let at = 0;
  while (at < words.length) {
    const word = words[at] ?? "";
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) { at++; continue; }
    const name = word.split("/").at(-1) ?? "";
    if (["env", "command", "exec", "nohup", "then", "do", "else", "if", "while", "until", "!", "time"].includes(name)) {
      at++;
      while (words[at]?.startsWith("-")) {
        const option = words[at++];
        if (name === "env" && (option === "-u" || option === "--unset")) at++;
      }
      continue;
    }
    if (["pnpm", "npm", "bun"].includes(name) && words[at + 1] === "exec") {
      at += 2;
      if (words[at] === "--") at++;
      continue;
    }
    if (name === "npx" || name === "bunx") {
      at++;
      while (words[at]?.startsWith("-")) at++;
      continue;
    }
    return at;
  }
  return at;
}

/** A here-string supplies literal input. Other redirection operands name a target, not a request. */
function requestText(words: readonly string[]): string {
  return words.filter((_, index) => {
    const before = words[index - 1] ?? "";
    return !REDIRECTION_TOKEN.test(before) || before.endsWith("<<<");
  }).join(" ");
}

/** The person answers a ring from the companion page. */
export const PICKUP_TOOL_REFUSAL = "Press Start call on the companion page to connect.";

/** Recognizes explicit transport use for capabilities reserved to the person. */
function requestsRestrictedAction(command: unknown, pickup: boolean): boolean {
  if (typeof command !== "string") return false;
  const commandName = pickup ? /\bcall\.(?:start|place)\b/ : MINT_NAME;
  // A named placement in a shell TCP redirection is visible even without a request executable.
  if (pickup && /\bcall\.place\b/.test(command) && />\s*["']?\/dev\/tcp\//.test(command)) return true;
  const groups = commandWords(command);
  let inputText: string | undefined;
  for (const raw of groups) {
    // A substitution in double quotes still executes; single-quoted text does not.
    for (const word of raw) {
      if (word.startsWith("'")) continue;
      for (const nested of word.matchAll(/\$\(([^()]*)\)/g)) {
        if (requestsRestrictedAction(nested[1], pickup)) return true;
      }
    }
    const words = raw.filter((word, index) =>
      !REDIRECTION_TOKEN.test(word) && !REDIRECTION_TOKEN.test(raw[index - 1] ?? "")
    ).map(wordValue);
    const at = programAt(words);
    const program = words[at]?.split("/").at(-1) ?? "";
    // Session start itself verifies a fresh, owned bridge before minting in an agent environment.
    if (!pickup && (program === "vox" || program === "agentvox") && words[at + 1] === "link") return true;
    if (REQUEST_PROGRAMS.has(program)) {
      const request = requestText(raw);
      if (commandName.test(request) || (!pickup && SHELL_INVITATION.test(request))) return true;
      // The request body may be assigned outside the request command rather than piped in.
      if (pickup && /\bcall\.place\b/.test(command) && command.includes(COMMAND_PATH)) return true;
      if (!pickup && STDIN_REQUEST_PROGRAMS.has(program) && SHELL_INVITATION.test(command)) return true;
      // A visible piped JSON body belongs to the request reading stdin, not to its producer.
      const readsStdin = words.some(word => word === "@-" || /^-d@-$/.test(word) || /^--data(?:-binary|-raw)?=@-$/.test(word));
      if (STDIN_REQUEST_PROGRAMS.has(program) || readsStdin) {
        inputText ??= groups.map(requestText).join(" ");
        if (commandName.test(inputText) && (STDIN_REQUEST_PROGRAMS.has(program) || inputText.includes(COMMAND_PATH))) return true;
      }
    }
    if (SHELLS.has(program)) {
      const commandFlag = words.findIndex((word, index) => index > at && /^-[A-Za-z]*c[A-Za-z]*$/.test(word));
      if (commandFlag >= 0 && requestsRestrictedAction(words[commandFlag + 1], pickup)) return true;
    }
  }
  return false;
}

/** Whether visible Bash would ask for a phone invitation. */
export function isMintBashCommand(command: unknown): boolean {
  return requestsRestrictedAction(command, false);
}

/** Whether visible Bash would place a direct Call or submit a media offer. */
export function isPickupBashCommand(command: unknown): boolean {
  return requestsRestrictedAction(command, true);
}
