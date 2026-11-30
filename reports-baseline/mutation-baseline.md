# Agent Vox mutation baseline

Base commit `5687c66`. Measured on Linux with Node 24.22.3, StrykerJS 10.1.1, Vitest 3.2.7 and
per-test coverage. Vitest transpiles TypeScript and `pnpm check` does the workspace typechecking.
The baseline omits Stryker's TypeScript checker to avoid a separate compilation pass over
instrumented sources with the workspace and browser tsconfigs.

## Scores

| Scope                         | Killed | Survived | No coverage | Timeout | Runtime error |  Score | Stryker time |
| ----------------------------- | -----: | -------: | ----------: | ------: | ------------: | -----: | -----------: |
| Contracts                     |    346 |       60 |          50 |      90 |            32 | 79.85% |      11m 20s |
| Server, completed directories |     59 |       34 |          58 |       0 |             0 | 39.07% |       7m 20s |
| Overall, measured scope       |    405 |       94 |         108 |      90 |            32 | 71.02% |      18m 40s |

Server timing adds the independent MCP (4m 32s) and host (2m 48s) runs. Overall timing is the
sum of completed run durations. The MCP and contracts runs overlapped in wall-clock time.

Stryker's total score is `(killed + timeout) / (killed + timeout + survived + no coverage)`.
Runtime errors are excluded from the denominator. The scores below retain Stryker's timeout
credit. All 90 contracts timeouts were static mutants with no recorded reason, so treat them as
inconclusive when prioritizing tests. The 32 contracts runtime errors came from malformed Zod
discriminated unions. Rows with 100% solely from timeouts have no assertion kills.

## Modules

Rows are ranked by survived plus no coverage, with ties ordered by path. Counts are raw Stryker
outcomes. Contracts' entry barrel `src/index.ts` generated zero mutants.

### Contracts

| Module                        | Killed | Survived | No coverage | Timeout | Runtime error |   Score |
| ----------------------------- | -----: | -------: | ----------: | ------: | ------------: | ------: |
| `src/surface-state.ts`        |     19 |        0 |          46 |      13 |             0 |  41.03% |
| `src/say-tokens.ts`           |     76 |       23 |           0 |       0 |             0 |  76.77% |
| `src/tools.ts`                |     50 |       17 |           2 |       4 |             0 |  73.97% |
| `src/context-delivery.ts`     |      0 |       11 |           0 |      12 |             0 |  52.17% |
| `src/bridge-stop.ts`          |      0 |        3 |           0 |       4 |             3 |  57.14% |
| `src/bridge-socket.ts`        |     19 |        2 |           0 |       0 |             0 |  90.48% |
| `src/call.ts`                 |     72 |        1 |           1 |       7 |             0 |  97.53% |
| `src/correlation.ts`          |      3 |        2 |           0 |       4 |             0 |  77.78% |
| `src/agent.ts`                |     23 |        1 |           0 |       0 |            16 |  95.83% |
| `src/surface-commands.ts`     |     11 |        0 |           1 |       1 |             0 |  92.31% |
| `src/agent-envelopes.ts`      |      5 |        0 |           0 |       0 |             0 | 100.00% |
| `src/mailbox-failure.ts`      |      0 |        0 |           0 |       3 |             0 | 100.00% |
| `src/phone-link-readiness.ts` |      0 |        0 |           0 |       6 |             0 | 100.00% |
| `src/reply-token.ts`          |     29 |        0 |           0 |       5 |             0 | 100.00% |
| `src/say-notice.ts`           |      2 |        0 |           0 |       0 |             0 | 100.00% |
| `src/session-report.ts`       |      0 |        0 |           0 |      14 |             0 | 100.00% |
| `src/surface-envelopes.ts`    |     28 |        0 |           0 |      15 |            13 | 100.00% |
| `src/voice.ts`                |      5 |        0 |           0 |       0 |             0 | 100.00% |
| `src/websocket-frames.ts`     |      4 |        0 |           0 |       2 |             0 | 100.00% |

### Server

| Module                     | Killed | Survived | No coverage | Timeout | Runtime error |  Score |
| -------------------------- | -----: | -------: | ----------: | ------: | ------------: | -----: |
| `src/mcp/voice-tools.ts`   |     26 |       25 |          58 |       0 |             0 | 23.85% |
| `src/host/browser-tabs.ts` |     33 |        9 |           0 |       0 |             0 | 78.57% |

## Scope and test exclusions

The root `pnpm mutate` invocation completed the full contracts scope. Its server phase was
stopped during the dry run after it instrumented 18,737 mutants. Completed server coverage
consists of `src/mcp/` and `src/host/`. Run each scope separately from the repository root.

```sh
pnpm --filter agentvox mutate --mutate 'src/mcp/**/*.ts' --concurrency 2
pnpm --filter agentvox mutate --mutate 'src/host/**/*.ts'
```

The measured server score excludes `src/bridge/`, `src/claude/`, `src/core/`, `src/http/`,
`src/mailbox/`, `src/observability/`, `src/openai/`, `src/web/` and all TypeScript files
directly under the server's `src/`. The host report includes MCP results carried over by
incremental mode. The table counts each directory once.

A third scoped run for `src/bridge/` passed its 1,382-test dry run and instrumented 461 mutants.
It was stopped during mutation testing when the remaining estimate exceeded the session's
baseline window. Its partial results are excluded from every table.

Each score uses that package's tests. Server tests consume compiled contracts, so a contracts
miss does not establish that the full workspace lacks coverage of that behavior.

The server uses Vitest's fork pool so the private-socket test can set `process.umask()`. The
mutation run omits `test/e2e/` along with the e2e harness, `test/package/packed.test.ts` because
it needs a prebuilt `dist/`, and `test/http/say-notices.test.ts` because it needs the real Claude
plugin engine and sibling package fixtures. The latter exclusion also removes the in-process
cases in that file from this baseline. The server config also excludes
`test/cli/doctor-config.test.ts` under a restrictive umask such as this workspace's `0077`,
which prevents its readable-file fixture from acquiring the permissions it asserts.
Ordinary tests retain all those suites.

The default server mutation scope includes browser modules that have Node tests. It excludes
`src/web/main.ts` and `src/web/dom.ts`, which require a browser DOM, and excludes erased type
modules and declarations.

## Subprocess coverage

The server's global setup bundles the CLI and MCP entry points once per Vitest run. Tests that
launch the bundle or `bin/vox` start a process with its own global state. Vitest sets the active
mutant in its worker, so the child executes original behavior even if its bundle was built from
instrumented sources. A survivor or no-coverage result in child-only code cannot establish a
missing assertion. Related-test selection may also omit tests that exercise a file exclusively
through a child.

The clearest case is the stdio tool registration and entry point in `src/mcp/voice-tools.ts`.
The in-process target parser and bridge client calls in that same module do have direct tests.
Other affected modules outside the measured directory scope include `src/cli.ts` and the
CLI-facing paths in `src/doctor-command.ts`, `src/link-command.ts` and `src/stop-command.ts`.
`src/server.ts` has substantial direct integration coverage as well as subprocess coverage for
startup and shutdown. The shell dispatcher `bin/vox` is outside Stryker's mutation scope.

For shared command and tool behavior, import the source entry point's callable seams in Vitest
and drive them with the existing fake bridge, injected transport or an in-memory MCP client.
Keep the real-process tests for process packaging, exit status and stdio wiring. Measuring
those tests directly would require both active-mutant propagation into the child and child
coverage reporting, including for code loaded before a test invokes it.

## Representative missed mutants

Entries are survivors unless marked **no coverage**. Paths below are relative to their package.

1. **Server `src/mcp/voice-tools.ts`**
   - `:53` reads an empty environment key instead of `CLAUDE_CODE_SESSION_ID`. The in-process
     cases leave the session mapping unpinned. Subprocess tests already cover forwarding it.
   - `:78` replaces the tool URL with an empty string. The in-process failure stubs still reject
     when called with the wrong destination. The subprocess cases assert real routing outcomes.
   - `:174` replaces `isEntryPoint()` with `false`. The stdio startup cases exercise a child
     outside mutant activation, so this survivor is confounded.

2. **Contracts `src/surface-state.ts`**
   - `:36`, **no coverage**, bypasses the intentional-close check. The contracts suite leaves
     the mapping from `close_requested` to a null drop reason unexercised.
   - `:38`, **no coverage**, requires both disconnect reason strings at once. The contracts
     suite leaves their shared `connection-lost` classification unexercised.
   - `:48`, **no coverage**, bypasses the fresh-link branch. The contracts suite leaves the
     phone recovery instruction unexercised.

3. **Contracts `src/say-tokens.ts`**
   - `:98` replaces the uppercase ASCII range check with `false`. The tests leave uppercase
     letter-run weighting unpinned even though they compare the budget against real token counts.
   - `:113` changes `<= 0x7ff` to `< 0x7ff`. The tests leave the last two-byte code point's
     weight unpinned.
   - `:141` replaces the tab check with `false`. The tests leave the classification of tabs as
     whitespace unpinned.

4. **Contracts `src/tools.ts`**
   - `:65` removes all three early exits from the reply-token refinement. The tests leave open
     whether oversized text containing a reply token yields only the size issue.
   - `:67` changes the budget guard from `>` to `>=`. The tests leave open whether text at the
     exact budget still rejects a reply token.

5. **Contracts `src/context-delivery.ts`**
   - `:20` replaces `"unavailable"` with an empty fallback reason. The tests leave the positive
     wire vocabulary for a missing delivery capability unpinned.
   - `:22` replaces the fallback object's shape with `{}`. The tests leave its required session,
     request and reason fields unpinned.
   - `:22` replaces a minimum length of one on the session ID with a maximum of one. The tests
     leave acceptance of a normal-length ID and rejection of an empty one unpinned.

6. **Server `src/host/browser-tabs.ts`**
   - `:22` replaces the Chromium AppleScript body with an empty script. The command stub
     leaves the script's URL and duplicate-tab selection logic unpinned.
   - `:80` forces the Safari running check to succeed. The tests leave open whether an
     absent Safari is skipped before automation is attempted.
   - `:88` removes `pgrep`'s `-x` switch. The tests leave exact process-name matching unpinned.

7. **Contracts `src/bridge-stop.ts`**
   - `:18` replaces the request object with an empty shape. The contracts suite leaves the
     optional boolean `hangUp` field's parsing unpinned.
   - `:36` empties the stop reply union. The contracts suite leaves acceptance of both a
     successful stop and a busy-call refusal unpinned.

8. **Contracts `src/bridge-socket.ts`**
   - `:30` removes the invalid-port error text. The tests pin the exception type while leaving
     the diagnostic unpinned.
   - `:32` strips only one trailing slash from the home path. The tests leave normalization of
     multiple trailing slashes unpinned. The paths can still resolve to the same socket on Unix.

9. **Contracts `src/call.ts`**
   - `:109` changes the unusable-name issue code from `custom` to an empty string. The tests leave
     the issue classification unpinned.
   - `:83`, **no coverage**, removes the generic explanation when the name has no identified
     problem. Direct calls to the refusal formatter with a usable name are unexercised. Its
     normal callers only pass refused names, so this fallback is low priority.

10. **Contracts `src/correlation.ts`**

    - `:48` applies `max(1)` instead of `min(1)` to the run ID. The tests leave the empty
      rejection and normal-length acceptance for that field unpinned.
    - `:51` makes the same change to the surface ID. The tests leave the surface ID's non-empty
      contract unpinned.

## Likely equivalent survivors

- `src/say-tokens.ts:104` uses `<` instead of `<=`. At the cutoff, the long-run branch adds
  zero to the same rounded short-run estimate. At `:129`, flushing a zero-length letter run
  also adds zero.
- `src/tools.ts:55` forces the string predicate to `true`. The Zod string maximum check calls its
  error formatter only for string inputs. At `:58`, skipping the empty-string shortcut leaves the
  estimate within budget anyway, so the separate minimum-size issue still determines the result.
- `src/host/browser-tabs.ts:90` and `:98` remove `return false` from caught errors. Returning
  `undefined` is currently equivalent at the private helpers' boolean-only call sites.

## What to test next

1. Pin reply-token rejection at the exact token budget, and assert the diagnostic precedence for
   blank, oversized and token-bearing `say` text.
2. Table-test call-drop classification and actionable recovery details for local and phone
   surfaces. Add direct schema cases for context fallback and bridge-stop payloads.
3. Exercise MCP request construction and tool dispatch in the Vitest worker, including the
   session ID, tool path, method and JSON body. Use the stdio suite for the subprocess contract.
4. Pin the estimator's ASCII ranges, whitespace and Unicode boundaries with spec-derived cases.
   Keep the existing tokenizer comparisons for the broader budget property.
