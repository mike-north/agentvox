#!/bin/bash
# Preserves Stryker's console report alongside its HTML and JSON from inside the test sandbox.
# A failed Stryker run still fails the package command even when tee writes the report.
set -euo pipefail

mkdir -p reports/mutation
stryker run "$@" 2>&1 | tee reports/mutation/console.txt
