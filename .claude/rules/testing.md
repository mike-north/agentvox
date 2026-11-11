# Test layers and spec-first assertions

## When to apply

Adding or changing behavior, fixing a bug, or writing any test.

## Choose the layer

| Change                                               | Layer                                                              |
| ---------------------------------------------------- | ------------------------------------------------------------------ |
| Pure logic (router, triggers, turns, crypto)         | Unit, with injected fakes                                          |
| An HTTP route, hook payload, contract or wire format | Integration: real routes on a listener (`test/http/helpers.ts`)    |
| `vox` output, flags or exit codes                    | UAT: extend `test/cli/vox.test.ts`, which runs the real script     |
| Page markup or CSS a design decision relies on       | Structural page test reading `public/` (`test/web/*-page.test.ts`) |

If a unit test mocks a dependency, some integration test should exercise the real one.

## Rules

1. **Assert against the spec, not the output.** Derive expected values from the design doc, the
   external spec or the stated intent, and write them by hand. A failing test against the spec is a
   bug report, not a test to adjust.
2. **No snapshot or gold-master tests.** No `toMatchSnapshot`, no captured `expected/` files.
3. **Every bug fix has a regression test** that fails without the fix and names the bug.
4. **Deterministic data.** Fixed dates and fake timers, never `Date.now()` in expectations.
5. **Cite external specs** with `@see` in the test file's opening comment.
6. **Subprocess tests resolve the real node** (`process.execPath`), since a version-manager shim may
   not survive a stripped `PATH`.
7. **A test that starts a bridge owns it.** Wrap the spawn of `vox start` (or any process meant to
   stay up) in `own()` from `test/support/owned-children.ts`, or `ownPidFile()` when a script
   starts it in the background. The worker then stops it after the test, even one that timed
   out, and when the run is interrupted; a `finally` alone loses it. An unregistered bridge fails
   the test.

8. **Temp directories live under `os.tmpdir()`.** Every test file runs in its own scoped temp
   root (`scripts/test-temp`), removed when the file ends, so a test need not clean up what it
   makes there. A directory made with `mkdtemp` anywhere else must be removed by the test, or the
   file fails.

## Verify

`pnpm test` passes, and the new test fails when the behavior it covers is reverted.
