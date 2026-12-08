// Every bare import specifier in shipped code must name a package that
// package.json declares. A dependency rename (jevwire -> @brainwires/jevwire,
// 2026-12-06) left three imports on the old name; the next install dropped it
// and the cascade daemon crash-looped ~47h while every hook failed open.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { builtinModules } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIRS = ['gateway/src', 'agent-glue', 'scripts', 'hooks', 'plugin'];
// statements only: prose like `from 'x'` inside a comment or string must not count
const SPEC = /^\s*(?:import|export)\b[^;'"`]*?\bfrom\s+['"]([^'"]+)['"]|^\s*import\s+['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)|\brequire\(\s*['"]([^'"]+)['"]\s*\)/gm;

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const declared = new Set(Object.keys({
  ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies,
}));
const builtins = new Set(builtinModules);

export function packageOf(spec) {
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

function* walk(dir) {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (/\.(?:m?js|cjs)$/.test(e.name)) yield p;
  }
}

test('bare imports in shipped code are declared in package.json', () => {
  const missing = [];
  for (const d of DIRS) for (const file of walk(path.join(ROOT, d))) {
    const text = fs.readFileSync(file, 'utf8').split('\n')
      .map((l) => (/^\s*(?:\*|\/\/|\/\*)/.test(l) ? '' : l)).join('\n'); // JSDoc `import('x')` types are not runtime imports
    for (const m of text.matchAll(SPEC)) {
      const spec = m[1] ?? m[2] ?? m[3] ?? m[4];
      if (/^[./]/.test(spec) || spec.startsWith('node:') || /^[a-z]+:/.test(spec)) continue;
      const name = packageOf(spec);
      if (builtins.has(name) || declared.has(name)) continue;
      missing.push(`${path.relative(ROOT, file)}: '${spec}'`);
    }
  }
  assert.deepEqual(missing, [], 'imports of packages not in package.json:\n' + missing.join('\n'));
});

test('packageOf handles scoped and subpath specifiers', () => {
  assert.equal(packageOf('@brainwires/jevwire'), '@brainwires/jevwire');
  assert.equal(packageOf('@scope/pkg/sub/x.js'), '@scope/pkg');
  assert.equal(packageOf('pino/file'), 'pino');
});
