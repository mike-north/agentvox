#!/usr/bin/env bash
# Registers this repository's release workflow as the npm trusted publisher for `agentvox`.
#
# Trusted publishing lets the `publish` job in .github/workflows/release.yml exchange its GitHub
# OIDC token for a short-lived npm publish token, so no long-lived NPM_TOKEN secret exists. The
# trust is pinned to the workflow file and to the `npm` GitHub environment that job runs in.
#
# Run it once, by hand, as an owner of the package, in an interactive terminal: npm asks for a
# browser or one-time-password confirmation. Pass --dry-run to see what it would do.
#
# @see https://docs.npmjs.com/trusted-publishers
# @see https://docs.npmjs.com/cli/commands/npm-trust
set -euo pipefail

readonly PACKAGE="agentvox"
readonly REPOSITORY="mike-north/agentvox"
readonly WORKFLOW_FILE="release.yml"
readonly ENVIRONMENT="npm"
# `npm trust` first shipped in npm 11.10.
readonly MIN_NPM="11.10.0"

dry_run=()
case "${1:-}" in
  "") ;;
  --dry-run) dry_run=(--dry-run) ;;
  *)
    echo "usage: $0 [--dry-run]" >&2
    exit 2
    ;;
esac

if [[ ! -t 0 ]]; then
  echo "Run this in an interactive terminal: npm will ask you to confirm with 2FA." >&2
  exit 1
fi

npm_version="$(npm --version)"
if [[ "$(printf '%s\n%s\n' "$MIN_NPM" "$npm_version" | sort -V | head -n1)" != "$MIN_NPM" ]]; then
  echo "npm $npm_version is too old for 'npm trust'; need $MIN_NPM or newer:" >&2
  echo "  npm install --global npm@latest" >&2
  exit 1
fi

if ! user="$(npm whoami 2>/dev/null)"; then
  echo "Not logged in to npm. Logging in..."
  npm login
  user="$(npm whoami)"
fi
echo "npm user: $user"

if ! npm owner ls "$PACKAGE" 2>/dev/null | grep -q "^$user "; then
  echo "$user is not an owner of $PACKAGE; ask an owner to run this, or to add you." >&2
  exit 1
fi

echo
echo "Trusting GitHub Actions to publish $PACKAGE:"
echo "  repository:  $REPOSITORY"
echo "  workflow:    .github/workflows/$WORKFLOW_FILE"
echo "  environment: $ENVIRONMENT"
echo

npm trust github "$PACKAGE" \
  --repository "$REPOSITORY" \
  --file "$WORKFLOW_FILE" \
  --environment "$ENVIRONMENT" \
  --allow-publish \
  ${dry_run[@]+"${dry_run[@]}"}

echo
echo "Trusted publishers for $PACKAGE now:"
npm trust list "$PACKAGE"

cat <<NEXT

Next:
  - Merge a Version Packages pull request; the release workflow then publishes without a token.
  - After the first trusted publish succeeds, consider setting $PACKAGE to "Require two-factor
    authentication and disallow tokens" at https://www.npmjs.com/package/$PACKAGE/access
NEXT
