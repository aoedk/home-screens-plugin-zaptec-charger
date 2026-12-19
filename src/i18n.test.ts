import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { EN, NAMESPACE, tr, formatDay, formatDuration } from './i18n';

const ROOT = join(__dirname, '..');
const manifest = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8'));
const dicts: Record<string, Record<string, string>> = Object.fromEntries(
  Object.entries(manifest.translations as Record<string, string>).map(([tag, path]) => [
    tag,
    JSON.parse(readFileSync(join(ROOT, path), 'utf8')),
  ]),
);

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe('translations', () => {
  it('en-US.json is exactly the built-in English fallback', () => {
    expect(dicts['en-US']).toEqual(EN);
  });

  it('every dictionary has every key, with the same placeholders', () => {
    for (const [tag, dict] of Object.entries(dicts)) {
      expect(Object.keys(dict).sort(), tag).toEqual(Object.keys(EN).sort());
      for (const k of Object.keys(EN) as (keyof typeof EN)[]) {
        expect(placeholders(dict[k]), `${tag}.${k}`).toEqual(placeholders(EN[k]));
        expect(dict[k].trim(), `${tag}.${k} is empty`).not.toBe('');
      }
    }
  });

  it('every tr() key used in the source exists, and every key is used', () => {
    const used = new Set<string>();
    for (const f of readdirSync(__dirname)) {
      if (!/\.tsx?$/.test(f) || f.includes('.test.')) continue;
      const src = readFileSync(join(__dirname, f), 'utf8');
      for (const m of src.matchAll(/\btr\(\s*'(\w+)'/g)) used.add(m[1]);
      // Keys reached through lookup tables: 'statusCharging', 'periodToday' …
      for (const m of src.matchAll(/'((?:status|period|err)[A-Z]\w*)'/g)) used.add(m[1]);
    }
    for (const k of used) expect(EN, k).toHaveProperty(k);
    for (const k of Object.keys(EN)) expect(used, `unused key ${k}`).toContain(k);
  });
});

describe('tr()', () => {
  afterEach(() => {
    delete (globalThis as any).window;
  });

  it('falls back to English without a host', () => {
    expect(tr('subDisconnected', { kwh: '11.5', when: 'yesterday' })).toBe('Last charge 11.5 kWh, yesterday');
    expect(formatDuration(13.5 * 3600000)).toBe('13 h 30 min');
    expect(formatDuration(42 * 60000)).toBe('42 min');
  });

  it('uses the host dictionary, and English when the host misses', () => {
    const da = dicts['da-DK'];
    (globalThis as any).window = {
      __HS_SDK__: {
        translate: (key: string, vars?: Record<string, string | number>) => {
          const k = key.slice(NAMESPACE.length + 1);
          if (!key.startsWith(NAMESPACE + '.') || !(k in da) || k === 'yes') return key; // simulate a miss on 'yes'
          return da[k].replace(/\{(\w+)\}/g, (_, n) => String(vars?.[n] ?? `{${n}}`));
        },
      },
    };
    expect(tr('statusCharging')).toBe('Lader');
    expect(tr('yes')).toBe('Yes');
    const now = Date.parse('2026-12-17T20:00:00Z');
    expect(formatDay(Date.parse('2026-12-16T20:00:00Z'), 'Europe/Copenhagen', now)).toBe('I går');
  });
});

describe('dates in sentences', () => {
  it('lowercases only the relative words', () => {
    const now = Date.parse('2026-12-17T20:00:00Z');
    expect(formatDay(Date.parse('2026-12-16T20:00:00Z'), 'Europe/Copenhagen', now, true)).toBe('yesterday');
    expect(formatDay(Date.parse('2026-12-17T08:00:00Z'), 'Europe/Copenhagen', now)).toBe('Today');
    expect(formatDay(Date.parse('2026-12-15T20:00:00Z'), 'Europe/Copenhagen', now, true)).toMatch(/^Tue/);
  });
});
