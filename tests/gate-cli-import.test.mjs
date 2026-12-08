import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const hook = join(root, 'plugin', 'hooks', 'gate.js');
const payload = JSON.stringify({
  hook_event_name: 'Stop',
  session_id: 'gate-cli-import-test',
  last_assistant_message: '',
  stop_hook_active: false,
});

const result = spawnSync(process.execPath, [hook], { input: payload, encoding: 'utf8' });
assert.equal(result.status, 0, `gate.js must start and exit cleanly; stderr:\n${result.stderr}`);
assert.equal(result.stderr, '', 'empty-claim Stop should not write stderr');
console.log('ok: gate.js starts from a clean install and accepts a Stop payload');
