# Comments state durable intent

## When to apply

Writing or changing a module, exported function, type, constant or class anywhere in the repo.

## Rules

1. **Every module opens with a doc comment** saying what it is responsible for, what it is not,
   and any invariant it upholds (see `core/delegation-router.ts` or `http/router.ts`).
2. **Explain meaning, not mechanics.** Say what a value represents, why a limit exists, or what a
   result means to its caller. Do not restate the type or narrate the code line by line.
3. **No work-in-progress notes in code.** Task status, milestones, "added for X", "now uses Y",
   review back-and-forth and dated narratives belong in commits and PRs, never in comments.
4. **Link external contracts with `@see`.** Undocumented or third-party formats (the inbox wire
   format, hook payloads, GPT-Live events) name their source next to the code that depends on them.
5. **Update the comment when the contract changes.** A stale comment is a bug; fix it in the same
   change.
6. **Use the comment to judge scope.** If a change does not fit the module's stated purpose, prefer
   a new module that composes existing ones over adding a mode to this one.

## Verify

Read the module comment after your change: it still describes what the module does, and nothing in
it would be wrong a month from now.
