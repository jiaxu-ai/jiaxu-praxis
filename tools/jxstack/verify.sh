#!/usr/bin/env bash
# Runs pinned jxstack public OSS hygiene and scaffolding-debt gates on jiaxu-praxis.
# Local offline usage:   ./tools/jxstack/verify.sh
# CI reproducible usage: ./tools/jxstack/verify.sh --prepare
set -euo pipefail

JXSTACK_PIN="303e3e41e4e522ca9eeda8b3909641f06bf5d681"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

STAGE="$(mktemp -d)"
trap 'rm -rf "${STAGE}"' EXIT

if [[ "${1:-}" == "--prepare" ]]; then
  GIT_DIR="${STAGE}/git"
  git init -q "${GIT_DIR}"
  git -C "${GIT_DIR}" fetch -q --depth=1 https://github.com/jiaxu-ai/jxstack.git "${JXSTACK_PIN}"
  mkdir -p "${STAGE}/jxstack"
  git -C "${GIT_DIR}" archive "${JXSTACK_PIN}" | tar -xf - -C "${STAGE}/jxstack"
  JXSTACK_DIR="${STAGE}/jxstack"
else
  LOCAL_REPO="${JXSTACK_ROOT:-$(dirname "${REPO_ROOT}")/jxstack}"
  if [[ ! -d "${LOCAL_REPO}/checks" && -d "${HOME}/.jxstack/checks" ]]; then
    LOCAL_REPO="${HOME}/.jxstack"
  fi
  if [[ ! -d "${LOCAL_REPO}/checks" ]]; then
    echo "[FAIL] jxstack checkout not found at ${LOCAL_REPO}. Pass --prepare to fetch pinned commit ${JXSTACK_PIN:0:8}, or set JXSTACK_ROOT." >&2
    exit 1
  fi
  if [[ "${JXSTACK_ALLOW_UNPINNED:-0}" == "1" || ! -e "${LOCAL_REPO}/.git" ]]; then
    JXSTACK_DIR="${LOCAL_REPO}"
  elif git -C "${LOCAL_REPO}" cat-file -e "${JXSTACK_PIN}^{commit}" 2>/dev/null; then
    mkdir -p "${STAGE}/jxstack"
    git -C "${LOCAL_REPO}" archive "${JXSTACK_PIN}" | tar -xf - -C "${STAGE}/jxstack"
    JXSTACK_DIR="${STAGE}/jxstack"
  else
    echo "[FAIL] local ${LOCAL_REPO} does not contain pinned commit ${JXSTACK_PIN}. Run 'git -C ${LOCAL_REPO} fetch' or pass --prepare." >&2
    exit 1
  fi
fi

echo "=== 1/2 jx-hygiene (public OSS mode + exact zero ratchet) ==="
node "${JXSTACK_DIR}/checks/jx-hygiene.mjs" \
  --mode public \
  --root "${REPO_ROOT}" \
  --ratchet "${SCRIPT_DIR}/hygiene-ratchet.json"

echo "=== 2/2 jx-scaffolding-debt (WHY + RETIRE_WHEN) ==="
node "${JXSTACK_DIR}/checks/jx-scaffolding-debt.mjs" \
  --root "${REPO_ROOT}"

echo "[OK] jiaxu-praxis jxstack public OSS gates passed (pin=${JXSTACK_PIN:0:8})."
