/**
 * FAZ 7.1 PII leftovers (K-137):
 *  - a password named with a qualifier word ("parola değeri: X", "password value: X") is masked,
 *    in Jira text, in the export sanitiser and in provider output;
 *  - payment card numbers (Luhn-checked) are masked outside Jira text too: run/report exports
 *    (`reports/sanitize.ts`) and provider output (`providers/redact.ts`).
 */
import { describe, expect, it } from 'vitest';
import { sanitizeJiraText } from '../src/jira/text.ts';
import { maskCardNumbers } from '../src/jira/pii.ts';
import { redact } from '../src/providers/redact.ts';
import { sanitizeDeep, sanitizeText } from '../src/reports/sanitize.ts';

const jira = (text: string): string => sanitizeJiraText(text, 10_000).text;

describe('password with a qualifier word', () => {
  for (const text of [
    'parola değeri: Gizli123',
    'Parola değeri = Gizli123',
    'şifre değeri: Gizli123',
    'sifre degeri: Gizli123',
    'password value: Gizli123',
  ])
    it(`masks the value in "${text}"`, () => {
      expect(jira(text)).not.toContain('Gizli123');
      expect(sanitizeText(text)).not.toContain('Gizli123');
      expect(redact(text)).not.toContain('Gizli123');
    });

  it('masks "parola değeri X" in Jira text, where a space alone separates a password', () => {
    expect(jira('parola değeri Gizli123')).toBe('parola değeri ••••••');
  });

  it('keeps the qualifier and prose readable', () => {
    expect(jira('parola değeri: Gizli123')).toBe('parola değeri: ••••••');
    expect(sanitizeText('parola değeri: Gizli123')).toBe('parola değeri: ••••••');
    expect(jira('parola değeri boş bırakılamaz')).toBe('parola değeri boş bırakılamaz');
    expect(jira('parola alanı boş')).toBe('parola alanı boş');
  });
});

describe('card numbers outside Jira text', () => {
  const cards = [
    '4111 1111 1111 1111',
    '4111-1111-1111-1111',
    '4111111111111111',
    '3782-822463-10005',
  ];

  for (const card of cards)
    it(`masks ${card} in exports and provider output`, () => {
      expect(sanitizeText(`kart ${card} ile ödendi`)).toBe('kart [maskeli:kart] ile ödendi');
      expect(redact(`kart ${card} ile ödendi`)).toBe('kart [maskeli:kart] ile ödendi');
    });

  it('masks a card typed into a recorded step and a response body', () => {
    const out = sanitizeDeep({
      steps: [{ action: 'fill', target: { label: 'Kart no' }, value: '4111 1111 1111 1111' }],
      body: '{"pan":"5555555555554444","order":"1234567890123"}',
    });
    expect(JSON.stringify(out)).not.toMatch(/4111|5555555555554444/);
    expect(JSON.stringify(out)).toContain('1234567890123');
  });

  it('does not take ids that fail Luhn or do not start like a card', () => {
    for (const text of ['sipariş 4111 1111 1111 1112', 'id 1234567890123456', '2026-12-20 10:00'])
      expect(sanitizeText(text)).toBe(text);
    expect(maskCardNumbers('4111111111111111 ve 4111111111111112').count).toBe(1);
  });
});
