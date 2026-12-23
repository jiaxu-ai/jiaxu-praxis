#!/usr/bin/env bash
# Runs pinned jxstack public OSS hygiene and scaffolding-debt gates on jiaxu-praxis.
# Local offline usage:   ./tools/jxstack/verify.sh
# CI reproducible usage: ./tools/jxstack/verify.sh --prepare
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
# shellcheck source=resolve.sh
source "${SCRIPT_DIR}/resolve.sh"

STAGE="$(mktemp -d)"
trap 'rm -rf "${STAGE}"' EXIT
resolve_jxstack "${1:-}" "${STAGE}"

echo "=== 1/2 jx-hygiene (public OSS mode + exact zero ratchet) ==="
node "${JXSTACK_DIR}/checks/jx-hygiene.mjs" \
  --mode public \
  --root "${REPO_ROOT}" \
  --ratchet "${SCRIPT_DIR}/hygiene-ratchet.json"

echo "=== 2/2 jx-scaffolding-debt (WHY + RETIRE_WHEN) ==="
node "${JXSTACK_DIR}/checks/jx-scaffolding-debt.mjs" \
  --root "${REPO_ROOT}"

echo "[OK] jiaxu-praxis jxstack public OSS gates passed (${JXSTACK_VERSION_LABEL})."
