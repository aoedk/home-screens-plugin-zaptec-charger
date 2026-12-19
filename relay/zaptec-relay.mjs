#!/usr/bin/env node
// zaptec-relay: a tiny, dependency-free HTTP relay that lets Home Screens show
// your Zaptec charger (Zaptec Go, Go 2, Pro, Home) from the Zaptec cloud API.
//
//   Home Screens proxy ──http──▶ zaptec-relay ──https──▶ api.zaptec.com
//
// Why: the Zaptec API needs a bearer token from a username/password login
// (OAuth2 password grant, form-encoded body). The Home Screens proxy can only
// paste secrets into headers as they are, so it cannot do that login itself.
// The relay does it, keeps the token in memory (about 24 h), and returns
// charger status, live power and the charging sessions in one call.
//
// What it allows: GET /v1/snapshot only (read-only). It receives the Zaptec
// username and password from the Home Screens proxy on every request
// (X-Zaptec-Username and X-Zaptec-Password) and never writes them anywhere.
// It only calls documented endpoints:
//   POST /oauth/token                      login (password grant)
//   GET  /api/chargers                     chargers on the account (cached 1 h)
//   GET  /api/chargers/{id}/state          live state observations
//   GET  /api/sessions/archived            finished sessions (cached)
//
// Zaptec's fair-use rules: at most 10 requests/s per user and 1 login/s per IP,
// no aggressive polling. The relay caches state for STATE_CACHE_SECONDS,
// sessions for SESSION_CACHE_SECONDS and the charger list for an hour, spaces
// logins at least 1.1 s apart, and after a rejected password it does not try
// that password again for AUTH_BACKOFF_MINUTES, so a typo cannot lock the
// account.
//
// Configuration (environment variables):
//   LISTEN_HOST            default 127.0.0.1 (the Docker image uses 0.0.0.0)
//   LISTEN_PORT            default 8789
//   STATE_CACHE_SECONDS    default 20  (min 10)
//   SESSION_CACHE_SECONDS  default 600 (min 120)
//   AUTH_BACKOFF_MINUTES   default 10
//   ZAPTEC_API_URL         default https://api.zaptec.com

import http from 'node:http';
import crypto from 'node:crypto';

export const VERSION = '1.0.0';
const USER_AGENT = `zaptec-relay/${VERSION} (Home Screens plugin zaptec-charger)`;
const UPSTREAM_TIMEOUT_MS = 10_000;
const CHARGER_CACHE_MS = 60 * 60 * 1000;
const TOKEN_SPACING_MS = 1100;
const MAX_CHARGERS = 10;
const MAX_SESSION_PAGES = 10;
const MAX_ACCOUNTS = 8;

// State observation ids (the same for Go/Apollo, Pro/Smart and Go 2).
export const OBS = {
  isOnline: -2,
  voltage1: 501,
  voltage2: 502,
  voltage3: 503,
  current1: 507,
  current2: 508,
  current3: 509,
  totalChargePower: 513,
  sessionEnergy: 553,
  signedMeterValue: 554,
  chargeCurrentSet: 708,
  operationMode: 710,
  completedSession: 723,
};

export const MODES = { 0: 'unknown', 1: 'disconnected', 2: 'requesting', 3: 'charging', 5: 'finished' };

// Serial-number prefixes, from docs.zaptec.com/docs/identify-device-types.
const MODELS = [
  ['Zaptec Go 2', ['GPN', 'GPG']],
  ['Zaptec Go', ['ZAP', 'ZGB', 'ZAG']],
  ['Zaptec Pro', ['ZCS', 'ZPR', 'ZCH', 'ZPG']],
  ['Zaptec Sense', ['APH', 'APG', 'APM']],
];

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

class UpstreamError extends Error {
  constructor(message, status, kind) {
    super(message);
    this.status = status;
    this.kind = kind;
  }
}

// ─── small helpers (exported for tests) ──────────────────────────────────────

/** Reads a field in either casing: the classic endpoints answer in PascalCase,
 *  the newer ones in camelCase. */
export function pick(obj, name) {
  if (!obj || typeof obj !== 'object') return undefined;
  if (name in obj) return obj[name];
  const other = name[0] === name[0].toUpperCase() ? name[0].toLowerCase() + name.slice(1) : name[0].toUpperCase() + name.slice(1);
  return obj[other];
}

/** Zaptec timestamps often have no zone ("2026-12-17T09:07:19.23"); they are UTC. */
export function toIso(v) {
  if (typeof v !== 'string' || !v.trim()) return null;
  let s = v.trim();
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(s)) s += 'Z';
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

export function modelOf(deviceId) {
  const prefix = typeof deviceId === 'string' ? deviceId.slice(0, 3).toUpperCase() : '';
  for (const [name, prefixes] of MODELS) if (prefixes.includes(prefix)) return name;
  return 'Zaptec';
}

/** Meter reading (kWh) from an OCMF string: "OCMF|{...RD:[{RV:1472.07,RU:'kWh'}]}|sig". */
export function meterFromOcmf(v) {
  if (typeof v !== 'string' || !v.startsWith('OCMF|')) return null;
  try {
    const j = JSON.parse(v.split('|')[1]);
    const rd = Array.isArray(j.RD) ? j.RD : [];
    const r = rd[rd.length - 1];
    if (!r) return null;
    const val = num(r.RV);
    if (val === null) return null;
    return String(r.RU || 'kWh').toLowerCase() === 'wh' ? val / 1000 : val;
  } catch {
    return null;
  }
}

export function parseCompletedSession(v) {
  if (typeof v !== 'string' || !v.trim().startsWith('{')) return null;
  try {
    const j = JSON.parse(v);
    const kwh = num(j.Energy);
    const start = toIso(j.StartDateTime);
    if (kwh === null || !start) return null;
    return { id: typeof j.SessionId === 'string' ? j.SessionId : null, start, end: toIso(j.EndDateTime), kwh };
  } catch {
    return null;
  }
}

/** Turns the state array of /api/chargers/{id}/state into the fields we show. */
export function mapState(states) {
  const byId = new Map();
  let latest = null;
  for (const s of Array.isArray(states) ? states : []) {
    const id = num(pick(s, 'StateId'));
    if (id === null) continue;
    const value = pick(s, 'ValueAsString');
    byId.set(id, value ?? null);
    const ts = toIso(pick(s, 'Timestamp'));
    if (ts && id !== OBS.isOnline && (!latest || ts > latest)) latest = ts;
  }
  const n = (id) => (byId.has(id) ? num(byId.get(id)) : null);
  const modeCode = n(OBS.operationMode);
  const phases = (a, b, c) => {
    const v = [n(a), n(b), n(c)];
    return v.every((x) => x === null) ? null : v.map((x) => x ?? 0);
  };
  const online = byId.has(OBS.isOnline) ? String(byId.get(OBS.isOnline)).trim() === '1' || /^true$/i.test(String(byId.get(OBS.isOnline))) : null;
  return {
    online,
    modeCode,
    mode: modeCode === null ? 'unknown' : MODES[modeCode] ?? 'unknown',
    powerW: n(OBS.totalChargePower),
    sessionKwh: n(OBS.sessionEnergy),
    currentsA: phases(OBS.current1, OBS.current2, OBS.current3),
    voltagesV: phases(OBS.voltage1, OBS.voltage2, OBS.voltage3),
    currentLimitA: n(OBS.chargeCurrentSet),
    meterKwh: meterFromOcmf(byId.get(OBS.signedMeterValue)),
    lastSession: parseCompletedSession(byId.get(OBS.completedSession)),
    stateAt: latest,
  };
}

/** Where the session history starts: 1 January, or the 1st of last month in
 *  January, minus a day so any time zone's local midnight is covered. */
export function historyStart(now = Date.now()) {
  const d = new Date(now);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const start = m === 0 ? Date.UTC(y - 1, 11, 1) : Date.UTC(y, 0, 1);
  return new Date(start - 24 * 3600 * 1000);
}

export function mapSession(s) {
  const id = pick(s, 'id');
  const start = toIso(pick(s, 'startDateTime'));
  if (!start || pick(s, 'voided') === true) return null;
  return {
    id: typeof id === 'string' ? id : null,
    start,
    end: toIso(pick(s, 'endDateTime')) ?? toIso(pick(s, 'recognizedDateTime')),
    kwh: num(pick(s, 'energy')) ?? 0,
  };
}

// ─── Zaptec client (one per username/password pair) ──────────────────────────

let tokenQueue = Promise.resolve();
let lastTokenCall = 0;

/** Runs `fn` with at least TOKEN_SPACING_MS between token requests (Zaptec
 *  allows one login per second per IP). */
function spacedLogin(fn) {
  const run = tokenQueue.then(async () => {
    const wait = lastTokenCall + TOKEN_SPACING_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastTokenCall = Date.now();
    return fn();
  });
  tokenQueue = run.catch(() => {});
  return run;
}

async function call(url, init) {
  let res;
  try {
    res = await fetch(url, {
      ...init,
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...(init?.headers ?? {}) },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (e) {
    const why = e?.name === 'TimeoutError' ? 'timed out' : e?.cause?.code || e?.message || String(e);
    throw new UpstreamError(`Cannot reach Zaptec: ${why}`, 502, 'upstream');
  }
  if (!res.ok) {
    let text = '';
    try {
      text = (await res.text()).slice(0, 200).replace(/\s+/g, ' ').trim();
    } catch {
      /* ignore */
    }
    const kind = res.status === 401 ? 'auth' : res.status === 403 ? 'forbidden' : res.status === 429 ? 'rateLimit' : 'upstream';
    const status = res.status === 429 ? 429 : res.status >= 500 ? 502 : res.status;
    const err = new UpstreamError(`Zaptec answered ${res.status}${text ? `: ${text}` : ''}`, status, kind);
    err.retryAfter = num(res.headers.get('retry-after'));
    throw err;
  }
  return res;
}

export class Account {
  constructor(cfg, username, password) {
    this.cfg = cfg;
    this.username = username;
    this.password = password;
    this.token = null;
    this.chargers = null; // { at, list }
    this.states = new Map(); // chargerId -> { at, value }
    this.sessions = new Map(); // chargerId -> { at, list, error, lastSessionId }
    this.prevMode = new Map(); // chargerId -> modeCode
    this.inflight = null;
    this.cooldownUntil = 0;
  }

  async login() {
    if (this.token && this.token.expires - 5 * 60_000 > Date.now()) return this.token.header;
    const res = await spacedLogin(() =>
      call(`${this.cfg.apiUrl}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'password', username: this.username, password: this.password, scope: 'openid' }).toString(),
      }),
    ).catch((e) => {
      // The token endpoint answers 400 (invalid_grant) or 401 for a wrong login.
      if (e instanceof UpstreamError && (e.status === 400 || e.kind === 'auth' || e.kind === 'forbidden')) {
        throw new UpstreamError('Zaptec rejected the username or password', 401, 'auth');
      }
      throw e;
    });
    const t = await res.json().catch(() => ({}));
    if (!t.access_token) throw new UpstreamError('Zaptec login returned no token', 502, 'upstream');
    this.token = {
      header: `Bearer ${t.access_token}`,
      expires: Date.now() + (num(t.expires_in) || 3600) * 1000,
    };
    return this.token.header;
  }

  async get(path, retried = false) {
    if (Date.now() < this.cooldownUntil) {
      throw new UpstreamError('Zaptec asked us to slow down; waiting a moment', 429, 'rateLimit');
    }
    const auth = await this.login();
    try {
      const res = await call(this.cfg.apiUrl + path, { headers: { Authorization: auth } });
      return await res.json();
    } catch (e) {
      if (e instanceof UpstreamError && e.kind === 'rateLimit') {
        this.cooldownUntil = Date.now() + Math.max(1, e.retryAfter ?? 1) * 1000;
      }
      // Token revoked or expired early: log in again once.
      if (!retried && e instanceof UpstreamError && e.kind === 'auth') {
        this.token = null;
        return this.get(path, true);
      }
      throw e;
    }
  }

  async listChargers(now) {
    if (this.chargers && now - this.chargers.at < CHARGER_CACHE_MS) return this.chargers.list;
    const j = await this.get('/api/chargers?PageSize=100&PageIndex=0');
    const data = pick(j, 'Data');
    const list = (Array.isArray(data) ? data : [])
      .map((c) => ({
        id: pick(c, 'Id'),
        name: pick(c, 'Name') || pick(c, 'DeviceId') || 'Charger',
        deviceId: pick(c, 'DeviceId') || null,
        active: pick(c, 'Active') !== false,
        online: pick(c, 'IsOnline') === true,
        meterKwh: num(pick(c, 'SignedMeterValueKwh')),
        installationName: pick(c, 'InstallationName') || null,
      }))
      .filter((c) => typeof c.id === 'string' && c.id)
      .slice(0, MAX_CHARGERS);
    this.chargers = { at: now, list };
    return list;
  }

  async chargerState(id, now) {
    const c = this.states.get(id);
    if (c && now - c.at < this.cfg.stateCacheMs) return c.value;
    const value = mapState(await this.get(`/api/chargers/${encodeURIComponent(id)}/state`));
    this.states.set(id, { at: now, value });
    return value;
  }

  async chargerSessions(id, state, now) {
    const c = this.sessions.get(id);
    const prev = this.prevMode.get(id);
    this.prevMode.set(id, state.modeCode);
    // A session just ended (car unplugged, or a new completed session shows
    // up): the archive may lag a little, so look again soon rather than
    // waiting the full cache time.
    const ended =
      (prev != null && prev !== 1 && state.modeCode === 1) ||
      (state.lastSession?.id && c && c.lastSessionId && state.lastSession.id !== c.lastSessionId);
    const fresh = c && now - c.at < this.cfg.sessionCacheMs;
    const retryAfterEnd = c?.recheckAt && now >= c.recheckAt;
    if (fresh && !ended && !retryAfterEnd) return c;

    const from = historyStart(now).toISOString();
    const to = new Date(now + 60_000).toISOString();
    const list = [];
    try {
      let cursor = null;
      for (let page = 0; page < MAX_SESSION_PAGES; page++) {
        const q = new URLSearchParams({ ChargerId: id, From: from, To: to, PageSize: '200', Order: '1' });
        if (cursor) q.set('Cursor', cursor);
        const j = await this.get(`/api/sessions/archived?${q}`);
        const sessions = pick(j, 'sessions');
        for (const s of Array.isArray(sessions) ? sessions : []) {
          const m = mapSession(s);
          if (m) list.push(m);
        }
        cursor = pick(j, 'hasMore') ? pick(j, 'cursor') : null;
        if (!cursor) break;
      }
    } catch (e) {
      if (e instanceof UpstreamError && e.kind === 'auth') throw e;
      // Keep the status working even if the history cannot be read (for
      // example a user without the owner role on the charger).
      const error = e instanceof UpstreamError && e.kind === 'forbidden'
        ? 'This Zaptec user may not read the charging history (it needs the owner role on the charger or installation).'
        : e?.message || String(e);
      const keep = { at: now, list: c?.list ?? null, error, lastSessionId: state.lastSession?.id ?? null, recheckAt: null };
      this.sessions.set(id, keep);
      return keep;
    }
    list.sort((a, b) => (b.end ?? b.start).localeCompare(a.end ?? a.start));
    const lastEnd = Date.parse(state.lastSession?.end ?? '');
    const missingLast =
      state.lastSession?.id &&
      Number.isFinite(lastEnd) &&
      now - lastEnd < 30 * 60_000 &&
      !list.some((s) => s.id === state.lastSession.id);
    const value = {
      at: now,
      list,
      error: null,
      lastSessionId: state.lastSession?.id ?? null,
      // The newest session is not archived yet: look again in a minute.
      recheckAt: ended || missingLast ? now + 60_000 : null,
    };
    this.sessions.set(id, value);
    return value;
  }

  async snapshot() {
    if (this.inflight) return this.inflight;
    this.inflight = this.#snapshot().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  async #snapshot() {
    const now = Date.now();
    const chargers = await this.listChargers(now);
    if (chargers.length === 0) {
      throw new UpstreamError('No chargers found on this Zaptec account', 404, 'noCharger');
    }
    const out = [];
    let firstError = null;
    for (const ch of chargers) {
      try {
        const st = await this.chargerState(ch.id, now);
        const ses = await this.chargerSessions(ch.id, st, now);
        out.push({
          id: ch.id,
          name: ch.name,
          deviceId: ch.deviceId,
          model: modelOf(ch.deviceId),
          installationName: ch.installationName,
          active: ch.active,
          online: st.online ?? ch.online,
          mode: st.mode,
          modeCode: st.modeCode,
          powerW: st.powerW,
          sessionKwh: st.sessionKwh,
          currentsA: st.currentsA,
          voltagesV: st.voltagesV,
          currentLimitA: st.currentLimitA,
          meterKwh: st.meterKwh ?? ch.meterKwh,
          stateAt: st.stateAt,
          lastSession: st.lastSession,
          sessions: ses.list,
          sessionsAt: new Date(ses.at).toISOString(),
          sessionsError: ses.error,
        });
      } catch (e) {
        if (e instanceof UpstreamError && (e.kind === 'auth' || e.kind === 'rateLimit')) throw e;
        firstError ??= e;
        log(`Charger ${ch.deviceId || ch.id}: ${e?.message || e}`);
      }
    }
    if (out.length === 0 && firstError) throw firstError;
    return { relayVersion: VERSION, fetchedAt: new Date(now).toISOString(), chargers: out };
  }
}

// ─── server ──────────────────────────────────────────────────────────────────

// Relay-made errors carry "source": "relay" and a "kind" in the body (the Home
// Screens proxy passes body and status through, but not custom headers).
function sendJson(res, status, obj, relayError = false) {
  const body = JSON.stringify(relayError ? { ...obj, source: 'relay' } : obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

export function createRelay(cfg) {
  const accounts = new Map();
  const rejected = new Map(); // hash -> epoch ms until which we do not retry

  return http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://relay.local');

    if (url.pathname === '/health') return sendJson(res, 200, { ok: true, version: VERSION, accounts: accounts.size });
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'Only GET is allowed', kind: 'upstream' }, true);
    if (url.pathname !== '/v1/snapshot') return sendJson(res, 404, { error: 'Path not allowed by zaptec-relay', kind: 'upstream' }, true);

    const user = req.headers['x-zaptec-username'];
    const pass = req.headers['x-zaptec-password'];
    if (typeof user !== 'string' || !user.trim() || typeof pass !== 'string' || !pass) {
      return sendJson(res, 401, { error: 'Missing Zaptec username or password (are both saved in the plugin secrets?)', kind: 'missing' }, true);
    }

    // Keyed by a hash so no map holds a plain password as a key.
    const key = crypto.createHash('sha256').update(`${user.trim().toLowerCase()}\0${pass}`).digest('hex');
    const blockedUntil = rejected.get(key);
    if (blockedUntil && blockedUntil > Date.now()) {
      const min = Math.ceil((blockedUntil - Date.now()) / 60000);
      return sendJson(res, 401, { error: `Zaptec rejected the username or password. To avoid locking the account the relay waits ${min} min before trying the same login again.`, kind: 'auth' }, true);
    }

    let acct = accounts.get(key);
    if (!acct) {
      if (accounts.size >= MAX_ACCOUNTS) accounts.clear();
      acct = new Account(cfg, user.trim(), pass);
      accounts.set(key, acct);
    }

    try {
      sendJson(res, 200, await acct.snapshot());
    } catch (e) {
      const status = e instanceof UpstreamError ? e.status : 502;
      const kind = e instanceof UpstreamError ? e.kind : 'upstream';
      log(`Zaptec error (${kind}):`, e?.message || e);
      if (kind === 'auth') {
        accounts.delete(key);
        rejected.set(key, Date.now() + cfg.authBackoffMs);
      }
      sendJson(res, status, { error: e?.message || String(e), kind }, true);
    }
  });
}

export function readConfig(env = process.env) {
  const n = (v, d) => {
    const x = Number(v);
    return v !== undefined && v !== '' && Number.isFinite(x) ? x : d;
  };
  return {
    listenHost: (env.LISTEN_HOST || '127.0.0.1').trim(),
    listenPort: n(env.LISTEN_PORT, 8789),
    stateCacheMs: Math.max(10, n(env.STATE_CACHE_SECONDS, 20)) * 1000,
    sessionCacheMs: Math.max(120, n(env.SESSION_CACHE_SECONDS, 600)) * 1000,
    authBackoffMs: Math.max(0, n(env.AUTH_BACKOFF_MINUTES, 10)) * 60_000,
    apiUrl: (env.ZAPTEC_API_URL || 'https://api.zaptec.com').trim().replace(/\/+$/, ''),
  };
}

// ─── main ────────────────────────────────────────────────────────────────────

const isMain = import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('zaptec-relay.mjs');
if (isMain) {
  const cfg = readConfig();
  const server = createRelay(cfg);
  server.listen(cfg.listenPort, cfg.listenHost, () => {
    log(`zaptec-relay ${VERSION} listening on http://${cfg.listenHost}:${cfg.listenPort} → ${cfg.apiUrl}`);
  });
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.close(() => process.exit(0)));
}
