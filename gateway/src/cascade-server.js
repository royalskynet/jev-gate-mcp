// Local cascade daemon: one HTTP surface for every host, with cloud routing
// behind a shared cache.
//
// The exported factory takes an injected cascade/log so tests never hit the
// network or read ~/.creds. The real chain is wired only when this file is
// executed directly (launchd).
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { logUsage } from '../../agent-glue/src/usage-ledger.js';
import { DEFAULTS } from './config.js';
import { makeFreePoolAdapter, makeOpenrouterAccounts, makeZenAdapter } from './adapters.js';
import { withRedaction } from './redact.js';
import { withPiiScrub } from './pii-scrub.js';

const MAX_BODY_BYTES = 1024 * 1024;

function readKey(file) {
  try {
    return readFileSync(file, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

// Upstream 400/404/409/422 mean the caller's request is malformed (e.g. a
// score question with 0 levels), so they pass through; 401/403 are this
// daemon's own key problem and stay 502.
const CALLER_FAULT = new Set([400, 404, 409, 422]);

export function errorStatus(e) {
  if (e.code === 'JEV_BUDGET_EXCEEDED' || e.code === 'JEV_PAYMENT_REQUIRED') return 402;
  if (e.name === 'ValidationError') return 422;
  const status = e.status ?? e.cause?.status;
  if (status === 429) return 429;
  if (CALLER_FAULT.has(status)) return status;
  return 502;
}

// Peer names (HostName or the first DNS label) -> their tailnet IPs, read from
// `tailscale status --json`. The tailnet authenticates each peer with its own
// WireGuard node key, so a source IP from this list is that device.
export function resolveTailnetIps(status, names) {
  const want = new Set(names);
  const ips = [];
  for (const p of Object.values(status?.Peer ?? {})) {
    const label = (p.DNSName ?? '').split('.')[0];
    if (want.has(p.HostName) || want.has(label)) ips.push(...(p.TailscaleIPs ?? []));
  }
  return ips;
}

const normalizeIp = (ip) => (ip ?? '').replace(/^::ffff:/, '');

// allowFrom: source IPs allowed to call (null = no check, loopback-only use).
// A tailnet bind fails closed: it needs resolved peers and explicit cloud
// opt-in, because an allowed peer can spend money through this daemon.
export function tailnetBindAllowed({ allowCount, cloudOptIn }) {
  if (!(allowCount > 0)) return false;
  return cloudOptIn === '1';
}

// cloudCallers: when set, only these callers (x-jev-caller's first segment,
// e.g. 'compact') may reach the cloud judge. Every other caller, and any
// caller asking for the removed local-only mode, gets LOCAL_ONLY_UNAVAILABLE.
export function makeCascadeServer({ cascade, log = logUsage, cacheMax = 2000, cacheTtlMs = 86400000, now = Date.now, allowFrom = null, cloudCallers = null }) {
  const cache = new Map();
  let cloudFails = 0;
  const allowed = allowFrom ? new Set(allowFrom.map(normalizeIp)) : null;
  return createServer(async (req, res) => {
    const started = now();
    // Remote calls are tagged so the usage ledger never mixes them with local ones.
    // A client that already prefixed its name must not produce cascade:cascade:*.
    const caller = (allowed ? 'cascade:tailnet:' : 'cascade:')
      + (String(req.headers['x-jev-caller'] || '').replace(/^cascade:(tailnet:)?/, '') || 'unknown');
    const send = (status, payload, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(payload));
    };
    const logReq = (status, model, usage = { input_tokens: 0, output_tokens: 0 }) => {
      log({ caller, model, status, input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, latency_ms: now() - started });
    };

    if (allowed && !allowed.has(normalizeIp(req.socket.remoteAddress))) {
      send(403, { error: { type: 'forbidden' } });
      logReq(403, null);
      return;
    }

    const path = req.url.split('?')[0];
    if (req.method === 'GET' && path === '/health') {
      send(200, cloudFails > 0 ? { ok: true, cloud_fails: cloudFails } : { ok: true });
      logReq(200, null);
      return;
    }
    if (req.method === 'POST' && path === '/v1/systemone') {
      const chunks = [];
      let size = 0;
      let tooLarge = false;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) { tooLarge = true; break; }
        chunks.push(chunk);
      }
      if (tooLarge) {
        send(413, { error: { type: 'payload_too_large' } });
        logReq(413, null);
        return;
      }
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        send(422, { error: { type: 'invalid_request' } });
        logReq(422, null);
        return;
      }
      const questions = body?.questions;
      if (!body || typeof body !== 'object' || Array.isArray(body)
        || !questions || typeof questions !== 'object' || Array.isArray(questions)
        || Object.keys(questions).length === 0) {
        send(422, { error: { type: 'invalid_request' } });
        logReq(422, null);
        return;
      }

      const callerFamily = caller.replace(/^cascade:(tailnet:)?/, '').split(':')[0];
      const cloudDenied = cloudCallers !== null && !cloudCallers.includes(callerFamily);
      if (cloudDenied || req.headers['x-jev-mode'] === 'laya-only') {
        send(503, { error: { type: 'LOCAL_ONLY_UNAVAILABLE' } });
        logReq(503, null);
        return;
      }

      const key = createHash('sha256').update(JSON.stringify({ state: body.state, questions })).digest('hex');
      const hit = cache.get(key);
      if (hit && now() - hit.cachedAt >= cacheTtlMs) cache.delete(key);
      else if (hit) {
        send(200, hit.result, { 'x-jev-cache': 'hit' });
        logReq(200, 'cache');
        return;
      }
      try {
        const r = await cascade(body.state, body.questions, { caller });
        const payload = {
          model: r.model ?? 'jev-cascade',
          answers: r.answers,
          usage: r.usage ?? { input_tokens: 0, output_tokens: 0 },
        };
        cache.set(key, { result: payload, cachedAt: now() });
        if (cache.size > cacheMax) cache.delete(cache.keys().next().value);
        cloudFails = 0;
        send(200, payload);
        logReq(200, r.model ?? null, payload.usage);
      } catch (e) {
        const status = errorStatus(e);
        if (status === 502 || status === 429) cloudFails += 1;
        send(status, { error: { type: e.code ?? 'upstream' } });
        // 'upstream' alone hid an OpenRouter 403 key cap for 3 days (10-27).
        console.error(`systemone ${status}: ${e?.status ?? e?.cause?.status ?? '-'} ${String(e?.message ?? e).slice(0, 200)}`);
        logReq(status, null);
      }
      return;
    }
    send(404, { error: { type: 'not_found' } });
    logReq(404, null);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const zenKey = readKey(DEFAULTS.apiKeyFile);
  const pool = makeFreePoolAdapter({});
  const backup = makeOpenrouterAccounts({
    apiKeys: [
      readKey(DEFAULTS.zenBackupKeyFile),
      readKey(path.join(path.dirname(DEFAULTS.zenBackupKeyFile), 'OPENROUTER_API_KEY.txt')),
    ],
    fallback: pool,
  });
  const zen = zenKey ? makeZenAdapter({ apiKey: zenKey, model: 'jev-1.13-free', backup }) : backup;
  // Cloud layers (Zen → OpenRouter accounts → free pool) are redacted and
  // scrubbed before egress, in that order.
  const cascade = withRedaction(withPiiScrub(zen));
  // Shared instance (e.g. for M2): JEV_CASCADE_HOST=<this node's tailnet IP>,
  // JEV_CASCADE_ALLOW_NODES=m2-userspace. Fail closed: a non-loopback bind
  // needs a resolved allow list and explicit cloud opt-in.
  const host = process.env.JEV_CASCADE_HOST ?? '127.0.0.1';
  let allowFrom = null;
  if (host !== '127.0.0.1') {
    const names = (process.env.JEV_CASCADE_ALLOW_NODES ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    let status = null;
    try {
      status = JSON.parse(execFileSync(process.env.TAILSCALE_BIN ?? 'tailscale', ['status', '--json'], { encoding: 'utf8', timeout: 10000 }));
    } catch {}
    allowFrom = resolveTailnetIps(status, names);
    if (!tailnetBindAllowed({ allowCount: allowFrom.length, cloudOptIn: process.env.JEV_CASCADE_TAILNET_CLOUD })) {
      console.error(`refusing to bind ${host}: need tailnet peers for JEV_CASCADE_ALLOW_NODES (got ${allowFrom.length} IPs) and JEV_CASCADE_TAILNET_CLOUD=1`);
      process.exit(78);
    }
  }
  // ponytail: no bearer token; tailnet node keys + source IP allow list are the
  // gate. With JEV_CASCADE_TAILNET_CLOUD=1 an allowed peer can spend cloud calls
  // (capped by withDailyBudget/withPaymentStop). Add a token if this ever binds
  // beyond the tailnet.
  const cloudCallers = process.env.JEV_CASCADE_CLOUD_CALLERS
    ? process.env.JEV_CASCADE_CLOUD_CALLERS.split(',').map((s) => s.trim()).filter(Boolean) : null;
  const server = makeCascadeServer({ cascade, allowFrom, cloudCallers });
  const port = process.env.JEV_CASCADE_PORT ?? 8793;
  server.listen(port, host);
}
