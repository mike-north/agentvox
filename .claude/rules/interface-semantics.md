# Interfaces are modeled by meaning

## When to apply

Adding or changing an HTTP route, an MCP tool or its schema, a hook endpoint, a `vox` subcommand or
flag, an environment variable, a type in `core/contracts.ts`, or a message envelope.

## Rules

1. **Give each concern its own home.** Hook receivers live under `/hooks/*`, page and tool calls
   under `/api/*`, tools under `/api/tools/<name>`. A new concern that is not a hook does not go
   under `/hooks/`, even if that path is already wired up.
2. **"It is already plumbed" is not a reason.** Reusing an endpoint, event or field for a
   semantically different job is a defect. Do the small extra plumbing instead.
3. **Think about what the namespace attracts.** Category-wide behavior added later (host checks,
   session filtering, timeouts) must stay correct for everything already in that category.
4. **Name by meaning, not implementation.** `voiceMuted`, not `flag2`; `vox say`, not `vox post`.
5. **Contracts are shared.** The MCP tool and `vox say` validate against the same schema
   (`tools.ts` in `@agtvox/contracts`); the page and bridge share `@agtvox/contracts`. Change both
   sides together.
6. **If you must propose a shortcut, name its cost** and default to the clean design.

## Verify

Every new route, field or flag can be described in one sentence that does not mention another
feature, and an integration test exercises it through the real router.
