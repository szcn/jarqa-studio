/**
 * K-463 (1): a conversation's automatic title does not carry whole addresses. An address in
 * brackets goes with its brackets, a leading "ADDRESS adresindeki" goes, what remains is the
 * host name only. Everything else about the title (first line, 60 characters, "…") stays.
 */
import { describe, expect, it } from 'vitest';
import { MESSAGE_TEXT_MAX } from '@studio/contracts';
import { deriveTitle } from '../src/conversations/engine.ts';

describe('K-463: addresses in a derived title', () => {
  it('drops an address in brackets together with its brackets', () => {
    expect(deriveTitle('Yeni yönetim panelini (https://test-admin-ui.example.com) gez')).toBe(
      'Yeni yönetim panelini gez',
    );
    // No space is left before the full stop, no double space in the middle.
    expect(deriveTitle('Ortam: portal test (https://test.example.com). Bu bir TEST.')).toBe(
      'Ortam: portal test. Bu bir TEST.',
    );
    expect(deriveTitle('Portal ( https://example.com/a?b=1 ) açılıyor mu')).toBe(
      'Portal açılıyor mu',
    );
    expect(deriveTitle('Portal <https://example.com/> açılıyor mu')).toBe('Portal açılıyor mu');
    expect(deriveTitle('(https://example.com) Portal girişini dene')).toBe('Portal girişini dene');
  });

  it('keeps a bracket that says more than the address; the address becomes its host', () => {
    expect(deriveTitle('Portal (test: https://test.example.com/giris) girişini dene')).toBe(
      'Portal (test: test.example.com) girişini dene',
    );
  });

  it('drops a leading "ADDRESS adresindeki / adresinde / adresini"', () => {
    expect(deriveTitle('http://127.0.0.1:8897 adresindeki Örnek Pazar sayfasını test et')).toBe(
      'Örnek Pazar sayfasını test et',
    );
    expect(deriveTitle('https://example.com/panel adresinde Portal girişini dene')).toBe(
      'Portal girişini dene',
    );
    expect(deriveTitle('HTTPS://Example.com Adresini test et')).toBe('test et');
    // Only at the start: in the middle the word stays, the address is its host.
    expect(deriveTitle('Portal için http://127.0.0.1:8897 adresindeki sayfayı test et')).toBe(
      'Portal için 127.0.0.1 adresindeki sayfayı test et',
    );
  });

  it('writes every other address with its host name only', () => {
    expect(deriveTitle('Şunu test et: https://example.com:8443/a/b?c=d#e')).toBe(
      'Şunu test et: example.com',
    );
    expect(deriveTitle('http://localhost:8897/ sayfasını test et')).toBe(
      'localhost sayfasını test et',
    );
    expect(deriveTitle('Önce https://a.example.com/x sonra http://b.example.com:81/y?z=1')).toBe(
      'Önce a.example.com sonra b.example.com',
    );
    // The full stop, comma or question mark after an address belongs to the sentence.
    expect(deriveTitle('Portal şurada: https://example.com/giris.')).toBe(
      'Portal şurada: example.com.',
    );
    expect(deriveTitle('https://a.example.com/, https://b.example.com/ çalışıyor mu?')).toBe(
      'a.example.com, b.example.com çalışıyor mu?',
    );
    expect(deriveTitle('HTTP://EXAMPLE.COM/Panel test et')).toBe('example.com test et');
    expect(deriveTitle('Adres:https://example.com/x, dene')).toBe('Adres:example.com, dene');
    // A Turkish suffix after an apostrophe stays on the host.
    expect(deriveTitle("https://x.example.com/panel'u test et")).toBe("x.example.com'u test et");
    expect(deriveTitle('https://x.example.com’daki Portal')).toBe('x.example.com’daki Portal');
    // A bracket inside a path is part of the address; a sign-in in the address never reaches the title.
    expect(deriveTitle('Bak: https://example.com/a_(b) sayfası')).toBe('Bak: example.com sayfası');
    expect(deriveTitle('https://kisi:Synth-9025@example.com/x aç')).toBe('example.com aç');
    expect(deriveTitle('http://[::1]:8897/x sayfasını test et')).toBe('[::1] sayfasını test et');
  });

  it('reads an address without a scheme only when it is clearly one', () => {
    expect(deriveTitle('127.0.0.1:8897/ilan sayfasını test et')).toBe(
      '127.0.0.1 sayfasını test et',
    );
    expect(deriveTitle('localhost:8897 adresindeki Portal')).toBe('Portal');
    expect(deriveTitle('www.example.com/giris sayfasını test et')).toBe(
      'www.example.com sayfasını test et',
    );
    // Words with dots, files, versions, mail addresses and times are left alone.
    for (const plain of [
      'example.com/giris sayfasını test et',
      'sonuc.json dosyasını oku, sürüm 1.2.3.4',
      'kisi@www.example.com adresine yaz',
      'Saat 12:30 için test.et',
      'Portal: giriş [[SKILL]] (not) <b>',
    ])
      expect(deriveTitle(plain)).toBe(plain);
  });

  it('never leaves the title empty: the host stands', () => {
    expect(deriveTitle('https://test.example.com/panel?x=1')).toBe('test.example.com');
    expect(deriveTitle('(https://example.com/)')).toBe('example.com');
    expect(deriveTitle('http://127.0.0.1:8897 adresini')).toBe('127.0.0.1');
    expect(deriveTitle('<https://example.com>.')).toBe('example.com');
    expect(deriveTitle('')).toBe('Yeni sohbet');
    expect(deriveTitle('  \n  ')).toBe('Yeni sohbet');
  });

  it('cuts at 60 characters after the rules, not before', () => {
    const fits = 'Portal (https://test.example.com/cok/uzun/bir/yol?ve=sorgu) girişini dene';
    expect(fits.length).toBeGreaterThan(60);
    expect(deriveTitle(fits)).toBe('Portal girişini dene');
    const long = `http://127.0.0.1:8897 adresindeki ${'Örnek Pazar '.repeat(8)}sayfası`;
    const title = deriveTitle(long);
    expect(title).toHaveLength(60);
    expect(title).toBe(`${'Örnek Pazar '.repeat(5).trimEnd()}…`);
  });

  it('reads the longest message allowed without holding the server up', () => {
    const started = performance.now();
    expect(deriveTitle(`http://a.b/${')'.repeat(MESSAGE_TEXT_MAX - 11)}`)).toMatch(/^a\.b\)+…$/);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it('leaves text without an address exactly as before', () => {
    expect(deriveTitle('  ABC-123   işini\ttest et  \nikinci satır')).toBe('ABC-123 işini test et');
    expect(deriveTitle('x'.repeat(60))).toBe('x'.repeat(60));
    expect(deriveTitle('x'.repeat(61))).toBe(`${'x'.repeat(59)}…`);
    expect(deriveTitle(`${'x'.repeat(58)}😀 son`)).toBe(`${'x'.repeat(58)}…`);
    expect(deriveTitle('Portal girişi ( not ) , tamam')).toBe('Portal girişi ( not ) , tamam');
  });
});
