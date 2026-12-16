#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { compile } from './compiler.js';
const [cmd, source, out] = process.argv.slice(2);
try {
  if (process.argv.length !== 5 || !source || !out || (cmd !== 'compile' && cmd !== 'check'))
    throw Error('jx-model compile|check <input.model.ts> <output directory>');
  const { ir, sql, types, digest } = compile(readFileSync(source, 'utf8'));
  const files = { 'model.json': ir, 'schema.sql': sql, 'contract.ts': types };
  if (cmd === 'compile') mkdirSync(out, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const path = join(out, name);
    if (cmd === 'compile') writeFileSync(path, content);
    else if (readFileSync(path, 'utf8') !== content) throw Error('Generated artifact drift: ' + name);
  }
  console.log(JSON.stringify({ cmd, digest, files: Object.keys(files) }));
} catch (e) {
  console.error(JSON.stringify({ error: e instanceof Error ? e.message : 'invalid input' }));
  process.exitCode = 1;
}
