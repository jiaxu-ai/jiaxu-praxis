#!/usr/bin/env bash
# Mutation proof for jiaxu-praxis public OSS jxstack gates:
# Every gate must be observed failing on a realistic broken variant.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
# shellcheck source=resolve.sh
source "${SCRIPT_DIR}/resolve.sh"

TMP="$(mktemp -d)"
trap 'rm -rf "${TMP}"' EXIT
resolve_jxstack "${1:-}" "${TMP}"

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

# 5. Offline snapshot version & digest enforcement regression tests (4 cases)
if [[ "${JXSTACK_SKIP_OFFLINE_MATRIX:-0}" != "1" ]]; then
  mkdir -p "${TMP}/snap-valid" "${TMP}/snap-stale" "${TMP}/snap-tampered" "${TMP}/snap-nometa"
  cp -R "${JXSTACK_DIR}/checks" "${TMP}/snap-valid/checks"
  node --input-type=module - "${TMP}/snap-valid" "${JXSTACK_PIN}" <<'NODE'
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
const [dir, pin] = process.argv.slice(2);
const checksDir = path.join(dir, 'checks');
const files = [];
const walk = (abs, pre) => {
  for (const n of fs.readdirSync(abs).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const p = path.join(abs, n);
    const rel = pre ? `${pre}/${n}` : n;
    const st = fs.lstatSync(p);
    if (st.isDirectory()) walk(p, rel);
    else if (st.isFile()) files.push({ rel, p });
  }
};
walk(checksDir, '');
const sha = {};
const lines = [];
for (const { rel, p } of files) {
  const h = createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  sha[rel] = h;
  lines.push(`${h}  checks/${rel}\n`);
}
const digest = createHash('sha256').update(lines.join(''), 'utf8').digest('hex');
fs.writeFileSync(path.join(dir, '.jxstack-install.json'), JSON.stringify({
  schema: 'jx.local_install.v1',
  mode: 'copy',
  commit: pin,
  dirty: false,
  checks_digest: digest,
  checks_sha256: sha,
}, null, 2) + '\n');
NODE
  cp -R "${TMP}/snap-valid/." "${TMP}/snap-stale/"
  node --input-type=module - "${TMP}/snap-stale/.jxstack-install.json" <<'NODE'
import fs from 'node:fs';
const p = process.argv[2];
const d = JSON.parse(fs.readFileSync(p, 'utf8'));
d.commit = '059ab0aa00000000000000000000000000000000';
fs.writeFileSync(p, JSON.stringify(d, null, 2) + '\n');
NODE
  cp -R "${TMP}/snap-valid/." "${TMP}/snap-tampered/"
  printf '\n// tampered\n' >> "${TMP}/snap-tampered/checks/jx-hygiene.mjs"
  cp -R "${JXSTACK_DIR}/checks" "${TMP}/snap-nometa/checks"

  VALID_OUT="$(env -u JXSTACK_ALLOW_UNPINNED JXSTACK_ROOT="${TMP}/snap-valid" "${SCRIPT_DIR}/verify.sh" 2>&1)"
  if ! grep -q "source=local-snapshot" <<< "${VALID_OUT}"; then
    echo "[FAIL] Valid offline snapshot did not report source=local-snapshot!" >&2
    echo "${VALID_OUT}" >&2
    exit 1
  fi
  echo "[OK]   Offline snapshot verified: valid copy snapshot passes with source=local-snapshot"

  expect_fail "stale offline snapshot rejected by verify.sh" \
    env -u JXSTACK_ALLOW_UNPINNED JXSTACK_ROOT="${TMP}/snap-stale" "${SCRIPT_DIR}/verify.sh"
  expect_fail "stale offline snapshot rejected by negative.sh" \
    env -u JXSTACK_ALLOW_UNPINNED JXSTACK_ROOT="${TMP}/snap-stale" JXSTACK_SKIP_OFFLINE_MATRIX=1 "${SCRIPT_DIR}/negative.sh"
  expect_fail "tampered offline snapshot rejected by verify.sh" \
    env -u JXSTACK_ALLOW_UNPINNED JXSTACK_ROOT="${TMP}/snap-tampered" "${SCRIPT_DIR}/verify.sh"
  expect_fail "offline dir missing metadata rejected by verify.sh" \
    env -u JXSTACK_ALLOW_UNPINNED JXSTACK_ROOT="${TMP}/snap-nometa" "${SCRIPT_DIR}/verify.sh"
  expect_fail "offline dir missing metadata rejected by negative.sh" \
    env -u JXSTACK_ALLOW_UNPINNED JXSTACK_ROOT="${TMP}/snap-nometa" JXSTACK_SKIP_OFFLINE_MATRIX=1 "${SCRIPT_DIR}/negative.sh"

  UNPINNED_OUT="$(JXSTACK_ROOT="${TMP}/snap-nometa" JXSTACK_ALLOW_UNPINNED=1 "${SCRIPT_DIR}/verify.sh" 2>&1)"
  if ! grep -q "UNPINNED" <<< "${UNPINNED_OUT}" || ! grep -q "unverified-no-metadata" <<< "${UNPINNED_OUT}"; then
    echo "[FAIL] JXSTACK_ALLOW_UNPINNED=1 did not report explicit UNPINNED / unverified state!" >&2
    echo "${UNPINNED_OUT}" >&2
    exit 1
  fi
  echo "[OK]   Offline override verified: JXSTACK_ALLOW_UNPINNED=1 succeeds and marks UNPINNED"
fi

echo "[OK] All jiaxu-praxis mutation & offline-pin proofs passed (${JXSTACK_VERSION_LABEL})."
