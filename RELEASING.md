# Releasing Agent Vox

Releases are driven by [Changesets](https://changesets.dev) and run in GitHub Actions. Nobody
bumps versions, edits changelogs or runs `npm publish` by hand.

## What gets released

| Package          | Where it lives           | How users get it                                    |
| ---------------- | ------------------------ | --------------------------------------------------- |
| `agentvox`       | `packages/server`        | Published to npm (`npm i -g agentvox`, bin `vox`).  |
| `@agtvox/plugin` | `agent-plugins/agentvox` | Not on npm. Installed from this repo's marketplace. |

Both are versioned by Changesets, each on its own version line with its own `CHANGELOG.md`.
The plugin is private (`"private": true`), so it is never published to npm, but its version is
what Claude Code compares to offer plugin updates, so it moves only through changesets too
(`.changeset/config.json` sets `privatePackages.version: true`).

The plugin states its version in five files that must agree: `agent-plugins/agentvox/package.json`
(the one Changesets bumps), `.claude-plugin/plugin.json`, `.plugin/plugin.json`, `.codex-plugin/plugin.json` and `aipm.config.ts`.
`scripts/sync-plugin-versions.ts` copies the package.json version into the other four; the
release workflow runs it right after `changeset version` (root script `pnpm version-packages`),
and `pnpm check` fails if they ever drift.

## The workflow

1. **Every pull request that changes shipped files carries a changeset.** Run `pnpm changeset`,
   pick the package(s) and bump, and write a one- or two-sentence summary for users. The
   `changeset` check enforces this for changes to the files listed in
   `.changeset/config.json` `changedFilePatterns` (runtime files of `agentvox`, the plugin's
   files; tests excluded). For a change to those files that should not be released, commit an
   empty changeset (`pnpm changeset --empty`) or apply the `no-changeset` label.
2. **Merging to `main` opens or updates a "Version Packages" pull request.** The release
   workflow consumes the pending changesets: it bumps versions, writes the changelogs and syncs
   the plugin version, all in that pull request.
3. **Merging the Version Packages pull request publishes.** The release workflow sees versions
   that are not on npm yet, builds, packs and publishes `agentvox` to npm, then tags the release
   and creates a GitHub release. Merge it only with the owner's go-ahead: a published version
   cannot be taken back.

The release workflow runs only after CI passes on `main`. It starts when the CI workflow
completes successfully for a push to `main`, checks out exactly the commit CI tested, and does
nothing if CI failed or was cancelled, or if `main` has already moved on to a newer commit (that
commit's own CI run releases it). The version and publish steps check the tip of `main` again
right before they act, so a run that waited (for example for approval of the `npm` environment)
while `main` moved on does nothing either. Only a commit whose CI passed is ever versioned or
published; a push that lands in the few seconds between that last check and the publish can
still race it.

`pnpm changeset status --verbose` shows what the next release will contain.

## The 0.x policy

Agent Vox stays on 0.x until the owner deliberately decides to release 1.0. While on 0.x:

| Change                                      | Bump          |
| ------------------------------------------- | ------------- |
| Bug fix                                     | `patch`       |
| New feature                                 | `minor`       |
| **Breaking change**                         | `minor`       |
| Anything, ever, until the owner decides 1.0 | never `major` |

Changesets turns a `major` bump of a 0.x package into 1.0.0, so a single wrong choice would
publish 1.0 by accident. `scripts/check-zero-major.ts` prevents that: it fails if any released
package's version is already 1.0.0 or higher, or if a pending changeset asks for a `major` bump
of one. It runs in `pnpm check`, as its own `zero-major` CI check, and at the start of
`pnpm version-packages`, before Changesets writes any release files. The release workflow
also checks before packing. Leaving 0.x means changing or removing that guard on purpose, in
its own pull request.

## CI checks

These job names are stable; require them in branch protection for `main`:

| Check        | Workflow        | What it does                                                   |
| ------------ | --------------- | -------------------------------------------------------------- |
| `verify`     | `ci.yml`        | Install, build, `pnpm check`, `claude plugin validate`, tests. |
| `zero-major` | `ci.yml`        | The 0.x release guard on its own.                              |
| `changeset`  | `changeset.yml` | Requires a changeset for changes to shipped files.             |

The release workflow (`release.yml`) runs only after CI passes on `main`, so it is not a pull
request check.

## One-time setup (repository owner)

### npm publishing

Pick one. Trusted publishing is preferred: there is no long-lived secret to leak or rotate.

- **Trusted publishing (preferred).** Run `scripts/setup-npm-trusted-publishing.sh` in an
  interactive terminal as an owner of `agentvox` (add `--dry-run` to preview). It uses
  `npm trust github` (npm 11.10+) to register the publisher below. To do it by hand instead, open
  the `agentvox` package's settings on npmjs.com, _Trusted publishing_, and add a GitHub Actions
  publisher with:
  - organization or user: `mike-north`
  - repository: `agentvox`
  - workflow filename: `release.yml`
  - environment: `npm` (optional; set it to pin publishing to the workflow's `npm` environment)

  The publish job then exchanges its GitHub OIDC token for a short-lived publish token. npm
  attaches a provenance attestation automatically once the repository is public; while it is
  private, packages publish without provenance. After the first successful trusted publish,
  consider setting the package to _Require two-factor authentication and disallow tokens_.

- **Token fallback.** Create an npm granular access token with read and write access to
  `agentvox` only, and save it as the `NPM_TOKEN` repository (or `npm` environment) secret. The
  workflow requests provenance with it when the repository is public. Granular tokens expire, so
  this needs rotating; prefer trusted publishing.

### GitHub repository settings

- **Settings, Actions, General, Workflow permissions:** enable _Allow GitHub Actions to create
  and approve pull requests_. Without it the release workflow cannot open the Version Packages
  pull request, whatever the workflow's own permissions say.
- **Settings, Environments:** the publish job uses an environment named `npm` (GitHub creates it
  on first use). Add required reviewers there to approve each publish by hand.
- **Checks on the Version Packages pull request.** Pull requests opened with the default
  `GITHUB_TOKEN` do not trigger workflows, so the required checks never run on the Version
  Packages pull request. Either merge it as an administrator after reviewing it, or create a
  GitHub App with _Contents_ and _Pull requests_ read and write permissions, install it on the
  repository, and set the `RELEASE_APP_CLIENT_ID` repository variable and the
  `RELEASE_APP_PRIVATE_KEY` secret; the release workflow then opens the pull request as the App
  and CI runs on it normally.
- **Branch protection for `main`:** apply the ruleset in `.github/rulesets/main.json`. It
  requires a pull request and the three checks listed above, blocks force pushes and deletion of
  `main`, and lets repository administrators bypass it (for pushing straight to `main` or merging
  the Version Packages pull request). Rulesets on a private repository need a paid GitHub plan.
  Apply it once with:

  ```bash
  gh api --method POST repos/mike-north/agentvox/rulesets --input .github/rulesets/main.json
  ```

  To change it later, edit the file and `PUT` it to `repos/mike-north/agentvox/rulesets/<id>`
  (the id is in the output of `gh api repos/mike-north/agentvox/rulesets`).

## If something goes wrong

- **No Version Packages pull request:** there are no pending changesets on `main`, the
  _Allow GitHub Actions to create and approve pull requests_ setting is off, CI did not pass on
  the tip of `main` (so the release workflow never started, or skipped its jobs), or the release
  workflow failed; check both runs in the Actions tab.
- **CI failed on `main` for a flaky reason:** re-run the failed CI jobs on the tip of `main`. A
  successful re-run starts the release workflow. Re-running an older commit's CI does nothing once
  `main` has moved past it.
- **Publish failed:** read the `publish` job log. A 404 or E401 from npm means neither trusted
  publishing nor `NPM_TOKEN` is set up for `agentvox`. Fix the setup and re-run the job; never
  publish from a laptop to work around it.
- **`zero-major` failed:** a changeset asks for `major`. Change it to `minor`.
- **Plugin versions out of sync:** run `node scripts/sync-plugin-versions.ts` and commit the
  result.
