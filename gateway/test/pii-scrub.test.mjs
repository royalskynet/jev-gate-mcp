import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scrubState, withPiiScrub } from '../src/pii-scrub.js';

test('pii-scrub replaces string leaf nodes and cloud adapter receives scrubbed state', async () => {
  const seen = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.deepEqual(body.texts, ['hello', 'secret@example.com', '42']);
    return new Response(JSON.stringify({ texts: ['hello', '[EMAIL]', '42'] }), { status: 200 });
  };
  const adapter = withPiiScrub(async (state) => {
    seen.push(state);
    return { answers: {} };
  }, { fetchImpl, url: 'http://127.0.0.1:4102/scrub' });
  await adapter({ a: 'hello', nested: [{ b: 'secret@example.com' }], n: 42, c: '42' }, {});
  assert.deepEqual(seen[0], { a: 'hello', nested: [{ b: '[EMAIL]' }], n: 42, c: '42' });
});

test('pii-scrub throws on 503 and cloud adapter is not called', async () => {
  let called = 0;
  const adapter = withPiiScrub(async () => { called++; return {}; }, {
    fetchImpl: async () => new Response('no', { status: 503 }),
    url: 'http://127.0.0.1:4102/scrub',
  });
  await assert.rejects(() => adapter({ a: 'x' }, {}), (e) => e && e.code === 'upstream');
  assert.equal(called, 0);
});

test('pii-scrub throws on length mismatch', async () => {
  await assert.rejects(() => scrubState({ a: 'x', b: 'y' }, {
    fetchImpl: async () => new Response(JSON.stringify({ texts: ['only-one'] }), { status: 200 }),
    url: 'http://127.0.0.1:4102/scrub',
  }), (e) => e && e.code === 'upstream' && /length mismatch/i.test(e.message));
});

test('pii-scrub default timeout is 20000ms and a timeout fails closed', async () => {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  let delay;
  let fireTimeout;
  globalThis.setTimeout = (fn, ms) => {
    delay = ms;
    fireTimeout = fn;
    return 1;
  };
  globalThis.clearTimeout = () => {};
  let adapterCalls = 0;
  let aborted = false;
  try {
    const fetchImpl = (_url, init) => new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); }, { once: true });
    });
    const adapter = withPiiScrub(async () => { adapterCalls += 1; return {}; }, {
      fetchImpl,
      url: 'http://127.0.0.1:4102/scrub',
    });
    const pending = adapter({ a: 'secret@example.com' }, {});
    await Promise.resolve();
    assert.equal(delay, 20000);
    fireTimeout();
    await assert.rejects(pending, (e) => e && e.code === 'upstream');
    assert.equal(aborted, true);
    assert.equal(adapterCalls, 0);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});
