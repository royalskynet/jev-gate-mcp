import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('cascade-server main wiring uses OpenRouter accounts before the free pool', () => {
  const src = readFileSync(join(root, 'gateway/src/cascade-server.js'), 'utf8');
  assert.equal(src.includes('makeOpenrouterAdapter('), false);
  assert.match(src, /makeOpenrouterAccounts/);
  assert.match(src, /makeFreePoolAdapter/);
});

test('cascade-server main wiring orders Zen, two OpenRouter accounts, then the pool', () => {
  const src = readFileSync(join(root, 'gateway/src/cascade-server.js'), 'utf8');
  const main = src.slice(src.indexOf('if (process.argv[1]'));
  assert.match(main, /const pool = makeFreePoolAdapter\(\{\}\)/);
  assert.match(main, /fallback: pool/);
  const firstKey = main.indexOf('readKey(DEFAULTS.zenBackupKeyFile)');
  const secondKey = main.indexOf("readKey(path.join(path.dirname(DEFAULTS.zenBackupKeyFile), 'OPENROUTER_API_KEY.txt'))");
  assert.ok(firstKey >= 0, 'first OpenRouter key is DEFAULTS.zenBackupKeyFile');
  assert.ok(secondKey > firstKey, 'second OpenRouter key is OPENROUTER_API_KEY.txt in the same directory');
  assert.match(main, /makeZenAdapter\(\{ apiKey: zenKey, model: 'jev-1\.13-free', backup \}\) : backup/);
  assert.match(main, /withRedaction\(withPiiScrub\(zen\)\)/);
  assert.equal(main.includes('withTeacherCorpus'), false);
});

// Main-block identifiers only fail at daemon start (tests never run main): every called factory must be imported.
test('cascade-server main block only calls imported factories', () => {
  const src = readFileSync(join(root, 'gateway/src/cascade-server.js'), 'utf8');
  const imported = new Set([...src.matchAll(/^import\s*\{([^}]*)\}/gm)].flatMap((m) => m[1].split(',').map((s) => s.trim().split(/\s+as\s+/).pop())));
  const main = src.slice(src.indexOf('if (process.argv[1]'));
  const defined = new Set([...src.matchAll(/^(?:export\s+)?(?:async\s+)?function\s+(\w+)/gm)].map((m) => m[1]));
  for (const name of new Set([...main.matchAll(/\b((?:make|with)[A-Z]\w*)\(/g)].map((m) => m[1]))) {
    assert.ok(imported.has(name) || defined.has(name), `${name} is called in main but not imported`);
  }
});
