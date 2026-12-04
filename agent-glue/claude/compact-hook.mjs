#!/usr/bin/env node
/**
 * Claude `session.compact` + `turn.complete` — fast, verbatim Jev compaction,
 * folded into this plugin instead of living in a second one.
 *
 * What "fast" means here is the same thing the standalone
 * fast-jev-compaction plugin meant by it: compaction runs *continuously* on a
 * context-percent trigger rather than only at the wall, and a System One
 * judgment (~350 in / ~35 out tokens, ~500 ms) decides what goes, so there is
 * no summarisation pass and no paraphrase. What survives is byte-for-byte what
 * was there.
 *
 * Two backends, one per transcript shape, picked per call (see
 * `./compact-anthropic.mjs`): Anthropic content blocks go to the vendored
 * fast-jev-compaction core, OpenAI `tool_calls` go to `../src/compact.js`.
 * `JEV_COMPACT_BACKEND=anthropic|openai` pins one.
 *
 * The rules come from `../src/compact.js` and are a contract, not tuning:
 *   - user/assistant prose is never dropped or truncated, only tool call and
 *     tool result payloads may go;
 *   - a dropped call and its matching result go together, never one alone;
 *   - the first and the most recent turns are pinned;
 *   - a judge failure, or a reduction below the floor, hands the host its
 *     ORIGINAL messages back and lets built-in compaction run. Fail-open here
 *     means "keep the context", which is the safe direction.
 *
 * Do not run this and the standalone fast-jev-compaction plugin at once: two
 * `session.compact` registrations both answering the same event is undefined.
 * Disable one. `JEV_COMPACT_ENABLED=0` turns this one off.
 */
import { compactMessages } from '../src/compact.js';
import { askerFor, backendFor, compactAnthropic } from './compact-anthropic.mjs';
import { ENV, fillEnv, ZEN_PRIMARY, ZEN_BACKUP, zenCooling, followsZen } from './env.mjs';
import { usageRecord, tokensOf, modelOf, hookUsageFile } from './usage-line.mjs';

let LEDGER = '';

export const CONFIG = {
  endpoint: '',
  model: '',
  // Every field below is filled by `refreshConfig`; see its comment for why.
  apiKeyFile: '',
  compactAtPercent: 60,
  compactAtTokens: 200000,
  pinFirst: 1,
  pinLast: 6,
  minReductionChars: 4000,
  minReductionPct: 30,
  askChars: 1200,
  backend: 'auto',
  // Undefined on purpose: the vendored core owns these defaults (0.5, 25000,
  // 30000, 300). See `refreshConfig`.
  keepThreshold: undefined,
  maxStateTokens: undefined,
  maxRequestTokens: undefined,
  truncateHeadChars: undefined,
  askResult: false,
};

/**
 * A number from the environment, or `undefined` when unset or unparseable —
 * `Number('')` is 0, which would silently mean "keep nothing" for a threshold.
 */
function numOrUndef(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

/** Whether the module answers `session.compact` at all; `JEV_COMPACT_ENABLED=0` turns it off. */
export let ENABLED = true;

/**
 * Recompute what the environment decides, from `ENV`. Called once at load (for
 * Node) and again after `hydrate($)` in each hook, where `ENV` starts empty
 * because a hooks module has no `process`.
 *
 * ponytail: the defaults live here alone, so the two callers cannot drift.
 */
export function refreshConfig(backup = false) {
  LEDGER = `${ENV.HOME || ENV.USERPROFILE}/.openclaw/state/jev-compact.log`;
  // Same override as hooks/jev.js, so one JEV_API_KEY_FILE points both at a Jev-only key.
  const zen = backup && followsZen() ? ZEN_BACKUP : null; // see hooks/jev.js refreshConfig (#28)
  CONFIG.apiKeyFile = zen ? `${ENV.HOME || ENV.USERPROFILE}/.creds/kv/${zen.keyName}` : ENV.JEV_API_KEY_FILE || `${ENV.HOME || ENV.USERPROFILE}/.creds/kv/${ZEN_PRIMARY.keyName}`;
  // Same endpoint/model pair as hooks/jev.js. Left unread, a typesafe key file
  // was sent to OpenRouter's URL, every judge 401'd, and every compaction fell
  // back to the slow built-in summary. The primary default must name the same
  // host as the primary key file above (OPENCODE_ZEN_API_KEY): an empty default
  // let the vendored core fall back to its OpenRouter decisions URL, so a Zen
  // key reached OpenRouter and every compact 401'd `Missing Authentication
  // header` (2026-10-01). Keep these three in lockstep with hooks/jev.js.
  CONFIG.endpoint = zen ? zen.endpoint : ENV.JEV_ENDPOINT || ZEN_PRIMARY.endpoint;
  CONFIG.model = zen ? zen.model : ENV.JEV_MODEL || ZEN_PRIMARY.model;
  // Compact when the session passes this much of its context window. This is
  // the "fast" in fast compaction: acting at 60% costs one cheap pass, acting
  // at 100% costs a summary of everything.
  CONFIG.compactAtPercent = Number(ENV.JEV_COMPACT_AT_PERCENT ?? 60);
  // Absolute ceiling, whichever comes first. A percentage alone scales with
  // the window: 60% of a 1M window is 600k, far past where long-context
  // quality falls off. 0 disables the ceiling.
  CONFIG.compactAtTokens = Number(ENV.JEV_COMPACT_AT_TOKENS ?? 200000);
  // Below this the pass is not worth replacing the history for; the host's
  // own compaction runs instead.
  CONFIG.minReductionChars = Number(ENV.JEV_COMPACT_MIN_REDUCTION ?? 4000);
  // Relative floor: a pass that frees less than this share of the transcript
  // leaves the session at the wall, so the host's summary runs instead. Seen on
  // M2: two passes freed 4.7% each. 0 turns it off.
  CONFIG.minReductionPct = Number(ENV.JEV_COMPACT_MIN_REDUCTION_PCT ?? 30);
  CONFIG.pinLast = Number(ENV.JEV_COMPACT_PIN_LAST ?? 6);
  // Verbatim residue grows each pass (prose is never dropped); past this many
  // real tokens after the last Jev pass, the next compaction is the host's
  // summary instead, then Jev resumes. 0 turns the reset off.
  CONFIG.resetAbove = Number(ENV.JEV_COMPACT_RESET_ABOVE ?? 60000);
  // How much of one call/result pair the judge is shown. The judgment is
  // "is this still needed", which the head of a payload answers.
  CONFIG.askChars = Number(ENV.JEV_COMPACT_ASK_CHARS ?? 1200);
  // The four knobs the retired fast-jev-compaction plugin exposed as userConfig
  // and this one only inherited as core defaults. Same values, now overridable;
  // `undefined` means "let the core decide", so an unset name stays the core's
  // own default rather than this module's copy of it drifting away from it.
  CONFIG.keepThreshold = numOrUndef(ENV.JEV_COMPACT_KEEP_THRESHOLD);
  CONFIG.maxStateTokens = numOrUndef(ENV.JEV_COMPACT_MAX_STATE_TOKENS);
  CONFIG.maxRequestTokens = numOrUndef(ENV.JEV_COMPACT_MAX_REQUEST_TOKENS);
  CONFIG.truncateHeadChars = numOrUndef(ENV.JEV_COMPACT_TRUNCATE_HEAD);
  // result_# is fixed at 0 unless this is set (fix 10629: never reached 0.5).
  CONFIG.askResult = ENV.JEV_COMPACT_ASK_RESULT === '1';
  // 'auto' detects the shape per transcript; 'anthropic'/'openai' pin a backend.
  CONFIG.backend = ENV.JEV_COMPACT_BACKEND ?? 'auto';
  ENABLED = ENV.JEV_COMPACT_ENABLED !== '0';
}
refreshConfig();

let hydrated;

/** See jev.js: the names are literals so validate lists what this module reads. */
function hydrate($) {
  hydrated ??= (async () => {
    // `$` is the engine's here and a stub in the unit tests, which have no
    // `env` noun — and a guard cannot ask, since reading `$.env` as a value is
    // exactly what the validator refuses. Under Node, ENV already holds
    // process.env, so there is nothing to fall back to.
    try {
      fillEnv({
        HOME: await $.env.get('HOME'),
        USERPROFILE: await $.env.get('USERPROFILE'),
        OPENROUTER_API_KEY: await $.env.get('OPENROUTER_API_KEY'),
        JEV_API_KEY_FILE: await $.env.get('JEV_API_KEY_FILE'),
        JEV_ENDPOINT: await $.env.get('JEV_ENDPOINT'),
        JEV_MODEL: await $.env.get('JEV_MODEL'),
        JEV_UI_LOG: await $.env.get('JEV_UI_LOG'),
        JEV_COMPACT_ENABLED: await $.env.get('JEV_COMPACT_ENABLED'),
        JEV_COMPACT_AT_PERCENT: await $.env.get('JEV_COMPACT_AT_PERCENT'),
        JEV_COMPACT_AT_TOKENS: await $.env.get('JEV_COMPACT_AT_TOKENS'),
        JEV_COMPACT_MIN_REDUCTION: await $.env.get('JEV_COMPACT_MIN_REDUCTION'),
        JEV_COMPACT_MIN_REDUCTION_PCT: await $.env.get('JEV_COMPACT_MIN_REDUCTION_PCT'),
        JEV_COMPACT_PIN_LAST: await $.env.get('JEV_COMPACT_PIN_LAST'),
        JEV_COMPACT_RESET_ABOVE: await $.env.get('JEV_COMPACT_RESET_ABOVE'),
        JEV_COMPACT_ASK_CHARS: await $.env.get('JEV_COMPACT_ASK_CHARS'),
        JEV_COMPACT_BACKEND: await $.env.get('JEV_COMPACT_BACKEND'),
        JEV_COMPACT_KEEP_THRESHOLD: await $.env.get('JEV_COMPACT_KEEP_THRESHOLD'),
        JEV_COMPACT_MAX_STATE_TOKENS: await $.env.get('JEV_COMPACT_MAX_STATE_TOKENS'),
        JEV_COMPACT_MAX_REQUEST_TOKENS: await $.env.get('JEV_COMPACT_MAX_REQUEST_TOKENS'),
        JEV_COMPACT_TRUNCATE_HEAD: await $.env.get('JEV_COMPACT_TRUNCATE_HEAD'),
        JEV_USAGE_LOG: await $.env.get('JEV_USAGE_LOG'),
      });
    } catch {
      /* no `$.env` (Node): ENV already came from process.env */
    }
    refreshConfig();
  })();
  return hydrated;
}

const INSTRUCTIONS =
  'This is a tool call and its result from earlier in a coding session. Decide whether the model still needs its full payload to continue the current task.';

const CRITERIA = {
  keep: 'The call or its output still carries information the current task depends on — a file the work is being done in, an error being fixed, a result later steps refer back to.',
  drop: 'The payload has served its purpose: exploratory listing, a search that led nowhere, output already summarised into the conversation, or a check that has since been superseded.',
};

/**
 * Resolve the provider key: plugin option, the key file, then env — file before
 * env, as prune.js does. An inherited stale OPENROUTER_API_KEY used to beat a
 * rotated JEV_API_KEY_FILE, so every judge call 401'd and failed open to keep:
 * compaction "ran" and reduced nothing.
 */
export async function apiKey($, options = {}) {
  if (typeof options.apiKey === 'string' && options.apiKey) return options.apiKey;
  try {
    const text = String(await $.fs.read(options.keyFile ?? CONFIG.apiKeyFile)).trim();
    if (text) return text;
  } catch {
    /* fall through to the environment */
  }
  return ENV.OPENROUTER_API_KEY || null;
}

/**
 * A bounded description of the call site `compactMessages` hands the judge:
 * `{ calls: [{name, argsChars, argsHead}], results: [{chars, resultHead}] }`
 * (the heads are present because the hook asks for `judgeHeadChars`). Only the
 * heads cross the wire — never a whole payload.
 */
export function pairState(pair) {
  const calls = Array.isArray(pair?.calls) ? pair.calls : [];
  const results = Array.isArray(pair?.results) ? pair.results : [];
  return {
    tools: calls.map((c) => c?.name ?? 'unknown'),
    arguments: calls.map((c) => c?.argsHead ?? '').filter(Boolean).join('\n'),
    result: results.map((r) => r?.resultHead ?? '').filter(Boolean).join('\n'),
    result_chars: results.reduce((a, r) => a + (r?.chars ?? 0), 0),
  };
}

/**
 * One Jev Choice over a call/result pair. Every failure path answers 'keep',
 * so a bad key, a 4xx or a bad schema can only leave context in place.
 * @returns {Promise<'keep'|'drop'>}
 */
export async function judgePair($, key, userRequest, pair) {
  let res;
  try {
    res = await $.http.fetch(CONFIG.endpoint || 'https://opencode.ai/zen/v1/systemone', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: CONFIG.model || 'jev-1.13-free',
        state: { user_request: userRequest, pair: pairState(pair) },
        questions: { q: { type: 'choice', instructions: INSTRUCTIONS, criteria: CRITERIA } },
      }),
    });
  } catch {
    return 'keep';
  }
  if (!res || !res.ok) return 'keep';
  try {
    return JSON.parse(res.text)?.answers?.q?.choice === 'drop' ? 'drop' : 'keep';
  } catch {
    return 'keep';
  }
}

/**
 * `judgePair` over many pairs: the same bounded `pairState` per pair, but up to
 * `per` pairs share one request and the requests run in parallel. One call per
 * pair made a 300-pair Hermes pass 300 sequential round trips — past its 20 s
 * subprocess deadline, and through Zen free's daily quota in a few passes.
 * Resolves to `{ choices, failed }`: `failed` is the first non-ok HTTP status
 * (or 'network'); every pair a failed request covered answers 'keep'.
 */
export async function judgePairs($, key, userRequest, pairs, per = 40) {
  const choices = pairs.map(() => 'keep');
  let failed = null;
  const starts = [];
  for (let i = 0; i < pairs.length; i += per) starts.push(i);
  await Promise.all(starts.map(async (start) => {
    const ids = pairs.slice(start, start + per).map((_, j) => `p${start + j}`);
    const state = { user_request: userRequest, pairs: {} };
    const questions = {};
    ids.forEach((id, j) => {
      state.pairs[id] = pairState(pairs[start + j]);
      questions[id] = {
        type: 'choice',
        instructions: `state.pairs.${id} is a tool call and its result from earlier in a coding session. Decide whether the model still needs its full payload to continue the current task.`,
        criteria: CRITERIA,
      };
    });
    let res;
    try {
      res = await $.http.fetch(CONFIG.endpoint || 'https://opencode.ai/zen/v1/systemone', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: CONFIG.model || 'jev-1.13-free', state, questions }),
      });
    } catch {
      failed ??= 'network';
      return;
    }
    if (!res || !res.ok) {
      failed ??= res?.status ?? 'network';
      return;
    }
    try {
      const answers = JSON.parse(res.text)?.answers ?? {};
      ids.forEach((id, j) => {
        if (answers[id]?.choice === 'drop') choices[start + j] = 'drop';
      });
    } catch {
      /* unreadable answer: those pairs stay 'keep' */
    }
  }));
  return { choices, failed };
}

/** The newest real user turn, which is what "still needed" is judged against. */
export function userRequestOf(messages = []) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === 'user' && typeof m.content === 'string' && m.content.trim()) return m.content.slice(0, 2000);
  }
  return '';
}

/**
 * Append one line. Never throws: the ledger is observation, and a broken
 * ledger must not stop a compaction (or make one look like it never ran).
 */
export async function appendLedger($, line) {
  // `$.fs` has read/write only, so an append is read-then-rewrite. Chain the
  // calls so two lines raised in one process (session.compact and
  // turn.complete) cannot read the same `previous` and drop one.
  // ponytail: two processes (claude + deepclaude sharing one ledger) can still
  // race; closing that needs an atomic append the hook runtime does not offer
  // (per-process ledger files would, at the cost of every reader).
  ledgerChain = ledgerChain.then(async () => {
    try {
      const at = new Date(await $.clock.now()).toISOString();
      const previous = await $.fs.read(LEDGER).catch(() => '');
      await $.fs.write(LEDGER, `${previous}${at}\t${line}\n`);
    } catch {
      /* observation only */
    }
  });
  return ledgerChain;
}

let ledgerChain = Promise.resolve();

let usageChain = Promise.resolve();

/**
 * `$.http.fetch` plus one usage line (./usage-line.mjs), 429s and throws
 * included, so a spent Zen quota names this hook. Only the session.compact
 * handler uses it: Node callers of judgePair/judgePairs (cli.mjs, openclaw)
 * meter their own fetch. Never throws on the logging side.
 */
async function meteredFetch($, url, init) {
  const started = await $.clock.now().catch(() => null);
  const log = (status, body) => {
    usageChain = usageChain.then(async () => {
      try {
        const now = await $.clock.now();
        const at = new Date(now).toISOString();
        const file = hookUsageFile(ENV, at);
        if (!file) return;
        // Missing is the only reason to start empty; any other read failure
        // skips the line rather than overwrite the day's file.
        const previous = (await $.fs.exists(file)) ? await $.fs.read(file) : '';
        const line = usageRecord({ caller: 'claude-compact', model: modelOf(init?.body), status, ...tokensOf(body),
          latency_ms: started == null ? null : now - started }, at);
        await $.fs.write(file, `${previous}${JSON.stringify(line)}\n`);
      } catch { /* observation only */ }
    });
    return usageChain;
  };
  let res;
  try {
    res = await fetchVia($, url, init);
  } catch (e) {
    await log('error', '');
    throw e;
  }
  await log(res?.status ?? (res?.ok ? 200 : 'error'), res?.text);
  return res;
}

/**
 * Local cascade daemon (gateway/src/cascade-server.js), switched on per caller
 * by ~/.jevgate/cascade-callers.json `{"compact": "http://127.0.0.1:8793"}`
 * and re-read every session.compact, so cutover and rollback need no restart.
 * Same contract as the Stop gate (plugin/lib/judge.js getStopModel): by
 * default an unreachable daemon sends the request straight to its original
 * host, so a dead daemon never turns compaction off. The operator opt-in
 * `compact-mode: "laya-only"` reverses that fallback on purpose: no compact
 * judgment may become a cloud call, even when the daemon is down.
 */
let cascadeUrl = '';
let cascadeMode = '';
export async function readCascadeUrl($, file = `${ENV.HOME || ENV.USERPROFILE}/.jevgate/cascade-callers.json`) {
  try {
    const raw = await $.fs.read(file);
    const parsed = JSON.parse(raw);
    const url = parsed?.compact;
    cascadeUrl = typeof url === 'string' && /^http:\/\/127\.0\.0\.1:\d+\/?$/.test(url) ? url.replace(/\/+$/, '') : '';
    cascadeMode = parsed?.['compact-mode'] === 'laya-only' ? 'laya-only' : '';
  } catch {
    cascadeUrl = '';
    cascadeMode = '';
  }
  return cascadeUrl;
}

function layaOnlyUnavailable() {
  return { status: 503, ok: false, text: '{"error":{"type":"LAYA_ONLY_UNAVAILABLE"}}' };
}

export async function fetchVia($, url, init) {
  const path = url.match(/\/v1\/systemone$/) ? '/v1/systemone' : '';
  if (!path) return $.http.fetch(url, init);
  const strictLaya = cascadeMode === 'laya-only';
  if (!cascadeUrl) return strictLaya ? layaOnlyUnavailable() : $.http.fetch(url, init);
  try {
    const headers = { ...init?.headers, 'x-jev-caller': 'compact' };
    if (strictLaya) headers['x-jev-mode'] = 'laya-only';
    const res = await $.http.fetch(cascadeUrl + path, { ...init, headers });
    if (strictLaya) return res;
    // Daemon 5xx (its whole chain failed or timed out) falls back too; a 4xx is the request's own fault.
    if (!(res?.status >= 500)) return res;
  } catch {
    if (strictLaya) return layaOnlyUnavailable();
  }
  return $.http.fetch(url, init);
}

/**
 * Is the standalone fast-jev-compaction plugin also enabled? Two modules
 * answering the same `session.compact` is undefined behaviour, and the symptom
 * — compaction "sometimes" keeping verbatim — is miserable to chase. So this
 * one yields: it checks the host settings once and stands down rather than
 * race. Pure over the settings object so it is testable without a filesystem.
 */
export function rivalCompactor(settings = {}) {
  const enabled = settings?.enabledPlugins ?? {};
  return Object.entries(enabled).some(([name, on]) => on === true && name.startsWith('fast-jev-compaction@'));
}

/**
 * The auto-trigger: past `compactAtPercent` of the window, or past
 * `compactAtTokens` absolute, whichever comes first. Pure so it is testable.
 */
export function shouldCompact(context = {}) {
  if ((context?.percent ?? 0) >= CONFIG.compactAtPercent) return true;
  return CONFIG.compactAtTokens > 0 && (context?.tokens ?? 0) >= CONFIG.compactAtTokens;
}

/**
 * Did this pass free too small a share to be worth keeping? Chars, not tokens:
 * the event carries no token count, and `-p` hosts cannot measure one after.
 */
export function tooLittleFreed(reducedBy, before) {
  return CONFIG.minReductionPct > 0 && before > 0 && (reducedBy ?? 0) * 100 < before * CONFIG.minReductionPct;
}

/** Did the last Jev pass leave too much? `residual` is real API tokens, or null if unmeasured. */
export function resetDue(residual) {
  return CONFIG.resetAbove > 0 && typeof residual === 'number' && residual > CONFIG.resetAbove;
}

/**
 * Hand kept tool-result messages back WITHOUT the engine's `handle`, so the
 * engine rebuilds them from `text` and `toolResults` (issue H8, fix 11265).
 *
 * Why: a message with a handle is written to the transcript as the engine's own
 * row, `sourceToolAssistantUUID` included, and the transcript writer
 * (`insertMessageChain`, 2.1.309) makes such a row's `parentUuid` that
 * sourceToolAssistantUUID: the ORIGINAL pre-compaction assistant row, not its
 * copy after the compact_boundary. The live process is fine (it holds the
 * array), but `--resume` walks parentUuid from the leaf, crosses back over the
 * boundary through that link and loads the whole uncompacted history (150,845
 * tokens where the pass left 50,468). A rebuilt message has no
 * sourceToolAssistantUUID, so it chains to the row before it and the walk stops
 * at the boundary, as it does after the built-in /compact. Only tool-result
 * messages carry the field; every other message keeps its handle (thinking and
 * signatures intact). Cost: a rebuilt result keeps text only — an image in a
 * kept result is lost, the same as a result the core already rebuilt.
 */
export function detachToolResultHandles(messages = []) {
  return messages.map((m) => {
    if (m?.role !== 'user' || m.handle === undefined || !Array.isArray(m.toolResults) || m.toolResults.length === 0) return m;
    const { handle: _handle, ...rebuilt } = m;
    return rebuilt;
  });
}

/** Observation only: never retain a usage object or its exception text. */
export async function compactUsage($) {
  try {
    const usage = await $.session.usage();
    const tokens = usage?.context?.tokens;
    return typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0
      ? { tokens, unavailable: null }
      : { tokens: null, unavailable: 'context-tokens-invalid' };
  } catch {
    // No feature detection: the host validator requires literal noun calls.
    return { tokens: null, unavailable: 'usage-threw' };
  }
}

/** Counts only payload sizes; handles and dialogue never enter the ledger. */
export function compactMessageChars(messages) {
  try {
    return messages.reduce((sum, m) => {
      let chars = (typeof m.text === 'string' ? m.text.length : 0)
        + (typeof m.content === 'string' ? m.content.length : 0);
      for (const call of m.tool_calls ?? []) chars += call.function?.arguments?.length ?? 0;
      for (const call of m.toolUses ?? []) chars += JSON.stringify(call.input)?.length ?? 0;
      for (const result of m.toolResults ?? []) chars += result.text?.length ?? 0;
      return sum + chars;
    }, 0);
  } catch {
    return null;
  }
}

async function compactLedger($, line, measurement, outcome) {
  measurement.outcome = outcome;
  await appendLedger($, `${line}, measurement=${JSON.stringify(measurement)}`);
}

/** @type {import('claude-code').Register} */
export const register = (on, options = {}) => {
  let compacting = false;
  let standDown = false;
  // Per process: a resumed session starts unmeasured and gets a Jev pass first.
  let jevResidual = null;
  let measureNext = false;
  let pendingMeasurement = null;
  let measurementId = 0;

  // Heartbeat: one line proves the module registered in this session, so a
  // missing compact line means the event never arrived — not that the hook is
  // dead. That distinction cost a day the first time it was missing.
  on('session.start', async ($, e, next) => {
    await hydrate($);
    try {
      const settings = JSON.parse(await $.fs.read(`${ENV.HOME || ENV.USERPROFILE}/.claude/settings.json`));
      standDown = rivalCompactor(settings);
    } catch {
      standDown = false; // unreadable settings is not a reason to stop working
    }
    // No feature-detect of `$.session.compact` here: the engine's static check
    // rejects `$.session` read as a value and drops the WHOLE hooks module
    // (prune/spawn/compact). SDK hosts (Happy, `-p`) lack it anyway, so the
    // percent trigger is inert there and only the host's own wall reaches us.
    await appendLedger($, standDown
      ? 'jev-compact: standing down — fast-jev-compaction is also enabled; disable one of the two'
      : `jev-compact: registered (at ${CONFIG.compactAtPercent}% or ${CONFIG.compactAtTokens} tokens, pinLast ${CONFIG.pinLast}, enabled=${ENABLED})`);
    return next(e);
  });

  // A throw below (provider fetch, cascade read, backend) used to leave no
  // ledger line at all while the host quietly ran its built-in summary, which
  // is indistinguishable from "the event never reached us". Record it, then
  // hand the original event on. Inline on purpose: the engine's static check
  // only lets `$` reach top-level function declarations, so no helper here.
  // `return next(e)` stays un-awaited below, so a rejection from the host's own
  // compaction is not caught here and the built-in never runs twice.
  on('session.compact', async ($, e, next) => {
    const measurement = {
      hook: 'compact-hook', version: 1, event: 'session.compact', id: ++measurementId,
      tokensBefore: null, beforeUnavailable: 'not-measured', beforeSource: 'session.compact',
      tokensAfter: null, afterUnavailable: 'awaiting-turn.complete', afterSource: 'turn.complete',
      messageCharsBefore: null, messageCharsAfter: null,
      messageCharsAfterUnavailable: 'built-in-result-not-observed',
    };
    try {
      await hydrate($);
      // Say so when the event arrives and we decline it. Silence here is
      // ambiguous in exactly the way that costs a day: a missing compact line
      // could mean "the host never sent the event" or "we stood down", and the
      // ledger is the only place that difference is observable.
      if (!ENABLED || standDown) {
        await appendLedger($, `jev-compact: session.compact arrived, not handling it (enabled=${ENABLED}, standDown=${standDown})`);
        return next(e);
      }
      if (pendingMeasurement) {
        pendingMeasurement.afterUnavailable = 'superseded-before-turn.complete';
        await compactLedger($, 'jev-compact: measurement unavailable', pendingMeasurement, pendingMeasurement.outcome);
      }
      const usage = await compactUsage($);
      measurement.tokensBefore = usage.tokens;
      measurement.beforeUnavailable = usage.unavailable;
      pendingMeasurement = measurement;
      measurement.messageCharsBefore = compactMessageChars(e?.messages ?? []);
      if (resetDue(jevResidual)) {
        await compactLedger($, `jev-compact: reset via built-in (last jev pass left ${jevResidual} tokens > ${CONFIG.resetAbove}), trigger=${e?.trigger ?? '?'}`, measurement, 'reset');
        jevResidual = null;
        measureNext = false;
        return next(e);
      }
      jevResidual = null;
      measureNext = false;
      const messages = e?.messages ?? [];
      // Zen free in its quota cooldown: OpenRouter answers until it lapses.
      if (followsZen()) {
        const status = await $.fs.read(`${ENV.HOME || ENV.USERPROFILE}/.jevgate/zen-free-status.json`).catch(() => '');
        refreshConfig(zenCooling(status, await $.clock.now().catch(() => NaN)));
      }
      await readCascadeUrl($);
      const strictLaya = cascadeMode === 'laya-only';
      const key = strictLaya ? 'laya-only' : await apiKey($, options);
      if (!key) {
        await compactLedger($, 'jev-compact: no provider key, built-in compaction runs', measurement, 'fallback');
        return next(e);
      }
      const request = userRequestOf(messages);
      const backend = CONFIG.backend === 'auto' ? backendFor(messages) : CONFIG.backend;
      const metered = (url, init) => meteredFetch($, url, init);
      const out = backend === 'anthropic'
        ? await compactAnthropic({ messages, config: CONFIG, asker: askerFor(metered, key, CONFIG) })
        : await compactMessages({
          messages,
          minReductionChars: CONFIG.minReductionChars,
          pinFirst: CONFIG.pinFirst,
          pinLast: CONFIG.pinLast,
          judgeHeadChars: CONFIG.askChars,
          judge: (pair) => judgePair({ http: { fetch: metered } }, key, request, pair),
        });
      const before = out.charsBefore ?? JSON.stringify(messages).length;
      if (!out.compacted || tooLittleFreed(out.reducedBy, before)) {
        await compactLedger($, `jev-compact: fell back to built-in (backend=${backend}, reducedBy ${out.reducedBy ?? 0} of ${before} chars, floor ${CONFIG.minReductionChars} / ${CONFIG.minReductionPct}%${out.reason ? `, ${out.reason}` : ''})`, measurement, 'fallback');
        return next(e);
      }
      const line = `jev-compact: backend=${backend}, ${before} → ${before - (out.reducedBy ?? 0)} chars, ${out.reducedBy} dropped, ${out.messages.length}/${messages.length} messages, verbatim, trigger=${e?.trigger ?? '?'}`;
      // ponytail: SDK hosts (Happy) turn every ui.log into a visible message; the ledger already has it.
      if (ENV.JEV_UI_LOG === '1') $.ui.log(line);
      measurement.messageCharsAfter = compactMessageChars(out.messages);
      measurement.messageCharsAfterUnavailable = measurement.messageCharsAfter === null ? 'message-chars-invalid' : null;
      await compactLedger($, line, measurement, 'pass');
      measureNext = true;
      return { messages: detachToolResultHandles(out.messages) };
    } catch (error) {
      jevResidual = null;
      measureNext = false;
      // Exceptions can contain provider payloads or dialogue. Log only the category.
      pendingMeasurement = measurement;
      await compactLedger($, 'jev-compact: threw, built-in compaction runs (hook-error)', measurement, 'throw');
      return next(e);
    }
  });

  // The "fast" trigger: compact on a context percentage rather than waiting
  // for the wall. Guarded against re-entry — `$.session.compact()` raises the
  // very event this module answers.
  on('turn.complete', async ($, e, next) => {
    if (!ENABLED || standDown || compacting) return next(e);
    try {
      const { context } = await $.session.usage();
      if (pendingMeasurement) {
        // First completed turn, not an immediate post-rewrite token count.
        // Reuse the same sample as the existing reset/trigger logic below.
        const tokens = context?.tokens;
        const valid = typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0;
        pendingMeasurement.tokensAfter = valid ? tokens : null;
        pendingMeasurement.afterUnavailable = valid ? null : 'context-tokens-invalid';
        await compactLedger($, 'jev-compact: after compact', pendingMeasurement, pendingMeasurement.outcome);
        pendingMeasurement = null;
      }
      if (measureNext && (context?.tokens ?? 0) > 0) {
        jevResidual = context.tokens;
        measureNext = false;
        await appendLedger($, `jev-compact: after jev pass, live ${jevResidual} tokens (reset above ${CONFIG.resetAbove})`);
      }
      if (!shouldCompact(context)) return next(e);
      compacting = true;
      await $.session.compact();
    } catch (error) {
      if (pendingMeasurement) {
        pendingMeasurement.afterUnavailable = 'usage-threw';
        await compactLedger($, 'jev-compact: measurement unavailable', pendingMeasurement, pendingMeasurement.outcome);
        pendingMeasurement = null;
      }
      await appendLedger($, 'jev-compact: auto-trigger skipped (usage-or-compact-threw)');
    } finally {
      compacting = false;
    }
    return next(e);
  });
};
