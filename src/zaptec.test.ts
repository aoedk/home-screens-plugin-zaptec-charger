import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import {
  type Charger,
  _resetCache,
  carConnected,
  completedSessions,
  computeState,
  energyByPeriod,
  getSnapshot,
  normalizeRelayUrl,
  normalizeSnapshot,
  overallStatus,
  periodBounds,
  powerKw,
  readSettings,
  selectChargers,
  statusOf,
  zonedMidnight,
} from './zaptec';

const TZ = 'Europe/Copenhagen';
const NOW = Date.parse('2026-12-17T20:00:00Z'); // 21:00 in Copenhagen

function charger(over: Partial<Charger> = {}): Charger {
  return {
    id: 'c1',
    name: 'Garage',
    deviceId: 'ZAP012345',
    model: 'Zaptec Go',
    installationName: 'Home',
    active: true,
    online: true,
    mode: 'disconnected',
    modeCode: 1,
    powerW: 0,
    sessionKwh: 0,
    currentsA: [0, 0, 0],
    voltagesV: [230, 231, 229],
    currentLimitA: 16,
    meterKwh: 1472.3,
    stateAt: '2026-12-17T19:59:00Z',
    lastSession: null,
    sessions: [],
    sessionsAt: '2026-12-17T19:59:00Z',
    sessionsError: null,
    ...over,
  };
}

describe('settings', () => {
  it('normalizes the relay URL', () => {
    expect(normalizeRelayUrl('zaptec-relay:8789')).toBe('http://zaptec-relay:8789');
    expect(normalizeRelayUrl(' http://192.168.4.6:8789/v1/snapshot ')).toBe('http://192.168.4.6:8789');
    expect(normalizeRelayUrl('ftp://x')).toBe('');
    expect(normalizeRelayUrl(42)).toBe('');
  });
  it('clamps the refresh interval', () => {
    expect(readSettings({}).pollSeconds).toBe(60);
    expect(readSettings({ pollSeconds: 5 }).pollSeconds).toBe(20);
    expect(readSettings({ pollSeconds: 9999 }).pollSeconds).toBe(600);
  });
});

describe('periods', () => {
  it('finds local midnight across DST', () => {
    expect(new Date(zonedMidnight(2026, 12, 17, TZ)).toISOString()).toBe('2026-12-16T23:00:00.000Z');
    expect(new Date(zonedMidnight(2026, 7, 1, TZ)).toISOString()).toBe('2026-06-30T22:00:00.000Z');
    expect(new Date(zonedMidnight(2026, 3, 29, TZ)).toISOString()).toBe('2026-03-28T23:00:00.000Z'); // DST starts that night
  });
  it('builds today, this month, last month and this year', () => {
    expect(new Date(periodBounds('today', TZ, NOW).start).toISOString()).toBe('2026-12-16T23:00:00.000Z');
    expect(new Date(periodBounds('month', TZ, NOW).start).toISOString()).toBe('2026-11-30T23:00:00.000Z');
    const lm = periodBounds('lastMonth', TZ, NOW);
    expect(new Date(lm.start).toISOString()).toBe('2026-10-31T23:00:00.000Z');
    expect(new Date(lm.end).toISOString()).toBe('2026-11-30T23:00:00.000Z');
    expect(new Date(periodBounds('year', TZ, NOW).start).toISOString()).toBe('2025-12-31T23:00:00.000Z');
    // In January, last month is December of the year before.
    const jan = periodBounds('lastMonth', TZ, Date.parse('2027-01-05T12:00:00Z'));
    expect(new Date(jan.start).toISOString()).toBe('2026-11-30T23:00:00.000Z');
  });
});

describe('energy', () => {
  const sessions = [
    { id: 's4', start: '2026-12-16T22:30:00Z', end: '2026-12-17T05:00:00Z', kwh: 10 }, // ended today (local)
    { id: 's3', start: '2026-12-16T17:00:00Z', end: '2026-12-16T22:59:00Z', kwh: 5 }, // ended 23:59 yesterday
    { id: 's2', start: '2026-11-20T17:00:00Z', end: '2026-11-20T21:00:00Z', kwh: 20 },
    { id: 's1', start: '2026-01-03T17:00:00Z', end: '2026-01-03T21:00:00Z', kwh: 30 },
    { id: 's0', start: '2025-12-31T17:00:00Z', end: '2025-12-31T21:00:00Z', kwh: 99 }, // last year
  ];

  it('sums by when each charge ended, in local time', () => {
    expect(energyByPeriod(charger({ sessions }), TZ, NOW)).toEqual({ today: 10, month: 15, lastMonth: 20, year: 65 });
  });

  it('adds the open session while a car is connected', () => {
    const c = charger({ sessions, mode: 'charging', modeCode: 3, powerW: 7400, sessionKwh: 4.2 });
    const e = energyByPeriod(c, TZ, NOW)!;
    expect(e.today).toBeCloseTo(14.2);
    expect(e.year).toBeCloseTo(69.2);
    // Unplugged: the session counter is ignored.
    expect(energyByPeriod(charger({ sessions, sessionKwh: 4.2 }), TZ, NOW)!.today).toBe(10);
  });

  it('counts the charger\'s last session until the archive has it, once', () => {
    const last = { id: 's5', start: '2026-12-17T15:00:00Z', end: '2026-12-17T18:00:00Z', kwh: 7 };
    expect(energyByPeriod(charger({ sessions, lastSession: last }), TZ, NOW)!.today).toBe(17);
    expect(energyByPeriod(charger({ sessions: [last, ...sessions], lastSession: last }), TZ, NOW)!.today).toBe(17);
    expect(completedSessions(charger({ sessions, lastSession: last }))[0].id).toBe('s5');
  });

  it('is null when the history is unavailable', () => {
    expect(energyByPeriod(charger({ sessions: null }), TZ, NOW)).toBeNull();
  });
});

describe('status', () => {
  it('maps offline before mode', () => {
    expect(statusOf(charger({ online: false, mode: 'charging' }))).toBe('offline');
    expect(statusOf(charger({ mode: 'finished' }))).toBe('finished');
  });
  it('knows when a car is connected and how much power flows', () => {
    expect(carConnected(charger({ mode: 'requesting' }))).toBe(true);
    expect(carConnected(charger())).toBe(false);
    expect(powerKw(charger({ mode: 'charging', powerW: 11040 }))).toBeCloseTo(11.04);
    expect(powerKw(charger({ mode: 'finished', powerW: 30 }))).toBe(0);
  });
  it('lets the busiest charger speak for the summary', () => {
    expect(overallStatus([charger(), charger({ id: 'c2', mode: 'charging' })])).toBe('charging');
    expect(overallStatus([charger({ online: false }), charger({ id: 'c2' })])).toBe('disconnected');
    expect(overallStatus([])).toBe('unknown');
  });
  it('selects a charger by name, serial or id', () => {
    const cs = [charger(), charger({ id: 'c2', name: 'Carport', deviceId: 'ZAP999' })];
    expect(selectChargers(cs, '')).toHaveLength(2);
    expect(selectChargers(cs, 'carport')[0].id).toBe('c2');
    expect(selectChargers(cs, 'zap012345')[0].id).toBe('c1');
    expect(selectChargers(cs, 'nope')).toHaveLength(0);
  });
});

describe('shared states', () => {
  it('summarizes all chargers', () => {
    const snap = normalizeSnapshot({
      chargers: [
        charger({ mode: 'charging', modeCode: 3, powerW: 7360, sessionKwh: 4.25, sessions: [{ id: 'a', start: '2026-12-17T06:00:00Z', end: '2026-12-17T07:00:00Z', kwh: 3 }] }),
        charger({ id: 'c2', name: 'Carport' }),
      ],
    });
    expect(computeState(snap, TZ, NOW)).toEqual({
      connection: 'ok',
      status: 'charging',
      charging: 'true',
      car_connected: 'true',
      power_kw: '7.4',
      session_kwh: '4.3',
      today_kwh: '7.3',
      month_kwh: '7.3',
    });
  });
  it('leaves energy out when no history can be read', () => {
    const snap = normalizeSnapshot({ chargers: [charger({ sessions: null })] });
    const s = computeState(snap, TZ, NOW);
    expect(s.today_kwh).toBeUndefined();
    expect(s.status).toBe('disconnected');
  });
});

describe('normalizeSnapshot', () => {
  it('drops junk and defaults unknown fields', () => {
    const s = normalizeSnapshot({
      fetchedAt: '2026-12-17T20:00:00Z',
      chargers: [null, { id: '' }, { id: 'x', mode: 'weird', sessions: [{ start: 'bad', kwh: 1 }, { start: '2026-12-01T00:00:00Z', kwh: 2 }], currentsA: [1, null, 3] }],
    });
    expect(s.chargers).toHaveLength(1);
    expect(s.chargers[0]).toMatchObject({ id: 'x', name: 'Charger', mode: 'unknown', online: null, currentsA: [1, 0, 3] });
    expect(s.chargers[0].sessions).toHaveLength(1);
  });
  it('throws on something that is not the relay', () => {
    expect(() => normalizeSnapshot({ hello: 1 })).toThrow(/chargers/);
  });
});

describe('fetching through the proxy', () => {
  let calls: any[] = [];
  beforeEach(() => {
    calls = [];
    _resetCache();
  });
  afterEach(() => {
    delete (globalThis as any).window;
  });

  function host(respond: () => Response) {
    (globalThis as any).window = {
      __HS_SDK__: {
        pluginFetch: async (id: string, opts: any) => {
          calls.push({ id, ...opts });
          return respond();
        },
      },
    };
  }
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const S = { relayUrl: 'http://zaptec-relay:8789', pollSeconds: 60 };

  it('injects both secrets as headers and shares one request', async () => {
    host(() => json(200, { fetchedAt: '2026-12-17T20:00:00Z', chargers: [charger()] }));
    const [a, b] = await Promise.all([getSnapshot(S, 59000), getSnapshot(S, 59000)]);
    expect(a).toBe(b);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      id: 'zaptec-charger',
      url: 'http://zaptec-relay:8789/v1/snapshot',
      secretInjections: { header: { 'X-Zaptec-Username': '{{zaptec_username}}', 'X-Zaptec-Password': '{{zaptec_password}}' } },
    });
    await getSnapshot(S, 59000);
    expect(calls).toHaveLength(1);
  });

  it('maps relay, proxy and hub errors', async () => {
    host(() => json(401, { error: 'Zaptec rejected the username or password', kind: 'auth', source: 'relay' }));
    await expect(getSnapshot(S, 0)).rejects.toMatchObject({ kind: 'auth' });
    host(() => json(409, { error: 'secret_missing', message: 'Secret not set' }));
    await expect(getSnapshot(S, 0)).rejects.toMatchObject({ kind: 'missing' });
    host(() => json(500, { error: 'Plugin proxy request failed', detail: 'connect ECONNREFUSED 172.18.0.3:8789' }));
    await expect(getSnapshot(S, 0)).rejects.toMatchObject({ kind: 'relayDown', message: 'connect ECONNREFUSED 172.18.0.3:8789' });
    host(() => json(500, { error: 'Plugin proxy request failed', detail: 'The operation was aborted due to timeout' }));
    await expect(getSnapshot(S, 0)).rejects.toMatchObject({ kind: 'timeout' });
    host(() => json(403, { error: 'Upstream domain not in plugin allowedDomains' }));
    await expect(getSnapshot(S, 0)).rejects.toMatchObject({ kind: 'proxy' });
    await expect(getSnapshot({ relayUrl: '', pollSeconds: 60 }, 0)).rejects.toMatchObject({ kind: 'notConfigured' });
  });
});
