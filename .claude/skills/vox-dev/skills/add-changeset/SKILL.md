---
name: add-changeset
description: Add a Changesets entry for a user-visible change to the published `agentvox` package or the agentvox agent plugin (`@agtvox/plugin`), choosing the bump under the project's 0.x rule (breaking changes are minor, never major). Use when a change alters what users of `vox`, the bridge, the companion page, the MCP tool or the agentvox plugin see or rely on, before opening a pull request, or when asked to "add a changeset".
metadata:
  internal: true
---

# Add a changeset

## Does this change need one?

Yes, when someone using a released package would notice:

- `agentvox` (published to npm): `vox` commands, flags, output or exit codes; bridge behavior or
  configuration (environment variables, `.env` keys, ports); the companion page; the `say` tool;
  the files the package ships.
- `@agtvox/plugin` (the agentvox plugin, installed from this repo's marketplace): its commands, hooks,
  skills and status bar. It is never published to npm, but Changesets versions it so Claude Code
  can offer users the update.

No, for tests, contributor docs, CI, workspace tooling and refactors with no visible effect. The
`changeset` CI check asks for one when a pull request touches shipped files (see
`changedFilePatterns` in `.changeset/config.json`); if such a change should not be released,
commit `pnpm changeset --empty` or ask for the `no-changeset` label.

## Pick the bump

| Change                                                                         | Bump    |
| ------------------------------------------------------------------------------ | ------- |
| Bug fix, no behavior anyone relied on changes                                  | `patch` |
| New feature, flag or option                                                    | `minor` |
| **Breaking change** (removed or renamed flag, env var, route, changed default) | `minor` |

**Never `major`.** The project stays on 0.x, where a minor bump signals a breaking change; a CI
check fails any changeset that would take a package to 1.0.

## Write it

Interactively:

```bash
pnpm changeset
```

Or write the file directly as `.changeset/<short-kebab-name>.md`:

```md
---
"agentvox": minor
---

`vox start` takes `--voice` to choose the GPT-Live voice.
```

The summary is for users and lands in the changelog: say what changed for them, in one or two
sentences, and for a breaking change say what to do instead. No internal history or task notes.

## Verify

`pnpm check` passes (prettier covers the new markdown, and the zero-major guard checks the
bump), and the frontmatter names `agentvox` and/or `@agtvox/plugin`
with `patch` or `minor`.
