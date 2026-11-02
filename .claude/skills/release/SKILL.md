---
name: release
description: Release a new version of Agent Vox through Changesets - check pending changesets, review and merge the "Version Packages" pull request that the release workflow opens, and confirm the npm publish. Use when asked to cut, ship or publish a release, or to check what the next release will contain.
---

# Release

Releases are automated. Merging changesets into `main` makes the release workflow
(`changesets/action`) open or update a **Version Packages** pull request; merging that pull
request publishes to npm. Nobody runs `npm publish` or bumps versions by hand.

## 1. See what is pending

```bash
pnpm changeset status --verbose
```

Every pending entry should be `patch` or `minor` for `agentvox`. A `major` would take the project
to 1.0; the zero-major CI check blocks it, and the fix is to change that changeset to `minor`
(see the `add-changeset` skill).

## 2. Review the Version Packages pull request

Open it on GitHub and check:

- The version in the server package's `package.json` is the expected next 0.x version.
- `CHANGELOG.md` reads well for users; fix wording in the pull request if needed.
- CI is green.

## 3. Merge, with the owner's go-ahead

Publishing is public and cannot be undone. Merge only when the maintainer has said to release.
After the workflow finishes, confirm the new version:

```bash
npm view agentvox version
```

## If something goes wrong

- **No Version Packages pull request:** there are no pending changesets on `main`, or the release
  workflow failed; check its run in the Actions tab.
- **Publish failed:** read the workflow log. Never publish from a laptop to work around it; fix the
  workflow and rerun it.
