import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeOpenrouterAccounts } from '../src/adapters.js';
import { errorStatus } from '../src/cascade-server.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const Q = { q: { type: 'noul', instructions: 'true?' } };

const okResponse = () => new Response(JSON.stringify({
  model: 'typesafe/jev-1.13',
  answers: { q: { type: 'noul', noul: 1 } },
  usage: { input_tokens: 1, output_tokens: 1 },
}), { status: 200, headers: { 'content-type': 'application/json' } });

const errorResponse = (status) => new Response(JSON.stringify({
  error: { message: `upstream message for ${status}` },
}), { status, headers: { 'content-type': 'application/json' } });

async function captureErrors(fn) {
  const lines = [];
  const original = console.error;
  console.error = (...args) => lines.push(args.map(String).join(' '));
  let value;
  let thrown;
  try {
    value = await fn();
  } catch (e) {
    thrown = e;
  } finally {
    console.error = original;
  }
  return { value, thrown, lines };
}

function bearerKey(init) {
  return init.headers.Authorization.replace(/^Bearer /, '');
}

test('tries accounts in key order, uses the OpenRouter default model, and does not retry one account', async () => {
  const calls = [];
  const fetch = async (_url, init) => {
    calls.push({ key: bearerKey(init), body: JSON.parse(init.body) });
    return calls.length === 1 ? errorResponse(429) : okResponse();
  };
  const fallback = async () => { throw new Error('fallback must not be called'); };
  const accounts = makeOpenrouterAccounts({ apiKeys: ['sk-first', 'sk-second'], fallback, timeoutMs: 100, fetch });
  const { value, thrown, lines } = await captureErrors(() => accounts('state', Q, { model: 'jev-1.13-free', caller: 'test' }));
  assert.equal(thrown, undefined);
  assert.equal(value.answers.q.noul, 1);
  assert.deepEqual(calls.map((c) => c.key), ['sk-first', 'sk-second']);
  assert.deepEqual(calls.map((c) => c.body.model), ['typesafe/jev-1.13', 'typesafe/jev-1.13']);
  assert.equal(calls.filter((c) => c.key === 'sk-first').length, 1, 'maxRetries must be 0');
  assert.deepEqual(lines, ['openrouter account 1 failed: 429']);
});

test('skips null and empty keys; with no usable key the fallback receives the original opts', async () => {
  let fetchCalls = 0;
  const fallback = async (state, questions, opts) => ({
    model: 'fallback',
    answers: { q: { type: 'noul', noul: 0 } },
    usage: { input_tokens: 0, output_tokens: 0 },
    state,
    questions,
    opts,
  });
  const accounts = makeOpenrouterAccounts({
    apiKeys: [null, ''],
    fallback,
    fetch: async () => { fetchCalls += 1; return okResponse(); },
  });
  const result = await accounts('state', Q, { model: 'jev-1.13-free', caller: 'test' });
  assert.equal(fetchCalls, 0);
  assert.equal(result.model, 'fallback');
  assert.equal(result.opts.model, 'jev-1.13-free');
  assert.equal(result.opts.caller, 'test');
});

test('empty entries do not count in account numbering', async () => {
  const calls = [];
  const fetch = async (_url, init) => {
    calls.push(bearerKey(init));
    return errorResponse(503);
  };
  const fallback = async () => ({ model: 'fallback', answers: { q: { type: 'noul', noul: 0 } } });
  const accounts = makeOpenrouterAccounts({ apiKeys: [null, 'sk-only'], fallback, fetch });
  const { lines } = await captureErrors(() => accounts('state', Q));
  assert.deepEqual(calls, ['sk-only']);
  assert.deepEqual(lines, ['openrouter account 1 failed: 503']);
});

for (const status of [400, 422]) {
  test(`${status} is the caller's fault: throws at once without the next account or fallback`, async () => {
    const keys = [];
    let fallbackCalls = 0;
    const fetch = async (_url, init) => {
      keys.push(bearerKey(init));
      return errorResponse(status);
    };
    const accounts = makeOpenrouterAccounts({
      apiKeys: ['sk-first', 'sk-second'],
      fallback: async () => { fallbackCalls += 1; return { model: 'fallback' }; },
      fetch,
    });
    const { thrown, lines } = await captureErrors(() => accounts('state', Q));
    assert.equal(thrown?.status, status);
    assert.deepEqual(keys, ['sk-first']);
    assert.equal(fallbackCalls, 0);
    assert.deepEqual(lines, [`openrouter account 1 failed: ${status}`]);
  });
}

for (const status of [401, 402, 403, 404, 429, 500]) {
  test(`${status} moves to the next OpenRouter account`, async () => {
    const keys = [];
    const fetch = async (_url, init) => {
      keys.push(bearerKey(init));
      return keys.length === 1 ? errorResponse(status) : okResponse();
    };
    const accounts = makeOpenrouterAccounts({
      apiKeys: ['sk-first', 'sk-second'],
      fallback: async () => { throw new Error('fallback must not be called'); },
      timeoutMs: 100,
      fetch,
    });
    const { value, thrown, lines } = await captureErrors(() => accounts('state', Q));
    assert.equal(thrown, undefined);
    assert.equal(value.answers.q.noul, 1);
    assert.deepEqual(keys, ['sk-first', 'sk-second']);
    assert.deepEqual(lines, [`openrouter account 1 failed: ${status}`]);
  });
}

test('a timeout moves to the next account and logs only the error name', async () => {
  const keys = [];
  const fetch = async (_url, init) => {
    const key = bearerKey(init);
    keys.push(key);
    if (key !== 'sk-first') return okResponse();
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    });
  };
  const accounts = makeOpenrouterAccounts({
    apiKeys: ['sk-first', 'sk-second'],
    fallback: async () => { throw new Error('fallback must not be called'); },
    timeoutMs: 10,
    fetch,
  });
  const { value, thrown, lines } = await captureErrors(() => accounts('state', Q));
  assert.equal(thrown, undefined);
  assert.equal(value.answers.q.noul, 1);
  assert.deepEqual(keys, ['sk-first', 'sk-second']);
  assert.deepEqual(lines, ['openrouter account 1 failed: JevTimeoutError']);
});

test('a connection failure moves to the next account without logging the message or key', async () => {
  const keys = [];
  const fetch = async (_url, init) => {
    const key = bearerKey(init);
    keys.push(key);
    if (key === 'sk-first') throw new Error('socket failed while using sk-first');
    return okResponse();
  };
  const accounts = makeOpenrouterAccounts({
    apiKeys: ['sk-first', 'sk-second'],
    fallback: async () => { throw new Error('fallback must not be called'); },
    fetch,
  });
  const { value, thrown, lines } = await captureErrors(() => accounts('state', Q));
  assert.equal(thrown, undefined);
  assert.equal(value.answers.q.noul, 1);
  assert.deepEqual(keys, ['sk-first', 'sk-second']);
  assert.deepEqual(lines, ['openrouter account 1 failed: JevConnectionError']);
  assert.equal(lines[0].includes('sk-first'), false);
  assert.equal(lines[0].includes('socket failed'), false);
});

test('when every account fails the fallback receives the original state, questions, and opts', async () => {
  const keys = [];
  let fallbackArgs = null;
  const fetch = async (_url, init) => {
    keys.push(bearerKey(init));
    return errorResponse(503);
  };
  const fallback = async (...args) => {
    fallbackArgs = args;
    return { model: 'fallback', answers: { q: { type: 'noul', noul: 0 } } };
  };
  const accounts = makeOpenrouterAccounts({ apiKeys: ['sk-first', 'sk-second'], fallback, timeoutMs: 100, fetch });
  const opts = { model: 'jev-1.13-free', caller: 'test' };
  const { value, thrown, lines } = await captureErrors(() => accounts('state', Q, opts));
  assert.equal(thrown, undefined);
  assert.equal(value.model, 'fallback');
  assert.deepEqual(keys, ['sk-first', 'sk-second']);
  assert.deepEqual(lines, ['openrouter account 1 failed: 503', 'openrouter account 2 failed: 503']);
  assert.deepEqual(fallbackArgs, ['state', Q, opts]);
});

test('the account timeout default is pinned at 10000 ms', () => {
  const src = readFileSync(join(root, 'gateway/src/adapters.js'), 'utf8');
  assert.match(src, /makeOpenrouterAccounts\(\{ apiKeys, fallback, timeoutMs = 10000, fetch \}\)/);
});

test('a request rejected before sending is thrown as 422, not retried on other accounts', async () => {
  let fetches = 0;
  let fallbacks = 0;
  const fetch = async () => { fetches += 1; return okResponse(); };
  const fallback = async () => { fallbacks += 1; return {}; };
  const accounts = makeOpenrouterAccounts({ apiKeys: ['sk-first', 'sk-second'], fallback, timeoutMs: 100, fetch });
  const { thrown, lines } = await captureErrors(() => accounts('state', { q: { type: 'score', instructions: 'x' } }));
  assert.equal(thrown?.name, 'ValidationError');
  assert.equal(errorStatus(thrown), 422);
  assert.deepEqual([fetches, fallbacks, lines], [0, 0, []]);
});
