import { describe, expect, it } from 'vitest';
import { DEFAULT_LOCALE, flattenMessages, locales, t, type MessageKey } from './index';

const sources = import.meta.glob<string>(
  ['../**/*.{ts,tsx}', '!../**/*.test.{ts,tsx}', '!./tr.ts'],
  {
    query: '?raw',
    import: 'default',
    eager: true,
  },
);

const reference = flattenMessages(locales[DEFAULT_LOCALE]);
const keys = new Set(Object.keys(reference));

describe('i18n', () => {
  it('uses Turkish as the default locale', () => {
    expect(DEFAULT_LOCALE).toBe('tr');
    expect(t('skillMode.heading')).toBe('Bugün neyi test etmek istiyorsun?');
  });

  it('has no empty message', () => {
    const empty = Object.entries(reference).filter(([, value]) => value.trim() === '');
    expect(empty).toEqual([]);
  });

  it('gives every locale exactly the keys of the default locale', () => {
    for (const [name, messages] of Object.entries(locales)) {
      expect(Object.keys(flattenMessages(messages)).sort(), name).toEqual([...keys].sort());
    }
  });

  it('defines every key referenced from source code', () => {
    // Static keys: t('a.b') and typed key properties such as labelKey: 'a.b'.
    const pattern = /(?:\bt\(\s*|Key:\s*|Key\(\s*)'([a-zA-Z][\w-]*(?:\.[\w-]+)+)'/g;
    const missing: string[] = [];
    let referenced = 0;
    for (const [file, source] of Object.entries(sources)) {
      for (const match of source.matchAll(pattern)) {
        referenced += 1;
        if (!keys.has(match[1]!)) missing.push(`${file}: ${match[1]}`);
      }
    }
    expect(missing).toEqual([]);
    expect(referenced).toBeGreaterThan(100);
  });

  it('defines the dynamically built key families', () => {
    const expected: string[] = [];
    for (const id of ['jira', 'app', 'api', 'skill', 'agent', 'run-skill']) {
      expected.push(`quickActions.${id}.label`, `quickActions.${id}.template`);
    }
    expect(expected.filter((key) => !keys.has(key))).toEqual([]);
  });

  it('interpolates parameters and leaves unknown placeholders visible', () => {
    expect(t('common.phase', { n: 2 })).toBe('FAZ 2');
    expect(t('common.phase')).toBe('FAZ {n}');
    expect(t('composer.counter', { count: '19.000', max: '20.000' })).toBe('19.000 / 20.000');
  });

  it('renders the key itself when a message is missing, never an empty string', () => {
    expect(t('does.not.exist' as MessageKey)).toBe('does.not.exist');
  });

  it('uses the same parameters wherever a message is interpolated', () => {
    const params = (value: string) =>
      [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
    for (const [name, messages] of Object.entries(locales)) {
      const flat = flattenMessages(messages);
      for (const key of keys)
        expect(params(flat[key] ?? ''), `${name}:${key}`).toEqual(params(reference[key]!));
    }
  });
});
