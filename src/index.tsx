import React from 'react';
import type { PluginComponentProps, StateProviderProps, SearchStateKeys, StateKeyDescriptor, StateKeyValueOption } from './hs-plugin';
import { hostFrameStyle } from './host-style';
import { tr, formatNum, formatKwh, formatDay, formatClock, formatWhen, formatDuration, type StringKey } from './i18n';
import {
  PLUGIN_ID,
  PERIODS,
  STATE_KEYS,
  FetchError,
  type Charger,
  type Period,
  type Snapshot,
  type StateKey,
  type Status,
  completedSessions,
  computeState,
  energyByPeriod,
  getSettings,
  getSnapshot,
  hostTimeZone,
  lastSnapshot,
  openSessionKwh,
  powerKw,
  readSettings,
  selectChargers,
  statusOf,
} from './zaptec';

// ─── Colors ──────────────────────────────────────────────────────────────────

const STATUS_COLOR: Record<Status, string> = {
  charging: '#22c55e',
  requesting: '#f59e0b',
  finished: '#38bdf8',
  disconnected: '#9ca3af',
  offline: '#ef4444',
  unknown: '#9ca3af',
};
const WARN = '#f59e0b';

const STATUS_LABEL: Record<Status, StringKey> = {
  charging: 'statusCharging',
  requesting: 'statusRequesting',
  finished: 'statusFinished',
  disconnected: 'statusDisconnected',
  offline: 'statusOffline',
  unknown: 'statusUnknown',
};

const PERIOD_LABEL: Record<Period, StringKey> = {
  today: 'periodToday',
  month: 'periodMonth',
  lastMonth: 'periodLastMonth',
  year: 'periodYear',
};

// ─── Polling hook ────────────────────────────────────────────────────────────

interface LiveData {
  snap: Snapshot | null;
  error: FetchError | null;
  now: number;
}

function useLiveCharger(): LiveData {
  const { relayUrl, pollSeconds } = getSettings();
  const [state, setState] = React.useState<Pick<LiveData, 'snap' | 'error'>>({ snap: lastSnapshot(), error: null });
  const [now, setNow] = React.useState(Date.now());

  React.useEffect(() => {
    let cancelled = false;
    const s = { relayUrl, pollSeconds };
    async function poll() {
      try {
        const snap = await getSnapshot(s, pollSeconds * 1000 - 250);
        if (!cancelled) setState({ snap, error: null });
      } catch (e) {
        if (cancelled) return;
        const err = e instanceof FetchError ? e : new FetchError(String(e), 'network');
        setState((prev) => ({ ...prev, error: err }));
      }
      if (!cancelled) setNow(Date.now());
    }
    poll();
    const id = setInterval(poll, pollSeconds * 1000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [relayUrl, pollSeconds]);

  // Roll "today" over at midnight even if nothing else changes.
  React.useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(id);
  }, []);

  return { ...state, now };
}

export function errorText(err: FetchError): string {
  const m = err.message;
  const map: Record<string, StringKey> = {
    notConfigured: 'errNotConfigured',
    missing: 'errMissing',
    auth: 'errAuth',
    forbidden: 'errForbidden',
    noCharger: 'errNoCharger',
    rateLimit: 'errRateLimit',
    upstream: 'errUpstream',
    relayDown: 'errRelayDown',
    proxy: 'errProxy',
    timeout: 'errTimeout',
    tooLarge: 'errTooLarge',
    format: 'errFormat',
  };
  return tr(map[err.kind] ?? 'errNetwork', { m });
}

// ─── Config helpers ──────────────────────────────────────────────────────────

const asBool = (v: unknown, d: boolean): boolean => (typeof v === 'boolean' ? v : d);
function asNum(v: unknown, d: number, min: number, max: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : d;
}
function asPeriods(v: unknown): Period[] {
  if (!Array.isArray(v)) return ['today', 'month', 'year'];
  return PERIODS.filter((p) => v.includes(p));
}

// ─── Display component ───────────────────────────────────────────────────────

export default function ZaptecCharger({ config, style }: PluginComponentProps) {
  const live = useLiveCharger();
  const tz = hostTimeZone();

  const showTitle = asBool(config.showTitle, true);
  const showOnline = asBool(config.showOnline, true);
  const showPhases = asBool(config.showPhases, false);
  const showUpdated = asBool(config.showUpdated, false);
  const compact = asBool(config.compact, false);
  const recentCount = asNum(config.recentCount, 3, 0, 10);
  const periods = asPeriods(config.periods);
  const wanted = typeof config.charger === 'string' ? config.charger.trim() : '';

  const chargers = live.snap ? selectChargers(live.snap.chargers, wanted) : null;
  const single = chargers && chargers.length === 1 ? chargers[0] : null;
  const customTitle = typeof config.title === 'string' ? config.title.trim() : '';
  const title = customTitle || single?.name || tr('titleDefault');

  let note: string | null = null;
  if (live.error) note = errorText(live.error);
  else if (chargers && chargers.length === 0 && wanted) note = tr('noCharger', { c: wanted });

  return (
    <div
      style={{
        ...hostFrameStyle(style),
        display: 'flex',
        flexDirection: 'column',
        gap: compact ? '0.45em' : '0.75em',
        width: '100%',
        height: '100%',
        boxSizing: 'border-box',
        overflow: 'hidden',
      }}
    >
      <style>{KEYFRAMES}</style>
      {(showTitle || (showOnline && single)) && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.6em' }}>
          {showTitle && (
            <div style={{ flex: '1 1 auto', minWidth: 0, fontSize: compact ? '1.05em' : '1.3em', fontWeight: 650, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {title}
            </div>
          )}
          {showOnline && single && single.online !== null && <OnlinePill online={single.online} />}
        </div>
      )}

      {note && <div style={{ fontSize: '0.75em', color: WARN, lineHeight: 1.3 }}>{note}</div>}

      {!live.snap && !live.error && <div style={{ opacity: 0.6 }}>{tr('loading')}</div>}

      {chargers && chargers.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: compact ? '0.6em' : '1.1em', minHeight: 0, opacity: live.error ? 0.55 : 1 }}>
          {chargers.map((c) => (
            <ChargerBlock
              key={c.id}
              c={c}
              tz={tz}
              now={live.now}
              showName={!single}
              showOnline={showOnline && !single}
              showPhases={showPhases}
              periods={periods}
              recentCount={recentCount}
              compact={compact}
            />
          ))}
        </div>
      )}

      {showUpdated && live.snap && (
        <div style={{ fontSize: '0.72em', opacity: 0.55, marginTop: 'auto', textAlign: 'right' }}>{tr('updated', { t: formatClock(live.snap.at, tz) })}</div>
      )}
    </div>
  );
}

const KEYFRAMES = `@keyframes zaptec-charger-pulse{0%{box-shadow:0 0 0 0 rgba(34,197,94,.55)}70%{box-shadow:0 0 0 .55em rgba(34,197,94,0)}100%{box-shadow:0 0 0 0 rgba(34,197,94,0)}}`;

function OnlinePill({ online }: { online: boolean }) {
  const color = online ? STATUS_COLOR.charging : STATUS_COLOR.offline;
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35em', fontSize: '0.72em', opacity: online ? 0.7 : 1, whiteSpace: 'nowrap', color: online ? undefined : color }}>
      <span style={{ width: '0.6em', height: '0.6em', borderRadius: '50%', background: color }} />
      {online ? tr('online') : tr('offline')}
    </span>
  );
}

function ChargerBlock({
  c,
  tz,
  now,
  showName,
  showOnline,
  showPhases,
  periods,
  recentCount,
  compact,
}: {
  c: Charger;
  tz: string;
  now: number;
  showName: boolean;
  showOnline: boolean;
  showPhases: boolean;
  periods: Period[];
  recentCount: number;
  compact: boolean;
}) {
  const status = statusOf(c);
  const color = STATUS_COLOR[status];
  const sessions = React.useMemo(() => completedSessions(c), [c]);
  const energy = React.useMemo(() => energyByPeriod(c, tz, now), [c, tz, now]);
  const open = openSessionKwh(c);
  const kw = powerKw(c);
  const last = sessions[0];

  let sub: string | null = null;
  if (status === 'requesting') sub = tr('subRequesting');
  else if (status === 'finished') sub = tr('subFinished', { kwh: formatKwh(open) });
  else if (status === 'disconnected' && last) sub = tr('subDisconnected', { kwh: formatKwh(last.kwh), when: formatDay(Date.parse(last.end ?? last.start), tz, now, true) });
  else if (status === 'offline' && c.stateAt) sub = tr('subOffline', { when: formatWhen(Date.parse(c.stateAt), tz, now) });

  const recent = sessions.slice(0, recentCount);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: compact ? '0.45em' : '0.75em' }}>
      {showName && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.6em', fontSize: '0.85em', fontWeight: 600 }}>
          <span style={{ flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.name}</span>
          {showOnline && c.online !== null && <OnlinePill online={c.online} />}
        </div>
      )}

      {/* Status and live numbers; the numbers drop below when the module is narrow */}
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: '0.8em', rowGap: '0.35em' }}>
        <span
          style={{
            flex: '0 0 auto',
            width: compact ? '2.2em' : '2.9em',
            height: compact ? '2.2em' : '2.9em',
            borderRadius: '50%',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: `${color}26`,
            border: `0.12em solid ${color}`,
            color,
            animation: status === 'charging' ? 'zaptec-charger-pulse 2s infinite' : undefined,
          }}
        >
          <StatusIcon status={status} />
        </span>
        <div style={{ flex: '1 1 9em', minWidth: 0 }}>
          <div style={{ fontSize: compact ? '1.1em' : '1.35em', fontWeight: 650, lineHeight: 1.15, color: status === 'offline' ? color : undefined }}>{tr(STATUS_LABEL[status])}</div>
          {sub && <div style={{ fontSize: '0.78em', opacity: 0.7, marginTop: '0.15em', lineHeight: 1.3 }}>{sub}</div>}
        </div>
        {status === 'charging' && (
          <div style={{ flex: '0 0 auto', marginLeft: 'auto', textAlign: 'right', lineHeight: 1.1 }}>
            <div style={{ whiteSpace: 'nowrap' }}>
              <span style={{ fontSize: compact ? '1.6em' : '2.2em', fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>{formatNum(kw, 1)}</span>
              <span style={{ fontSize: '0.9em', opacity: 0.7, marginLeft: '0.2em' }}>kW</span>
            </div>
            <div style={{ fontSize: '0.78em', opacity: 0.7, whiteSpace: 'nowrap' }}>
              {formatKwh(open)} kWh {tr('thisSession')}
            </div>
          </div>
        )}
      </div>

      {showPhases && c.currentsA && status !== 'offline' && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.9em', fontSize: '0.76em', opacity: 0.75, fontVariantNumeric: 'tabular-nums' }}>
          {c.currentsA.map((a, i) => (
            <span key={i}>
              <span style={{ opacity: 0.6 }}>L{i + 1}</span> {formatNum(a, 1)} A
            </span>
          ))}
          {c.currentLimitA !== null && <span style={{ marginLeft: 'auto', opacity: 0.7 }}>{tr('limit', { a: formatNum(c.currentLimitA, 0) })}</span>}
        </div>
      )}

      {/* Energy per period */}
      {periods.length > 0 && energy && (
        <div style={{ display: 'grid', gridTemplateColumns: `repeat(${periods.length}, minmax(0, 1fr))`, gap: '0.5em' }}>
          {periods.map((p) => (
            <div key={p} style={{ background: 'rgba(255,255,255,0.07)', borderRadius: '0.5em', padding: compact ? '0.35em 0.5em' : '0.5em 0.65em', minWidth: 0 }}>
              <div style={{ fontSize: '0.66em', letterSpacing: '0.04em', textTransform: 'uppercase', opacity: 0.6, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{tr(PERIOD_LABEL[p])}</div>
              <div style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                <span style={{ fontSize: compact ? '1em' : '1.2em', fontWeight: 650 }}>{formatKwh(energy[p])}</span>
                <span style={{ fontSize: '0.72em', opacity: 0.6, marginLeft: '0.25em' }}>kWh</span>
              </div>
            </div>
          ))}
        </div>
      )}

      {c.sessionsError && (periods.length > 0 || recentCount > 0) && (
        <div style={{ fontSize: '0.72em', color: WARN, lineHeight: 1.3 }}>{tr('historyUnavailable', { m: c.sessionsError })}</div>
      )}

      {/* Recent sessions */}
      {recentCount > 0 && c.sessions !== null && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: compact ? '0.1em' : '0.25em' }}>
          <div style={{ fontSize: '0.7em', fontWeight: 650, letterSpacing: '0.04em', textTransform: 'uppercase', opacity: 0.6 }}>{tr('recent')}</div>
          {recent.length === 0 && <div style={{ fontSize: '0.8em', opacity: 0.6 }}>{tr('noSessions')}</div>}
          {recent.map((s) => {
            const start = Date.parse(s.start);
            const end = s.end ? Date.parse(s.end) : null;
            return (
              <div key={s.id ?? s.start} style={{ display: 'flex', alignItems: 'baseline', gap: '0.7em', fontSize: '0.85em', fontVariantNumeric: 'tabular-nums' }}>
                <span style={{ flex: '0 0 auto', minWidth: '6.5em' }}>{formatDay(end ?? start, tz, now)}</span>
                <span style={{ flex: '1 1 auto', minWidth: 0, opacity: 0.6, fontSize: '0.88em', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {formatClock(start, tz)}
                  {end !== null && `–${formatClock(end, tz)} · ${formatDuration(end - start)}`}
                </span>
                <span style={{ flex: '0 0 auto', fontWeight: 600 }}>
                  {formatKwh(s.kwh)} <span style={{ fontWeight: 400, opacity: 0.6, fontSize: '0.85em' }}>kWh</span>
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function StatusIcon({ status }: { status: Status }) {
  const common = { width: '58%', height: '58%', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true };
  if (status === 'charging') {
    return (
      <svg {...common}>
        <path d="M13 2L4.5 13.5H11L10 22l8.5-11.5H12L13 2z" fill="currentColor" fillOpacity={0.25} />
      </svg>
    );
  }
  if (status === 'finished') {
    return (
      <svg {...common}>
        <circle cx="12" cy="12" r="9" />
        <path d="M8 12.5l2.7 2.7L16 10" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <path d="M9 2v5M15 2v5" />
      <path d="M6.5 7h11v3.5a5.5 5.5 0 0 1-11 0V7z" />
      <path d="M12 16v6" />
      {status === 'offline' && <path d="M3 3l18 18" />}
    </svg>
  );
}

// ─── Shared-state provider ───────────────────────────────────────────────────
//
// Publishes plugin:zaptec-charger:<key> so any module can be shown or hidden
// on it (Conditions), e.g. a banner while the car is charging. Idle while
// nothing references a key.

export function StateProvider({ demandedKeys, settings }: StateProviderProps) {
  const prevKeys = React.useRef<string[]>([]);
  const outageSince = React.useRef<number | null>(null);
  const { relayUrl, pollSeconds } = readSettings(settings);

  React.useEffect(() => {
    if (demandedKeys.length === 0) return;
    let cancelled = false;
    const sdk = () => window.__HS_SDK__;

    async function poll() {
      try {
        const snap = await getSnapshot({ relayUrl, pollSeconds }, pollSeconds * 1000 - 250);
        if (cancelled) return;
        const values = computeState(snap, hostTimeZone(), Date.now());
        for (const key of demandedKeys) {
          const v = values[key as StateKey];
          if (v !== undefined) sdk()?.publishState?.(PLUGIN_ID, key, v);
          else sdk()?.clearState?.(PLUGIN_ID, key);
        }
        if (outageSince.current != null) {
          outageSince.current = null;
          sdk()?.reportProviderHealth?.(PLUGIN_ID, { ok: true });
        }
      } catch (e) {
        if (cancelled) return;
        if (outageSince.current == null) outageSince.current = Date.now();
        const msg = e instanceof FetchError ? errorText(e) : String(e);
        sdk()?.reportProviderHealth?.(PLUGIN_ID, { ok: false, message: msg, since: outageSince.current });
        for (const key of demandedKeys) {
          if (key === 'connection') sdk()?.publishState?.(PLUGIN_ID, key, 'problem');
          else sdk()?.clearState?.(PLUGIN_ID, key);
        }
      }
    }

    poll();
    const id = setInterval(poll, pollSeconds * 1000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [demandedKeys, relayUrl, pollSeconds]);

  React.useEffect(() => {
    const removed = prevKeys.current.filter((k) => !demandedKeys.includes(k));
    removed.forEach((k) => window.__HS_SDK__?.clearState?.(PLUGIN_ID, k));
    prevKeys.current = demandedKeys;
  }, [demandedKeys]);

  return null;
}

// ─── Condition search (editor only) ──────────────────────────────────────────

const PREFIX = `plugin:${PLUGIN_ID}:`;

export function stateDescriptors(): StateKeyDescriptor[] {
  const boolOpts: StateKeyValueOption[] = [
    { value: 'true', label: tr('yes') },
    { value: 'false', label: tr('no') },
  ];
  const statusOpts: StateKeyValueOption[] = (['charging', 'requesting', 'finished', 'disconnected', 'offline', 'unknown'] as Status[]).map((s) => ({
    value: s,
    label: tr(STATUS_LABEL[s]),
  }));
  const gc = tr('groupCharger');
  const ge = tr('groupEnergy');
  const map: Record<StateKey, StateKeyDescriptor> = {
    status: { key: PREFIX + 'status', label: tr('keyStatus'), group: gc, valueType: 'enum', valueOptions: statusOpts },
    charging: { key: PREFIX + 'charging', label: tr('keyCharging'), group: gc, valueType: 'enum', valueOptions: boolOpts },
    car_connected: { key: PREFIX + 'car_connected', label: tr('keyCarConnected'), group: gc, valueType: 'enum', valueOptions: boolOpts },
    power_kw: { key: PREFIX + 'power_kw', label: tr('keyPowerKw'), group: gc, valueType: 'numeric', unit: 'kW' },
    session_kwh: { key: PREFIX + 'session_kwh', label: tr('keySessionKwh'), group: ge, valueType: 'numeric', unit: 'kWh' },
    today_kwh: { key: PREFIX + 'today_kwh', label: tr('keyTodayKwh'), group: ge, valueType: 'numeric', unit: 'kWh' },
    month_kwh: { key: PREFIX + 'month_kwh', label: tr('keyMonthKwh'), group: ge, valueType: 'numeric', unit: 'kWh' },
    connection: {
      key: PREFIX + 'connection',
      label: tr('keyConnection'),
      group: gc,
      valueType: 'enum',
      valueOptions: [
        { value: 'ok', label: 'ok' },
        { value: 'problem', label: 'problem' },
      ],
    },
  };
  return STATE_KEYS.map((k) => map[k]);
}

export const searchStateKeys: SearchStateKeys = async (query, { limit, settings }) => {
  const q = (query ?? '').trim().toLowerCase();
  let results = stateDescriptors();
  try {
    const snap = await getSnapshot(readSettings(settings), 30000);
    const values = computeState(snap, hostTimeZone());
    for (const d of results) {
      const v = values[d.key.slice(PREFIX.length) as StateKey];
      if (v !== undefined) d.currentValue = v;
    }
  } catch {
    // Relay unavailable: the keys still work, just without live values.
  }
  if (q) results = results.filter((d) => d.key.toLowerCase().includes(q) || d.label.toLowerCase().includes(q));
  return results.slice(0, Math.max(1, limit));
};
