#!/usr/bin/env bash
# Mutation proof for jiaxu-praxis public OSS jxstack gates:
# Every gate must be observed failing on a realistic broken variant.
set -euo pipefail

JXSTACK_PIN="303e3e41e4e522ca9eeda8b3909641f06bf5d681"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

TMP="$(mktemp -d)"
trap 'rm -rf "${TMP}"' EXIT

if [[ "${1:-}" == "--prepare" ]]; then
  GIT_DIR="${TMP}/jxstack-git"
  git init -q "${GIT_DIR}"
  git -C "${GIT_DIR}" fetch -q --depth=1 https://github.com/jiaxu-ai/jxstack.git "${JXSTACK_PIN}"
  mkdir -p "${TMP}/jxstack"
  git -C "${GIT_DIR}" archive "${JXSTACK_PIN}" | tar -xf - -C "${TMP}/jxstack"
  JXSTACK_DIR="${TMP}/jxstack"
else
  LOCAL_REPO="${JXSTACK_ROOT:-$(dirname "${REPO_ROOT}")/jxstack}"
  if [[ ! -d "${LOCAL_REPO}/checks" && -d "${HOME}/.jxstack/checks" ]]; then
    LOCAL_REPO="${HOME}/.jxstack"
  fi
  if [[ ! -d "${LOCAL_REPO}/checks" ]]; then
    echo "[FAIL] jxstack checkout not found at ${LOCAL_REPO}. Pass --prepare or set JXSTACK_ROOT." >&2
    exit 1
  fi
  if [[ "${JXSTACK_ALLOW_UNPINNED:-0}" == "1" || ! -e "${LOCAL_REPO}/.git" ]]; then
    JXSTACK_DIR="${LOCAL_REPO}"
  elif git -C "${LOCAL_REPO}" cat-file -e "${JXSTACK_PIN}^{commit}" 2>/dev/null; then
    mkdir -p "${TMP}/jxstack"
    git -C "${LOCAL_REPO}" archive "${JXSTACK_PIN}" | tar -xf - -C "${TMP}/jxstack"
    JXSTACK_DIR="${TMP}/jxstack"
  else
    echo "[FAIL] local ${LOCAL_REPO} does not contain pinned commit ${JXSTACK_PIN}. Run 'git -C ${LOCAL_REPO} fetch' or pass --prepare." >&2
    exit 1
  fi
fi

expect_fail() {
  local label="$1"
  shift
  if "$@" >/dev/null 2>&1; then
    echo "[FAIL] Mutation '${label}' unexpectedly PASSED!" >&2
    exit 1
  fi
  echo "[OK]   Mutation caught: ${label}"
}

mkdir -p "${TMP}/repo/src"
git -C "${TMP}/repo" init -q -b main
git -C "${TMP}/repo" config user.name "mutation-test"
git -C "${TMP}/repo" config user.email "mutation@example.invalid"

# 1a. Public OSS hygiene mutation: hardcoded developer filesystem path
FAKE_LOCAL_PATH="/""Users""/example/secret"
printf 'config_path = "%s"\n' "${FAKE_LOCAL_PATH}" > "${TMP}/repo/path-leak.txt"
git -C "${TMP}/repo" add path-leak.txt
expect_fail "hardcoded developer path in public OSS repo" \
  node "${JXSTACK_DIR}/checks/jx-hygiene.mjs" --mode public --root "${TMP}/repo"
git -C "${TMP}/repo" rm -qf path-leak.txt

# 1b. Public OSS hygiene mutation: leaked token
FAKE_TOKEN="ghp_""1234567890abcdefghij12345"
printf 'token = "%s"\n' "${FAKE_TOKEN}" > "${TMP}/repo/token-leak.txt"
git -C "${TMP}/repo" add token-leak.txt
expect_fail "leaked GitHub token in public OSS repo" \
  node "${JXSTACK_DIR}/checks/jx-hygiene.mjs" --mode public --root "${TMP}/repo"

# 2. Scaffolding debt mutation: missing RETIRE_WHEN
printf '%s\n' '// [SCAFFOLDING-DEBT]' '// WHY: temporary compiler fallback' 'export const fallback = true;' > "${TMP}/repo/src/hack.ts"
git -C "${TMP}/repo" add src/hack.ts
expect_fail "malformed [SCAFFOLDING-DEBT] missing RETIRE_WHEN" \
  node "${JXSTACK_DIR}/checks/jx-scaffolding-debt.mjs" --root "${TMP}/repo"

# 3. Proof receipt mutation: unmutated praxis-rule-change claiming PASS
node "${JXSTACK_DIR}/checks/jx-proof-receipt.mjs" --template praxis-rule-change \
  | node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8")); r.repo="jiaxu-ai/jiaxu-praxis"; r.gates.mutation_proof.status="SKIPPED"; r.verdict="PASS"; console.log(JSON.stringify(r));' \
  > "${TMP}/unmutated-receipt.json"
expect_fail "unmutated praxis-rule-change proof receipt" \
  node "${JXSTACK_DIR}/checks/jx-proof-receipt.mjs" --verify "${TMP}/unmutated-receipt.json"

# 4. Proof receipt mutation: author self-certifying praxis-rule-change
node "${JXSTACK_DIR}/checks/jx-proof-receipt.mjs" --template praxis-rule-change \
  | node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8")); r.repo="jiaxu-ai/jiaxu-praxis"; r.verifier.independent_from_author=false; r.verdict="PASS"; console.log(JSON.stringify(r));' \
  > "${TMP}/self-verified-receipt.json"
expect_fail "self-verified praxis-rule-change proof receipt" \
  node "${JXSTACK_DIR}/checks/jx-proof-receipt.mjs" --verify "${TMP}/self-verified-receipt.json"

echo "[OK] All 5 jiaxu-praxis mutation proofs caught their injected breaks (pin=${JXSTACK_PIN:0:8})."
