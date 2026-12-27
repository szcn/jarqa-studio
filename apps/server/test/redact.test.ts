import { homedir } from 'node:os';
import { describe, expect, it } from 'vitest';
import {
  fitHistory,
  promptWithHistory,
  RECONSTRUCTION_MAX_CHARS,
} from '../src/providers/history.ts';
import { API_KEY_PATTERN } from '../src/providers/keychain.ts';
import { redact } from '../src/providers/redact.ts';
import type { TurnHistoryItem } from '../src/providers/types.ts';

describe('redact', () => {
  it('removes Anthropic API keys', () => {
    const key = 'sk-ant-api03-AbCdEf0123456789_-AbCdEf0123456789';
    const out = redact(`request failed for key ${key}, try again`);
    expect(out).not.toContain(key);
    expect(out).not.toContain('AbCdEf0123456789');
    expect(out).toBe('request failed for key sk-ant-***, try again');
    expect(redact(`"x-api-key":"${key}"`)).not.toContain('AbCdEf');
    expect(redact(`${key}${key}`)).not.toContain('AbCdEf');
  });

  it('removes Bearer and Basic credentials', () => {
    for (const text of [
      'Authorization: Bearer abcDEF123456.ghi-jkl_mno',
      'authorization: bearer abcDEF123456.ghi-jkl_mno',
      'header was "Bearer abcDEF123456.ghi-jkl_mno"',
      'Proxy-Authorization: Basic dXNlcjpwYXNzd29yZA==',
    ]) {
      const out = redact(text);
      expect(out, text).not.toMatch(/abcDEF123456|dXNlcjpwYXNz/);
      expect(out, text).toContain('***');
    }
  });

  it('removes JSON Web Tokens', () => {
    const jwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const out = redact(`session ${jwt} expired`);
    expect(out).toBe('session *** expired');
  });

  it('removes e-mail addresses', () => {
    const out = redact('Logged in as ada.lovelace+test@example.co.uk (org: x)');
    expect(out).toBe('Logged in as <e-posta> (org: x)');
  });

  it('removes values of secret-looking assignments', () => {
    const cases: Array<[string, string]> = [
      ['password=hunter2hunter2', 'hunter2'],
      ['PASSWORD: "correct-horse-battery"', 'correct-horse'],
      ['api_key=abcdef123456', 'abcdef123456'],
      ['apiKey: abcdef123456', 'abcdef123456'],
      ['api-key = abcdef123456', 'abcdef123456'],
      ['token=abcdef123456&x=1', 'abcdef123456'],
      ["secret: 'abcdef123456'", 'abcdef123456'],
      ['{"password":"abcdef123456"}', 'abcdef123456'],
    ];
    for (const [text, secret] of cases) {
      const out = redact(text);
      expect(out, text).not.toContain(secret);
      expect(out, text).toContain('***');
    }
    expect(redact('password=hunter2hunter2 next')).toBe('password=*** next');
  });

  it('shortens the home directory', () => {
    const home = homedir();
    const out = redact(`ENOENT: ${home}/.claude/session.json and ${home}/x`);
    expect(out).not.toContain(home);
    expect(out).toBe('ENOENT: ~/.claude/session.json and ~/x');
  });

  it('collapses whitespace and bounds the length', () => {
    expect(redact('  a\n\n b\t c  ')).toBe('a b c');
    const long = redact('x'.repeat(5000));
    expect(long).toHaveLength(1000);
    expect(long.endsWith('…')).toBe(true);
    expect(redact('x'.repeat(1000))).toBe('x'.repeat(1000));
    const short = redact('y'.repeat(50), 10);
    expect(short).toBe('y'.repeat(9) + '…');
  });

  it('does not reveal a secret that the length cap cuts in half', () => {
    const key = `sk-ant-${'K'.repeat(40)}`;
    const out = redact(`${'x'.repeat(990)} ${key}`);
    expect(out).toHaveLength(1000);
    expect(out).not.toContain('KKKK');
  });

  it('leaves ordinary text alone', () => {
    const text = 'Claude Code 2.1.0 yanıt vermedi (exit 1). Tekrar deneyin.';
    expect(redact(text)).toBe(text);
    expect(redact('')).toBe('');
  });
});

describe('API key format', () => {
  it('accepts only the characters a key uses, 20 to 500 of them', () => {
    expect(API_KEY_PATTERN.test('sk-ant-api03-AbCdEf_0123456789')).toBe(true);
    expect(API_KEY_PATTERN.test('a'.repeat(20))).toBe(true);
    expect(API_KEY_PATTERN.test('a'.repeat(500))).toBe(true);
    for (const bad of [
      'a'.repeat(19),
      'a'.repeat(501),
      'sk-ant-key with spaces 12345',
      'sk-ant-key\nadd-generic-password',
      'sk-ant-key;rm-rf-12345678901',
      'sk-ant-"quoted"-1234567890123',
      'sk-ant-ğüşiöç-12345678901234',
    ])
      expect(API_KEY_PATTERN.test(bad), bad).toBe(false);
  });
});

const h = (role: TurnHistoryItem['role'], text: string): TurnHistoryItem => ({ role, text });

describe('fitHistory', () => {
  it('keeps everything, in order, when it fits', () => {
    const history = [h('user', 'bir'), h('assistant', 'iki'), h('user', 'üç')];
    expect(fitHistory(history)).toEqual({ items: history, truncated: false });
    expect(fitHistory([])).toEqual({ items: [], truncated: false });
    expect(fitHistory(history, 9)).toEqual({ items: history, truncated: false });
  });

  it('drops the oldest turns first and says so', () => {
    const history = [h('user', 'aaaa'), h('assistant', 'bbbb'), h('user', 'cccc')];
    expect(fitHistory(history, 11)).toEqual({ items: history.slice(1), truncated: true });
    expect(fitHistory(history, 8)).toEqual({ items: history.slice(1), truncated: true });
    expect(fitHistory(history, 7)).toEqual({ items: history.slice(2), truncated: true });
    expect(fitHistory(history, 3)).toEqual({ items: [], truncated: true });
  });

  it('never skips over a turn to keep an older one', () => {
    const history = [h('user', 'a'), h('assistant', 'b'.repeat(50)), h('user', 'c')];
    // The middle turn does not fit; keeping "a" without it would distort the conversation.
    expect(fitHistory(history, 10)).toEqual({ items: [h('user', 'c')], truncated: true });
  });

  it('ignores blank items', () => {
    const history = [h('user', 'bir'), h('assistant', '   '), h('assistant', ''), h('user', 'iki')];
    expect(fitHistory(history)).toEqual({
      items: [h('user', 'bir'), h('user', 'iki')],
      truncated: false,
    });
  });

  it('does not modify its input', () => {
    const history = [h('user', 'aaaa'), h('assistant', 'bbbb')];
    const copy = structuredClone(history);
    fitHistory(history, 4);
    expect(history).toEqual(copy);
  });
});

describe('promptWithHistory', () => {
  it('returns the prompt unchanged when there is no usable history', () => {
    expect(promptWithHistory([], 'yalnız bu')).toBe('yalnız bu');
    expect(promptWithHistory([h('assistant', '  ')], 'yalnız bu')).toBe('yalnız bu');
  });

  it('puts the earlier turns, oldest first, before the new message', () => {
    const out = promptWithHistory(
      [h('user', 'İLK-SORU'), h('assistant', 'İLK-YANIT'), h('user', 'İKİNCİ-SORU')],
      'YENİ-İLETİ',
    );
    const order = ['İLK-SORU', 'İLK-YANIT', 'İKİNCİ-SORU', 'YENİ-İLETİ'].map((s) => out.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(out.endsWith('YENİ-İLETİ')).toBe(true);
    expect(out).toContain('<kullanici>\nİLK-SORU\n</kullanici>');
    expect(out).toContain('<asistan>\nİLK-YANIT\n</asistan>');
    expect(out.indexOf('<onceki_konusma>')).toBeLessThan(out.indexOf('İLK-SORU'));
    expect(out.indexOf('</onceki_konusma>')).toBeGreaterThan(out.indexOf('İKİNCİ-SORU'));
    expect(out).not.toContain('sığmadığı için çıkarıldı');
    expect(out).not.toMatch(/\n\n\n/);
  });

  it('drops the oldest turns of an oversized history and tells the model', () => {
    const big = 'x'.repeat(RECONSTRUCTION_MAX_CHARS - 10);
    const out = promptWithHistory(
      [h('user', 'EN-ESKİ-SORU'), h('assistant', big), h('user', 'SON-SORU')],
      'YENİ',
    );
    expect(out).not.toContain('EN-ESKİ-SORU');
    expect(out).toContain('SON-SORU');
    expect(out).toContain('sığmadığı için çıkarıldı');
    expect(out.endsWith('YENİ')).toBe(true);
  });
});
