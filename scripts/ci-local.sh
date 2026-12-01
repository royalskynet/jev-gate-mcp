#!/usr/bin/env bash
set -euo pipefail
cd "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"

# Plugin validation remains separate: npm run validate:hooks requires Claude CLI.
npm ci
npm run build
JEV_ROUTING_LOG=/dev/null JEV_TEACHER_CORPUS=/dev/null JEV_USAGE_LOG=off \
JEV_HANDOFF_LOG=off JEV_CLI_LEDGER=/dev/null \
NODE_OPTIONS=--import=./tests/_no-network.mjs \
node --test tests/no-network.test.mjs gateway/test/redact.test.mjs gateway/test/breaker.test.mjs
