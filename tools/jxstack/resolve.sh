#!/usr/bin/env bash
# Shared pinned jxstack resolver for verify.sh and negative.sh.
# Expects caller to set REPO_ROOT before calling resolve_jxstack <mode_arg> <stage_dir>.
# Exports: JXSTACK_PIN, JXSTACK_CHECKS_SHA256, JXSTACK_DIR, JXSTACK_VERSION_LABEL.

JXSTACK_PIN="8a5d0189ea09b5a9a055594f0efb0dd5c63ebaa6"
JXSTACK_CHECKS_SHA256="7248f141344e35cb7e76c9bc4e0f6b763ca2b559a64fb6ebc0ec0bce69fa81e6"

_jxstack_verify_dir() {
  local target_dir="$1"
  local verify_mode="$2"
  node --input-type=module - "$target_dir" "$verify_mode" "$JXSTACK_PIN" "$JXSTACK_CHECKS_SHA256" <<'NODE'
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const [dir, mode, expectedPin, expectedDigest] = process.argv.slice(2);
const checksDir = path.join(dir, 'checks');

function fail(msg) {
  console.error(`[FAIL] ${msg}`);
  process.exit(1);
}

if (!fs.existsSync(checksDir) || !fs.statSync(checksDir).isDirectory()) {
  fail(`checks/ directory not found in ${dir}`);
}

const files = [];
function walk(absDir, relPrefix) {
  const names = fs.readdirSync(absDir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of names) {
    const abs = path.join(absDir, name);
    const rel = relPrefix ? `${relPrefix}/${name}` : name;
    const st = fs.lstatSync(abs);
    if (st.isDirectory()) walk(abs, rel);
    else if (st.isFile()) files.push({ rel, abs });
    else fail(`unexpected non-regular entry in ${dir}/checks/${rel}`);
  }
}
walk(checksDir, '');
if (files.length === 0) fail(`checks/ directory in ${dir} is empty`);

const actualSha = {};
const lines = [];
for (const { rel, abs } of files) {
  const h = createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
  actualSha[rel] = h;
  lines.push(`${h}  checks/${rel}\n`);
}
const actualDigest = createHash('sha256').update(lines.join(''), 'utf8').digest('hex');

if (mode === 'archive') {
  if (actualDigest !== expectedDigest) {
    fail(
      `archived checks/ digest mismatch for commit ${expectedPin.slice(0, 8)} ` +
        `(expected=${expectedDigest.slice(0, 12)}, actual=${actualDigest.slice(0, 12)})`,
    );
  }
  console.log(`ok\t${expectedPin}\t${actualDigest}`);
  process.exit(0);
}

if (mode === 'snapshot') {
  const markerPath = path.join(dir, '.jxstack-install.json');
  if (!fs.existsSync(markerPath) || !fs.lstatSync(markerPath).isFile()) {
    fail(
      `local ${dir} has no .git and no .jxstack-install.json metadata (cannot verify pinned commit ${expectedPin.slice(0, 8)}). ` +
        `Run 'npm run install:local' in jxstack, pass --prepare, or set JXSTACK_ALLOW_UNPINNED=1.`,
    );
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  } catch (err) {
    fail(`invalid JSON in ${markerPath}: ${err.message}`);
  }
  if (manifest?.schema !== 'jx.local_install.v1') {
    fail(`unsupported or missing schema in ${markerPath}`);
  }
  if (manifest.commit !== expectedPin) {
    fail(
      `local snapshot ${dir} is at commit ${String(manifest.commit ?? 'unknown').slice(0, 12)} ` +
        `(expected ${expectedPin.slice(0, 12)}). Update your local jxstack install ('npm run install:local') or pass --prepare.`,
    );
  }
  if (manifest.dirty === true) {
    fail(
      `local snapshot ${dir} was installed from a dirty working tree (dirty=true). ` +
        `Re-install from clean commit ${expectedPin.slice(0, 12)}, pass --prepare, or set JXSTACK_ALLOW_UNPINNED=1.`,
    );
  }
  if (!manifest.checks_sha256 || typeof manifest.checks_sha256 !== 'object' || Array.isArray(manifest.checks_sha256)) {
    fail(`local snapshot ${dir} metadata lacks per-file checks_sha256 digests; re-install jxstack or pass --prepare.`);
  }
  for (const k of Object.keys(manifest.checks_sha256)) {
    if (!(k in actualSha)) fail(`local snapshot ${dir} is missing checks/${k}`);
    if (actualSha[k] !== manifest.checks_sha256[k]) {
      fail(`local snapshot ${dir} tampered or drifted: sha256 mismatch for checks/${k}`);
    }
  }
  for (const k of Object.keys(actualSha)) {
    if (!(k in manifest.checks_sha256)) fail(`local snapshot ${dir} contains unexpected checks/${k}`);
  }
  if (manifest.checks_digest !== actualDigest || actualDigest !== expectedDigest) {
    fail(
      `local snapshot ${dir} checks digest mismatch ` +
        `(expected=${expectedDigest.slice(0, 12)}, manifest=${String(manifest.checks_digest ?? 'missing').slice(0, 12)}, actual=${actualDigest.slice(0, 12)}). ` +
        `Update your local jxstack install or pass --prepare.`,
    );
  }
  console.log(`ok\t${manifest.commit}\t${actualDigest}`);
  process.exit(0);
}

if (mode === 'unpinned') {
  let actualRef = 'unverified-no-metadata';
  if (fs.existsSync(path.join(dir, '.git'))) {
    try {
      const sha = execFileSync('git', ['-C', dir, 'rev-parse', '--short=12', 'HEAD'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      const dirty =
        execFileSync('git', ['-C', dir, 'status', '--porcelain'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim().length > 0;
      actualRef = `git:${sha}${dirty ? '-dirty' : ''}`;
    } catch {
      actualRef = 'git:unknown';
    }
  } else {
    const markerPath = path.join(dir, '.jxstack-install.json');
    if (fs.existsSync(markerPath) && fs.lstatSync(markerPath).isFile()) {
      try {
        const m = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
        const c = typeof m?.commit === 'string' ? m.commit.slice(0, 12) : 'unknown';
        actualRef = `snapshot:${c}${m?.dirty === true ? '-dirty' : ''}`;
      } catch {
        actualRef = 'snapshot:invalid-metadata';
      }
    }
  }
  console.log(`unpinned\t${actualRef}\t${actualDigest}`);
  process.exit(0);
}

fail(`unknown verify mode: ${mode}`);
NODE
}

resolve_jxstack() {
  local mode_arg="${1:-}"
  local stage_dir="$2"

  if [[ -n "${mode_arg}" && "${mode_arg}" != "--prepare" ]]; then
    echo "[FAIL] unknown argument: ${mode_arg} (expected --prepare or none)" >&2
    exit 1
  fi

  if [[ "${mode_arg}" == "--prepare" ]]; then
    local git_dir="${stage_dir}/jxstack-git"
    git init -q "${git_dir}"
    git -C "${git_dir}" fetch -q --depth=1 https://github.com/jiaxu-ai/jxstack.git "${JXSTACK_PIN}"
    mkdir -p "${stage_dir}/jxstack"
    git -C "${git_dir}" archive "${JXSTACK_PIN}" | tar -xf - -C "${stage_dir}/jxstack"
    _jxstack_verify_dir "${stage_dir}/jxstack" archive >/dev/null
    JXSTACK_DIR="${stage_dir}/jxstack"
    JXSTACK_VERSION_LABEL="pin=${JXSTACK_PIN:0:8} (source=github, checks=${JXSTACK_CHECKS_SHA256:0:12})"
    return 0
  fi

  local local_repo
  if [[ -n "${JXSTACK_ROOT:-}" ]]; then
    local_repo="${JXSTACK_ROOT}"
  elif [[ -d "$(dirname "${REPO_ROOT}")/jxstack/checks" ]]; then
    local_repo="$(dirname "${REPO_ROOT}")/jxstack"
  else
    local_repo="${HOME}/.jxstack"
  fi

  if [[ ! -d "${local_repo}/checks" ]]; then
    echo "[FAIL] jxstack not found at ${local_repo}. Pass --prepare to fetch pinned commit ${JXSTACK_PIN:0:8}, or set JXSTACK_ROOT." >&2
    exit 1
  fi

  if [[ "${JXSTACK_ALLOW_UNPINNED:-0}" == "1" ]]; then
    local info status actual_ref actual_digest
    info="$(_jxstack_verify_dir "${local_repo}" unpinned)"
    IFS=$'\t' read -r status actual_ref actual_digest <<< "${info}"
    echo "[WARN] JXSTACK_ALLOW_UNPINNED=1: bypassing pin ${JXSTACK_PIN:0:8}; running unverified ${local_repo} (actual=${actual_ref}, checks=${actual_digest:0:12})" >&2
    JXSTACK_DIR="${local_repo}"
    JXSTACK_VERSION_LABEL="UNPINNED (actual=${actual_ref}, checks=${actual_digest:0:12}, expected-pin=${JXSTACK_PIN:0:8})"
    return 0
  fi

  if [[ -e "${local_repo}/.git" ]]; then
    if git -C "${local_repo}" cat-file -e "${JXSTACK_PIN}^{commit}" 2>/dev/null; then
      mkdir -p "${stage_dir}/jxstack"
      git -C "${local_repo}" archive "${JXSTACK_PIN}" | tar -xf - -C "${stage_dir}/jxstack"
      _jxstack_verify_dir "${stage_dir}/jxstack" archive >/dev/null
      JXSTACK_DIR="${stage_dir}/jxstack"
      JXSTACK_VERSION_LABEL="pin=${JXSTACK_PIN:0:8} (source=local-git, checks=${JXSTACK_CHECKS_SHA256:0:12})"
      return 0
    else
      echo "[FAIL] local git repo ${local_repo} does not contain pinned commit ${JXSTACK_PIN}. Run 'git -C ${local_repo} fetch' or pass --prepare." >&2
      exit 1
    fi
  fi

  _jxstack_verify_dir "${local_repo}" snapshot >/dev/null
  JXSTACK_DIR="${local_repo}"
  JXSTACK_VERSION_LABEL="pin=${JXSTACK_PIN:0:8} (source=local-snapshot, checks=${JXSTACK_CHECKS_SHA256:0:12})"
}
