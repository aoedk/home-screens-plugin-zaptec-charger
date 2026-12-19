import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import { Account, createRelay, readConfig, mapState, toIso, meterFromOcmf, historyStart, modelOf, pick } from './zaptec-relay.mjs';

// A fake Zaptec cloud: token endpoint, chargers, state and archived sessions.
let fake, base;
let calls = [];
let logins = [];
let tokenCounter = 0;
let revokeNext = false;
let sessionsStatus = 200;
let mode = '3';
const CHARGER = '11111111-2222-3333-4444-555555555555';

const STATE = () => [
  { ChargerId: CHARGER, StateId: -2, Timestamp: '2026-12-17T20:00:00', ValueAsString: '1' },
  { ChargerId: CHARGER, StateId: 507, Timestamp: '2026-12-17T20:59:00', ValueAsString: '15.9' },
  { ChargerId: CHARGER, StateId: 508, Timestamp: '2026-12-17T20:59:00', ValueAsString: '16.1' },
  { ChargerId: CHARGER, StateId: 509, Timestamp: '2026-12-17T20:59:00', ValueAsString: '0.0' },
  { ChargerId: CHARGER, StateId: 513, Timestamp: '2026-12-17T20:59:30.12', ValueAsString: '7350.5' },
  { ChargerId: CHARGER, StateId: 553, Timestamp: '2026-12-17T20:59:30', ValueAsString: '4.217' },
  { ChargerId: CHARGER, StateId: 554, Timestamp: '2026-12-17T20:00:00Z', ValueAsString: 'OCMF|{"FV":"1.0","RD":[{"TM":"x","RV":1472.29,"RU":"kWh"}]}|sig' },
  { ChargerId: CHARGER, StateId: 708, Timestamp: '2026-12-17T20:00:00', ValueAsString: '16' },
  { ChargerId: CHARGER, StateId: 710, Timestamp: '2026-12-17T20:10:00', ValueAsString: mode },
  {
    ChargerId: CHARGER,
    StateId: 723,
    Timestamp: '2026-12-16T07:00:00',
    ValueAsString: JSON.stringify({ SessionId: 'sess-2', Energy: 11.5, StartDateTime: '2026-12-15T17:00:00.1Z', EndDateTime: '2026-12-16T06:30:00Z' }),
  },
];

const PAGE1 = {
  sessions: [
    { id: 'sess-2', chargerId: CHARGER, startDateTime: '2026-12-15T17:00:00Z', endDateTime: '2026-12-16T06:30:00Z', energy: 11.5, voided: false },
    { id: 'sess-x', chargerId: CHARGER, startDateTime: '2026-12-14T17:00:00Z', endDateTime: '2026-12-14T18:00:00Z', energy: 9, voided: true },
  ],
  cursor: 'next-1',
  hasMore: true,
};
const PAGE2 = {
  sessions: [{ id: 'sess-1', chargerId: CHARGER, startDateTime: '2026-12-01T17:00:00Z', endDateTime: '2026-12-01T21:00:00Z', energy: 20.25, voided: false }],
  cursor: null,
  hasMore: false,
};

beforeAll(async () => {
  fake = http.createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/oauth/token') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const p = new URLSearchParams(body);
        logins.push({ at: Date.now(), ua: req.headers['user-agent'], type: req.headers['content-type'] });
        if (req.method !== 'POST' || p.get('grant_type') !== 'password' || p.get('username') !== 'me@example.com' || p.get('password') !== 'pw ok&=') {
          return send(400, { error: 'invalid_grant' });
        }
        send(200, { access_token: `tok-${++tokenCounter}`, token_type: 'Bearer', expires_in: 86399 });
      });
      return;
    }
    if (!req.headers.authorization?.startsWith('Bearer tok-') || revokeNext) {
      revokeNext = false;
      return send(401, { message: 'expired' });
    }
    if (req.url === '/api/chargers?PageSize=100&PageIndex=0') {
      return send(200, { Pages: 1, Data: [{ Id: CHARGER, Name: 'Garage', DeviceId: 'ZAP012345', Active: true, IsOnline: true, SignedMeterValueKwh: 1400, InstallationName: 'Home' }] });
    }
    if (req.url === `/api/chargers/${CHARGER}/state`) return send(200, STATE());
    if (req.url.startsWith('/api/sessions/archived?')) {
      if (sessionsStatus !== 200) return send(sessionsStatus, { title: 'Forbidden' });
      const q = new URL(req.url, 'http://x').searchParams;
      if (q.get('ChargerId') !== CHARGER || !q.get('From') || !q.get('To')) return send(400, { title: 'bad' });
      return send(200, q.get('Cursor') === 'next-1' ? PAGE2 : PAGE1);
    }
    send(404, { message: 'nope' });
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${fake.address().port}`;
});

afterAll(() => fake?.close());
beforeEach(() => {
  calls = [];
  logins = [];
  sessionsStatus = 200;
  mode = '3';
});

function startRelay(env = {}) {
  const cfg = readConfig({ ZAPTEC_API_URL: base, ...env });
  const srv = createRelay(cfg);
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, port: srv.address().port })));
}

async function get(port, path, user, pass, method = 'GET') {
  const headers = {};
  if (user) headers['X-Zaptec-Username'] = user;
  if (pass) headers['X-Zaptec-Password'] = pass;
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers });
  return { status: res.status, body: await res.json() };
}

describe('helpers', () => {
  it('reads both casings', () => {
    expect(pick({ Id: 'a' }, 'id')).toBe('a');
    expect(pick({ energy: 2 }, 'Energy')).toBe(2);
  });
  it('treats zone-less timestamps as UTC', () => {
    expect(toIso('2026-12-17T09:07:19.23')).toBe('2026-12-17T09:07:19.230Z');
    expect(toIso('2026-12-17T09:07:19+01:00')).toBe('2026-12-17T08:07:19.000Z');
    expect(toIso('')).toBeNull();
  });
  it('parses OCMF meter values', () => {
    expect(meterFromOcmf('OCMF|{"RD":[{"RV":1.5,"RU":"kWh"},{"RV":2500,"RU":"Wh"}]}|s')).toBe(2.5);
    expect(meterFromOcmf('garbage')).toBeNull();
  });
  it('knows the models by serial prefix', () => {
    expect(modelOf('ZAP000042')).toBe('Zaptec Go');
    expect(modelOf('GPN123')).toBe('Zaptec Go 2');
    expect(modelOf('ZPR1')).toBe('Zaptec Pro');
    expect(modelOf(null)).toBe('Zaptec');
  });
  it('starts history on 1 January, or last December in January', () => {
    expect(historyStart(Date.UTC(2026, 11, 17)).toISOString()).toBe('2025-12-31T00:00:00.000Z');
    expect(historyStart(Date.UTC(2027, 0, 5)).toISOString()).toBe('2026-11-30T00:00:00.000Z');
  });
  it('maps state observations', () => {
    const s = mapState(STATE());
    expect(s).toMatchObject({
      online: true,
      mode: 'charging',
      modeCode: 3,
      powerW: 7350.5,
      sessionKwh: 4.217,
      currentsA: [15.9, 16.1, 0],
      currentLimitA: 16,
      meterKwh: 1472.29,
      stateAt: '2026-12-17T20:59:30.120Z',
    });
    expect(s.lastSession).toEqual({ id: 'sess-2', start: '2026-12-15T17:00:00.100Z', end: '2026-12-16T06:30:00.000Z', kwh: 11.5 });
    expect(mapState([{ StateId: 710, ValueAsString: '4' }]).mode).toBe('unknown');
    expect(mapState([]).online).toBeNull();
  });
});

describe('zaptec-relay', () => {
  it('answers /health without credentials', async () => {
    const { srv, port } = await startRelay();
    const r = await get(port, '/health');
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    srv.close();
  });

  it('refuses other paths and methods', async () => {
    const { srv, port } = await startRelay();
    expect((await get(port, '/api/chargers', 'me@example.com', 'pw ok&=')).status).toBe(404);
    expect((await get(port, '/v1/snapshot', 'me@example.com', 'pw ok&=', 'POST')).status).toBe(405);
    srv.close();
  });

  it('says when credentials are missing', async () => {
    const { srv, port } = await startRelay();
    const r = await get(port, '/v1/snapshot', 'me@example.com');
    expect(r.status).toBe(401);
    expect(r.body).toMatchObject({ kind: 'missing', source: 'relay' });
    srv.close();
  });

  it('logs in with the password grant and returns a snapshot', async () => {
    const { srv, port } = await startRelay();
    const r = await get(port, '/v1/snapshot', 'me@example.com', 'pw ok&=');
    expect(r.status).toBe(200);
    expect(logins).toHaveLength(1);
    expect(logins[0].type).toBe('application/x-www-form-urlencoded');
    expect(logins[0].ua).toMatch(/^zaptec-relay\//);
    const c = r.body.chargers[0];
    expect(c).toMatchObject({ name: 'Garage', deviceId: 'ZAP012345', model: 'Zaptec Go', online: true, mode: 'charging', powerW: 7350.5, sessionKwh: 4.217, meterKwh: 1472.29, sessionsError: null });
    // Voided sessions dropped, newest first, both pages read.
    expect(c.sessions.map((s) => s.id)).toEqual(['sess-2', 'sess-1']);
    expect(c.sessions[1].kwh).toBe(20.25);
    srv.close();
  });

  it('caches state, sessions and chargers between polls', async () => {
    const { srv, port } = await startRelay();
    await get(port, '/v1/snapshot', 'me@example.com', 'pw ok&=');
    const first = calls.length;
    await get(port, '/v1/snapshot', 'me@example.com', 'pw ok&=');
    expect(calls.length).toBe(first);
    expect(logins).toHaveLength(1);
    srv.close();
  });

  it('reads the sessions again when the car is unplugged', async () => {
    const acct = new Account(readConfig({ ZAPTEC_API_URL: base }), 'me@example.com', 'pw ok&=');
    await acct.snapshot();
    const sessionCalls = () => calls.filter((c) => c.includes('/api/sessions/archived')).length;
    const before = sessionCalls();
    // Same mode, expired state: the session cache still holds.
    for (const v of acct.states.values()) v.at -= 60_000;
    await acct.snapshot();
    expect(sessionCalls()).toBe(before);
    // Unplugged: the sessions are fetched again right away.
    mode = '1';
    for (const v of acct.states.values()) v.at -= 60_000;
    const snap = await acct.snapshot();
    expect(snap.chargers[0].mode).toBe('disconnected');
    expect(sessionCalls()).toBeGreaterThan(before);
  });

  it('rejects a wrong password once, then backs off without calling Zaptec', async () => {
    const { srv, port } = await startRelay();
    const r1 = await get(port, '/v1/snapshot', 'me@example.com', 'wrong');
    expect(r1.status).toBe(401);
    expect(r1.body.kind).toBe('auth');
    const r2 = await get(port, '/v1/snapshot', 'me@example.com', 'wrong');
    expect(r2.status).toBe(401);
    expect(r2.body.error).toMatch(/waits \d+ min/);
    expect(logins).toHaveLength(1);
    // A corrected password is tried right away.
    expect((await get(port, '/v1/snapshot', 'me@example.com', 'pw ok&=')).status).toBe(200);
    srv.close();
  });

  it('logs in again once when the token is revoked', async () => {
    const { srv, port } = await startRelay();
    await get(port, '/v1/snapshot', 'me@example.com', 'pw ok&=');
    const { srv: srv2, port: port2 } = await startRelay();
    revokeNext = true;
    const r = await get(port2, '/v1/snapshot', 'me@example.com', 'pw ok&=');
    expect(r.status).toBe(200);
    srv.close();
    srv2.close();
  });

  it('keeps the status when the history is forbidden', async () => {
    sessionsStatus = 403;
    const { srv, port } = await startRelay();
    const r = await get(port, '/v1/snapshot', 'me@example.com', 'pw ok&=');
    expect(r.status).toBe(200);
    expect(r.body.chargers[0].mode).toBe('charging');
    expect(r.body.chargers[0].sessions).toBeNull();
    expect(r.body.chargers[0].sessionsError).toMatch(/owner role/);
    srv.close();
  });

  it('spaces logins at least a second apart', async () => {
    const a = await startRelay();
    const b = await startRelay();
    await Promise.all([get(a.port, '/v1/snapshot', 'me@example.com', 'pw ok&='), get(b.port, '/v1/snapshot', 'me@example.com', 'pw ok&=')]);
    expect(logins).toHaveLength(2);
    expect(Math.abs(logins[1].at - logins[0].at)).toBeGreaterThanOrEqual(1000);
    a.srv.close();
    b.srv.close();
  });
});
