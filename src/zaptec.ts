// Zaptec data: settings, fetching the relay snapshot through the Home Screens
// proxy, and the pure logic (energy per period, shared states).

export const PLUGIN_ID = 'zaptec-charger';

export const DEFAULT_POLL_SECONDS = 60;
export const MIN_POLL_SECONDS = 20;
export const MAX_POLL_SECONDS = 600;

// ─── Types (the relay's /v1/snapshot answer) ─────────────────────────────────

export type Mode = 'disconnected' | 'requesting' | 'charging' | 'finished' | 'unknown';
export const MODES: Mode[] = ['disconnected', 'requesting', 'charging', 'finished', 'unknown'];

export interface Session {
  id: string | null;
  start: string; // ISO
  end: string | null; // ISO
  kwh: number;
}

export interface Charger {
  id: string;
  name: string;
  deviceId: string | null;
  model: string;
  installationName: string | null;
  active: boolean;
  online: boolean | null;
  mode: Mode;
  modeCode: number | null;
  powerW: number | null;
  sessionKwh: number | null;
  currentsA: number[] | null;
  voltagesV: number[] | null;
  currentLimitA: number | null;
  meterKwh: number | null;
  stateAt: string | null;
  lastSession: Session | null;
  sessions: Session[] | null;
  sessionsAt: string | null;
  sessionsError: string | null;
}

export interface Snapshot {
  at: number; // when the display received it
  fetchedAt: string;
  chargers: Charger[];
}

/** What a charger shows: its mode, or 'offline' when the cloud has lost it. */
export type Status = Mode | 'offline';

export type Period = 'today' | 'month' | 'lastMonth' | 'year';
export const PERIODS: Period[] = ['today', 'month', 'lastMonth', 'year'];

// ─── Settings ────────────────────────────────────────────────────────────────

export interface PluginSettings {
  relayUrl: string; // '' when not set yet
  pollSeconds: number;
}

/** "nas:8789", "http://zaptec-relay:8789/", "…/v1/snapshot" → base URL. */
export function normalizeRelayUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let url = raw.trim();
  if (!url) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = `http://${url}`;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    let path = u.pathname.replace(/\/+$/, '');
    if (path.endsWith('/v1/snapshot')) path = path.slice(0, -'/v1/snapshot'.length);
    return `${u.protocol}//${u.host}${path}`;
  } catch {
    return '';
  }
}

export function readSettings(raw: Record<string, unknown> | undefined | null): PluginSettings {
  const r = raw ?? {};
  const pollRaw = Number(r.pollSeconds);
  const poll = Number.isFinite(pollRaw) && pollRaw > 0
    ? Math.min(MAX_POLL_SECONDS, Math.max(MIN_POLL_SECONDS, Math.round(pollRaw)))
    : DEFAULT_POLL_SECONDS;
  return { relayUrl: normalizeRelayUrl(r.relayUrl), pollSeconds: poll };
}

export function getSettings(): PluginSettings {
  let raw: Record<string, unknown> | undefined;
  try {
    raw = window.__HS_SDK__?.getPluginSettings?.(PLUGIN_ID);
  } catch {
    raw = undefined;
  }
  return readSettings(raw);
}

/** The hub's time zone (Settings → Location), else the browser's. */
export function hostTimeZone(): string {
  try {
    const tz = window.__HS_SDK__?.getHostSettings?.().timezone;
    if (tz) return tz;
  } catch {
    /* fall through */
  }
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

// ─── Normalizing the relay's answer ──────────────────────────────────────────

const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const isoOrNull = (v: unknown): string | null => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null);

function normSession(v: unknown): Session | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const start = isoOrNull(o.start);
  const kwh = numOrNull(o.kwh);
  if (!start || kwh === null) return null;
  return { id: strOrNull(o.id), start, end: isoOrNull(o.end), kwh: Math.max(0, kwh) };
}

function normTriple(v: unknown): number[] | null {
  if (!Array.isArray(v) || v.length !== 3) return null;
  const out = v.map((x) => numOrNull(x) ?? 0);
  return out;
}

export function normalizeSnapshot(json: unknown, at = Date.now()): Snapshot {
  if (!json || typeof json !== 'object') throw new Error('expected an object');
  const o = json as Record<string, unknown>;
  if (!Array.isArray(o.chargers)) throw new Error('"chargers" is missing (is the relay URL pointing at zaptec-relay?)');
  const chargers: Charger[] = [];
  for (const raw of o.chargers) {
    if (!raw || typeof raw !== 'object') continue;
    const c = raw as Record<string, unknown>;
    if (typeof c.id !== 'string' || !c.id) continue;
    const mode = MODES.includes(c.mode as Mode) ? (c.mode as Mode) : 'unknown';
    chargers.push({
      id: c.id,
      name: strOrNull(c.name) ?? strOrNull(c.deviceId) ?? 'Charger',
      deviceId: strOrNull(c.deviceId),
      model: strOrNull(c.model) ?? 'Zaptec',
      installationName: strOrNull(c.installationName),
      active: c.active !== false,
      online: typeof c.online === 'boolean' ? c.online : null,
      mode,
      modeCode: numOrNull(c.modeCode),
      powerW: numOrNull(c.powerW),
      sessionKwh: numOrNull(c.sessionKwh),
      currentsA: normTriple(c.currentsA),
      voltagesV: normTriple(c.voltagesV),
      currentLimitA: numOrNull(c.currentLimitA),
      meterKwh: numOrNull(c.meterKwh),
      stateAt: isoOrNull(c.stateAt),
      lastSession: normSession(c.lastSession),
      sessions: Array.isArray(c.sessions) ? c.sessions.map(normSession).filter((s): s is Session => !!s) : null,
      sessionsAt: isoOrNull(c.sessionsAt),
      sessionsError: strOrNull(c.sessionsError),
    });
  }
  return { at, fetchedAt: isoOrNull(o.fetchedAt) ?? new Date(at).toISOString(), chargers };
}

// ─── Status ──────────────────────────────────────────────────────────────────

export function statusOf(c: Charger): Status {
  if (c.online === false) return 'offline';
  return c.mode;
}

/** A car is plugged in (the session is still open). */
export function carConnected(c: Charger): boolean {
  return c.online !== false && (c.mode === 'requesting' || c.mode === 'charging' || c.mode === 'finished');
}

/** Live power in kW, 0 unless charging. */
export function powerKw(c: Charger): number {
  if (c.online === false || c.mode !== 'charging') return 0;
  return Math.max(0, (c.powerW ?? 0) / 1000);
}

/** Energy of the open session (kWh), or 0 when no car is connected. */
export function openSessionKwh(c: Charger): number {
  return carConnected(c) ? Math.max(0, c.sessionKwh ?? 0) : 0;
}

/** Which charger "speaks" for the summary states: the one doing the most. */
const STATUS_RANK: Record<Status, number> = { charging: 5, requesting: 4, finished: 3, disconnected: 2, unknown: 1, offline: 0 };

export function overallStatus(chargers: Charger[]): Status {
  let best: Status = 'unknown';
  let rank = -1;
  for (const c of chargers) {
    const s = statusOf(c);
    if (STATUS_RANK[s] > rank) {
      best = s;
      rank = STATUS_RANK[s];
    }
  }
  return chargers.length ? best : 'unknown';
}

// ─── Charger selection ───────────────────────────────────────────────────────

/** Config "charger": a name or serial number (case-insensitive); empty = all. */
export function selectChargers(chargers: Charger[], wanted: unknown): Charger[] {
  const w = typeof wanted === 'string' ? wanted.trim().toLowerCase() : '';
  if (!w) return chargers;
  return chargers.filter((c) => c.name.toLowerCase() === w || (c.deviceId ?? '').toLowerCase() === w || c.id.toLowerCase() === w);
}

// ─── Dates and periods ───────────────────────────────────────────────────────

function zonedParts(ms: number, tz: string): { y: number; m: number; d: number; hh: number; mm: number } {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const p: Record<string, string> = {};
  for (const part of fmt.formatToParts(new Date(ms))) p[part.type] = part.value;
  return { y: Number(p.year), m: Number(p.month), d: Number(p.day), hh: Number(p.hour), mm: Number(p.minute) };
}

function safeTz(tz: string): string {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return tz;
  } catch {
    return 'UTC';
  }
}

/** The instant of local midnight y-m-d in `tz` (handles DST). */
export function zonedMidnight(y: number, m: number, d: number, tz: string): number {
  const zone = safeTz(tz);
  const guess = Date.UTC(y, m - 1, d);
  let t = guess;
  for (let i = 0; i < 3; i++) {
    const p = zonedParts(t, zone);
    const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm);
    t = t - (asUtc - guess);
  }
  return t;
}

export interface PeriodBounds {
  start: number;
  end: number; // exclusive
}

export function periodBounds(period: Period, tz: string, now = Date.now()): PeriodBounds {
  const p = zonedParts(now, safeTz(tz));
  switch (period) {
    case 'today':
      return { start: zonedMidnight(p.y, p.m, p.d, tz), end: Infinity };
    case 'month':
      return { start: zonedMidnight(p.y, p.m, 1, tz), end: Infinity };
    case 'lastMonth': {
      const ly = p.m === 1 ? p.y - 1 : p.y;
      const lm = p.m === 1 ? 12 : p.m - 1;
      return { start: zonedMidnight(ly, lm, 1, tz), end: zonedMidnight(p.y, p.m, 1, tz) };
    }
    case 'year':
      return { start: zonedMidnight(p.y, 1, 1, tz), end: Infinity };
  }
}

/** Finished sessions: the archive plus the charger's own "last session" when
 *  the archive has not caught up yet. Newest first. */
export function completedSessions(c: Charger): Session[] {
  const list = [...(c.sessions ?? [])];
  const last = c.lastSession;
  if (last && !(last.id && list.some((s) => s.id === last.id))) {
    // Without ids, avoid a duplicate by matching the start time.
    if (!list.some((s) => s.start === last.start)) list.push(last);
  }
  const key = (s: Session) => Date.parse(s.end ?? s.start);
  return list.sort((a, b) => key(b) - key(a));
}

/**
 * kWh charged in each period, by when a session ended (an open session counts
 * as now). Null when the history could not be read at all.
 */
export function energyByPeriod(c: Charger, tz: string, now = Date.now()): Record<Period, number> | null {
  if (c.sessions === null && !c.lastSession) return null;
  const bounds = Object.fromEntries(PERIODS.map((p) => [p, periodBounds(p, tz, now)])) as Record<Period, PeriodBounds>;
  const out: Record<Period, number> = { today: 0, month: 0, lastMonth: 0, year: 0 };
  const add = (t: number, kwh: number) => {
    for (const p of PERIODS) if (t >= bounds[p].start && t < bounds[p].end) out[p] += kwh;
  };
  for (const s of completedSessions(c)) add(Date.parse(s.end ?? s.start), s.kwh);
  const open = openSessionKwh(c);
  if (open > 0) add(now, open);
  return out;
}

// ─── Shared states ───────────────────────────────────────────────────────────

export const STATE_KEYS = ['status', 'charging', 'car_connected', 'power_kw', 'session_kwh', 'today_kwh', 'month_kwh', 'connection'] as const;
export type StateKey = (typeof STATE_KEYS)[number];

const round = (n: number, d = 1) => {
  const f = 10 ** d;
  return String(Math.round(n * f) / f);
};

/** Summary over all chargers on the account. */
export function computeState(snap: Snapshot, tz: string, now = Date.now()): Partial<Record<StateKey, string>> {
  const cs = snap.chargers;
  const out: Partial<Record<StateKey, string>> = { connection: 'ok' };
  if (!cs.length) return out;
  out.status = overallStatus(cs);
  out.charging = String(cs.some((c) => statusOf(c) === 'charging'));
  out.car_connected = String(cs.some(carConnected));
  out.power_kw = round(cs.reduce((s, c) => s + powerKw(c), 0), 1);
  out.session_kwh = round(cs.reduce((s, c) => s + openSessionKwh(c), 0), 1);
  const energies = cs.map((c) => energyByPeriod(c, tz, now));
  if (energies.some((e) => e)) {
    out.today_kwh = round(energies.reduce((s, e) => s + (e?.today ?? 0), 0), 1);
    out.month_kwh = round(energies.reduce((s, e) => s + (e?.month ?? 0), 0), 1);
  }
  return out;
}

// ─── Fetching (shared, deduplicated) ─────────────────────────────────────────

export type FetchErrorKind =
  | 'notConfigured'
  | 'missing'
  | 'auth'
  | 'forbidden'
  | 'noCharger'
  | 'rateLimit'
  | 'upstream'
  | 'relayDown'
  | 'proxy'
  | 'timeout'
  | 'tooLarge'
  | 'network'
  | 'format';

export class FetchError extends Error {
  constructor(message: string, public readonly kind: FetchErrorKind, public readonly status?: number) {
    super(message);
  }
}

interface ErrorBody {
  msg: string;
  /** "kind" when the answer came from zaptec-relay. */
  relayKind: string | null;
  /** Home Screens' proxy error string, when it came from the proxy. */
  proxyError: string | null;
  /** The proxy's `detail` (Node's error message on the hub), when it gave one. */
  detail: string | null;
}

const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d);

async function readError(res: Response): Promise<ErrorBody> {
  let text = '';
  try {
    text = await res.text();
  } catch {
    /* ignore */
  }
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    if (j.source === 'relay') {
      return { msg: str(j.error, `HTTP ${res.status}`), relayKind: str(j.kind) || 'upstream', proxyError: null, detail: null };
    }
    const msg = str(j.message) || str(j.error) || res.statusText || `HTTP ${res.status}`;
    return { msg, relayKind: null, proxyError: typeof j.error === 'string' ? j.error : null, detail: str(j.detail) || null };
  } catch {
    return { msg: text.slice(0, 200) || res.statusText || `HTTP ${res.status}`, relayKind: null, proxyError: null, detail: null };
  }
}

const RELAY_KINDS: FetchErrorKind[] = ['missing', 'auth', 'forbidden', 'noCharger', 'rateLimit', 'upstream'];

export async function fetchSnapshot(settings: PluginSettings, ttlMs: number): Promise<Snapshot> {
  if (!settings.relayUrl) throw new FetchError('relay URL not set', 'notConfigured');
  const sdk = window.__HS_SDK__;
  if (!sdk?.pluginFetch) throw new FetchError('Home Screens SDK not ready yet', 'network');

  let res: Response;
  try {
    res = await sdk.pluginFetch(PLUGIN_ID, {
      url: `${settings.relayUrl}/v1/snapshot`,
      method: 'GET',
      headers: { Accept: 'application/json' },
      secretInjections: {
        header: {
          'X-Zaptec-Username': '{{zaptec_username}}',
          'X-Zaptec-Password': '{{zaptec_password}}',
        },
      },
      cacheTtlMs: Math.max(1000, ttlMs),
    });
  } catch (e) {
    throw new FetchError(e instanceof Error ? e.message : 'request failed', 'network');
  }

  if (!res.ok) {
    const { msg, relayKind, proxyError, detail } = await readError(res);
    if (relayKind) {
      const kind = RELAY_KINDS.includes(relayKind as FetchErrorKind) ? (relayKind as FetchErrorKind) : 'upstream';
      throw new FetchError(msg, kind, res.status);
    }
    if (res.status === 409 && proxyError === 'secret_missing') throw new FetchError(msg, 'missing', 409);
    if (res.status === 429) throw new FetchError(msg, 'rateLimit', 429);
    if (res.status === 502 && /too large/i.test(msg)) throw new FetchError(msg, 'tooLarge', 502);
    if (res.status === 500 && /plugin proxy request failed/i.test(msg)) {
      // The hub could not reach the relay; `detail` says why.
      const why = detail ?? '';
      if (/timeout|timed out|aborted/i.test(why)) throw new FetchError(why, 'timeout', 500);
      throw new FetchError(why || msg, 'relayDown', 500);
    }
    throw new FetchError(msg, 'proxy', res.status);
  }

  let json: unknown;
  try {
    json = await res.json();
  } catch {
    throw new FetchError('response was not valid JSON', 'format');
  }
  try {
    return normalizeSnapshot(json);
  } catch (e) {
    throw new FetchError(e instanceof Error ? e.message : 'unexpected response', 'format');
  }
}

let last: Snapshot | null = null;
let lastKey = '';
let inflight: Promise<Snapshot> | null = null;
let inflightKey = '';

/** Test hook. */
export function _resetCache(): void {
  last = null;
  lastKey = '';
  inflight = null;
  inflightKey = '';
}

export function lastSnapshot(): Snapshot | null {
  return last;
}

/**
 * A snapshot no older than `maxAgeMs`, sharing one in-flight request between
 * every caller (display modules and the state provider).
 */
export async function getSnapshot(settings: PluginSettings, maxAgeMs: number): Promise<Snapshot> {
  const key = settings.relayUrl;
  if (last && lastKey === key && Date.now() - last.at < maxAgeMs) return last;
  if (inflight && inflightKey === key) return inflight;
  inflightKey = key;
  const p = fetchSnapshot(settings, maxAgeMs);
  inflight = p;
  try {
    const snap = await p;
    if (inflightKey === key) {
      last = snap;
      lastKey = key;
    }
    return snap;
  } finally {
    if (inflight === p) inflight = null;
  }
}
