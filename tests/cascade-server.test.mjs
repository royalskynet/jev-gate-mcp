import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeCascadeServer, resolveTailnetIps, tailnetBindAllowed } from '../gateway/src/cascade-server.js';

describe('cascade-server', () => {
  let server;
  let baseUrl;
  let logs;
  let cascadeCalls;
  let cascadeImpl;

  afterEach(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    server = null;
  });

  const start = async (opts = {}) => {
    logs = [];
    cascadeCalls = 0;
    cascadeImpl = opts.cascadeImpl || (async () => ({ model: 'fake/cascade', answers: { q1: { type: 'noul', noul: 1 } }, usage: { input_tokens: 1, output_tokens: 2 } }));
    const cascade = async (state, questions, o) => { cascadeCalls++; return cascadeImpl(state, questions, o); };
    const log = (rec) => { logs.push(rec); };
    server = makeCascadeServer({ cascade, log, ...opts.serverOpts });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  };

  const post = (body, headers = {}) => fetch(`${baseUrl}/v1/systemone`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

  test('health returns ok', async () => {
    await start();
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
  });

  test('an ordinary request reaches the cloud cascade', async () => {
    await start();
    const body = { state: { user_request: 'test' }, questions: { q1: { type: 'noul' } } };
    const res = await post(body);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).model, 'fake/cascade');
    assert.equal(cascadeCalls, 1);
  });

  test('second identical request is served from cache', async () => {
    await start();
    const body = { state: { user_request: 'test' }, questions: { q1: { type: 'noul' } } };
    const r1 = await post(body);
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-jev-cache'), null);
    const r2 = await post(body);
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('x-jev-cache'), 'hit');
    assert.equal(cascadeCalls, 1);
  });

  // A cached answer older than cacheTtlMs must go back upstream; otherwise a
  // stale judgment outlives the 24h the plan promises.
  test('expired cache entry is not served', async () => {
    let t = 0;
    await start({ serverOpts: { cacheTtlMs: 1000, now: () => t } });
    const body = { state: { user_request: 'ttl' }, questions: { q1: { type: 'noul' } } };
    await post(body);
    t = 1000;
    const r2 = await post(body);
    assert.equal(r2.headers.get('x-jev-cache'), null);
    assert.equal(cascadeCalls, 2);
  });

  test('x-jev-mode laya-only returns LOCAL_ONLY_UNAVAILABLE and never calls the cloud cascade', async () => {
    await start();
    const body = { state: { user_request: 'test' }, questions: { q1: { type: 'noul' } } };
    const res = await post(body, { 'x-jev-mode': 'laya-only' });
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: { type: 'LOCAL_ONLY_UNAVAILABLE' } });
    assert.equal(cascadeCalls, 0);
  });

  test('laya-only does not read an existing cache entry', async () => {
    await start();
    const body = { state: { user_request: 'cached' }, questions: { q1: { type: 'noul' } } };
    assert.equal((await post(body)).status, 200);
    assert.equal(cascadeCalls, 1);
    const res = await post(body, { 'x-jev-mode': 'laya-only' });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('x-jev-cache'), null);
    assert.equal(cascadeCalls, 1);
  });

  test('malformed requests still return 422 before the local-only gate', async () => {
    await start();
    const res = await post('{not json', { 'x-jev-mode': 'laya-only' });
    assert.equal(res.status, 422);
    assert.equal(cascadeCalls, 0);
  });

  test('JEV_BUDGET_EXCEEDED maps to 402', async () => {
    await start({ cascadeImpl: async () => { const e = new Error('budget'); e.code = 'JEV_BUDGET_EXCEEDED'; throw e; } });
    const body = { state: { user_request: 'test' }, questions: { q1: { type: 'noul' } } };
    const res = await post(body);
    assert.equal(res.status, 402);
    assert.deepEqual(await res.json(), { error: { type: 'JEV_BUDGET_EXCEEDED' } });
  });

  test('body.model is not forwarded to cascade opts', async () => {
    let receivedOpts;
    await start({ cascadeImpl: async (s, q, o) => { receivedOpts = o; return { model: 'm', answers: {}, usage: { input_tokens: 0, output_tokens: 0 } }; } });
    const body = { state: { user_request: 'test' }, questions: { q1: { type: 'noul' } }, model: 'evil-model' };
    await post(body);
    assert.deepEqual(receivedOpts, { caller: 'cascade:unknown' });
  });

  test('log receives caller cascade:test', async () => {
    await start();
    const body = { state: { user_request: 'test' }, questions: { q1: { type: 'noul' } } };
    await post(body, { 'x-jev-caller': 'test' });
    assert.equal(logs.length, 1);
    assert.equal(logs[0].caller, 'cascade:test');
    assert.equal(logs[0].status, 200);
    assert.equal(logs[0].model, 'fake/cascade');
  });

  test('caller header already prefixed with cascade: is not doubled', async () => {
    await start();
    const body = { state: { user_request: 'test' }, questions: { q1: { type: 'noul' } } };
    await post(body, { 'x-jev-caller': 'cascade:compact' });
    await post({ ...body, state: { user_request: 'test2' } }, { 'x-jev-caller': 'cascade:' });
    assert.deepEqual(logs.map(l => l.caller), ['cascade:compact', 'cascade:unknown']);
  });

  // Shared instance for another tailnet node: anyone else who reaches the port
  // (other tailnet devices, a leaked URL) must be turned away before any judge runs.
  test('allowFrom rejects other source IPs with 403 and never calls the cascade', async () => {
    await start({ serverOpts: { allowFrom: ['100.64.0.1'] } });
    const res = await post({ questions: { q1: { type: 'noul' } } });
    assert.equal(res.status, 403);
    assert.equal(cascadeCalls, 0);
    assert.equal(logs[0].status, 403);
    assert.equal(logs[0].caller, 'cascade:tailnet:unknown');
  });

  test('allowFrom admits a listed IP written in IPv4-mapped form', async () => {
    await start({ serverOpts: { allowFrom: ['::ffff:127.0.0.1'] } });
    const res = await post({ questions: { q1: { type: 'noul' } } });
    assert.equal(res.status, 200);
  });

  test('resolveTailnetIps matches HostName or DNS label only', () => {
    const status = { Peer: {
      a: { HostName: 'm2-userspace', DNSName: 'm2-userspace.tail.ts.net.', TailscaleIPs: ['100.64.0.1', 'fd7a::1'] },
      b: { HostName: 'phone', DNSName: 'phone.tail.ts.net.', TailscaleIPs: ['100.1.1.1'] },
    } };
    assert.deepEqual(resolveTailnetIps(status, ['m2-userspace']), ['100.64.0.1', 'fd7a::1']);
    assert.deepEqual(resolveTailnetIps(status, []), []);
    assert.deepEqual(resolveTailnetIps(null, ['m2-userspace']), []);
  });

  test('cloudCallers: listed caller reaches cascade, others get LOCAL_ONLY_UNAVAILABLE', async () => {
    await start({ serverOpts: { cloudCallers: ['compact'] } });
    const body = { questions: { q1: { type: 'noul' } } };
    assert.equal((await post({ ...body, state: 'a' }, { 'x-jev-caller': 'compact' })).status, 200);
    assert.equal(cascadeCalls, 1);
    for (const [state, caller] of [['b', 'stop-gate'], ['c', 'effort:opencode'], ['d', null]]) {
      const headers = caller ? { 'x-jev-caller': caller } : {};
      const res = await post({ ...body, state }, headers);
      assert.equal(res.status, 503);
      assert.deepEqual(await res.json(), { error: { type: 'LOCAL_ONLY_UNAVAILABLE' } });
    }
    assert.equal(cascadeCalls, 1);
  });

  test('cloud 502/429 count in health and a successful cascade resets the count', async () => {
    let behavior = 'fail502';
    await start({ cascadeImpl: async () => {
      if (behavior === 'fail502') throw new Error('upstream');
      if (behavior === 'fail429') { const e = new Error('rate'); e.status = 429; throw e; }
      return { model: 'freepool/some:free', answers: {}, usage: { input_tokens: 0, output_tokens: 0 } };
    } });
    const health = async () => (await fetch(`${baseUrl}/health`)).json();
    const ask = (state) => post({ state, questions: { q1: { type: 'noul' } } });

    assert.equal((await ask('f502')).status, 502);
    assert.deepEqual(await health(), { ok: true, cloud_fails: 1 });
    behavior = 'fail429';
    assert.equal((await ask('f429')).status, 429);
    assert.deepEqual(await health(), { ok: true, cloud_fails: 2 });
    behavior = 'cloud';
    assert.equal((await ask('cloud')).status, 200);
    assert.deepEqual(await health(), { ok: true });
  });

  test('cache hits, caller errors, and local-only 503 do not change the cloud failure count', async () => {
    let behavior = 'cloud';
    await start({ cascadeImpl: async () => {
      if (behavior === 'cloud') return { model: 'freepool/some:free', answers: {}, usage: { input_tokens: 0, output_tokens: 0 } };
      if (behavior === 'fail') throw new Error('upstream');
      const e = new Error('bad request'); e.status = 400; throw e;
    } });
    const health = async () => (await fetch(`${baseUrl}/health`)).json();
    const ask = (state, headers = {}) => post({ state, questions: { q1: { type: 'noul' } } }, headers);

    assert.equal((await ask('cached')).status, 200);
    behavior = 'fail';
    assert.equal((await ask('fail')).status, 502);
    assert.deepEqual(await health(), { ok: true, cloud_fails: 1 });
    const hit = await ask('cached');
    assert.equal(hit.headers.get('x-jev-cache'), 'hit');
    assert.deepEqual(await health(), { ok: true, cloud_fails: 1 }, 'cache hit leaves the counter unchanged');
    assert.equal((await ask('local-only', { 'x-jev-mode': 'laya-only' })).status, 503);
    assert.deepEqual(await health(), { ok: true, cloud_fails: 1 }, 'local-only 503 leaves the counter unchanged');
    behavior = 'caller';
    assert.equal((await ask('caller')).status, 400);
    assert.deepEqual(await health(), { ok: true, cloud_fails: 1 }, 'caller errors leave the counter unchanged');
  });
});

// A tailnet bind may reach the cloud only on explicit opt-in: without it a
// leaked tailnet URL could spend money.
describe('tailnetBindAllowed', () => {
  test('no resolved peers -> refuse, even with cloud opt-in', () => {
    assert.equal(tailnetBindAllowed({ allowCount: 0, cloudOptIn: '1' }), false);
  });
  test('peers are not enough: cloud needs JEV_CASCADE_TAILNET_CLOUD=1', () => {
    assert.equal(tailnetBindAllowed({ allowCount: 1 }), false);
    assert.equal(tailnetBindAllowed({ allowCount: 1, cloudOptIn: 'true' }), false);
    assert.equal(tailnetBindAllowed({ allowCount: 1, cloudOptIn: '1' }), true);
  });
});
