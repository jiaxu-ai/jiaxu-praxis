import assert from 'node:assert/strict';
import test from 'node:test';

// No Git commands here. Source archives can run the same unit tests.
const { problem }: { problem: (path: string, text: string) => string | undefined } = await import(
  new URL('../scripts/check-public.mjs', import.meta.url).href
);

test('public sources exclude build output, local configuration and machine paths', () => {
  const paths = [
    'dist/index.js',
    'build/demo/contract.ts',
    'node_modules/a/b',
    '.env.dev',
    'a/key.pem',
    'copy.tgz',
  ];
  for (const path of paths) {
    assert.ok(problem(path, ''), path);
  }
  assert.ok(problem('notes.md', ['file:', '', 'example', 'config'].join('/')));
  assert.ok(problem('docs/demo.md', ['', 'Users', 'demo', 'config'].join('/')));
  assert.ok(problem('misc.txt', 'a\0b'));
});

test('private address detection permits version numbers, synthetic readings and loopback tests', () => {
  for (const octets of [
    [10, 3, 5, 9],
    [172, 16, 4, 5],
    [172, 31, 1, 2],
    [192, 168, 1, 8],
  ]) {
    assert.ok(problem('src/demo.ts', 'https://' + octets.join('.') + '/'));
  }
  assert.ok(problem('src/demo.ts', ['fd00', '', '1'].join(':')));
  for (const value of ['127.0.0.1', '::1', 'v10.0.4', '19.990–20.010 mm', '2026-12-15']) {
    assert.equal(problem('test/demo.ts', value), undefined);
  }
});

test('declared dependencies and resolved tarballs use the public registry', () => {
  const manifest = (spec: string) => JSON.stringify({ devDependencies: { acorn: spec } });
  assert.equal(problem('package.json', manifest('^10.1.2')), undefined);
  for (const source of ['file:../adapter', 'workspace:*', 'git+ssh://example.invalid/repo', 'user/repo']) {
    assert.ok(problem('package.json', manifest(source)));
  }
  const lock = (resolved: string) =>
    JSON.stringify({
      lockfileVersion: 3,
      packages: { '': {}, 'node_modules/demo': { resolved } },
    });
  assert.equal(
    problem('package-lock.json', lock('https://registry.npmjs.org/demo/-/demo-1.0.0.tgz')),
    undefined,
  );
  assert.ok(problem('package-lock.json', lock('https://registry.npmjs.org.example.invalid/demo.tgz')));
  assert.ok(problem('package.json', '{'));
});

test('undeclared private adapters cannot slip in as ordinary package names', () => {
  const spec = ['@internal', 'demo'].join('/');
  assert.ok(problem('package.json', JSON.stringify({ dependencies: { [spec]: '1.0.0' } })));
  for (const code of ["import x from '", "await import('", "const x=require('", "import '"]) {
    assert.ok(problem('src/example.ts', code + spec + "'"));
  }
  assert.equal(problem('src/example.ts', "import { parse } from 'acorn'"), undefined);
});
