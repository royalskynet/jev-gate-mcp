import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withTeacherCorpus, recordTeacherSample } from '../src/teacher-corpus.js';

// The local lane's whitelist is keyed on (caller, question family), so a teacher
// row that does not say who asked can never count toward certifying anyone.
test('teacher rows carry the caller the router was given', async () => {
  const rows = [];
  const adapter = async () => ({ model: 'jev-1.13-free', answers: { a: { type: 'noul', noul: 0.9 } } });
  await withTeacherCorpus(adapter, r => rows.push(r))('s', { a: { type: 'noul' } }, { caller: 'cascade:compact' });
  await withTeacherCorpus(adapter, r => rows.push(r))('s', { a: { type: 'noul' } });
  assert.deepEqual(rows.map(r => r.caller), ['cascade:compact', null]);

  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-')), 'c.jsonl');
  assert.equal(recordTeacherSample({ state: 's', questions: {}, result: { model: 'jev', answers: {} }, caller: 'cascade:stop-gate' }, file), true);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).caller, 'cascade:stop-gate');
});

// 11-10: the corpus is what gitleaks reads at rest, so the entry point masks the
// whole record before it is serialised. Synthetic values only.
test('teacher rows are masked at the entry point, normal fields survive', () => {
  const fakeToken = 'B0ot' + 'q'.repeat(28);
  const fakeUuid = 'a1b2c3d4-0000-4000-8000-00000000dead';
  const envelope = Buffer.from(JSON.stringify({ url: 'wss://fake.invalid/ws', bootstrapToken: fakeToken, expiresAtMs: 1793645304589 }), 'utf8').toString('base64');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-mask-')), 'c.jsonl');
  const state = {
    user_request: 'help',
    evidence: { tasks: [{ resumeCursors: { claudeApi: fakeUuid } }] },
    pasted: `handshake ${envelope} and claudeApi.session = ${fakeUuid}`,
  };
  assert.equal(recordTeacherSample({ state, questions: { q: { type: 'noul' } }, result: { model: 'jev-1.13-free', answers: { q: { noul: 1 } } }, caller: 'cascade:compact' }, file), true);
  const raw = fs.readFileSync(file, 'utf8');
  const row = JSON.parse(raw);
  assert.doesNotMatch(raw, new RegExp(fakeToken));
  assert.doesNotMatch(raw, new RegExp(fakeUuid));
  assert.doesNotMatch(raw, /fake\.invalid/);
  assert.equal(row.caller, 'cascade:compact');
  assert.equal(row.state.user_request, 'help');
  assert.equal(row.teacher_answer.q.noul, 1);
  assert.equal(row.schema_version, 1);
  assert.equal(row.training_eligible, false);
});

// 11-11: the corpus must keep the source link the judgement was made from, and
// still mask a URL that carries a credential. Entry point, not just the pure
// function. Synthetic hosts and values only.
test('teacher rows keep ordinary source urls and mask credential-carrying ones', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-url-')), 'c.jsonl');
  const plain = 'https://fake.invalid/en/careers/job-openings?team=All';
  const secret = 'https://fake.invalid/cb?access_token=fake000111222333';
  const state = {
    user_request: `compare ${plain} with ${secret}`,
    evidence: { links: [{ title: 'a', url: plain }, { title: 'b', url: secret }] },
  };
  assert.equal(recordTeacherSample({ state, questions: {}, result: { model: 'jev-1.13-free', answers: {} }, caller: 'cascade:compact' }, file), true);
  const raw = fs.readFileSync(file, 'utf8');
  const row = JSON.parse(raw);
  assert.match(row.state.user_request, /https:\/\/fake\.invalid\/en\/careers\/job-openings\?team=All/);
  assert.doesNotMatch(raw, /fake000111222333/);
  assert.equal(row.state.evidence.links[0].url, plain);
  assert.equal(row.state.evidence.links[1].url, '[REDACTED:url]');
  assert.ok(raw.includes('[REDACTED:url]'));
});
