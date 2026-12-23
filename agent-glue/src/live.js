/**
 * agent-glue live wiring — the one place a host adapter gets a real provider.
 *
 * Every core module takes its transport/judge injected, which is what makes
 * them testable. The cost of that is the failure this file exists to stop: an
 * adapter that forgets to inject one still *works* — it fail-opens on every
 * turn and looks exactly like a healthy no-op. `scripts/live-probe.mjs` reports
 * that as NOT-LIVE.
 *
 * Everything here is lazy and fail-soft:
 *   - the gateway (pino, opossum, the policy registry) is imported on first
 *     use, not at hook-load time, so a session that never triages pays nothing;
 *   - no credential -> `null`, and the caller keeps its status quo. A missing
 *     key is never an error a host has to handle.
 */

import { ENV } from '../claude/env.mjs';

let transportPromise;

/**
 * The in-process gateway as an agent-glue transport, or `null` when there is
 * no usable credential. Built once per process.
 * @returns {Promise<object|null>}
 */
export function liveTransport() {
  transportPromise ??= (async () => {
    try {
      const [{ buildGateway }, { makeGatewayTransport }] = await Promise.all([
        import('../../gateway/src/config.js'),
        import('./client.js'),
      ]);
      // Telemetry off by default here: a hook writing JSONL to the host's
      // stderr is noise in a TUI, and the ledger is the durable record.
      const { gateway } = buildGateway({ telemetry: ENV.JEV_TELEMETRY === 'on' });
      return makeGatewayTransport(gateway);
    } catch {
      return null; // no credential / no provider -> caller keeps status quo
    }
  })();
  return transportPromise;
}

let judgeCache;

/**
 * A live keep/drop judge for compaction and pruning, or a judge that always
 * answers `keep` when there is no credential (fail-open toward verbatim).
 * @returns {Promise<(state:object)=>Promise<'keep'|'drop'>>}
 */
export function liveJudge() {
  judgeCache ??= (async () => {
    try {
      const { makeJudge } = await import('../../plugin/lib/judge.js');
      return makeJudge();
    } catch {
      return async () => 'keep';
    }
  })();
  return judgeCache;
}

/** Test seam: drop the memoized provider handles. */
export function resetLive() {
  transportPromise = undefined;
  judgeCache = undefined;
}

/**
 * The local cascade daemon (gateway/src/cascade-server.js) as a transport:
 * one shared cloud cascade and a 24 h answer cache instead of one provider
 * chain per host process. Any HTTP failure throws, and the caller falls back.
 */
// `proxy`: a tailscaled in userspace-networking mode cannot route to tailnet IPs
// directly; JEV_CASCADE_PROXY (its --outbound-http-proxy-listen) is used for
// this fetch only. Bun's fetch honours `proxy`; Node ignores it.
export function cascadeTransport(url, { caller = 'triage', timeoutMs = 4000, fetchImpl = fetch, proxy = process.env.JEV_CASCADE_PROXY } = {}) {
  const base = String(url).replace(/\/+$/, '');
  return {
    async evaluate(input) {
      const res = await fetchImpl(`${base}/v1/systemone`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-jev-caller': caller },
        body: JSON.stringify({ state: input?.state, questions: input?.questions }),
        signal: AbortSignal.timeout(timeoutMs),
        ...(proxy && !base.startsWith('http://127.0.0.1') ? { proxy } : {}),
      });
      if (!res.ok) throw new Error(`cascade ${res.status}`);
      const j = await res.json();
      return { answers: j?.answers ?? {}, model: j?.model ?? null, coverage: 'complete', latency_ms: null };
    },
  };
}

// Loopback, or a tailnet peer (100.64.0.3/10 or a MagicDNS *.ts.net name): the
// shared daemon on another node (source-IP allow list).
const CASCADE_URL = /^http:\/\/(127\.0\.0\.1|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}|[a-z0-9-]+\.[a-z0-9-]+\.ts\.net):\d+\/?$/;

/** `~/.jevgate/cascade-callers.json` entry for `caller`, loopback or tailnet URLs only. */
export function cascadeUrlFor(caller, raw) {
  try {
    const url = JSON.parse(raw)?.[caller];
    return typeof url === 'string' && CASCADE_URL.test(url) ? url.replace(/\/+$/, '') : '';
  } catch {
    return '';
  }
}
