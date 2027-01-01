#!/bin/sh
# Smoke test the documented checks without a developer's global browser setup.
set -eu
cd "$(dirname "$0")/.."
unset NODE_PATH CHROMIUM_PATH
node scripts/check.mjs
node --test test/*.mjs
