/**
 * Refuses ordinary explicit phone-link mints in the model's Bash tool. The user's
 * command uses engine-origin checks and process primitives instead, so this guard
 * never blocks its mint or the band's transport. This recognizes visible command
 * expressions; it is not authentication against deliberately disguised same-user
 * code, shell aliases or data reconstructed at execution time.
 */
import { SURFACE_COMMANDS_URL } from "./surface";

/** The user action that can supply a phone invitation without a model tool call. */
export const MINT_TOOL_REFUSAL = "Phone links must be requested by typing /agentvox:link yourself in the session.";

/** Both mint capabilities return a credential, regardless of their transport. */
const MINT_NAME = /\bremoteLink\.mint(?:ForSession)?\b/;

/** The ordinary one-request transport, including bodies supplied through a pipe. */
const COMMAND_PATH = new URL(SURFACE_COMMANDS_URL).pathname;
const SHELL_INVITATION_PATH = /\/api\/shell\/invitation\b/;

/** Programs commonly used to send an explicit HTTP, socket or WebSocket request. */
const REQUEST_PROGRAMS = new Set(["curl", "wget", "http", "https", "node", "nodejs", "python", "python3", "ruby", "perl", "php", "deno", "bun", "nc", "ncat", "socat", "websocat", "wscat"]);

/** Socket clients whose request bodies normally come from stdin, including a visible pipe. */
const STDIN_REQUEST_PROGRAMS = new Set(["nc", "ncat", "socat", "websocat"]);

/** Shells that may carry a visible nested command in their command-string argument. */
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

/**
 * Keeps quoted arguments together while separating visible shell invocations. This
 * is a spelling recognizer, not a shell evaluator: quoted source is inspected only
 * for a shell's -c argument, command substitution, or an explicit request program.
 */
function commandWords(source: string): readonly (readonly string[])[] {
  const groups: string[][] = [];
  let words: string[] = [];
  const parts = /(?:(?:\\[^\n]|[^\s'";|&()\\])|"(?:\\[\s\S]|[^"\\])*"|'[^']*')+|[;|&()\n]/g;
  for (const match of source.replace(/\\\n/g, "").matchAll(parts)) {
    const part = match[0];
    if (/^[;|&()\n]$/.test(part)) {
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

/** Whether an ordinary explicit Bash expression would ask for a phone invitation. */
export function isMintBashCommand(command: unknown): boolean {
  if (typeof command !== "string") return false;
  for (const raw of commandWords(command)) {
    // A substitution in double quotes still executes; single-quoted text does not.
    for (const word of raw) {
      if (word.startsWith("'")) continue;
      for (const nested of word.matchAll(/\$\(([^()]*)\)/g)) {
        if (isMintBashCommand(nested[1])) return true;
      }
    }
    const words = raw.map(wordValue);
    const at = programAt(words);
    const program = words[at]?.split("/").at(-1) ?? "";
    // Session start itself verifies a fresh, owned bridge before minting in an agent environment.
    if ((program === "vox" || program === "agentvox") && words[at + 1] === "link") return true;
    if (REQUEST_PROGRAMS.has(program)) {
      const request = raw.join(" ");
      if (MINT_NAME.test(request) || SHELL_INVITATION_PATH.test(request)) return true;
      if (STDIN_REQUEST_PROGRAMS.has(program) && SHELL_INVITATION_PATH.test(command)) return true;
      // A visible piped JSON body belongs to the request reading stdin, not to its producer.
      if (STDIN_REQUEST_PROGRAMS.has(program) && MINT_NAME.test(command)) return true;
      const readsStdin = words.some(word => word === "@-" || /^-d@-$/.test(word) || /^--data(?:-binary|-raw)?=@-$/.test(word));
      if (readsStdin && command.includes(COMMAND_PATH) && MINT_NAME.test(command)) return true;
    }
    if (SHELLS.has(program)) {
      const commandFlag = words.findIndex((word, index) => index > at && /^-[A-Za-z]*c[A-Za-z]*$/.test(word));
      if (commandFlag >= 0 && isMintBashCommand(words[commandFlag + 1])) return true;
    }
  }
  return false;
}
