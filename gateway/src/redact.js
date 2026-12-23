// Value-level secret masking for judgement state.
//
// telemetry.js keeps secrets out of logs with a field allowlist, but `state`
// is the one payload that must leave the process: it goes to the cloud teacher,
// and both private corpora keep a copy. A user who pastes a key into a prompt
// would otherwise ship it to the provider and persist it on disk. Masking at the
// adapter boundary covers every caller (MCP tools, the jev-route hook) and every
// sink downstream of it (local model, cloud, teacher corpus, routing corpus).
//
// Two layers, in order: known token shapes in free text (PATTERNS), then the
// structural layer added 11-10 — sensitive key names, the claudeApi hand-off
// pointers, and a bounded base64/JSON decode for envelopes that carry secrets in
// their payload (a websocket bootstrap handshake pasted into a prompt).
//
// 11-11: `url` is no longer sensitive by name. A source link is evidence, and
// masking every one of them cost real context (245 rows). What is sensitive is
// the URL's own shape: userinfo, auth/signature/token parameters, token
// fragments, and handshake URLs — `isSensitiveUrl`, shared by the object, text
// and decoded-JSON paths so none of them can drift.
//
// ponytail: high-confidence token shapes only; a bare high-entropy string with
// no known prefix passes through. Add a shape here when a new provider key
// format shows up, not a generic entropy scanner.
const PATTERNS = [
  ['openrouter', /sk-or-v1-[0-9a-f]{20,}/g],
  ['anthropic', /sk-ant-[A-Za-z0-9_-]{20,}/g],
  ['openai', /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}/g],
  ['github', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g],
  ['aws', /\bAKIA[0-9A-Z]{16}\b/g],
  ['slack', /\bxox[abprs]-[A-Za-z0-9-]{10,}/g],
  ['google', /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ['groq', /\bgsk_[A-Za-z0-9]{40,}/g],
  ['telegram', /\b[0-9]{8,10}:AA[A-Za-z0-9_-]{33}\b/g],
  ['jwt', /\beyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8,}/g],
  ['bearer', /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/g],
  // Labelled sk- key shorter than the generic floor (10-18: 19-char local proxy key).
  ['labelled', /(?<![A-Za-z])((?:api[_-]?)?key|token|secret)(\s*[:=：]\s*["']?)sk-(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{8,}/gi, '$1$2[REDACTED:labelled]'],
  // Unknown provider, but labelled: "ci key:  <token>" (10-07 incident). The label
  // stays; the value must mix letters and digits so snake_case names pass.
  ['labelled', /(?<![A-Za-z])((?:api[_-]?)?key|token|secret|passw(?:or)?d|密鑰|金鑰|密碼)(\s*[:=：]\s*["']?)(?=[A-Za-z0-9._~+/=-]*\d)(?=[A-Za-z0-9._~+/=-]*[A-Za-z])[A-Za-z0-9._~+/=-]{20,}/gi, '$1$2[REDACTED:labelled]'],
];

// --- structural layer (11-10, url policy 11-11) -------------------------------

// Always a secret, whatever the value looks like.
const SENSITIVE_KEYS = /^(bootstrapToken|expiresAtMs)$/i;
// A url key is judged by its value, not by its name.
const URL_KEY = /^url$/i;
// Claude hand-off pointers: the parent is a claudeApi object.
const CLAUDE_API_KEYS = /^(session|through)$/i;

// --- shared URL predicate -----------------------------------------------------
//
// Sensitive = the URL carries, or is, a credential:
//   - userinfo: https://<user>:<pass>@<host>/…
//   - auth / signature / token query parameters (?token=, ?X-Amz-Signature=, …)
//   - a token in the fragment (#access_token=…)
//   - handshake URLs (ws/wss): the bootstrap payload that started all this
// Everything else — an ordinary https source link — is kept, because it is the
// evidence the judgement was made from.
const URL_SHAPE = /^[a-z][a-z0-9+.-]*:\/\//i;
const SENSITIVE_PARAM = /^(?:token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|key|auth|authorization|credential|credentials|client[_-]?secret|secret|signature|sig|sign|password|passwd|pwd|session|session[_-]?id|jwt|bearer|code|otp|expires|x-amz-[a-z-]+|x-goog-[a-z-]+)$/i;
const SENSITIVE_PARAM_LOOSE = /token|secret|signature|credential|password/i;

function paramNameIsSensitive(name) {
  const clean = String(name).replace(/[[\]]/g, '');
  return SENSITIVE_PARAM.test(clean) || SENSITIVE_PARAM_LOOSE.test(clean);
}

function queryIsSensitive(q) {
  if (!q) return false;
  for (const part of String(q).split('&')) {
    if (!part) continue;
    const name = part.split('=')[0];
    if (paramNameIsSensitive(name)) return true;
  }
  return false;
}

export function isSensitiveUrl(value) {
  const s = String(value ?? '').trim();
  if (!URL_SHAPE.test(s)) return false;
  // userinfo: scheme://user[:pass]@host
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#\s]*@/i.test(s)) return true;
  // handshake URLs (ws/wss) are the bootstrap structure, never plain evidence
  if (/^wss?:\/\//i.test(s)) return true;
  let u;
  try {
    u = new URL(s);
  } catch {
    // Not parseable but url-shaped: fall back to text inspection below.
    u = null;
  }
  if (u) {
    if (queryIsSensitive(u.search.replace(/^\?/, ''))) return true;
    if (queryIsSensitive(u.hash.replace(/^#/, ''))) return true;
    return false;
  }
  const q = s.split('#')[0].split('?')[1] ?? '';
  const frag = s.split('#')[1] ?? '';
  return queryIsSensitive(q) || queryIsSensitive(frag);
}

const MAX_B64_LEN = 8192; // longer runs are prose or blobs, not an envelope
const MAX_B64_CANDIDATES = 200;
const MAX_DEPTH = 6;

const B64_RUN = /[A-Za-z0-9+/_-]{40,}={0,2}/g;
const B64_SHAPE = new RegExp(`^[A-Za-z0-9+/_-]{40,${MAX_B64_LEN}}={0,2}$`);

function redactValue(v, depth = 0, parentKey = '') {
  if (depth > MAX_DEPTH) return v;
  if (typeof v === 'string') return redactString(v);
  if (Array.isArray(v)) return v.map(x => redactValue(x, depth + 1, parentKey));
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      if (SENSITIVE_KEYS.test(k)) out[k] = '[REDACTED:key]';
      else if (URL_KEY.test(k) && typeof val === 'string') out[k] = isSensitiveUrl(val) ? '[REDACTED:url]' : val;
      else if (CLAUDE_API_KEYS.test(k) && /claudeApi$/i.test(parentKey)) out[k] = '[REDACTED:session]';
      else if (/^claudeApi$/i.test(k) && typeof val === 'string') out[k] = '[REDACTED:session]';
      else out[k] = redactValue(val, depth + 1, k);
    }
    return out;
  }
  return v;
}

function depthOf(v, d = 1) {
  if (Array.isArray(v)) {
    let m = d;
    for (const x of v) if (x && typeof x === 'object') m = Math.max(m, depthOf(x, d + 1));
    return m;
  }
  if (v && typeof v === 'object') {
    let m = d;
    for (const x of Object.values(v)) if (x && typeof x === 'object') m = Math.max(m, depthOf(x, d + 1));
    return m;
  }
  return d;
}

// Text-level twins of the object rules. Quoting matters: a pasted bots.json
// writes {"url":"wss://…"}, so the key is always quoted in text. A bare `url`
// is ordinary code (`import.meta.url === …`, `grep -iE "url:"`) and stays.
function urlTextRules() {
  const maskIfSensitive = (m, lead, value, quote) =>
    isSensitiveUrl(value) ? `${lead}[REDACTED:url]${quote}` : m;
  return [
    // {"url":"https://…"} / {'url': 'https://…'} — quoted key, quoted value.
    [/(["']url["']\s*:\s*")([^"]{1,2048})"/gi, (m, lead, value) => maskIfSensitive(m, lead, value, '"')],
    [/(["']url["']\s*:\s*')([^']{1,2048})'/gi, (m, lead, value) => maskIfSensitive(m, lead, value, "'")],
    // url: <bare value> — quoted key, bare value.
    [/(["']url["']\s*:\s*)([^\s"',;}\]]{1,2048})/gi, (m, lead, value) => maskIfSensitive(m, lead, value, '')],
  ];
}

const TEXT_RULES = [
  // bootstrapToken / expiresAtMs are secrets by name, whatever the value is.
  [/(["'](?:bootstrapToken|expiresAtMs)["']\s*:\s*")([^"]{1,2048})"/gi, '$1[REDACTED:key]"'],
  [/(["'](?:bootstrapToken|expiresAtMs)["']\s*:\s*')([^']{1,2048})'/gi, "$1[REDACTED:key]'"],
  [/(["'](?:bootstrapToken|expiresAtMs)["']\s*:\s*)([^\s"',;}\]]{1,2048})/gi, '$1[REDACTED:key]'],
  // resumeCursors.claudeApi = <uuid> / handedMessages.claudeApi.session = <uuid>
  [/([\w.]*claudeApi(?:\.\w+)*\s*[:=：]\s*["']?)([\w-]{8,})/gi, '$1[REDACTED:session]'],
  ...urlTextRules(),
];

// Decoded payload starts like JSON: that is what makes a run an "envelope".
function decodedStartsWithJson(buf) {
  const head = buf.subarray(0, 8).toString('utf8').trimStart();
  return head.startsWith('{') || head.startsWith('[');
}

function decodeB64(s) {
  const norm = s.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  return Buffer.from(norm + '='.repeat((4 - (norm.length % 4)) % 4), 'base64');
}

// A limited envelope is omitted with a reason and no original value: keeping it
// raw would let the very payload we identified as sensitive through untouched.
function omitEnvelope(reason) {
  return `[REDACTED:encoded:${reason}]`;
}

function maskEncodedJSON(s) {
  if (s.length > MAX_B64_LEN) {
    try {
      return decodedStartsWithJson(decodeB64(s.slice(0, 64))) ? omitEnvelope('too-long') : s;
    } catch {
      return s;
    }
  }
  if (!B64_SHAPE.test(s)) return s;
  let buf;
  try {
    buf = decodeB64(s);
  } catch {
    return s;
  }
  if (!decodedStartsWithJson(buf)) return s; // ordinary encoded blob, not an envelope
  let parsed;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    return omitEnvelope('unparsable');
  }
  if (!parsed || typeof parsed !== 'object') return s;
  if (depthOf(parsed) > MAX_DEPTH) return omitEnvelope('too-deep');
  let masked;
  try {
    masked = redactValue(parsed, 0);
  } catch {
    return omitEnvelope('redact-failed');
  }
  if (JSON.stringify(masked) === JSON.stringify(parsed)) return s;
  return Buffer.from(JSON.stringify(masked), 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

// A credential URL pasted in prose (not under a `url` key) is still a secret.
// Only the URL token itself is replaced; surrounding words stay.
const URL_IN_TEXT = /\b(?:https?|wss?):\/\/[^\s"'<>`]+/gi;
const TRAILING = /[.,;:!?)\]}]+$/;

function maskBareUrls(s) {
  if (!/\b(?:https?|wss?):\/\//i.test(s)) return s;
  return s.replace(URL_IN_TEXT, m => {
    const tail = m.match(TRAILING)?.[0] ?? '';
    const core = tail ? m.slice(0, -tail.length) : m;
    return isSensitiveUrl(core) ? `[REDACTED:url]${tail}` : m;
  });
}

function maskEncodedRuns(s) {
  if (s.length < 40) return s;
  let n = 0;
  return s.replace(B64_RUN, m => {
    if (n++ >= MAX_B64_CANDIDATES) {
      try {
        return decodedStartsWithJson(decodeB64(m.slice(0, 64))) ? omitEnvelope('candidate-limit') : m;
      } catch {
        return m;
      }
    }
    return maskEncodedJSON(m);
  });
}

export function redactString(s) {
  let out = s;
  for (const [kind, re, to] of PATTERNS) out = out.replace(re, to ?? `[REDACTED:${kind}]`);
  for (const [re, to] of TEXT_RULES) out = out.replace(re, to);
  out = maskBareUrls(out);
  out = maskEncodedRuns(out);
  return out;
}

export function redact(value) {
  return redactValue(value, 0);
}

/** Wrap a provider adapter so it (and everything behind it) only sees masked state. */
export function withRedaction(adapter) {
  return (state, questions, opts) => adapter(redact(state), questions, opts);
}
