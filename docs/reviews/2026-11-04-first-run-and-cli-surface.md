# First run and the `vox` command surface: review against principles 6 and 10

Date: 2026-11-04. Serves the "Someone else can use it" milestone.

This review follows `README.md` as a newcomer would, times every step that can run in a cloud
container, and then reviews the `vox` commands, flags, errors, exit codes, environment variables
and MCP tools. It changes no code. It weighs the findings against two principles from
[docs/product-principles.md](../product-principles.md):

- **Principle 10.** With all the information we need in hand, a user can go from learning about
  the product to using it for the first time in less than two minutes. The maintainer ruled that
  this is measured with the user starting from the defaults.
- **Principle 6.** Our user-facing surface, APIs and CLIs included, is deliberately designed and
  scrutinized, so it stays simple for simple use cases and gradually reveals complexity where
  advanced features need it.

Other principles come in where a finding bears on them, mostly 4 (you can trust what the product
tells you), 5 (conservative defaults that can be loosened) and 7 (a secure path always exists).

## Contents

- [Summary](#summary)
- [What was tested, and how](#what-was-tested-and-how)
- [Part 1: first run, step by step](#part-1-first-run-step-by-step)
- [Part 2: the command surface](#part-2-the-command-surface)
- [Findings, ranked](#findings-ranked)
- [Changes that need no decision](#changes-that-need-no-decision)
- [Decisions for the maintainer](#decisions-for-the-maintainer)
- [Time to a first call](#time-to-a-first-call)

## Summary

- **A stranger cannot reach a first call today.** Two blockers come before any timing matters.
  The plugin's marketplace is a private GitHub repository. And on Node 22, which is still a
  supported LTS line, `npm install -g agentvox` silently installs an empty placeholder version
  (0.0.0), with no `vox` command and no warning.
- **On the happy path the estimate is 3.5 to 8 minutes**, reading included, or about 1:50 to 4:00
  for someone who skips the reading. That path assumes Node 24, access to the repository, and the
  key and project id in hand. The machine-time steps add up to about 13 seconds, measured. The rest
  is people's time, estimated: one decision (MCP or CLI), two hand edits (a JSON settings merge
  and a `.env`), and reading about 800 words of setup prose.
- **The npm release (0.2.0) and the plugin (served from `main`) don't match.** As shipped, running
  `/vox:voice` a second time fails, and the README documents `vox doctor` and `vox link`, which
  0.2.0 lacks.
- **A first-run trap has no way out.** If `/vox:voice` runs before the key is set, it starts a
  bridge with no key and still reports success. Running it again only re-binds that same keyless
  bridge, and no `vox` command stops or restarts it. The user has to find the process and kill it.
- **The surface is mostly well designed, with gaps.** On `main` every subcommand has helpful
  `--help` text, and the two MCP tools match their CLI twins in schema, limits and report text.
  The gaps:
  - Top-level help mixes three audiences.
  - `vox start --help` exposes `/vox:voice`'s plumbing flags.
  - Exit codes for usage errors differ across subcommands.
  - Some errors leak implementation (`curl exit 3`, `EADDRINUSE`, Node's raw `parseArgs` text).
  - An invalid `VOX_PORT` is handled three different ways.
  - `say` reports "Sent to the voice agent." for text the bridge then drops because no call is
    up. Its own module comment says the caller should learn when a reply was not spoken.
- **Getting under two minutes needs both kinds of change.** The blockers and bugs need no decision.
  Four product decisions remain:
  - how the MCP/CLI choice and its permission rule are set up;
  - how the plugin is distributed;
  - where credentials live;
  - which Node versions are supported.

  With the recommended options, the estimated first run is 75 to 125 seconds
  ([details](#what-would-get-it-under-two-minutes)).

## What was tested, and how

| Item               | What it was                                                                                                                                                                                                                                                                      |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Part 1 (first run) | The **published npm package `agentvox@0.2.0`** (dist-tag `latest`, published 2026-11-03), and the **`vox` plugin as `claude plugin install` serves it**, which is the marketplace repository's default branch, so the `main` plugin at the time, labelled `0.2.0`.               |
| Part 2 (surface)   | **`main` at `d94e64c`**, built with `pnpm install --frozen-lockfile && pnpm build`. It carries about 50 unreleased changesets beyond 0.2.0, and its `vox --version` still prints `0.2.0`. Where 0.2.0 behaves differently, both are shown.                                       |
| Machine            | A Linux cloud container (macOS is the README's tested platform). Node 22.23.4 by default, Node 24.22.1 also installed. npm 10.9.9 (with Node 22) and 11.19.1 (with Node 24). Claude Code CLI 2.1.318. Network through a proxy, so download times are indicative only.            |
| Isolation          | npm installs went to throwaway prefixes. `claude plugin …` and `claude mcp add` ran with `CLAUDE_CONFIG_DIR` pointed at a throwaway directory. Test bridges ran on port **7444**, never 7331, bound to a dummy inbox socket. No bridge was running on 7331 (connection refused). |
| Not available      | No OpenAI key, no `.env`, no microphone, no browser session with audio, and no signed-in interactive Claude Code session to type `/vox:voice` into. **No call was made.** Every step from "the page asks for the microphone" onwards is an estimate.                             |
| Secrets            | None printed or committed. The one `.env` written during testing held obviously fake placeholders and was deleted afterwards. The messaging token in the environment was checked only for presence.                                                                              |

Paths below shorten the throwaway directories to `<scratch>`. "Measured" means wall-clock time
from `time` or `date` around the command in this container. "Estimate" means not run.

## Part 1: first run, step by step

The README's order is: Install (npm, then the plugin), credentials, "Choose how Claude speaks",
the permission rule, "Check the setup", then Quick start (`/vox:voice`). Requirements, including
Node 24, come after all of these.

### Step 1: `npm install -g agentvox`

**On Node 22 (the container's default): the install succeeds, but there is no `vox` command.**

```text
$ node --version
v22.23.4
$ npm install -g agentvox
added 1 package in 381ms
$ vox --version
bash: vox: command not found
$ cat <scratch>/n22/lib/node_modules/agentvox/package.json
{ "name": "agentvox", "version": "0.0.0", "description": "", "license": "UNLICENSED", ... }
```

`npm view agentvox dist-tags` says `latest: 0.2.0`, but npm picks `0.0.0`. The 0.0.0 placeholder
declares no `engines`, while 0.2.0 declares `engines.node >= 24`. npm's version picker
(`npm-pick-manifest`) skips the `latest` tag when its engines don't match, then ranks the
candidates "engine ok" above "not deprecated". So **deprecating 0.0.0 would not fix this**: on
Node 22 the deprecated placeholder would still win. Asking for the version explicitly works, with
a warning:

```text
$ npm install -g agentvox@0.2.0          # Node 22
npm warn EBADENGINE   required: { node: '>=24' },
npm warn EBADENGINE   current: { node: 'v22.23.4', npm: '10.9.9' }
added 126 packages in 5s
$ vox --version
0.2.0
```

If the newcomer carries on regardless, `/vox:voice`'s script finds no `vox` and prints a
contributor's instruction: `vox: cannot find the server. Build it (pnpm build), then put 'vox' on
PATH or set VOX_BIN.`

**On Node 24: works.** Measured: **10.1 s** with a cold npm cache, 126 packages.

### Steps 2 and 3: install the plugin

| Command                                             | Result                                                           | Measured |
| --------------------------------------------------- | ---------------------------------------------------------------- | -------- |
| `claude plugin marketplace add mike-north/agentvox` | `Successfully added marketplace: agentvox`                       | 1.9 s    |
| `claude plugin install vox@agentvox -s user`        | `Successfully installed plugin: vox@agentvox (scope: user)`      | 0.45 s   |
| `claude plugin list`                                | `vox@agentvox  Version: 0.2.0  Scope: user  Status: enabled`     | 0.46 s   |
| `npx plugins add mike-north/agentvox` (alternative) | Clones, lists the plugin, asks `Install? [Y/n]`; installs on "y" | 2.6 s    |

These worked **only because this container holds credentials for the private repository.** The
README and the npm page both say so: "The plugin's marketplace is the `mike-north/agentvox` GitHub
repository, which is not public yet." A stranger stops here. The npm page's "Full documentation…
are in the Agent Vox repository" link points at that same private repository.

Also observed:

- With stdin not a terminal, `npx plugins add` printed the prompt and **exited 0 without
  installing**.
- The plugin came from the repository's default branch, labelled `0.2.0`, but its content is
  newer than npm's 0.2.0 (see [finding 3](#3-the-npm-release-and-the-plugin-dont-match)).
- Installing the plugin **created `~/.claude/settings.json`** (holding `extraKnownMarketplaces`
  and `enabledPlugins`). So every newcomer is in the README's "if the file already exists, merge
  instead of pasting" case for the permission rule.
- The README never says that an already-running Claude Code session needs `/reload-plugins` (which
  exists in this CLI build) or a restart before `/vox:voice` appears.

### Step 4: credentials

Estimate: **20 to 45 s** to create a `.env` with the two values, or longer if the user also
gitignores it, which the README never asks. Things a newcomer can trip on:

- **The `.env` is per project.** The bridge looks in the session's working directory and its
  parents, then in the installed package (`env-file.ts`). There is no user-level file, so each new
  project needs its own `.env`, or the user exports the variables before starting Claude Code.
- **Exporting in a shell doesn't reach a running session.** `/vox:voice` starts the bridge from
  Claude Code's Bash tool, which inherits Claude Code's environment, so a session that was already
  running has to be restarted.
- **A project's own `OPENAI_API_KEY` is picked up.** A project whose `.env` holds a key for its own
  app, perhaps without GPT-Live access or with a different project id, silently supplies that key
  to Agent Vox.
- **Missing values are reported one at a time.** The start-up log warns about
  `OPENAI_PROJECT_ID` only after `OPENAI_API_KEY` is set (`cli.ts:343-357`).
- **The README's search depth is off by one.** It says "up to six parent directories". The code
  searches the directory itself and five parents (`MAX_DEPTH = 6` includes the start).

### Step 5: choose MCP or CLI, then the permission rule

This is one decision, sometimes three:

- MCP or CLI.
- User or project settings for the rule.
- Whether to also allow `doctor`, which the README suggests.

Then comes a hand edit merging a string into `permissions.allow` in a JSON file that now always
exists. The README spends about 400 words on this step, warning against a second `"permissions"`
key, trailing commas and comments. The MCP path also needs `claude mcp add -s user vox -- vox mcp`
(measured 0.43 s; `claude mcp list` shows `vox: vox mcp - Connected` in 0.89 s).

Estimate: **15 to 45 s** for the decision and **30 to 90 s** for the edit.

What happens if the user skips the rule: the README says Claude "asks for approval before every
spoken reply". During a call, the plugin routes permission requests to the voice model. The
bridge's permission handling (`hooks-receiver.ts`, `delegation-router.ts`) has no special case for
`vox say` or `say`. So, **inferred from code and not run**, the first spoken reply of a fresh
install becomes a spoken request for permission to speak. A spoken yes approves only that one
reply, and the next reply asks again.

### Step 6: check the setup

`vox --version` (`0.2.0`), `claude plugin list` and, on the MCP path, `claude mcp list` all ran
and matched the README. They are optional, at about 5 to 15 s.

### Step 7: start the bridge with `/vox:voice`

Typing `/vox:voice` needs a signed-in interactive Claude Code session, which this container
doesn't have. So the script the command runs, `scripts/voice-start.sh`, was run directly. Its
environment was what Claude Code would provide (messaging socket, token and session id, here a
dummy socket), with `VOX_PORT=7444` and npm's 0.2.0 `vox` on `PATH`, which is the pairing a
newcomer gets.

```text
$ bash voice-start.sh          # first run
vox: server started (log: <scratch>/fakehome/.agentvox/server.log).
vox: companion page at http://127.0.0.1:7444
[exit=0, 0.72 s]
$ bash voice-start.sh          # second run: re-bind, as when /vox:voice runs again
vox: the running server refused to bind to this session (no command answer; it may be older than this plugin, so restart it).
[exit=1, 0.06 s]
```

Measured: **0.72 s** for the script, bridge healthy after 0.35 s. Claude's turn around it is
estimated at **3 to 8 s**.

The first run's log, with no key set:

```text
info  Agent Vox 0.2.0 listening at http://127.0.0.1:7444/
info  .env: none found; using the shell's environment only
info  remote links: off (set VOX_MAILBOX_BUCKET and AWS_REGION)
warn  OPENAI_API_KEY is not set: hooks and the page work, but voice cannot start
```

Note what this means for the user. The script exits 0. `/vox:voice`'s instructions tell Claude to
reply "voice is live" when the command succeeds, so **Claude would announce a live voice that
cannot start** (inferred from `commands/voice.md`). The only hint is a log line in a file the user
isn't looking at.

### Step 8: allow the microphone, hear the greeting

Not run (no browser audio, no key). Estimate: **5 to 15 s**, covering the browser's microphone
prompt, the WebRTC set-up through the bridge and GPT-Live's greeting.

### What a stranger counts before the first call

| Count                        | CLI path                                                                                                                        | MCP path                          |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| Commands                     | 5: `npm install -g`, `marketplace add`, `plugin install`, start `claude`, `/vox:voice` (+ `/reload-plugins` if already running) | 6: the same plus `claude mcp add` |
| Optional check commands      | 2 (`vox --version`, `claude plugin list`)                                                                                       | 3 (+ `claude mcp list`)           |
| Hand edits                   | 2: merge a rule into `settings.json`; write a `.env`                                                                            | 2: the same                       |
| Decisions                    | 4: install method (`claude plugin` or `npx plugins`); MCP or CLI; user or project settings for the rule; `.env` or shell export | 4, the same                       |
| Optional decisions           | 1: also allow `doctor`                                                                                                          | 1, the same                       |
| Browser prompts              | 1: microphone                                                                                                                   | 1                                 |
| Words of setup prose to read | About 800 ("Install" to the end of "Quick start"; Requirements follow later)                                                    | The same                          |

## Part 2: the command surface

### Help output (`main`)

```text
$ vox --help
Usage:
  vox say <text...>          speak up to six sentences (text from stdin when omitted)
  vox start [options]        start the bridge and open the companion page (vox start --help)
  vox probe [options] <text> post <text> into the session inbox and print the reply
  vox link [options]         mint a link for one phone call and print it
  vox doctor                 report what the running bridge is doing (read-only)
  vox mcp                    run the stdio MCP server that gives Claude the `say` tool
  vox --version              print the version

Run `vox say --help`, `vox start --help`, `vox probe --help`, `vox link --help`,
`vox doctor --help` or `vox mcp --help` for a subcommand's details.

Environment: VOX_PORT (default 7331), CLAUDE_CODE_SESSION_ID (set by Claude Code)
```

`vox say --help`, `vox probe --help`, `vox link --help`, `vox doctor --help` and `vox mcp --help`
are each clear and complete. Each states what the command needs, its permission rule where
relevant, its exit statuses and its environment. These are a big step up from 0.2.0, where
`vox say --help` tried to speak the text `--help` and pointed at a `/voice` command that no longer
exists, `vox mcp --help` started the server, and `doctor` and `link` didn't exist.

Does a simple use need to know each command exists?

| Command     | Who uses it                                        | Simple use needs it?              | Notes                                                                                                                                                                                                                                    |
| ----------- | -------------------------------------------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `say`       | Claude, on the CLI path                            | No: the user only allows its rule | Listed first in the user's help.                                                                                                                                                                                                         |
| `start`     | `/vox:voice`; a person starting the bridge by hand | No: `/vox:voice` runs it          | Top-level help never mentions `/vox:voice`, the command a user actually types.                                                                                                                                                           |
| `probe`     | A person diagnosing delivery                       | No                                | Described as "post <text> into the session inbox", an implementation term. It has a side effect: the text arrives as a real typed message that Claude acts on. That is not what "probe" suggests, and it sits beside read-only `doctor`. |
| `link`      | A person using the optional phone link             | No (optional feature)             | Fine as an advanced command.                                                                                                                                                                                                             |
| `doctor`    | Claude and people, when something is wrong         | Only when stuck                   | Doesn't report whether voice can start: see [finding 7](#7-doctor-doesnt-say-whether-voice-can-start).                                                                                                                                   |
| `mcp`       | Claude Code, after a one-time registration         | Only on the MCP path, once        | Help says it gives Claude "the `say` tool"; it also gives `doctor`.                                                                                                                                                                      |
| `--version` | Anyone                                             | Yes, as a check                   | Prints a bare `0.2.0` (on `main` too, despite about 50 unreleased changes).                                                                                                                                                              |

### Flags

`vox start --help` (`main`), abridged:

```text
Session selection (one of):
  --session <name|id|pid>   pick a running interactive Claude Code session
  --socket <path>           bind directly to an inbox socket (used by /vox:voice)
    --token <token>         messaging token exported by the session (optional on macOS)
    --session-id <uuid>     session id, when known
    --cwd <dir>             the session's working directory, when known
Options:
  --port <n>  --voice <name>  --user <name>  --no-open  --version, -v  --help, -h
```

- `--socket`, `--token`, `--session-id` and `--cwd` are plumbing for `/vox:voice`, named by
  implementation and shown to every user beside `--port` and `--user`.
- `--token` puts the session's messaging token, which lets a process type into that session, on a
  command line. On a shared machine, other local users can read it with `ps`. Passing it through
  the environment would avoid that.
- `vox start --help` repeats usage lines for `probe`, `link` and `doctor`, and `vox probe --help`
  repeats the whole session-selection block. Both open with an `Agent Vox 0.2.0` banner that the
  other subcommands' help doesn't print.
- Neither the top-level help nor `vox start --help` names `OPENAI_API_KEY` or
  `OPENAI_PROJECT_ID`, the two settings voice needs. The top-level help does name
  `CLAUDE_CODE_SESSION_ID`, which a user never sets.
- **The port is chosen inconsistently.** `vox start` takes `--port`. `vox say`, `vox doctor` and
  `vox link` reject `--port` and read only `VOX_PORT`. To inspect a bridge started with
  `--port 7444` you run `VOX_PORT=7444 vox doctor`.

### Errors and exit codes (`main`, no bridge running unless noted)

| Command                                    | Output                                                                                                                                                    | Exit  |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| `vox say hello`                            | `voice bridge is not running on port 7331; start it with /vox:voice`                                                                                      | 0     |
| `vox doctor`                               | `vox: voice bridge is not running on port 7331; start it with /vox:voice`                                                                                 | 1     |
| `vox link`                                 | the same as `doctor`                                                                                                                                      | 1     |
| `vox say ""`                               | `vox: say needs the text to speak` + help                                                                                                                 | 2     |
| `vox say <901 chars>`                      | `vox: say text is 901 characters; the limit is 900`                                                                                                       | 2     |
| `vox doctor extra`                         | `vox: doctor: unexpected argument: extra` + help                                                                                                          | 2     |
| `vox link --port 7444`                     | `vox: link: unknown option --port` + help                                                                                                                 | 2     |
| `vox probe ""`                             | `vox: probe needs a message text`                                                                                                                         | **1** |
| `vox start --port abc`                     | `vox: invalid --port: abc`                                                                                                                                | **1** |
| `vox start --bogus`                        | `vox: Unknown option '--bogus'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- "--bogus"` | **1** |
| `vox start --voice`                        | `vox: Option '--voice <value>' argument missing`                                                                                                          | **1** |
| `vox start` (a bridge already on the port) | `vox: listen EADDRINUSE: address already in use 127.0.0.1:7444`                                                                                           | 1     |
| `vox start` (no session in this directory) | `vox: No Claude Code session found for <dir>; pass --session <name\|id\|pid>, or run /vox:voice in the session you want.` + the sessions running          | 1     |
| `vox mcp extra`                            | (starts the server; the argument is ignored)                                                                                                              | 0     |
| `VOX_PORT=abc vox say hello`               | `voice bridge request failed (curl exit 3)`                                                                                                               | 1     |
| `VOX_PORT=abc vox doctor`                  | `vox: voice bridge is not running on port 7331; …` (silently falls back to 7331)                                                                          | 1     |

The deliberate choices hold up. `vox say` exits 0 when no bridge runs, so Claude carries on,
which the "bridge never blocks Claude Code" invariant requires. `doctor` and `link` exit 1. What
doesn't hold up is consistency: usage errors exit 2 in `say`, `doctor` and `link` but 1 in `start`
and `probe`, and several messages are raw Node or curl text.

### Environment variables

| Variable                 | Read by                             | In README config table  | In any `--help`          |
| ------------------------ | ----------------------------------- | ----------------------- | ------------------------ |
| `OPENAI_API_KEY`         | bridge                              | yes                     | no                       |
| `OPENAI_PROJECT_ID`      | bridge                              | yes                     | no                       |
| `VOX_PORT`               | `vox`, MCP server, `/vox:voice`     | yes                     | yes (except `start`)     |
| `VOX_USER_NAME`          | bridge, `vox link`, `/vox:voice`    | yes                     | `start`, `link`          |
| `VOX_BIN`                | `/vox:voice`                        | yes                     | no                       |
| `VOX_MAILBOX_BUCKET`     | bridge                              | yes                     | `link` (in prose)        |
| `AWS_REGION`             | bridge                              | yes                     | `link` (in prose)        |
| `VOX_EVENTS_DIR`         | bridge                              | **no** (prose only)     | no                       |
| `VOX_LOG_TRANSCRIPT`     | bridge                              | **no** (prose only)     | no                       |
| `CLAUDE_CODE_SESSION_ID` | `vox say`, MCP server, `/vox:voice` | no (set by Claude Code) | yes, top-level and `say` |

The required pair is the least visible from the CLI. The internal one is the most visible.

### MCP tools and parity with the CLI

`AGENTS.md` makes MCP and CLI parity a MUST. I drove the MCP server (`vox mcp`) with a minimal
stdio client: `initialize`, `tools/list`, then calls to both tools, against a bridge on port 7444
and against no bridge.

| Check                             | CLI                                                                                 | MCP                                                                                                             | Parity                            |
| --------------------------------- | ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| Tools offered                     | `vox say`, `vox doctor`                                                             | `say` (`text`: string, 1 to 900), `doctor` (no properties, `additionalProperties: false`)                       | Yes                               |
| `say` with no bridge              | `voice bridge is not running on port 7555; start it with /vox:voice`, exit 0        | the same text, `isError: false`                                                                                 | Yes                               |
| `doctor` with no bridge           | the same text, exit 1                                                               | the same text, `isError: true`                                                                                  | Yes                               |
| `doctor` against a bridge         | 8-line report                                                                       | identical 8-line report                                                                                         | Yes (one inspector)               |
| `say ""`                          | `vox: say needs the text to speak`, exit 2                                          | `MCP error -32602: Input validation error: Invalid arguments for tool say: say needs the text to speak at text` | Same rule, different wording      |
| `say` with 901 characters         | `vox: say text is 901 characters; the limit is 900`, exit 2                         | `… say text is 901 characters; the limit is 900 at text`                                                        | Same rule, different wording      |
| `say` with voice offline (no key) | `Sent to the voice agent.`, exit 0; bridge log: `voice offline; dropped commentary` | `Sent to the voice agent.`, `isError: false`                                                                    | Equal, and **equally misleading** |
| `VOX_PORT=abc`                    | `say`: `request failed (curl exit 3)`, exit 1. `doctor`: falls back to 7331         | `say`: falls back to 7331                                                                                       | **No**                            |
| Help says what the server offers  | top-level and `vox mcp --help`: "the `say` tool"                                    | offers `say` and `doctor`                                                                                       | Docs out of step                  |
| Tool annotations                  | n/a                                                                                 | none (no `readOnlyHint` on `doctor`, no titles); no server `instructions`                                       | n/a                               |

Parity holds where it matters most: one schema, one limit, one inspector, the same no-bridge text.
It breaks on port validation and on the wording of validation errors.

## Findings, ranked

Ranked by how much user time or confusion each costs a newcomer. Sizes: **S** is about a day or
less, **M** a few days, **L** more, or a change of approach.

### 1. The plugin can't be installed without access to a private repository

- **What happens:** `claude plugin marketplace add mike-north/agentvox` clones a private GitHub
  repository. Without access, a stranger has no `/vox:voice`, no hooks and no status bar. The npm
  README's link to "full documentation" is the same private repository. A degraded path without
  the plugin exists (`vox start` from the project directory: requests arrive through the inbox
  socket, with no progress, voice permissions or status bar), but no document presents it as a way
  to start.
- **Evidence:** The README and the npm page both state it. In this container the clone succeeded
  only through session-scoped credentials.
- **Bears on:** Principle 10, and the milestone's "a stranger".
- **Suggested change:** A decision on distribution, [D2](#d2-how-the-plugin-reaches-users). **S**
  to make the repository public, **M** to bundle the plugin with the npm package.

### 2. On Node 22, npm silently installs an empty package

- **What happens:** `npm install -g agentvox` reports success, installs the 0.0.0 placeholder, and
  leaves no `vox` command. If the user goes on to `/vox:voice`, its error tells them to "Build it
  (pnpm build)". Requirements (Node 24) appear after the install steps in the README.
- **Evidence:** [Step 1](#step-1-npm-install--g-agentvox). npm's picker ranks engine match above
  deprecation, so `npm deprecate` won't help.
- **Bears on:** Principle 10 (an unbounded dead end) and principle 4 (the install says it
  succeeded).
- **Suggested change:**
  - Unpublish `agentvox@0.0.0` and `agentvox@0.0.0-stage`. npm allows it within 72 hours of
    publish, about 2026-11-05 07:56 UTC for 0.0.0, and afterwards only under its stricter rules.
    After that, Node 22 gets 0.2.0 with npm's `EBADENGINE` warning.
  - Add a runtime Node version check to `bin/vox` with a plain message.
  - Point `voice-start.sh`'s "cannot find the server" message at `npm install -g agentvox`.
  - Move Requirements above Install in the README.

  All **S**. Supporting Node 22 at all is [D4](#d4-node-support-floor).

### 3. The npm release and the plugin don't match

- **What happens:** npm serves 0.2.0 from 2026-11-03. The plugin comes from the repository's
  default branch, also labelled 0.2.0, but newer. With that pairing:
  - **A second `/vox:voice` fails.** Re-binding a running bridge, or moving the voice to another
    session, which the README promises, gets "refused to bind … it may be older than this plugin,
    so restart it". Restarting is impossible from the CLI ([finding 4](#4-a-bridge-started-without-the-key-has-no-way-out)).
  - **The status bar's data source is missing.** The plugin's status bar polls
    `/api/surface/snapshot`, which 0.2.0 doesn't serve (404). Inferred: the status bar can't show
    call state with 0.2.0. Not seen, since there is no interactive session here.
  - **Documented commands are missing.** The README documents `vox doctor`, `vox link` and the
    `Bash(vox doctor:*)` rule. In 0.2.0: `vox: unknown command: doctor`, exit 2.
- **Evidence:** [Step 7](#step-7-start-the-bridge-with-voxvoice). The route list from 0.2.0's
  `dist/` has no `/api/surface/*`.
- **Bears on:** Principle 10 (the user debugs a version skew they can't see) and principle 4.
- **Suggested change:**
  - Release `main` (**S**: the "Version Packages" flow).
  - Stop the two from drifting: pin the marketplace entry to a released ref, or ship the plugin
    inside the npm package ([D2](#d2-how-the-plugin-reaches-users)), and have `/vox:voice` compare
    its version with the bridge's `/api/health` version and name the fix (**M**).

### 4. A bridge started without the key has no way out

- **What happens:** If `/vox:voice` runs before the key is set:
  1. The bridge starts with no key and the script exits 0.
  2. `/vox:voice`'s instructions tell Claude to say voice is live.
  3. The page's call start is refused with `OPENAI_API_KEY is not set; add it to .env and
restart`.
  4. Adding the key and running `/vox:voice` again only re-binds the same process, which never
     re-reads `.env`.
  5. No `vox` subcommand stops or restarts a bridge, and the README never says how. The bridge
     exits only on SIGINT or SIGTERM.
  6. A second `vox start` fails with `listen EADDRINUSE`.

  The user has to find the process (`lsof -i :7331`, `pkill -f "vox start"`) on their own.

- **Evidence:** Reproduced with `main` on port 7444. Call start before and after writing a
  placeholder `.env` both returned
  `{"type":"rejected","reason":"unavailable","message":"OPENAI_API_KEY is not set; add it to .env and restart"}`.
  (In that run the re-bind was itself refused, because the simulated session wasn't discoverable.
  In a real session it would succeed and leave the key unloaded.)
- **Bears on:** Principle 10. It is the most likely first-run mistake, since the README's order
  invites "install, then try it". Also principle 4 ("voice is live").
- **Suggested change:**
  - Have the bridge read its OpenAI settings when a call starts, or have `/vox:voice` replace an
    idle bridge (no call up) whose configuration is incomplete or whose version differs. Never
    replace a bridge with a live call, per the live-bridge rule.
  - Have `voice-start.sh` exit non-zero, or print a warning `/vox:voice` relays, when voice can't
    start.
  - Turn `EADDRINUSE` into "a bridge is already running on 7444; `vox doctor` shows it".

  **M** overall. A `vox stop` command is one possible form; it adds surface, so prefer the
  automatic fix.

### 5. Setup asks for a decision and a JSON hand edit

- **What happens:** Before the first call the user must choose MCP or CLI, choose user or project
  settings, and merge a string into a JSON array in a file the plugin install just created. The
  README needs about 400 words to make that safe. Skipping the rule turns each spoken reply into a
  spoken permission request (inferred from code, [Step 5](#step-5-choose-mcp-or-cli-then-the-permission-rule)).
- **Evidence:** Part 1, steps 2 and 5.
- **Bears on:** Principle 10 (an estimated 45 to 135 s of the 120 s budget), principle 6 (an
  advanced choice is offered to every user), principle 5.
- **Suggested change:** A decision, [D1](#d1-the-mcp-or-cli-choice-and-its-permission-rule).
  **M**.

### 6. `say` says "Sent" when nothing will be spoken

- **What happens:** With no call up (for example, no key), `vox say` prints
  `Sent to the voice agent.` and exits 0, and MCP `say` returns the same with `isError: false`. The
  bridge log shows `voice.command.dropped … voice offline; dropped commentary`. A newcomer testing
  `vox say hi` during setup is told it worked. When Claude calls `say` mid-session, Claude believes
  the user heard it.
- **Evidence:** 0.2.0 and `main`, port 7444, no key. `http/api.ts` says the say outcome "is the
  tool's answer, so the caller learns when it was not spoken". This case breaks that stated
  contract, which makes it a bug, not a design choice.
- **Bears on:** Principle 4.
- **Suggested change:** Return the "not spoken: no call is live" outcome, on both surfaces, with a
  test on each. **S**.

### 7. `doctor` doesn't say whether voice can start

- **What happens:** With no key, `vox doctor` reports `Call: idle` and nothing about voice. The
  one inspector the docs point to is silent on the most common first-run fault, which only the log
  file mentions.
- **Evidence:**

  ```text
  Agent Vox bridge on port 7444
  Run: r_af0b77, revision 1
  Version: 0.2.0
  Call: idle
  Session: proj (claude-code), id 00000000-…, reachable, no activity yet
  Requests in flight: none
  Permission: none pending
  Remote links: not configured
  ```

- **Bears on:** Principles 4 and 10.
- **Suggested change:** Add a `Voice:` line, such as "ready" or "cannot start: OPENAI_API_KEY is
  not set", naming the variable and never its value. Same report on both surfaces. **S**.

### 8. The README omits steps a newcomer needs

Each item costs seconds to minutes of confusion:

- A running Claude Code session needs `/reload-plugins` or a restart after the plugin install, and
  a restart after `claude mcp add`.
- The project `.env` should be gitignored. The README asks the user to put a live key in a file
  inside their repository and doesn't say this, which bears on principle 7.
- Requirements, including Node 24, appear after the install commands.
- "With messaging enabled" doesn't say how. It was on by default here
  (`CLAUDE_CODE_MESSAGING_SOCKET` set).
- `npx plugins add` asks a question, and exits 0 without installing when it can't ask.
- Offering two install methods is one more decision.
- "Up to six parent directories" should be five.
- The configuration table lacks `VOX_EVENTS_DIR` and `VOX_LOG_TRANSCRIPT`.
- `main`'s package README, which becomes the next npm page, has no `vox doctor` or `vox link`, in
  its table or in its list of `--help`s.
- `AGENTS.md` names `vox watch` as an existing command. It is planned (architecture spec) and
  doesn't exist yet: `vox: unknown command: watch`.

**Bears on:** Principle 10. **Suggested change:** Documentation edits, **S**.

### 9. Top-level help mixes three audiences and hides what a user needs

- **What happens:** `vox --help` lists `say`, an agent's command, first. `/vox:voice` never
  appears. `probe`, which types a real message into the session, sits beside read-only `doctor`
  under a name that suggests it is harmless. The environment line shows `CLAUDE_CODE_SESSION_ID`
  but not the two required OpenAI settings. `vox start --help` shows `/vox:voice`'s plumbing
  flags.
- **Bears on:** Principle 6.
- **Suggested change (S):**
  - Group the help into "Start a call" (`/vox:voice`, or `vox start`), "Used by Claude" (`say`,
    `mcp`), "Diagnose" (`doctor`, `probe`) and "Phone" (`link`).
  - List `OPENAI_API_KEY` and `OPENAI_PROJECT_ID`.
  - Move the plumbing flags under a "used by /vox:voice" heading.
  - Pass the token by environment, not argv.
  - Describe `probe` by its effect ("type a test message into the session").

  Renaming `probe` would break anyone's habits, so leave the name to the maintainer. It is a minor
  call, not listed as a decision.

### 10. Usage errors, ports and messages are inconsistent

- **What happens:**
  - Usage errors exit 2 in `say`, `doctor` and `link` but 1 in `start` and `probe`.
  - `start` prints Node's raw `parseArgs` text, with an unbalanced quote.
  - `VOX_PORT=abc` fails three different ways across CLI `say`, CLI `doctor` and MCP `say`, which
    breaks the MUST of parity.
  - MCP validation errors read `… say needs the text to speak at text`.
  - `--port` works only on `start`.
  - `vox mcp extra` ignores its argument.
  - The help for `vox mcp` says the server offers only `say`.
  - MCP `doctor` has no `readOnlyHint`.
- **Evidence:** The tables in [Part 2](#errors-and-exit-codes-main-no-bridge-running-unless-noted).
- **Bears on:** Principle 6 and the parity invariant.
- **Suggested change (S):**
  - Exit 2 for every usage error.
  - Write the `parseArgs` and port messages in the product's own words.
  - Validate `VOX_PORT` once, in shared code, with the same message on both surfaces, and test
    that on both.
  - Strip the trailing `at text` from MCP validation errors.
  - Mention `doctor` in `vox mcp`'s help.
  - Add `readOnlyHint: true` and titles to the tool definitions.

## Changes that need no decision

These fix bugs, dead ends or documentation, without changing what a user is allowed to do or
what a default is. Numbers refer to the findings.

| #   | Change                                                                                                                                                                                                                      | Finding | Size |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ---- |
| N1  | Unpublish `agentvox@0.0.0` and `0.0.0-stage` (a maintainer's npm action; deprecation doesn't help). Add a Node version check to `bin/vox`. Fix `voice-start.sh`'s "Build it (pnpm build)" message.                          | 2       | S    |
| N2  | Release `main` so npm matches the README and the plugin.                                                                                                                                                                    | 3       | S    |
| N3  | `/vox:voice` compares its version with the bridge's and says which to update.                                                                                                                                               | 3       | S    |
| N4  | `say` reports "not spoken" when no call is live, on both surfaces, per `http/api.ts`'s stated contract.                                                                                                                     | 6       | S    |
| N5  | `doctor` reports whether voice can start (variable names only), on both surfaces.                                                                                                                                           | 7       | S    |
| N6  | No dead end after a keyless start: the bridge reads OpenAI settings at call start, or `/vox:voice` replaces an idle, misconfigured or older bridge. `voice-start.sh` reports when voice can't start. Friendly `EADDRINUSE`. | 4       | M    |
| N7  | README and package-README fixes listed in finding 8, plus Requirements first.                                                                                                                                               | 8, 2    | S    |
| N8  | Regroup `vox --help`, show `/vox:voice` and the required variables, move plumbing flags, pass `--token` by environment.                                                                                                     | 9       | S    |
| N9  | One exit code for usage errors, product-worded messages, one shared `VOX_PORT` validation on CLI and MCP, `doctor` in `vox mcp`'s help, tool annotations.                                                                   | 10      | S    |

## Decisions for the maintainer

Each decision below has options, their user-facing effects, and a recommendation. None is settled
here.

### D1. The MCP-or-CLI choice and its permission rule

**Current state.** `AGENTS.md` says: "Setup lets the user choose MCP or CLI (MUST). Installation
and onboarding offer an explicit, optional choice between MCP-tool orchestration and CLI
orchestration … Neither is forced." Today that choice is made up front, followed by a hand-edited
JSON rule. Together they cost an estimated 45 to 135 s of a 120 s budget. Principle 5 asks for
"defaults that lean conservative and can be loosened in preferences". Changing the invariant is
the maintainer's call.

| Option                                                                                                             | What the user does                                                                                                                     | Effects                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **A. Keep as is**                                                                                                  | Read the comparison, pick, hand-edit JSON (+ `claude mcp add` for MCP)                                                                 | Invariant met literally. The largest single cost in the first run, with a risk of breaking `settings.json`. Every user meets an advanced choice, against principle 6.                                                                                                                                                                                                                                                                |
| **B. Default to CLI; MCP documented as "use the MCP tool instead"**                                                | Nothing to choose. Add one rule, through Claude Code's `/permissions` screen or the first prompt's "don't ask again" (not tested here) | One decision and one registration gone. The CLI rule `Bash(vox say:*)` is a prefix rule over a shell command. Claude Code's matcher still prompts for compound commands, but it is broader than an exact tool name. The invariant needs rewording to allow a default.                                                                                                                                                                |
| **C. Default to MCP, with the server bundled in the plugin**                                                       | Nothing to choose, no `claude mcp add`. Add one rule                                                                                   | The narrowest rule (one exact tool, no shell), so the most conservative default. The plugin registers `vox mcp` wherever it is enabled, as its hooks already run. The tool name becomes plugin-scoped (expected `mcp__plugin_vox_vox__say`; to verify), so docs and rules change. The CLI stays available: the request envelope already says "or `vox say` if the tool is missing". Needs the invariant reworded to allow a default. |
| **D. A setup step that asks once, with a default pre-selected, and writes the rule** (`vox setup` or `/vox:setup`) | Press Enter (or pick the other path)                                                                                                   | Keeps an explicit choice, so the invariant is satisfied as written, and removes the hand edit. Adds a command that writes the user's Claude Code permission settings. Per principle 7 it should show what it will write, ask before writing, merge safely and be reversible. **M**.                                                                                                                                                  |
| **E. The bridge approves its own `say` in the PermissionRequest hook**                                             | Nothing                                                                                                                                | Fastest, but it moves consent into the security core and sits badly with "Consent comes only from the voice model's trigger phrases" and principle 11's tightly scoped core. Not recommended.                                                                                                                                                                                                                                        |

**Recommendation: C, delivered through D.** The plugin bundles the MCP server, so no registration
command is needed. A setup step offers "MCP tool (recommended) / CLI" with MCP pre-selected and
writes the one exact-tool rule after showing it. That keeps the explicit, optional choice the
invariant asks for, makes the default the most conservative option (principle 5), hides the choice
from users who don't care (principle 6) and removes the hand edit (principle 10). Suggested
invariant wording: "Setup offers MCP or CLI, with a conservative default pre-selected; the other is
one step away and documented. Neither is required." If bundling the server is not wanted, B
through D is the next best.

### D2. How the plugin reaches users

| Option                                                                                                     | Effects                                                                                                                                                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. Make `mike-north/agentvox` public                                                                       | Removes the blocker. Version skew with npm remains unless the marketplace entry is pinned to released refs. Exposes the repository's working history.                                                                                                                  |
| B. Ship the plugin inside the npm package; setup adds it as a local marketplace from the installed package | No GitHub access needed. Plugin and bridge always match, which removes [finding 3](#3-the-npm-release-and-the-plugin-dont-match)'s class of bug. One install. The plugin updates only with `npm update -g agentvox`. Switching Node versions under nvm moves the path. |
| C. A separate public marketplace repository pinned to release tags                                         | Public and versioned, at the cost of another repository to keep in step.                                                                                                                                                                                               |

**Recommendation: B** (it fixes both access and skew in one move), and A later when the project
goes public.

### D3. Where credentials live

| Option                                                                        | Effects                                                                                                                                                                               |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. As now: a `.env` in each project, or exported in the shell                 | Per-project setup. A project's own `OPENAI_API_KEY` can be picked up silently. A live key in a repository file, with no gitignore advice.                                             |
| B. Add a user-level file, `~/.agentvox/.env`, created with mode 0600 by setup | One place, set once, outside any repository. Needs a precedence rule; suggested: shell, then the user file, then the project `.env`. The start-up log already names the file it read. |
| C. The OS keychain                                                            | The most secure at rest. Platform-specific, larger work, harder to debug.                                                                                                             |

**Recommendation: B**, with C as a later enterprise-friendly option (principle 7).

### D4. Node support floor

`main`'s bridge started, `doctor` answered and MCP `say` worked under Node 22.23.4. That was a
smoke test; the test suite, the page and a call were not run on 22.

| Option                                        | Effects                                                                                                                        |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| A. Keep Node 24, with a clear runtime message | Users on 22 must upgrade first, minutes outside our control, but they are told plainly ([N1](#changes-that-need-no-decision)). |
| B. Support Node 22 too                        | Widens who can install in one step. Commits to testing on two lines.                                                           |

**Recommendation: A now**, and run the suite on 22 before considering B.

### D5. The transcript-logging default (noticed, not part of the first-run timing)

The event log keeps what was said in full for 14 days by default (`VOX_LOG_TRANSCRIPT=off` keeps
only lengths). It stays on the laptop, and keeping it in full helps debugging. But principle 5 asks
that defaults lean conservative. Options: keep the default, or flip it to lengths only and let
users opt in to full text. No recommendation. It is raised because a review of defaults should not
skip it.

### D6. What the two-minute clock includes

This review starts the clock when the newcomer opens the README's Install section with the key in
hand, and reports totals with and without reading time. If the maintainer means something else (for
example, excluding the reading, or starting with Claude Code already open), the totals shift as the
table below shows.

## Time to a first call

### Today (published 0.2.0, Node 24, repository access, CLI path, Claude Code not yet running)

| Step                                                | Measured (this container)      | Estimate for a person (not run) |
| --------------------------------------------------- | ------------------------------ | ------------------------------- |
| Read "Install" to "Quick start" (about 800 words)   | n/a                            | 1:30 to 4:00                    |
| `npm install -g agentvox`                           | 10.1 s (cold cache)            | +5 s typing                     |
| `claude plugin marketplace add mike-north/agentvox` | 1.9 s                          | +5 s                            |
| `claude plugin install vox@agentvox -s user`        | 0.45 s                         | +5 s                            |
| Decide MCP or CLI, and where the rule goes          | n/a                            | 15 to 45 s                      |
| Merge the rule into `~/.claude/settings.json`       | n/a                            | 30 to 90 s                      |
| Write the `.env` with key and project id            | n/a                            | 20 to 45 s                      |
| Start Claude Code in the project                    | not measured                   | 5 to 10 s                       |
| `/vox:voice`                                        | 0.72 s (its script)            | 3 to 8 s (Claude's turn)        |
| Allow the microphone, hear the greeting             | not run                        | 5 to 15 s                       |
| **Total, without reading**                          | **about 13 s of machine time** | **about 1:50 to 4:00**          |
| **Total, with reading**                             |                                | **about 3:30 to 8:00**          |

The MCP path adds `claude mcp add` (0.43 s measured, plus typing). If Claude Code is already open,
add `/reload-plugins` or a restart, which the README doesn't mention. Off the happy path:

- **Node 22:** blocked, with no error.
- **No repository access:** blocked.
- **`/vox:voice` run before the key:** an estimated 2 to 10 minutes to find and kill the bridge.
- **A second `/vox:voice` with 0.2.0:** the same.

### What would get it under two minutes

| Change                                                                                                          | Removes                               | Source           |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------- | ---------------- |
| Public or npm-bundled plugin; no Node 22 placeholder                                                            | The two blockers                      | D2, N1           |
| A setup step that installs the plugin, asks one defaulted question, writes the rule and the user-level key file | 2 commands, 2 hand edits, 3 decisions | D1 (C via D), D3 |
| Release `main`; `/vox:voice` checks versions and voice readiness                                                | Skew and the keyless trap             | N2, N3, N6       |
| A three-step Quick start at the top of the README, the choice moved to an advanced section, Requirements first  | Most of the reading                   | N7               |

Projected flow, estimated:

| Step                                                                            | Estimate        |
| ------------------------------------------------------------------------------- | --------------- |
| `npm install -g agentvox`                                                       | 10 to 15 s      |
| The setup step: paste the key and project id, press Enter to accept the default | 30 to 45 s      |
| Start Claude Code and run `/vox:voice`                                          | 10 to 20 s      |
| Allow the microphone, hear the greeting                                         | 5 to 15 s       |
| Read a three-step Quick start                                                   | 20 to 30 s      |
| **Total**                                                                       | **75 to 125 s** |

That fits the two-minute budget at the low end and is within reach at the high end.
