import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redact, redactString, isSensitiveUrl } from '../src/redact.js';
import { buildGateway } from '../src/config.js';

// Built at runtime so no literal key shape lives in the repo.
const OR_KEY = ['sk', 'or', 'v1', 'a1b2c3'.repeat(11)].join('-');
const GH_KEY = 'ghp' + '_' + 'Z'.repeat(36);

test('redact masks known key shapes at any depth and leaves prose alone', () => {
  const out = redact({ user_request: `用這把 ${OR_KEY} 測`, nested: [{ t: `token ${GH_KEY}` }], n: 3, phase: 'acting' });
  assert.equal(out.user_request, '用這把 [REDACTED:openrouter] 測');
  assert.equal(out.nested[0].t, 'token [REDACTED:github]');
  assert.equal(out.n, 3);
  assert.equal(out.phase, 'acting');
  // Near-miss shapes are ordinary text, not secrets.
  assert.equal(redact('sk-or-v1-short and task-ant-farm'), 'sk-or-v1-short and task-ant-farm');
});

test('redact masks groq and telegram bot tokens, not their near-misses', () => {
  const groq = 'gsk' + '_' + 'Q'.repeat(52);
  const tg = '1234567890' + ':' + 'AA' + 'b'.repeat(33);
  assert.equal(redact(`g ${groq} t ${tg}`), 'g [REDACTED:groq] t [REDACTED:telegram]');
  assert.equal(redact('gsk_x 12345:AAshort'), 'gsk_x 12345:AAshort');
});

// 10-07: an unprefixed key pasted as "ci key:  <token>" passed every shape above
// and reached the cloud teacher; gitleaks generic-api-key caught it at rest.
test('redact masks a labelled bare key, keeps the label and plain identifiers', () => {
  const bare = 'Ab3' + 'x9Kq'.repeat(13);
  assert.equal(redact(`另存creds ci key:  ${bare} 謝`), '另存creds ci key:  [REDACTED:labelled] 謝');
  assert.equal(redact(`API_KEY="${bare}"`), 'API_KEY="[REDACTED:labelled]"');
  assert.equal(redact(`密鑰：${bare}`), '密鑰：[REDACTED:labelled]');
  // No digit, too short, or no assignment: ordinary text.
  assert.equal(redact('key: kv_cache_key_names_for_layer'), 'key: kv_cache_key_names_for_layer');
  assert.equal(redact('token=abc123'), 'token=abc123');
  assert.equal(redact(`the key ${bare}`), `the key ${bare}`);
});

// 10-18: a pasted hermes config.yaml carried "api_key: sk-<word>-<10 digits>"
// (19 chars), one short of the labelled floor; gitleaks caught it in the corpus.
test('redact masks a short labelled sk- key', () => {
  const short = 'sk-' + 'local' + '-' + '1234567890';
  assert.equal(short.length, 19);
  assert.equal(redact(`model:\n    api_key: ${short}\n`), 'model:\n    api_key: [REDACTED:labelled]\n');
  assert.equal(redact('task: sk-learn notes'), 'task: sk-learn notes');
});

// The incident: a pasted key in a hook prompt reached the cloud teacher and the
// teacher corpus. Both sinks sit behind the adapter boundary and must see only
// the masked state.
// The public lite build ships without local-lane.js; this case drives the laya provider's injection seam.
const noLocalLane = !fs.existsSync(new URL('../src/local-lane.js', import.meta.url)) && 'local lane not in this build';

test('gateway masks state before the cloud provider and the teacher corpus', { skip: noLocalLane }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-redact-'));
  const keyFile = path.join(dir, 'TYPESAFE_API_KEY.txt');
  fs.writeFileSync(keyFile, 'x');
  const seen = [];
  const recorded = [];
  const { gateway } = buildGateway({
    provider: 'laya', apiKeyFile: keyFile,
    layaAdapter: async () => { throw new Error('laya off'); },
    jevAdapter: async (state) => { seen.push(state); return { model: 'jev-test', answers: { q: { type: 'noul', noul: 1 } } }; },
    recordTeacherSample: (s) => { recorded.push(s.state); },
  });
  await gateway.evaluate({
    state: { user_request: `key=${OR_KEY}`, phase: 'acting' },
    questions: { q: { type: 'noul', instructions: 'ok?', criteria: { true: 'yes', false: 'no' } } },
  });
  assert.ok(seen.length >= 1, 'cloud adapter was called');
  for (const s of [...seen, ...recorded]) {
    assert.doesNotMatch(JSON.stringify(s), /a1b2c3a1b2c3/);
    assert.match(JSON.stringify(s), /REDACTED:openrouter/);
  }
  assert.ok(recorded.length >= 1, 'teacher corpus was written');
});

// 11-10: gitleaks hit the corpus at rest on a base64 handshake (url /
// bootstrapToken / expiresAtMs) and on Claude hand-off pointers pasted as text.
// Names and structure, not key shapes — all values below are synthetic.
const FAKE_BOOTSTRAP = 'B0ot' + 'x'.repeat(28);
const FAKE_SESSION = 'a1b2c3d4-0000-4000-8000-00000000dead';
const FAKE_THROUGH = 'ffee0000-1111-4222-8333-44444444beef';
const ENVELOPE = JSON.stringify({ url: 'wss://fake.invalid/ws?x=1', bootstrapToken: FAKE_BOOTSTRAP, expiresAtMs: 1793645304589 });
const ENVELOPE_B64 = Buffer.from(ENVELOPE, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

test('redact masks secret key names but keeps an ordinary url, in objects and text', () => {
  const obj = redact({ url: 'https://fake.invalid/a', bootstrapToken: FAKE_BOOTSTRAP, expiresAtMs: 1793645304589, title: 'keep me' });
  assert.deepEqual(obj, { url: 'https://fake.invalid/a', bootstrapToken: '[REDACTED:key]', expiresAtMs: '[REDACTED:key]', title: 'keep me' });

  const text = redact(`handshake {"url":"wss://fake.invalid/ws","bootstrapToken":"${FAKE_BOOTSTRAP}"} tail`);
  assert.doesNotMatch(text, /fake\.invalid|B0ot/);
  assert.match(text, /\[REDACTED:key\]/);
  assert.match(text, /tail$/);
});

test('redact masks claudeApi hand-off pointers in evidence, not the instance names', () => {
  const ev = redact({
    evidence: {
      tasks: [{ resumeCursors: { claudeApi: FAKE_SESSION }, handedMessages: { claudeApi: { session: FAKE_SESSION, through: FAKE_THROUGH } }, lastInstanceId: 'claudeApi' }],
      modelSelection: { instanceId: 'claudeApi' },
    },
  });
  const flat = JSON.stringify(ev);
  assert.doesNotMatch(flat, new RegExp(FAKE_SESSION));
  assert.doesNotMatch(flat, new RegExp(FAKE_THROUGH));
  assert.ok(flat.includes('claudeApi'), 'the instance name itself is not a secret');
  assert.match(ev.evidence.tasks[0].resumeCursors.claudeApi, /REDACTED:session/);
});

test('redact masks text pasted bot state: claudeApi.session = <id>', () => {
  const out = redact(`1.tasks.0.resumeCursors.claudeApi = ${FAKE_SESSION} bots.json 1.tasks.0.handedMessages.claudeApi.through = ${FAKE_THROUGH} done`);
  assert.doesNotMatch(out, new RegExp(FAKE_SESSION));
  assert.doesNotMatch(out, new RegExp(FAKE_THROUGH));
  assert.match(out, /REDACTED:session/);
  assert.match(out, /done$/);
});

// --- 11-11 url policy ---------------------------------------------------------
//
// Architect's D1 ruling: a plain source link is evidence and must survive;
// only a URL that carries (or is) a credential is masked. Same predicate on all
// three paths so object, text and decoded JSON cannot drift. Synthetic hosts and
// values only.
const PLAIN_URLS = [
  'https://www.cbb.gov.bh/licensing-directory/',
  'http://example.invalid/docs/providers?page=2',
  'https://linkedin.com/jobs/view/4486413835/',
  'https://fake.invalid/en/careers/job-openings?team=All',
];
const SECRET_URLS = [
  'https://user:pw@fake.invalid/private',            // userinfo
  'https://fake.invalid/cb?token=abc123def',         // auth token param
  'https://fake.invalid/cb?access_token=abc123def',  // auth token param
  'https://fake.invalid/o?api_key=abc123def',        // api key param
  'https://fake.invalid/f?X-Amz-Signature=deadbeef', // signature param
  'https://fake.invalid/p#access_token=abc123def',   // token fragment
  'wss://fake.invalid/ws?x=1',                       // handshake
  'ws://fake.invalid/socket',                        // handshake
];

test('isSensitiveUrl keeps source links and masks credential-carrying ones', () => {
  for (const u of PLAIN_URLS) assert.equal(isSensitiveUrl(u), false, u);
  for (const u of SECRET_URLS) assert.equal(isSensitiveUrl(u), true, u);
  // Not a URL at all: never judged sensitive by this rule.
  assert.equal(isSensitiveUrl('obj.url'), false);
  assert.equal(isSensitiveUrl(''), false);
});

test('object path: plain url kept, sensitive url masked whole', () => {
  for (const u of PLAIN_URLS) assert.equal(redact({ url: u }).url, u);
  for (const u of SECRET_URLS) assert.equal(redact({ url: u }).url, '[REDACTED:url]');
  // Nested and in arrays, the same rule applies.
  const nested = redact({ links: [{ title: 'a', url: PLAIN_URLS[0] }, { title: 'b', url: SECRET_URLS[1] }] });
  assert.equal(nested.links[0].url, PLAIN_URLS[0]);
  assert.equal(nested.links[1].url, '[REDACTED:url]');
});

test('text path: quoted url key judged by its value, code untouched', () => {
  assert.equal(redact(`{"url":"${PLAIN_URLS[0]}"}`), `{"url":"${PLAIN_URLS[0]}"}`);
  assert.equal(redact(`{'url': '${PLAIN_URLS[1]}'}`), `{'url': '${PLAIN_URLS[1]}'}`);
  assert.equal(redact(`{"url":"${SECRET_URLS[1]}"}`), '{"url":"[REDACTED:url]"}');
  assert.equal(redact(`{'url': '${SECRET_URLS[2]}'}`), "{'url': '[REDACTED:url]'}");
  // Bare `url` in code is not a key and is not touched.
  for (const c of [
    'if (import.meta.url === `file://${process.argv[1]}`) {',
    'grep -iE "url:|searchbox|combobox|option" | sort -u',
    'const u = obj.url; const v = cfg.base_url;',
  ]) assert.equal(redact(c), c);
});

test('base64 path: decoded envelope follows the same url rule, ordinary blob untouched', () => {
  const plainEnv = Buffer.from(JSON.stringify({ url: PLAIN_URLS[0], title: 'keep' }), 'utf8').toString('base64');
  // Nothing sensitive inside -> the payload is left byte-identical.
  assert.equal(redact(`x ${plainEnv} y`), `x ${plainEnv} y`);

  const mixedEnv = Buffer.from(JSON.stringify({ url: SECRET_URLS[5], bootstrapToken: FAKE_BOOTSTRAP, expiresAtMs: 1 }), 'utf8').toString('base64');
  const out = redact(`x ${mixedEnv} y`);
  const m = out.match(/[A-Za-z0-9+/_-]{8,}/);
  assert.ok(m, 'envelope still a token');
  const decoded = JSON.parse(Buffer.from(m[0].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  assert.equal(decoded.url, '[REDACTED:url]');
  assert.equal(decoded.bootstrapToken, '[REDACTED:key]');
  assert.doesNotMatch(out, new RegExp(FAKE_BOOTSTRAP));
});

test('the three paths agree, and masking twice changes nothing', () => {
  for (const u of [...PLAIN_URLS, ...SECRET_URLS]) {
    const viaObject = redact({ url: u }).url;
    const viaText = redact(`{"url":"${u}"}`).includes('[REDACTED:url]') ? '[REDACTED:url]' : u;
    const viaB64 = (() => {
      const b = Buffer.from(JSON.stringify({ url: u }), 'utf8').toString('base64');
      const o = redact(b);
      if (o === b) return u;
      const m = o.match(/[A-Za-z0-9+/_-]{8,}/);
      return JSON.parse(Buffer.from(m[0].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')).url;
    })();
    assert.equal(viaObject, viaText, u);
    assert.equal(viaObject, viaB64, u);
    // Idempotent: the marker is stable and carries no original value.
    assert.equal(redact({ url: viaObject }).url, viaObject);
  }
  assert.equal(redactString(redactString('a [REDACTED:url] b')), 'a [REDACTED:url] b');
});

test('a sensitive envelope over its limits is omitted with a reason, not kept raw', () => {
  const notJson = Buffer.from('just some text that is not json at all, repeated to be long', 'utf8').toString('base64');
  assert.equal(redact(`x ${notJson} y`), `x ${notJson} y`, 'ordinary non-JSON blob is not an envelope');

  // Too long: the decoded head is JSON, the run is over the cap.
  const huge = Buffer.from(JSON.stringify({ url: 'wss://fake.invalid/', pad: 'z'.repeat(9000) }), 'utf8').toString('base64');
  const hugeOut = redact(huge);
  assert.equal(hugeOut, '[REDACTED:encoded:too-long]');
  assert.ok(!hugeOut.includes('z'.repeat(50)));

  // Too deep to walk safely.
  let deep = { url: 'wss://fake.invalid/', n: 1 };
  for (let i = 0; i < 8; i++) deep = { k: deep };
  const deepB64 = Buffer.from(JSON.stringify(deep), 'utf8').toString('base64');
  assert.equal(redact(deepB64), '[REDACTED:encoded:too-deep]');

  // Truncated JSON inside a valid base64 run decodes to JSON-shaped text but does not parse.
  const broken = Buffer.from('{"url":"wss://fake.invalid/","bootstrapToken":"B0ot', 'utf8').toString('base64');
  assert.equal(redact(broken), '[REDACTED:encoded:unparsable]');
});
