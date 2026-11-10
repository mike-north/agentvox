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

The test setups of the server package, the plugin and `scripts/` arm a guard
(`scripts/bridge-guard/`) that fails any test that reaches `127.0.0.1:7331`, `localhost` or `[::1]`
on that port, by `fetch`, `http`, `net` or a spawned `vox`, `bridge-hook.sh`, `start-bridge.sh`,
`cli.js` or `claude --plugin-dir`. A bridge client spawned by a test needs a test port (`VOX_PORT`
or `--port`), a `curl` stub first on `PATH` (shell clients), or `VOX_TEST_DEFAULT_PORT_BLOCKED=1` to
assert unset, empty or invalid behaviour under the in-child block.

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
