# Contributing to Agent Vox

Thanks for helping. This guide covers the development loop. [AGENTS.md](AGENTS.md) holds the
project map, the invariants and the conventions that apply to everyone (it is written for coding
agents but is just as useful to read yourself), and [README.md](README.md) covers using the tool.

## Setup

You need Node 24 (see `.nvmrc`), pnpm (the version pinned in `package.json` `packageManager`;
`corepack enable` picks it up), and Claude Code 2.1.224 or later with messaging enabled to try
the full loop.

```bash
pnpm install
pnpm build
```

To talk to a session you also need an OpenAI key that can create GPT-Live sessions. Put it in a
`.env` in `~/.agentvox/` (the bridge reads no project `.env`, so a checkout's own `.env` is not used):

```bash
OPENAI_API_KEY=...
OPENAI_PROJECT_ID=...
```

Then run your checkout rather than the published package. Put `vox` on your `PATH` with a symlink
to your checkout's `bin/vox` (it follows the link back to your build, so a rebuild is picked up
without reinstalling), install the plugin from the local marketplace, and register the MCP server:

```bash
ln -sfn "$PWD/packages/server/bin/vox" "$(dirname "$(which pnpm)")/vox"
claude plugin marketplace add "$PWD"
claude plugin install agentvox@agentvox -s user
claude mcp add -s user vox -- vox mcp
```

## The dev loop

| Command      | Use it for                                                                      |
| ------------ | ------------------------------------------------------------------------------- |
| `pnpm build` | Build the server, the page bundle and the remote page.                          |
| `pnpm check` | Typecheck, lint, validate the plugin, and check formatting (markdown included). |
| `pnpm test`  | Run every test suite.                                                           |
| `pnpm fix`   | Apply eslint and prettier fixes.                                                |

Inside the server package, `pnpm test:watch` runs vitest in watch mode and `pnpm build:web`
rebuilds only the page bundle.

While iterating on the server or contracts, `pnpm check:ts` typechecks and lints just those two
packages through Nx's local cache, skipping whatever has not changed since its last pass (see
[AGENTS.md](AGENTS.md#fast-typecheck-and-lint-while-iterating)). It is a shortcut, not the gate:
`pnpm check` still has to pass.

`pnpm check` fails on stale generated plugin artifacts and marketplace registries, locally as
well as in CI. After changing a plugin config, run `pnpm build:plugins` to regenerate them, then
rerun `pnpm check`.

### Running from a checkout

In the Claude Code session you want to drive, press Call on the bar above the prompt (or run
`/agentvox:vox`, the same action). It starts the bridge in the background if none is running
(`vox start`, logging to `~/.agentvox/server.log`), places the call from that session, and opens
or raises the companion page at http://127.0.0.1:7331, which starts the call. With a call up in
another session it asks first.

What to do after a change depends on what you changed:

- **Companion page** (`src/web/`, `public/`): run `pnpm build` (or `pnpm build:web` in the server
  package) and reload the page. The bridge reads static files from disk on every request, so it
  does not need a restart. Reloading ends the current call.
- **Bridge code** (anything else under the server's `src/`): run `pnpm build`, then restart the
  bridge and press Call (or run `/agentvox:vox`) again. Restarting drops any call in progress, so check first
  (`vox doctor`, or `curl -s 'http://127.0.0.1:7331/api/surface/snapshot?host=cli&role=launcher&surfaceId=diagnostic'`,
  shows `"phase":"live"` during a call).
- **`bin/vox`**: no build step; the next invocation uses the new script.
- **Plugin** (the plugin directory named in AGENTS.md): installed plugins are copied into Claude
  Code's cache, so reinstall the plugin from the local marketplace and start a new Claude Code
  session to pick up changes. The plugin directory holds only what users install: its tests,
  fixtures and test config live in the plugin tests package (see AGENTS.md).

## Testing

Pick the layer that matches the change, and usually more than one:

- **Unit** tests for pure logic (the delegation router, triggers, turn assembly, crypto), with
  injected fakes. Most of `test/` is this layer.
- **Integration** tests where a change crosses a boundary: the HTTP routes run on a real listener
  (`test/http/helpers.ts`), the mailbox against an in-memory store with the real crypto.
- **UAT** for anything user-visible: the suites in `test/cli/` run the real `bin/vox` as a subprocess
  and check stdout, stderr and exit status. Change CLI output, flags or exit codes, and update the
  suite that exercises them.
- **Structural page tests** (`test/web/*-page.test.ts`) read `public/index.html` and `style.css`
  and assert on the markup and CSS rules a design decision depends on.

Write expected values from the spec or design doc, not from the program's current output; no
snapshot or gold-master tests. Every bug fix comes with a regression test that fails without it.
See `.claude/rules/testing.md` for the details.

The plugin's hooks are tested from the plugin tests package: its `pnpm test` stages a copy of the
plugin with the tests laid over it, then runs the engine suites (`claude plugin test`) and the
vitest contract specs against that copy. `pnpm check` fails if the plugin directory gains a test,
spec, snapshot, testing fake or development config.

On macOS, `pnpm test` and `pnpm vitest` run under `scripts/test-sandboxed.sh`, a kernel rule that
stops tests reaching a live bridge on port 7331. Inside another sandbox it exits 78 (a sandbox cannot
nest); `VOX_TEST_NO_SANDBOX=1` runs with the environment guards only and skips the sandbox tests.
Use `pnpm vitest`, not `pnpm exec vitest`, which loads the guards but not the kernel rule.

### Mutation testing

After `pnpm build`, run `pnpm mutate` to see which changes to contracts and server code the existing
Vitest tests detect. Mutation testing is opt-in and local. The first contracts run took about
11 minutes on a four-CPU machine, and a full server run can take hours. Subsequent runs can reuse
incremental results. The latest HTML, JSON and console reports and incremental state live under
`reports/mutation/` in each package.
The mutation command uses the same macOS kernel guard as the ordinary tests.

To scope a run, pass a package-relative file or quoted directory glob to that package's script.

```sh
pnpm --filter @agtvox/contracts mutate --mutate src/tools.ts
pnpm --filter agentvox mutate --mutate 'src/http/**/*.ts'
```

The server run includes browser modules exercised by Node tests and excludes the browser entry
point and DOM helpers that require a page. Subprocess tests still run, but Vitest's mutant
selection does not reach the processes that run the bundled CLI, bridge or MCP entry points.

## Changesets

Any user-visible change to a released package needs a changeset: the published `agentvox`
package, or the agentvox plugin (`@agtvox/plugin`, which ships through this repo's marketplace rather
than npm):

```bash
pnpm changeset
```

Pick the bump by impact: `patch` for fixes, `minor` for features **and for breaking changes**.
The project stays on 0.x, so never choose `major`; a CI check rejects changesets that would take a
package to 1.0. Internal-only changes (tests, docs for contributors, CI) need no changeset; the
`changeset` CI check asks for one only when shipped files change, and a change to them that
should not be released takes `pnpm changeset --empty` instead. Write the summary for users: what
changed for them, not how it was done. [RELEASING.md](RELEASING.md) covers the release process.

## Commits and pull requests

- `main` is protected: open a pull request, and it merges once the required CI checks pass (CI runs
  `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm check` and `pnpm test`).
- Commit under your own name and email; the project imposes no authorship convention.
- Keep commits focused, with messages that say what changed and why.
- Fill in every section of the pull request template, including "User-facing ramifications and
  trade-offs": what users can now do and can no longer do, the trade-offs made, and anything that
  gets worse or riskier (or "Internal only: no user-facing change", with why). It is never empty and
  never only gains. When you meet a choice that affects what users can do, what is restricted, or
  how security trades against usability, raise it with the maintainer before settling it. See
  `.claude/rules/product-ramifications.md`.
- Never commit `.env` or any other secret. `.claude/settings.local.json` and `.claude/worktrees/`
  are local state and stay untracked.
