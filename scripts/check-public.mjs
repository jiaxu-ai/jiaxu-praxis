// A pre-install hygiene check for tracked source. It cannot establish data provenance.
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { isIPv4, isIPv6 } from 'node:net';
import { basename } from 'node:path';

// Changes to this repository's small set of public dependencies are reviewable.
const packages = new Set(['acorn', 'typescript', '@types/node']);
const imports = /(?:\bfrom|\bimport|\brequire)\s*(?:\(\s*)?['"]([^'"\s]+)['"]/g;

const excluded =
  /^(?:build|dist|coverage|node_modules|\.git|\.ssh|\.npmrc|\.env.*|\.DS_Store|id_rsa|id_ed25519)$/i;
const artifacts = /\.(?:tgz|tar|gz|zip|log|tsbuildinfo|pem|key|p12|pfx|db|sqlite3?|dump|bak|map)$/i;
const localPath = /(?:^|[\s"'(`=])(?:file:\/\/|(?:\/Users|\/home|\/tmp)\/|[a-z]:[\\/]+Users[\\/])/im;
const privateV4 =
  /(?<![\w.])(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)(?:\.\d{1,3}){2}(?!\w|\.\d)/g;
const privateV6 = /(?<![\w:])f[cd][\da-f]{2}:[\da-f:]+/gi;

function dependencyIssue(file, text) {
  const info = JSON.parse(text);
  const lock = file !== 'package.json';
  if (lock && !(info.lockfileVersion >= 2 && info.packages?.[''])) return 'invalid npm lockfile';
  for (const [name, pkg] of Object.entries(lock ? info.packages : { '': info })) {
    if (name && (pkg.link || !pkg.resolved?.startsWith('https://registry.npmjs.org/'))) {
      return 'expected a public npm registry tarball';
    }
    for (const group of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const [dependency, spec] of Object.entries(pkg[group] ?? {})) {
        if (!name && !packages.has(dependency)) return 'unreviewed direct dependency';
        // This repository uses ordinary npm versions and ranges, without alternate sources.
        if (typeof spec !== 'string' || /[:/\\#@]/.test(spec) || spec.startsWith('.')) {
          return 'unexpected dependency source';
        }
      }
    }
  }
}

export function problem(path, text) {
  const parts = path.split('/');
  if (parts.some((part) => !part || part === '..' || excluded.test(part)) || artifacts.test(path)) {
    return 'excluded path or artifact';
  }
  if (text.includes('\0')) return 'unexpected binary data';
  if (localPath.test(text)) return 'local filesystem path';
  for (const [ip] of text.matchAll(privateV4)) if (isIPv4(ip)) return 'private IPv4 address';
  for (const [ip] of text.matchAll(privateV6)) if (isIPv6(ip)) return 'private IPv6 address';
  if (/\.[cm]?[jt]sx?$/.test(path)) {
    for (const [, id] of text.matchAll(imports)) {
      if (
        id.startsWith('.') ||
        id.startsWith('node:') ||
        id === '@jiaxu/modeling' ||
        id === '@jiaxu/modeling/compiler' ||
        id === '@jiaxu/modeling/go'
      )
        continue;
      if (!packages.has(id)) return 'unreviewed import';
    }
  }
  const file = basename(path);
  if (['package.json', 'package-lock.json', 'npm-shrinkwrap.json'].includes(file)) {
    try {
      return dependencyIssue(file, text);
    } catch {
      return 'invalid npm metadata';
    }
  }
}

if (import.meta.main) {
  const entries = execFileSync('git', ['ls-files', '--stage', '-z'], { encoding: 'utf8' });
  for (const entry of entries.split('\0').filter(Boolean)) {
    const path = entry.slice(entry.indexOf('\t') + 1);
    // Reject symlinks and submodules without reading their targets.
    const regular = entry.startsWith('100') && lstatSync(path).isFile();
    const issue = regular ? problem(path, readFileSync(path, 'utf8')) : 'expected a regular file';
    if (issue) {
      console.error(`${JSON.stringify(path)}: ${issue}`);
      process.exitCode = 1;
    }
  }
}
