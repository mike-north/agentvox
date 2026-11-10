# Leave a running bridge alone

## When to apply

Before stopping, killing or restarting the bridge, freeing port 7331, starting a second bridge,
pressing Call or running `/vox:voice`, or anything else that would rebind or replace the running
bridge.

## Why

The bridge on port 7331 may be carrying someone's live call, possibly the very conversation that
asked you to work. Killing it hangs up mid-sentence; calling from another session hangs the call
up there (the bridge asks first, but a yes to that question ends the call). Either is disruptive
and cannot be undone.

## Rules

1. **Check before touching it.**
   `curl -s 'http://127.0.0.1:7331/api/surface/snapshot?host=cli&role=launcher&surfaceId=diagnostic'`
   (or `vox doctor`) reports the call's phase and the bound session. It is read-only: it does not
   bind or disturb a call. Only a refused connection means no bridge is running: any HTTP answer,
   including a 404 from a bridge older than this checkout, means one is, and it may be carrying a
   call.
2. **Never stop, kill or restart a running bridge without asking**, even when a rebuild needs it.
   Ask in the terminal, and by voice too if the session is voiced: say what you need and why.
3. **Do not call or re-bind from another session** (Call, `/vox:voice`, a `call.place` or
   `session.bind` surface command) unless the user asked for it.
4. **Use another port for experiments.** `vox start --port <n> --no-open` (and `VOX_PORT=<n>` for
   `vox say`) runs a second bridge without disturbing the first. The plugin's hooks still report
   to 7331, so the second bridge sees no hook events.
5. **Page-only changes need no restart.** Rebuild and reload the page instead (see the
   `run-agentvox-locally` skill).

## Running tests

**On macOS the kernel stops it.** Every package's `test` script, `pnpm test:scripts` and `pnpm vitest`
run under `scripts/test-sandboxed.sh`, which applies a `sandbox-exec` rule denying outbound
connections to `localhost:7331` (and any port in `VOX_TEST_GUARD_EXTRA_PORTS`). Every descendant
inherits the rule and cannot shed it: `env -i`, a rewritten `PATH` and `/usr/bin/curl` all fail with
a refused connection. `sandbox-exec` cannot nest, so a run already inside a sandbox (an agent's own
sandbox, or the wrapper itself) is refused loudly (exit 78) rather than run unguarded; set
`VOX_TEST_NO_SANDBOX=1` only to accept environment-guard-only protection. A bare `pnpm exec vitest`
from the root is **not** covered by the kernel rule (it still loads every project's environment
guards through the root `vitest.config.ts`); use `pnpm vitest`. On Linux and CI no live bridge runs,
so the wrapper says so and only the environment guards apply. `pnpm test:sandbox` proves the rule
against a scratch port (it cannot run inside the wrapper).

**The environment guards remain as defence in depth.** The vitest setups of the server package, the
plugin's contract tests (`*.spec.ts`), `packages/contracts` and `scripts/` arm `scripts/bridge-guard/`;
a test in `scripts/` fails if a config lacks it. It fails any test that reaches port 7331 by `fetch`,
`http`, `net` or a spawned program, however the address is spelled, and records the attempt so a test
that swallows the error still fails. Every program a test spawns gets a Node preload (which installs
the same guard for its own children) and a guard-owned `curl` shim first on `PATH` (made from the
shim and the usual system directories when the child has no `PATH`). The shim refuses a guarded URL
whatever the client passes, including `-K`, `--resolve`, `--connect-to` and octal or hex hosts. A
test that asserts the URL a client built hands a script-stub `curl` that URL by setting
`VOX_TEST_STUB_SEES_GUARDED_URL=1`. The plugin's engine suite (`claude plugin test .`) is not under
either guard: it never opens a socket, because `fake-bridge.ts` answers the hooks' `http.fetch` and
`process.run`.

A recognised bridge client (`vox`, `start-bridge.sh`, `bridge-hook.sh`, a Node `cli` entry, `claude`
with `-p` or `--plugin-dir`) must also come with proof that the test chose its port: `VOX_PORT` or
`start --port` set to a test port; or a `curl` stub first on `PATH` (shell clients); or
`VOX_TEST_DEFAULT_PORT_BLOCKED=1` to assert what an unset, empty or invalid port does, relying on the
preload and the shim; or, for hooks, a script that no longer names 7331. A `claude` run needs its own
`CLAUDE_CONFIG_DIR`.

**Not covered by the environment guards** (the kernel rule covers all of these on macOS): a child
started under `env -i`, `PATH` rewritten inside
a child (`export PATH=/usr/bin:$PATH`), `curl` by absolute path, a grandchild whose environment a
non-Node program rebuilds, worker threads (Node runs no `--import` in one), and clients that are
neither Node nor `curl`.

1. **Run `pnpm test` (or vitest) only on a branch whose harness has the guard**, or with `VOX_PORT`
   exported to an unused port in that same shell (`export VOX_PORT=47999`). On a branch without the
   guard, an unset, empty or malformed `VOX_PORT` in a test falls back to 7331.
2. **Every probe sets `VOX_PORT` explicitly**, to a port of your own listener. This covers `vox say`,
   `vox link`, `vox doctor`, the MCP tools and the hook scripts you run by hand.
3. **Unset and empty cases are tested only against a stub** (a fake `curl` on `PATH`) or by
   inspecting the URL, never against the network. A new test that spawns a bridge client uses the
   same rule or the guard fails it.

## Verify

You did not end a call you were not asked to end, and no test or probe you ran reached 7331.
