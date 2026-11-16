# Leave a running bridge alone

## When to apply

Before stopping, killing or restarting the bridge, freeing port 7331, starting a second bridge,
pressing Call or running `/agentvox:vox`, or anything else that would rebind or replace the running
bridge.

## Why

The bridge on port 7331 may be carrying someone's live call, possibly the very conversation that
asked you to work. Killing it hangs up mid-sentence; calling from another session hangs the call
up there (the bridge asks first, but a yes to that question ends the call). Either is disruptive
and cannot be undone.

## Rules

1. **Check before touching it.**
   `curl --unix-socket "$HOME/.agentvox/run/7331.sock" -s 'http://127.0.0.1/api/surface/snapshot?host=cli&role=launcher&surfaceId=diagnostic'`
   (or `vox doctor`) reports the call's phase and the bound session. It is read-only: it does not
   bind or disturb a call. No socket, or a refused connection to it, means no current bridge is
   reachable. Any HTTP answer means one is, and it may be carrying a call. An older bridge can
   still be listening on TCP without a socket; leave it alone too.
2. **Never stop or restart a running bridge without asking**, even when a rebuild needs it.
   Ask in the terminal, and by voice too if the session is voiced: say what you need and why.
   Once the user agrees, stop it with `VOX_PORT=<n> vox stop`, never a signal or a kill composed by
   hand: `vox stop` refuses while a call is up, and `--hang-up` is the user's call to make, not
   yours. Never kill by port: listing a port's processes also lists every client connected to
   the bridge, Claude Code sessions included.
3. **Do not call or re-bind from another session** (Call, `/agentvox:vox`, a `call.place` or
   `session.bind` surface command) unless the user asked for it.
4. **Use another port for experiments.** `vox start --port <n> --no-open` (and `VOX_PORT=<n>` for
   `vox say`) runs a second bridge without disturbing the first. The plugin's hooks still report
   to 7331, so the second bridge sees no hook events. Each bridge also binds its own socket,
   `~/.agentvox/run/<port>.sock`; never remove `7331.sock`, which is the live bridge's, and give
   tests a throwaway `HOME` so their bridges' sockets live under it.
5. **Page-only changes need no restart.** Rebuild and reload the page instead (see the
   `vox-dev:run-agentvox-locally` skill).

## Running tests

**On macOS the kernel stops it, and that is the guarantee.** Every package's `test` script,
`pnpm test:scripts` and `pnpm vitest` run under `scripts/test-sandboxed.sh`, which applies a
`sandbox-exec` rule denying outbound connections to `localhost:7331` (and any port in
`VOX_TEST_GUARD_EXTRA_PORTS`) and the canonical bridge socket directory under the account's system
home, regardless of `HOME`. When `HOME` names a different directory, its canonical socket directory
is denied too. The wrapper refuses to run if it cannot resolve the account home. Every descendant
inherits the rule and cannot shed it: `env -i`, a
rewritten `PATH` and `/usr/bin/curl` all fail with a refused connection. `VOX_TEST_SANDBOXED=1` is
verified against a canary port (9), not trusted. A sandbox cannot nest: where the wrapper cannot
apply its rule (inside an agent's own sandbox) it exits 78 with a message rather than run unguarded.
Set `VOX_TEST_NO_SANDBOX=1` to run anyway on the environment guards alone; the tests that call the
wrapper (`on macOS` in `scripts/bridge-guard.test.ts`, and `pnpm test:sandbox`) then skip with a
reason. A bare `pnpm exec vitest` from the root is **not** under the kernel rule (it still loads
every project's environment guards through the root `vitest.config.ts`); use `pnpm vitest`. On Linux
and CI no live bridge runs, so the wrapper says so and only the environment guards apply.
`pnpm test:sandbox` proves the rule against a scratch port (it cannot run inside the wrapper).

**The environment guards are defence in depth, not the guarantee.** The vitest setups of the server
package, the plugin's contract tests (`*.spec.ts`), `packages/contracts` and `scripts/` arm
`scripts/bridge-guard/`; a test in `scripts/` fails if a config lacks it. It fails any test that
reaches port 7331 by `fetch`, `http`, `net` or a spawned program, and records the attempt so a test
that swallows the error still fails. Every program a test spawns gets a Node preload (which installs
the same guard for its own children) and, when its search path holds a `curl`, a guard-owned `curl`
shim first on `PATH`. The shim refuses the URL forms its tests list (a URL argument, `--url`, `-K`
config files, `--resolve`, `--connect-to`, octal and hex hosts); it does not see `-K -`, `~/.curlrc`,
URL globs, a joined `-x…`, proxy variables or `--expand-url`. A test that asserts the URL a client
built hands a script-stub `curl` that URL by setting `VOX_TEST_STUB_SEES_GUARDED_URL=1`; the stub
then runs under the kernel rule. The plugin's engine suite (`claude plugin test .`) is not under
either guard: it never opens a socket, because `fake-bridge.ts` answers the hooks' `http.fetch` and
`process.run`. The spawn guard also refuses `open`, `xdg-open` and an `osascript` when their command line (or a `sh -c` script) holds a guarded loopback URL.

A recognised bridge client (`vox`, `start-bridge.sh`, `bridge-hook.sh`, a Node `cli` entry, `claude`
with `-p` or `--plugin-dir`) must also come with proof that the test chose its port: `VOX_PORT` or
`start --port` set to a test port; or a `curl` stub first on `PATH` (shell clients); or
`VOX_TEST_DEFAULT_PORT_BLOCKED=1` to assert what an unset, empty or invalid port does, relying on the
preload and the shim; or, for hooks, a script that no longer names 7331. A `claude` run needs its own
`CLAUDE_CONFIG_DIR`.

**Not covered by the environment guards** (the kernel rule covers all of these on macOS): a
child started under `env -i`, `PATH` rewritten inside a child (`export PATH=/usr/bin:$PATH`), `curl`
by absolute path, a grandchild whose environment a non-Node program rebuilds, clients that are
neither Node nor `curl`, worker threads (Node runs no `--import` in one). **Not covered by the
kernel rule:** a hand-built outer sandbox that denies only the canary port 9, together with
`VOX_TEST_SANDBOXED=1`, makes the wrapper run with no rule (the canary is fixed, so it can be
forged on purpose; an agent's real sandbox treats 9 and 7331 alike); an application started through LaunchServices (`open`, `osascript`) is not a descendant of the test; the spawn guard refuses those with a guarded
URL, but nothing else stops one.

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
