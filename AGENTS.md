# Agent Vox: guide for coding agents

Agent Vox is a voice front door for a coding-agent session. A bridge server connects OpenAI's
GPT-Live voice model, through a browser companion page that holds the microphone and speaker, to
an agent that does the work in a terminal. Claude Code receives spoken requests as messages tagged
`[agentvox · request <id>]`; a shell agent receives them through `vox listen`. Agents answer aloud
through `say`.

This file is the single source of guidance for every agent (`CLAUDE.md` imports it). Humans start
with [CONTRIBUTING.md](CONTRIBUTING.md); users start with [README.md](README.md).

## Project map

Paths that may move are written here and nowhere else in the contributor docs. Other docs say
"the plugin directory" and mean the path below.

- **Plugin directory:** `agent-plugins/agentvox`
- **Server package:** `packages/server`
- **Contracts package:** `packages/contracts`
- **Plugin tests package:** `packages/plugin-tests`
- **Contributor plugin directory:** `.claude/skills/vox-dev`

| Where                                        | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| server package, npm `agentvox`               | The bridge, the `vox` command and the companion page.                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `scripts/build-server.mjs`                   | Bundles the two Node entry points into `dist/` with esbuild, inlining the private `@agtvox/*` packages.                                                                                                                                                                                                                                                                                                                                                                     |
| `src/cli.ts`                                 | Bridge commands and shell command dispatch; `shell/command.ts` handles `vox session` and `vox listen`; `link-command.ts` mints a phone link; `doctor-command.ts` inspects the bridge for both CLI and MCP; `stop-command.ts` asks the bridge to exit.                                                                                                                                                                                                                       |
| `src/server.ts`                              | Wires every component onto one router, served on the loopback port (7331) and the private socket `~/.agentvox/run/<port>.sock` (`private-socket.ts`).                                                                                                                                                                                                                                                                                                                       |
| `src/claude/`                                | Claude Code side: `adapter.ts` (the bridge's `AgentAdapter`), inbox posting, the request envelope, the hook receiver, session discovery, interrupt.                                                                                                                                                                                                                                                                                                                         |
| `src/shell/`                                 | Shell agent request queue and the CLI session and listen commands.                                                                                                                                                                                                                                                                                                                                                                                                          |
| `src/openai/`                                | GPT-Live side: the live session and the voice model's prompt (including its spoken trigger phrases).                                                                                                                                                                                                                                                                                                                                                                        |
| `src/core/`                                  | Transport-agnostic logic: the delegation router (all cross-party state), turns, triggers, the user's name in texts.                                                                                                                                                                                                                                                                                                                                                         |
| `src/http/`                                  | Tiny router (exact paths, loopback `Host` guard), `/api/*` routes, the surface WebSocket.                                                                                                                                                                                                                                                                                                                                                                                   |
| `src/observability/`                         | The event log: the typed event catalogue, JSONL files in `~/.agentvox/events/`, redaction at the sink.                                                                                                                                                                                                                                                                                                                                                                      |
| `src/mailbox/`                               | Optional phone link: sealed WebRTC offer and answer through a private S3 bucket.                                                                                                                                                                                                                                                                                                                                                                                            |
| `src/mcp/`                                   | The stdio MCP server (`vox mcp`) that gives agents the `say`, `listen`, `doctor` and `ready` tools.                                                                                                                                                                                                                                                                                                                                                                         |
| `src/web/`                                   | Companion page source, bundled by esbuild into `public/main.js`; own tsconfig (DOM lib).                                                                                                                                                                                                                                                                                                                                                                                    |
| `public/`                                    | Static page assets (`index.html`, `style.css`); `main.js` and `remote.html` are build output, untracked.                                                                                                                                                                                                                                                                                                                                                                    |
| `bin/vox`                                    | Bash dispatcher: `vox say` is bash, curl and find; other subcommands exec the Node programs in `dist/`.                                                                                                                                                                                                                                                                                                                                                                     |
| `test/`                                      | Vitest suites mirroring `src/`. The UAT for `bin/vox` lives in `test/cli/`.                                                                                                                                                                                                                                                                                                                                                                                                 |
| `e2e/`                                       | The call test loop (`pnpm e2e:call`): a real bridge, page, plugin and scratch Claude session with a scripted voice model (Tier A), or the real one (Tier B, local only); never packed.                                                                                                                                                                                                                                                                                      |
| `e2e/harness/headless-chrome.ts`             | The only place Chrome is started for automation: always `--mute-audio`, scratch profile, own process group, stopped by pid. `pnpm check` fails on any other Chrome spawn.                                                                                                                                                                                                                                                                                                   |
| contracts package, `@agtvox/contracts`       | Private: the types and zod schemas every boundary shares; bundled into `agentvox`, imports only zod.                                                                                                                                                                                                                                                                                                                                                                        |
| `src/`                                       | `tools.ts` (`say`, `listen`, `doctor`), `surface-state.ts` and `ui-event.ts` (what the page is sent), `agent.ts`, `voice.ts`, `call.ts`, `correlation.ts` (event ids); one entry, `index.ts`.                                                                                                                                                                                                                                                                               |
| plugin directory, Claude Code `agentvox`     | `/agentvox:vox`, `/agentvox:link` and `/agentvox:vox-feedback` commands, the hooks (command hooks that run `scripts/bridge-hook.sh`), the status-bar hooks module, the `voice-etiquette` skill.                                                                                                                                                                                                                                                                             |
| plugin tests package, `@agtvox/plugin-tests` | Private: the plugin's tests, fixtures, vitest config and checks, kept out of the plugin directory because an install copies that whole directory. Its `scripts/stage.ts` lays the tests over a copy of the plugin (the engine loads a hooks module only from inside the directory it tests); `scripts/validate.mjs` is also the guard that fails when the plugin directory gains a test or spec file, a test directory, a snapshot, a testing fake or a development config. |
| contributor plugin directory, `vox-dev`      | Private: contributor skills (`vox-dev:run-agentvox-locally`, `vox-dev:preview-companion-page`, `vox-dev:add-changeset`, `vox-dev:release`), loaded from the checkout as the skills-directory plugin `vox-dev@skills-dir`. Never published; `.claude/skills/` holds nothing else, and the user plugin never holds these skills.                                                                                                                                              |
| `docs/superpowers/specs/`                    | Design docs. Read the relevant one before changing a subsystem's behavior.                                                                                                                                                                                                                                                                                                                                                                                                  |

## Commands

Run from the repository root (Node 24, pnpm via `packageManager`).

| Command          | Does                                                                                           |
| ---------------- | ---------------------------------------------------------------------------------------------- |
| `pnpm install`   | Install the workspace.                                                                         |
| `pnpm build`     | Build every package (server `dist/`, the page bundle, the remote page).                        |
| `pnpm check`     | Typecheck, eslint, plugin validation, prettier (md/json/yaml), release guards.                 |
| `pnpm check:ts`  | Typecheck and type-aware lint of the server and contracts only, through Nx's local cache.      |
| `pnpm test`      | Every package's tests (the plugin's needs the `claude` CLI), then `scripts/`'s.                |
| `pnpm mutate`    | Opt-in Stryker runs for contracts and server. See CONTRIBUTING.md for scope and reports.       |
| `pnpm fix`       | Apply eslint and prettier fixes.                                                               |
| `pnpm changeset` | Record a user-visible change to a released package (see RELEASING.md).                         |
| `pnpm e2e:call`  | Run whole calls end to end with nobody at the keyboard (local: macOS, Chrome, `hc`, `claude`). |

The server source typecheck runs in `pnpm check` and before release packing.

### Fast typecheck and lint while iterating

While editing the server package or the contracts package, run `pnpm check:ts` instead of
`pnpm check` or a package's own `check`. It runs five checks as separate Nx tasks
(`check:typecheck`, `check:typecheck-web` for the browser page's DOM tsconfig and `check:lint-ts`
on the server; `check:typecheck` and `check:lint-ts` on contracts), after a sixth, contracts'
`build`, because the server typechecks against contracts' built declarations. A task whose inputs
match any earlier passing run in this checkout replays that result, so an unchanged rerun takes
seconds instead of a minute. Uncommitted, new and gitignored TypeScript files count as changes, and
so does an install that differs from the last one. A change to contracts' source re-runs the
server's tasks too; a change to its tests re-runs only contracts'. One task on its own is
`pnpm exec nx run agentvox:check:lint-ts` (any project and target above); `--skip-nx-cache`
forces a real run.

Every `pnpm check:ts` rewrites `packages/contracts/dist`, as `pnpm build` does, even when the build
replays from cache. Do not run it at the same time as another command in the same checkout that
reads that directory (`pnpm check`, `pnpm test`, the dev server): the reader can briefly find the
declarations missing and fail.

`pnpm check:ts` covers only those two packages' TypeScript and lint. A change to anything else, or
to a shared config (`tsconfig.base.json`, `eslint.config.js`, the lockfile), still needs the full
`pnpm build && pnpm check && pnpm test` before it is done. The cache lives in `.nx/cache` in this
checkout; nothing is shared with other checkouts or machines unless `NX_CACHE_DIRECTORY` is set.

Work is done when `pnpm build && pnpm check && pnpm test` pass. CI runs those same commands.
Its check and test jobs each run `pnpm install --frozen-lockfile` and `pnpm build` before
running in parallel, and the required `verify` check waits for both to pass.

Every export of the contracts package carries a TSDoc comment with a release tag (`@public`,
`@beta`, `@alpha` or `@internal`); API Extractor and eslint both fail without one. The package's
exported API is recorded in its `etc/contracts.api.md`. `pnpm check` fails while that report is out
of date, and `pnpm fix` rewrites it; commit the result with the change that caused it.

`pnpm check:plugins` makes stale generated plugin artifacts and marketplace registries fail both
locally and in CI. The installed aipm CLI has no strict-validation flag, so the script scopes
`CI=true` to `aipm validate` to make its freshness findings fatal. After changing a plugin config,
run `pnpm build:plugins` to regenerate the artifacts, then run `pnpm check` again.
A change to the contracts package's source can make the plugin's bundled contracts and the generated
block in `bin/vox` stale too; `pnpm generate:contracts` rewrites them.

A PR that changes call behavior also attaches a `pnpm e2e:call` report (Tier A). For a question
about the voice model itself, `pnpm e2e:call --tier B <scenario>` runs the real model: it costs
money, needs named scenarios and stops at 3 call-minutes a run unless `--budget-minutes` says
otherwise. Each scenario ends with a line naming its outcome: PASS, FAIL, NOT EXERCISED or
CONFOUNDED. The run exits 0 when every scenario passed and 1 when one failed. It exits 3 when none
failed but one gave no verdict (not exercised, confounded, or skipped for the budget): nothing is
shown broken and nothing is proven, so a caller must not read it as a pass. An abandoned run
exits 2. Runs go one at a time: a second run waits for the first. The loop picks its own free
port, and a guard in the scratch session refuses any tool call naming 7331. `--checkout <dir>`
runs the loop against another built checkout. The scenarios are `what-branch` (`-mcp` and `-cli`),
`port-guard`, `kernel-guard`, `queued-handover` (a request handed over while a turn typed in the
terminal runs is told to the voice model as queued, then as started), `lost-microphone` and
`lost-microphone-at-start` (the call's microphone is lost mid-call, or before it is live, with no
other input: one report, a visual alert and a falling disconnect tone), `quoted-phrase`
(`-stale`, `-dropped` and `-dropped-asked`: the user's words quoted back with a trigger phrase
named, not spoken; Tier B runs the two `-dropped` ones, whose second call follows one the run ends
as a lost page would, and in `-dropped-asked` the user then asks what their question was),
`standby-probe-reply` (Tier B measures a terminal reply appended after a completed delegation and standby, before and after speech),
`standby-probe-keepalive` (Tier B measures idle pauses while sending thinking appends),
`standby-probe-idle` (Tier B measures idle pauses after small talk without a delegation),
`shell-stop-notice` (`-heard`, `-unheard`, `-capped`: `vox stop` waits for a shell call's
closing notice to be said, from the twelve-second start allowance up to the thirty-second cap),
`shell-held-reply` (`-lease`, `-session-end`, `-stop`, `-stop-skipped`: a shell reply and end notice the call refuses
are held for that call and said once it can take them, and a stop reports a reply the model skips; these scenarios play the shell agent
through the checkout's `vox`), `ready-from-thread` (`-mcp` and `-cli`: asked in the terminal,
the session readies a call, the page names it and no call starts until Call is pressed), and
`phone-link` and `phone-rejoin`,
which exercise phone calls and reload recovery through the mailbox against LocalStack, only when
`VOX_E2E_LOCALSTACK_ENDPOINT` is exported (never AWS, dummy credentials, a bucket of the run's own);
otherwise it is skipped. A new scenario is one file in
`packages/server/e2e/scenarios/`. A run keeps what it creates in one root under `/tmp`
and points `TMPDIR` at a directory inside it, so a scenario's `os.tmpdir()` directories need no
clean-up. The root is removed when the run ends, including when it is interrupted while waiting for
the run lock; `--keep` keeps it (in `/tmp`, marked so a later run never sweeps it). `pnpm
e2e:temp-leaks` takes the run lock, runs a scenario with an empty root parent and `TMPDIR` and fails if either holds
anything afterwards, or if an `agentvox-e2e-*` or `vox-e2e-*` entry that was not in `/tmp` before is
still there; a directory made elsewhere under another name is not seen.
Two overrides exist for tests of the loop and for that proof only, never for a real run:
`VOX_E2E_RUN_LOCK_PATH` names a lock file to use instead of the per-user one, and
`VOX_E2E_RUN_ROOT_PARENT` names a directory (short enough for the bridge's socket path) to make the
run's root in instead of `/tmp`. See `docs/superpowers/specs/2026-11-10-call-test-loop.md`.

## Rules

The rules in [`.claude/rules/`](.claude/rules) apply to every agent, not just Claude Code. Read
the ones that match your task before starting:

- `typescript.md`: strict types and lint suppressions.
- `durable-intent-comments.md`: what comments say and never say.
- `testing.md`: test layer choice and spec-first assertions.
- `secrets.md`: the keys in `~/.agentvox/.env` are never printed or committed.
- `interface-semantics.md`: routes, tools and contracts are modeled by meaning.
- `live-bridge.md`: a running bridge may be carrying someone's call, and how to run tests without reaching it.
- `spoken-replies.md`: answering when the session itself is voiced.
- `product-ramifications.md`: every PR states its user-facing ramifications and trade-offs, and product
  decisions go to the person directing the work.

Task skills are the contributor plugin `vox-dev`, in the contributor plugin directory:
`vox-dev:run-agentvox-locally`, `vox-dev:preview-companion-page`, `vox-dev:add-changeset` and
`vox-dev:release`. Claude Code loads it from the checkout once you accept the folder's trust dialog.
Start Claude Code at the repository or worktree root, because a session started in a subdirectory
does not load it. To turn it off for yourself, set `"vox-dev@skills-dir": false` under
`enabledPlugins` in `.claude/settings.local.json`.

## Invariants

These hold across the codebase; a change that breaks one needs a design discussion first.

The product principles in [docs/product-principles.md](docs/product-principles.md) are the outcomes
these invariants serve. Weigh a change against them; only the maintainer changes them.

- **Loopback only.** The bridge listens on `127.0.0.1` and on its private socket
  `~/.agentvox/run/<port>.sock` (a `0700` directory it refuses to use if it is not the user's
  and private), and rejects requests whose `Host` is not a loopback name. On macOS and Linux the TCP
  port serves only connections the operating system says the bridge's own user holds
  (`http/peer-owner.ts`), and refuses one it cannot identify. This separates accounts, not programs
  of one user. Remote access goes only through the sealed S3 mailbox.
- **Terminal callers use the private socket.** Hooks, the band, `vox` and the MCP server address
  `~/.agentvox/run/<port>.sock`; they do not fall back to TCP. A missing or refused socket is not
  evidence that an older TCP-only bridge has stopped. Each checks first, by the rules the bridge
  binds under, that the state and run directories are the user's own and private, and sends nothing
  when they are not.
- **Secrets stay with the bridge host.** The OpenAI key, project id and AWS credentials are held
  by the host running the bridge. A shell agent may run the bridge in a cloud container whose
  secrets supply these settings. Credentials never reach the page, the bucket or a log line.
- **The bridge never blocks Claude Code.** Hooks and `vox say` fail fast when no bridge is running;
  hook endpoints never answer an unexpected payload with an error.
- **Consent comes only from the voice model's trigger phrases.** The user's raw speech is never
  parsed to approve a permission, stop Claude or hang up.
- **Only `say` text is spoken.** Nothing else Claude produces is read aloud.
- **Call initiation respects the person's choice.** A ring offers pickup without opening the
  microphone or starting the voice service. An unanswered ring releases only its temporary binding.
  Pressing Call on the band or typing an engine-attested direct `/agentvox:vox` command authorizes the
  companion page to start immediately. A phone link minted through a human entry point starts on
  open. Shell-session invitations wait for **Start call** in the phone page only. The bridge accepts
  a valid offer from the invitation without independently verifying the press. The bridge refuses
  laptop offers on the terminal socket or without the companion origin, and a ring pickup must match
  the current, unexpired ring. Direct Call placement uses the private socket. The plugin refuses
  visible Bash requests to place or pick up a call. Deliberately disguised same-user code can
  request direct Call placement over the private socket, imitate browser pickup traffic, or drive
  browser input. These checks do not provide process authentication.
- **MCP and CLI have parity (MUST).** Every capability the agent can use is available both as an
  MCP tool (`vox mcp`) and as a `vox` subcommand, with the same inputs, validation (one shared
  schema, `tools.ts` in `@agtvox/contracts`), limits and results. A change to one surface lands on
  the other in the same change, with tests on both. Parity covers the capabilities the agent uses
  (today `say`, `listen`, `ring`, `doctor` and `ready`), not surface infrastructure such as `vox start`, `vox probe`,
  `vox link`, `vox hang-up`, `vox stop` and `vox watch`, which have no MCP twin. `doctor` is one inspector
  (`doctor-command.ts`) behind both surfaces, with one no-argument schema in `tools.ts`.
  `vox link` is a terminal command for people. `/agentvox:link` mints only for an engine-attested
  direct user command (`composer` or `bridge`), and its own output tells the person that the
  link stays in conversation history, syncs to remote viewers and is visible to the model.
  Relayed voice requests and other program-origin messages cannot mint through that command.
  The plugin refuses explicit Bash mint calls, and `vox link` refuses the agent-tool environment.
  With `CLAUDECODE` set, `vox session start` can mint a shell invitation only after its own
  fresh child acknowledges the requested binding over its startup channel. An existing bridge
  is refused before binding or minting. Shell invitations retire with the issuing session.
  Deliberately disguised same-user code can evade these checks; that residual is not a supported
  mint path and must not be described as process authentication.
  This human entry point adds no agent-facing mint tool; any future agent-facing link capability
  must have MCP and CLI parity.
  `ready` (`ready-command.ts`) is the one agent capability that may move the binding: only to the
  caller's own session, only while no call is up or being placed, and it never starts a call. It
  may also start a bridge, or restart one older than itself through the bridge's own stop route,
  which refuses while a call is not idle.
- **Setup lets the user choose MCP or CLI (MUST).** Installation and onboarding offer an explicit,
  optional choice between MCP-tool orchestration and CLI orchestration (`vox` via Bash, with its
  permission rule). Neither is forced; the docs and any setup flow describe both paths.
- **Hooks run in every session where the plugin is enabled.** The `vox` plugin's hooks and band
  (and the `say` tool, wherever the MCP server is registered) are active in every session where
  they are enabled: with a user-scope install that is every session of that user, with a
  project-scope install only that project's sessions. Endpoints ignore payloads whose `session_id`
  is not the bound session.
- **The project stays on 0.x.** Breaking changes are `minor` changesets, never `major`.
- **No hardcoded versions.** Versions are read from `package.json` (`src/package-version.ts`).
