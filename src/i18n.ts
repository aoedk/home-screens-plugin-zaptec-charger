// Translation helper over the host SDK's translate().
//
// The host registers one dictionary per session under the namespace
// `plugin:zaptec-charger` (from manifest `translations`) and returns the RAW
// KEY on any miss. The English strings below are both the source of truth for
// translations/en-US.json and the fallback for hosts without plugin i18n,
// tests, and keys missing from a partial dictionary.

export const NAMESPACE = 'plugin:zaptec-charger';

export const EN = {
  titleDefault: 'EV charger',
  loading: 'Loading charger…',
  online: 'Online',
  offline: 'Offline',
  statusCharging: 'Charging',
  statusRequesting: 'Car connected',
  statusFinished: 'Charging finished',
  statusDisconnected: 'No car connected',
  statusOffline: 'Charger offline',
  statusUnknown: 'Status unknown',
  subRequesting: 'Waiting to charge (schedule or car)',
  subFinished: '{kwh} kWh this session · car still connected',
  subDisconnected: 'Last charge {kwh} kWh, {when}',
  subOffline: 'No contact with Zaptec since {when}',
  thisSession: 'this session',
  limit: 'limit {a} A',
  periodToday: 'Today',
  periodMonth: 'This month',
  periodLastMonth: 'Last month',
  periodYear: 'This year',
  recent: 'Recent charges',
  noSessions: 'No charges yet this year',
  durationHm: '{h} h {m} min',
  durationM: '{m} min',
  noCharger: 'No charger named "{c}" on this Zaptec account.',
  historyUnavailable: 'Charging history unavailable: {m}',
  updated: 'Updated {t}',
  today: 'Today',
  yesterday: 'Yesterday',
  errNotConfigured: 'Set the relay URL under Plugins → Installed → Zaptec Charger → Settings (e.g. http://zaptec-relay:8789).',
  errMissing: 'The Zaptec username or password is missing. Add both in the plugin secrets.',
  errAuth: 'Zaptec rejected the login: {m}',
  errForbidden: 'This Zaptec user has no access: {m}',
  errNoCharger: 'No chargers found on this Zaptec account. Is the charger shared with this user?',
  errRateLimit: 'Zaptec asked to slow down. Raise the refresh interval.',
  errUpstream: 'Zaptec answered with an error: {m}',
  errRelayDown: 'The hub cannot reach zaptec-relay ({m}). Check the relay URL and that the relay is running.',
  errProxy: 'Home Screens refused the request: {m}',
  errTimeout: 'The relay answered too slowly (Home Screens waits 15 s). Retrying.',
  errTooLarge: 'The answer is larger than Home Screens allows (5 MB).',
  errNetwork: 'Network error: {m}',
  errFormat: 'Unexpected answer from the relay: {m}',
  yes: 'Yes',
  no: 'No',
  keyStatus: 'Charger status',
  keyCharging: 'Charging now',
  keyCarConnected: 'Car connected',
  keyPowerKw: 'Charging power (kW)',
  keySessionKwh: 'Energy this session (kWh)',
  keyTodayKwh: 'Energy today (kWh)',
  keyMonthKwh: 'Energy this month (kWh)',
  keyConnection: 'Connection (ok/problem)',
  groupCharger: 'Charger',
  groupEnergy: 'Energy',
};

export type StringKey = keyof typeof EN;

function interpolate(text: string, vars?: Record<string, string | number>): string {
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (match, name: string) => (name in vars ? String(vars[name]) : match));
}

export function tr(key: StringKey, vars?: Record<string, string | number>): string {
  const full = `${NAMESPACE}.${key}`;
  let translate: ((k: string, v?: Record<string, string | number>) => string) | undefined;
  try {
    translate = typeof window !== 'undefined' ? window.__HS_SDK__?.translate : undefined;
  } catch {
    translate = undefined;
  }
  if (translate) {
    const out = translate(full, vars);
    if (out && out !== full) return out;
  }
  return interpolate(EN[key] ?? key, vars);
}

export function activeLocale(): string | undefined {
  try {
    return window.__HS_SDK__?.locale;
  } catch {
    return undefined;
  }
}

/** "7.4" / "7,4" per the active locale. */
export function formatNum(n: number, decimals = 1): string {
  const opts: Intl.NumberFormatOptions = { minimumFractionDigits: decimals, maximumFractionDigits: decimals };
  try {
    const f = window.__HS_SDK__?.formatNumber;
    if (f) return f(n, opts);
  } catch {
    /* fall through */
  }
  try {
    return new Intl.NumberFormat(activeLocale(), opts).format(n);
  } catch {
    return n.toFixed(decimals);
  }
}

/** kWh with sensible precision: 4.2 / 42.5 / 1 234. */
export function formatKwh(n: number): string {
  return formatNum(n, n >= 1000 ? 0 : 1);
}

function dayKey(ms: number, tz: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

/** "Today", "Yesterday", "Tue 16 Dec" (per the active locale). Inside a
 *  sentence: "today", "yesterday", and the date as the locale writes it. */
export function formatDay(ms: number, tz: string, now = Date.now(), inSentence = false): string {
  const d = dayKey(ms, tz);
  const word = (s: string) => (inSentence ? s.toLowerCase() : s);
  if (d === dayKey(now, tz)) return word(tr('today'));
  if (d === dayKey(now - 86400000, tz)) return word(tr('yesterday'));
  try {
    const s = new Intl.DateTimeFormat(activeLocale(), { weekday: 'short', day: 'numeric', month: 'short', timeZone: tz }).format(new Date(ms));
    return inSentence ? s : s.charAt(0).toUpperCase() + s.slice(1);
  } catch {
    return d;
  }
}

export function formatClock(ms: number, tz?: string): string {
  try {
    return new Intl.DateTimeFormat(activeLocale(), { hour: '2-digit', minute: '2-digit', timeZone: tz }).format(new Date(ms));
  } catch {
    const d = new Date(ms);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
}

/** "today 14:05" / "Tue 16 Dec 14:05", for use inside a sentence. */
export function formatWhen(ms: number, tz: string, now = Date.now()): string {
  return `${formatDay(ms, tz, now, true)} ${formatClock(ms, tz)}`;
}

export function formatDuration(ms: number): string {
  const totalMin = Math.max(0, Math.round(ms / 60000));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h > 0 ? tr('durationHm', { h, m }) : tr('durationM', { m });
}
