// 12-07: the cascade daemon crash-looped ~47h and every hook failed open, so nothing
// showed it. The watcher must push once on a sustained failure and once on recovery.
import { test as nodeTest } from 'node:test';
// POSIX-only: these drive a bash watchdog for launchd hosts through sh stubs, a
// ':'-separated PATH and file:// URLs. On Windows they are skipped, not ported.
const test = process.platform === 'win32' ? nodeTest.skip : nodeTest;
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const watch = fileURLToPath(new URL('../scripts/cascade-watch.sh', import.meta.url)); // .pathname is '/C:/…' on Windows

function home() {
  const h = mkdtempSync(join(tmpdir(), 'cascadewatch-'));
  mkdirSync(join(h, '.jevgate'));
  const brief = join(h, '.hermes', 'profiles', 'coco', 'scripts', 'brief');
  mkdirSync(brief, { recursive: true });
  writeFileSync(join(brief, 'notify'), `#!/bin/sh\ncat >> ${h}/pushed\n`, { mode: 0o755 });
  writeFileSync(join(h, 'health-up'), '{"ok":true}');
  return h;
}
const run = (h, up, extra = {}) => spawnSync('bash', [watch], {
  env: {
    PATH: process.env.PATH, HOME: h,
    CASCADE_WATCH_URL: `file://${join(h, up ? 'health-up' : 'no-such-file')}`,
    CASCADE_WATCH_SCRUB_URL: `file://${join(h, 'health-up')}`,
    CASCADE_WATCH_PLIST_DIR: join(h, 'LaunchAgents'),
    ...extra,
  },
});
const pushed = (h) => existsSync(join(h, 'pushed')) ? readFileSync(join(h, 'pushed'), 'utf8') : '';
const lines = (h) => pushed(h).split('\n').filter(Boolean).length;

test('one failed probe is quiet, the second pushes once, a third does not repeat', () => {
  const h = home();
  run(h, false);
  assert.equal(pushed(h), '', 'a single miss is a restart blip');
  run(h, false);
  assert.match(pushed(h), /連續 2 次探測失敗/);
  run(h, false);
  assert.equal(lines(h), 1, 'push once, not every hour');
});

test('recovery pushes once after a down alert and not otherwise', () => {
  const h = home();
  run(h, true);
  assert.equal(pushed(h), '', 'a healthy daemon never pushes');
  run(h, false); run(h, false);
  run(h, true);
  assert.match(pushed(h), /恢復了/);
  run(h, true);
  assert.equal(lines(h), 2, 'down + recovery only');
});

// 12-08: cloud calls scrub PII through :4102 first and fail closed. The scrub service died
// when a cleanup deleted its source dir; cascade /health stayed green while every cloud call 502'd.
test('a dead scrub gate pushes once after 2 misses and once on recovery', () => {
  const h = home();
  const dead = { CASCADE_WATCH_SCRUB_URL: `file://${join(h, 'no-such-file')}` };
  run(h, true, dead);
  assert.equal(pushed(h), '', 'one miss is a restart blip');
  run(h, true, dead);
  assert.match(pushed(h), /:4102/);
  run(h, true, dead);
  assert.equal(lines(h), 1, 'push once, not every hour');
  run(h, true);
  assert.match(pushed(h), /脫敏閘道.*恢復/);
});

// 12-08: launchd kept spawning jobs whose script or venv was deleted and nothing complained.
test('a watched launchd job pointing at a missing path pushes once, naming the path', () => {
  const h = home();
  const dir = join(h, 'LaunchAgents');
  mkdirSync(dir);
  const plist = (label, args) => `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array>${args.map((a) => `<string>${a}</string>`).join('')}</array></dict></plist>`;
  writeFileSync(join(dir, 'a.plist'), plist('com.royalskynet.pii-gateway', ['/bin/bash', join(h, 'gone', 'ensure.sh')]));
  writeFileSync(join(dir, 'b.plist'), plist('com.unrelated.job', ['/bin/bash', join(h, 'also-gone.sh')]));
  run(h, true);
  const first = pushed(h);
  assert.match(first, /pii-gateway/);
  assert.ok(first.includes(join(h, 'gone', 'ensure.sh')), 'names the missing path');
  assert.ok(!first.includes('also-gone'), 'jobs outside the watched labels stay out of scope');
  run(h, true);
  assert.equal(pushed(h), first, 'same breakage does not repeat');
  mkdirSync(join(h, 'gone')); writeFileSync(join(h, 'gone', 'ensure.sh'), '');
  run(h, true);
  assert.match(pushed(h), /launchd.*恢復/);
});

test('cloud_fails at the threshold pushes once, intermediate values keep state, zero recovers once', () => {
  const h = home();
  const health = join(h, 'health-cloud');
  const env = { CASCADE_WATCH_URL: `file://${health}`, CASCADE_WATCH_CLOUD_FAILS: '5' };
  writeFileSync(health, '{"ok":true,"cloud_fails":5}');
  run(h, true, env);
  assert.match(pushed(h), /雲端裁決連續 5 次/);
  assert.match(pushed(h), /cascade\.err\.log/);
  run(h, true, env);
  assert.equal(lines(h), 1, 'same cloud outage does not repeat');

  writeFileSync(health, '{"ok":true,"cloud_fails":2}');
  run(h, true, env);
  assert.equal(lines(h), 1, 'an intermediate count neither alerts nor recovers');
  assert.equal(readFileSync(join(h, '.jevgate', 'cascade-watch.cloud'), 'utf8').trim(), 'down');

  writeFileSync(health, '{"ok":true,"cloud_fails":0}');
  run(h, true, env);
  assert.match(pushed(h), /雲端裁決恢復/);
  run(h, true, env);
  assert.equal(lines(h), 2, 'down + recovery only');
});

test('a missing daemon response does not change the cloud alert state, and the log carries cloud_fails', () => {
  const h = home();
  const health = join(h, 'health-cloud');
  const env = { CASCADE_WATCH_URL: `file://${health}`, CASCADE_WATCH_CLOUD_FAILS: '5' };
  writeFileSync(health, '{"ok":true,"cloud_fails":6}');
  const first = run(h, true, env);
  assert.match(first.stdout.toString(), /cloud_fails=6/);
  assert.equal(readFileSync(join(h, '.jevgate', 'cascade-watch.cloud'), 'utf8').trim(), 'down');

  run(h, false);
  assert.equal(readFileSync(join(h, '.jevgate', 'cascade-watch.cloud'), 'utf8').trim(), 'down', 'no health response means no cloud state transition');
});
