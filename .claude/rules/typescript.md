---
paths:
  - "**/*.ts"
  - "**/*.tsx"
---

# Strict TypeScript and lint

## When to apply

Writing or changing any TypeScript in the workspace, including tests and the plugin's hooks module.

## Rules

1. **Keep the compiler strict.** The base tsconfig enables `strict`, `exactOptionalPropertyTypes`,
   `noUncheckedIndexedAccess` and friends. Never loosen a flag to make code compile; fix the code.
2. **No explicit `any`.** Use `unknown` and narrow it (a zod schema at an I/O boundary, a type guard
   elsewhere). External payloads (hooks, HTTP bodies, GPT-Live events) are `unknown` until validated.
3. **Every eslint suppression is narrow and explained.** Disable one rule on one line, with the
   reason after `--`: `// eslint-disable-next-line <rule> -- <reason>`. Never a bare or
   file-wide disable. Remove a directive the moment it stops being needed (unused directives are
   reported).
4. **Prefer `@ts-expect-error <reason>` over `@ts-ignore`.** It fails once the error goes away, so
   it cannot outlive its cause. Never suppress to hide a real type mismatch.
5. **Type-only imports use `import type`** (`consistent-type-imports`, `verbatimModuleSyntax`).
6. **Unused parameters are prefixed `_`**; anything else unused is deleted.

## Verify

`pnpm check` passes with no new suppressions, or each new one carries a reason a reviewer would
accept.
