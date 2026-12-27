import { describe, expect, it } from 'vitest';
import {
  isValidCardNumber,
  isValidIban,
  isValidTckn,
  maskPersonalData,
  PersonMasker,
} from '../src/jira/pii.ts';
import { adfToText, fieldToText, sanitizeJiraText } from '../src/jira/text.ts';

/** K-116: personal data in Jira text is masked on import, whatever the content policy. */
describe('Kişisel veri maskelemesi (K-116)', () => {
  const masked = (text: string): string => maskPersonalData(text).text;

  it('Türk cep ve sabit telefonları', () => {
    for (const phone of [
      '0532 123 45 67',
      '05321234567',
      '+90 532 123 45 67',
      '+905321234567',
      '0090 532 123 45 67',
      '+90 (212) 555 12 34',
      '(0212) 555 12 34',
      '0212 555 1234',
      '0 312 444-55-66',
      '532 123 45 67',
      '(532) 123-4567',
      '532-123-4567',
    ])
      expect(masked(`Ara: ${phone}.`), phone).toBe('Ara: [maskeli:telefon].');
  });

  it('Türk plakaları (boşluklu, bitişik, tireli; 1–3 harf)', () => {
    for (const plate of [
      '34 ABC 123',
      '34ABC123',
      '06 A 1234',
      '06A1234',
      '35 AB 1234',
      '81 Z 12345',
      '01-AB-123',
    ])
      expect(masked(`Araç ${plate} otoparkta`), plate).toBe('Araç [maskeli:plaka] otoparkta');
  });

  it('TCKN yalnız sağlama haneleri tutarsa', () => {
    expect(isValidTckn('10000000146')).toBe(true);
    expect(isValidTckn('12345678950')).toBe(true);
    expect(isValidTckn('12345678901')).toBe(false);
    expect(isValidTckn('02345678950')).toBe(false);
    expect(masked('TCKN: 10000000146')).toBe('TCKN: [maskeli:tckn]');
    expect(masked('TCKN 12345678950 kayıtlı')).toBe('TCKN [maskeli:tckn] kayıtlı');
    // Eleven digits that fail the check are an id, not a TCKN.
    expect(masked('sipariş 12345678901')).toBe('sipariş 12345678901');
  });

  it('IBAN (TR ve diğer ülkeler) yalnız mod 97 tutarsa', () => {
    expect(isValidIban('TR330006100519786457841326')).toBe(true);
    expect(isValidIban('TR330006100519786457841327')).toBe(false);
    expect(isValidIban('DE89370400440532013000')).toBe(true);
    expect(isValidIban('GB82WEST12345698765432')).toBe(true);
    expect(masked('IBAN: TR33 0006 1005 1978 6457 8413 26')).toBe('IBAN: [maskeli:iban]');
    expect(masked('TR330006100519786457841326 hesabı')).toBe('[maskeli:iban] hesabı');
    expect(masked('DE89 3704 0044 0532 0130 00')).toBe('[maskeli:iban]');
    expect(masked('GB82WEST12345698765432')).toBe('[maskeli:iban]');
    expect(masked('TR330006100519786457841327')).toBe('TR330006100519786457841327');
  });

  it('yanlış pozitif yok: tarih, sürüm, fiyat, kayıt anahtarı, kimlik, port, birim', () => {
    for (const text of [
      'Tarih 2026-12-19, 19.12.2026, 19/12/2026 14:30, 2026-12-19T09:00:00.000+0000',
      'sürüm 1.2.3, v2.10.0, 2026.12, 10.0.12345678901',
      'fiyat 1.250,00 TL, 12.345.678,90 TL, ₺532,50, 5.320 TL, 532,123 adet',
      'MOB-1245, DEMO-12345678901, AC-1a2b3c4d5e, Q-0123456789',
      'kimlik 12345678901234, istek 1734567890123, sipariş 20261219001, hesap 0123456789',
      'port 8901, 16 GB 512, 10 MB 1024, HTTP 200, 3 ürün %10 indirim, 1 TL 100',
      'uuid 0b6c1f5e-3a3d-4c8e-9a51-2f2d3c4b5a69, sha 5321234567abcdef',
    ])
      expect(maskPersonalData(text)).toEqual({ text, count: 0 });
  });

  it('kişi: yapılandırılmış ad aynı okuma içinde aynı belirteç; serbest metinde de maskelenir', () => {
    const people = new PersonMasker('baglanti\nDEMO-1');
    const a = people.token('Ayşe Test');
    expect(a).toMatch(/^Kişi-[0-9a-f]{6}$/);
    expect(people.token('@ayşe  test')).toBe(a);
    expect(people.token('Mehmet Öz')).not.toBe(a);
    // Another issue (salt): another token; the token is not a cross-issue identifier.
    expect(new PersonMasker('baglanti\nDEMO-2').token('Ayşe Test')).not.toBe(a);
    const out = sanitizeJiraText('Ayşe Test onayladı; AYŞE TEST yazdı; Ayşe tek başına', 1000, {
      people,
    });
    expect(out.text).toBe(`${a} onayladı; ${a} yazdı; Ayşe tek başına`);
    expect(out.redactions).toBe(2);
  });

  it('ADF bahsetmesi ve kullanıcı nesnesi kişi olur; görünen ad kalmaz', () => {
    const people = new PersonMasker('c\nK-1');
    const text = adfToText(
      {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Soru: ' },
              { type: 'mention', attrs: { id: 'abc', text: '@Ali Veli' } },
            ],
          },
        ],
      },
      people,
    );
    expect(text).toBe(`Soru: @${people.token('Ali Veli')}`);
    expect(text).not.toContain('Ali');
    expect(fieldToText({ accountId: 'x', displayName: 'Ali Veli' }, 'adf', 0, people)).toBe(
      people.token('Ali Veli'),
    );
    expect(fieldToText({ accountId: 'x', displayName: 'Ali Veli' }, 'adf')).toBe('[maskeli:kişi]');
  });

  it('sanitizeJiraText hepsini sayar; e-posta belirteci de [maskeli:…]', () => {
    const out = sanitizeJiraText(
      'Müşteri ali@ornek.com, tel 0532 123 45 67, plaka 34 ABC 123, TCKN 10000000146, IBAN TR330006100519786457841326. Sürüm 1.2.3, 19.12.2026.',
      2000,
    );
    expect(out.text).toBe(
      'Müşteri [maskeli:e-posta], tel [maskeli:telefon], plaka [maskeli:plaka], TCKN [maskeli:tckn], IBAN [maskeli:iban]. Sürüm 1.2.3, 19.12.2026.',
    );
    expect(out.redactions).toBe(5);
    // Masking twice changes nothing and counts nothing new.
    expect(sanitizeJiraText(out.text, 2000)).toMatchObject({ text: out.text, redactions: 0 });
  });

  it('kötü niyetli uzun girdi doğrusal kalır', () => {
    const hostile = `${'0532 '.repeat(50_000)}${'34 A'.repeat(50_000)}${'TR33 '.repeat(50_000)}${'4111 '.repeat(50_000)}${'4111-'.repeat(50_000)}${'tr33-'.repeat(50_000)}${'100 000 '.repeat(30_000)}${'parolası '.repeat(30_000)}${'a [at] b [dot] '.repeat(20_000)}`;
    const started = performance.now();
    sanitizeJiraText(hostile, 20_000);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

/** FAZ 7.1 G-03: the gaps of K-116's patterns (cards, IBAN / TCKN variants, Turkish password phrases). */
describe('Kişisel veri maskelemesi boşlukları (G-03)', () => {
  const masked = (text: string): string => maskPersonalData(text).text;
  const clean = (text: string): string => sanitizeJiraText(text, 2000).text;

  it('kart numarası yalnız Luhn ve kart öneki tutarsa; bitişik, boşluklu, tireli', () => {
    expect(isValidCardNumber('4111111111111111')).toBe(true);
    expect(isValidCardNumber('5555555555554444')).toBe(true);
    expect(isValidCardNumber('378282246310005')).toBe(true);
    expect(isValidCardNumber('9792030000000000')).toBe(true);
    expect(isValidCardNumber('4111111111111112')).toBe(false);
    // Luhn holds but no card scheme starts with 1 (ids, ms timestamps).
    expect(isValidCardNumber('1234567890123452')).toBe(false);
    expect(isValidCardNumber('411111111111')).toBe(false);
    for (const card of [
      '4111 1111 1111 1111',
      '4111-1111-1111-1111',
      '4111111111111111',
      '5555 5555 5555 4444',
      '2221 0000 0000 0009',
      '3782 822463 10005',
      '378282246310005',
      '6011 1111 1111 1117',
      '9792 0300 0000 0000',
    ])
      expect(masked(`Kart: ${card}.`), card).toBe('Kart: [maskeli:kart].');
    // A number written after the card stays; the card is still masked.
    expect(masked('kart 4111 1111 1111 1111 2026 sonuna dek')).toBe(
      'kart [maskeli:kart] 2026 sonuna dek',
    );
    expect(clean('Ödeme 4111-1111-1111-1111 ile denendi')).toBe('Ödeme [maskeli:kart] ile denendi');
    expect(sanitizeJiraText('kart 4111 1111 1111 1111', 2000).redactions).toBe(1);
  });

  it('IBAN küçük harfli, tireli, boşluklu; ardından gelen sözcük IBAN sayılmaz', () => {
    for (const iban of [
      'tr33 0006 1005 1978 6457 8413 26',
      'tr330006100519786457841326',
      'TR33-0006-1005-1978-6457-8413-26',
      'de89-3704-0044-0532-0130-00',
      'gb82 west 1234 5698 7654 32',
    ])
      expect(masked(`IBAN ${iban} hesabı`), iban).toBe('IBAN [maskeli:iban] hesabı');
    // A 16-character IBAN ends on a full group: the next word is not part of it.
    expect(masked('BE68 5390 0754 7034 test hesabı')).toBe('[maskeli:iban] test hesabı');
    expect(masked('tr33-0006-1005-1978-6457-8413-27')).toBe('tr33-0006-1005-1978-6457-8413-27');
  });

  it('TCKN 3-3-3-2 gruplu (boşluk ya da tire) yalnız sağlama tutarsa', () => {
    expect(masked('TCKN 100 000 001 46 kayıtlı')).toBe('TCKN [maskeli:tckn] kayıtlı');
    expect(masked('TCKN 123-456-789-50')).toBe('TCKN [maskeli:tckn]');
    expect(masked('TCKN 123 456 789 01')).toBe('TCKN 123 456 789 01');
    // Mixed separators or a longer run are not a TCKN.
    expect(masked('no 100 000-001 46')).toBe('no 100 000-001 46');
    expect(masked('seri 100 000 001 46 7')).toBe('seri 100 000 001 46 7');
  });

  it('plaka tek küçük harfle (iki yanı ayrık); küçük harfli 2–3 harf plaka sayılmaz', () => {
    for (const plate of ['06 a 1234', '34 b 12345', '35-c-1234'])
      expect(masked(`Araç ${plate} otoparkta`), plate).toBe('Araç [maskeli:plaka] otoparkta');
    for (const text of [
      '25 en 100 kayıt',
      '50 ve 1000 adet',
      '12 ile 150 arası',
      'git 34abc12',
      '06a1234',
    ])
      expect(masked(text), text).toBe(text);
    // A rejected candidate does not hide the plate after it.
    expect(masked('12 ve 34 ABC 123')).toBe('12 ve [maskeli:plaka]');
  });

  it('Türkçe ekli parola ve şifre ifadeleri; açıklama sözcükleri kalır', () => {
    for (const [text, expected] of [
      ['parolası Gizli123! idi', 'parolası •••••• idi'],
      ['Parolası: Gizli123!', 'Parolası: ••••••'],
      ['parolam Gizli123!', 'parolam ••••••'],
      ['parolanızı Gizli123 yapın', 'parolanızı •••••• yapın'],
      ['şifresi Gizli123', 'şifresi ••••••'],
      ['ŞİFRESİ Gizli123', 'ŞİFRESİ ••••••'],
      ['şifrem gizli1234', 'şifrem ••••••'],
      ['şifremi qwerty12 yaptım', 'şifremi •••••• yaptım'],
      ['sifresi Gizli123', 'sifresi ••••••'],
      ['kullanıcı admin parolası admin', 'kullanıcı admin parolası ••••••'],
      ['şifre olarak qwerty kullanılır', 'şifre olarak •••••• kullanılır'],
      ['password hunter2x', 'password ••••••'],
    ] as const)
      expect(clean(text), text).toBe(expected);
    for (const text of [
      'parola alanı boş bırakılınca uyarı çıkar',
      'şifre sıfırlama ekranı açılır',
      'şifresi değiştirilmeli',
      'parolası yanlış girilince hata verir',
      'şifremi unuttum bağlantısı',
      'Parola en az 8 karakter olmalıdır',
      'şifre kuralı: en az 8 karakter',
      'password reset akışı',
      'pass oranı %95',
    ])
      expect(clean(text), text).toBe(text);
  });

  it('yazıyla e-posta: [at] / (at), [dot] ya da nokta', () => {
    expect(clean('ali [at] firma [dot] com yazdı')).toBe('[maskeli:e-posta] yazdı');
    expect(clean('ali.veli(at)firma.com.tr')).toBe('[maskeli:e-posta]');
    expect(clean('ALI [AT] FIRMA [DOT] COM')).toBe('[maskeli:e-posta]');
    expect(clean('toplantı [at] 14:00')).toBe('toplantı [at] 14:00');
  });

  it('yanlış pozitif yok: sıradan sayılar, tarihler, anahtarlar, sürümler, fiyatlar, kimlikler', () => {
    for (const text of [
      'sipariş 1234567890123456, istek 1734567890123, kimlik 4000123456789010',
      'kart son 4 hane 1111, tutar 4111 TL, 4.111,11 TL, ₺4111',
      'sayılar 1000 2000 3000 4000 5000, adet 1 250 000',
      'Tarih 2026-12-19 14:30, 19.12.2026, 2026 12 19',
      'MOB-1245, DEMO-4111111111111111, AC-4111-1111-1111-1111',
      'sürüm 4.1.11, v4111.1111.1111.1111, 10.4111111111111111',
      'commit ab12cd34ef56ab78cd90ef, sha 34abc12, uuid 0b6c1f5e-3a3d-4c8e-9a51-2f2d3c4b5a69',
      'test0123 4567 8901 2345, ab12 kodu',
    ])
      expect(maskPersonalData(text), text).toEqual({ text, count: 0 });
  });

  it('maskeli metin ikinci kez temizlenince değişmez, yeni sayım olmaz', () => {
    const out = sanitizeJiraText(
      'kart 4111 1111 1111 1111, iban tr33-0006-1005-1978-6457-8413-26, tckn 100 000 001 46, parolası Gizli123!, araç 06 a 1234, ali [at] firma [dot] com',
      2000,
    );
    expect(out.text).toBe(
      'kart [maskeli:kart], iban [maskeli:iban], tckn [maskeli:tckn], parolası ••••••, araç [maskeli:plaka], [maskeli:e-posta]',
    );
    expect(out.redactions).toBe(6);
    expect(sanitizeJiraText(out.text, 2000)).toMatchObject({ text: out.text, redactions: 0 });
  });
});
