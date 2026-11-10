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
2. **Never stop or restart a running bridge without asking**, even when a rebuild needs it.
   Ask in the terminal, and by voice too if the session is voiced: say what you need and why.
   Once the user agrees, stop it with `VOX_PORT=<n> vox stop`, never a signal or a kill composed by
   hand: `vox stop` refuses while a call is up, and `--hang-up` is the user's call to make, not
   yours. Never kill by port: listing a port's processes also lists every client connected to
   the bridge, Claude Code sessions included.
3. **Do not call or re-bind from another session** (Call, `/vox:voice`, a `call.place` or
   `session.bind` surface command) unless the user asked for it.
4. **Use another port for experiments.** `vox start --port <n> --no-open` (and `VOX_PORT=<n>` for
   `vox say`) runs a second bridge without disturbing the first. The plugin's hooks still report
   to 7331, so the second bridge sees no hook events.
5. **Page-only changes need no restart.** Rebuild and reload the page instead (see the
   `run-agentvox-locally` skill).

## Verify

You did not end a call you were not asked to end.
