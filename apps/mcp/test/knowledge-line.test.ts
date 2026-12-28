import { describe, expect, it } from 'vitest';
import { knowledgeLine } from '../src/report.js';

describe('K-359: rapordaki bilgi ayarı satırı', () => {
  it('seçili bankaları, kipi ve ayarın kaynağını yazar; kayıt yoksa boştur', () => {
    const settings = { enabled: true, privacyMode: 'company_allowed', banks: ['a-bank', 'b<bank'] };
    const own = knowledgeLine({ settings, inherited: false });
    expect(own).toContain('a-bank, b&lt;bank · company_allowed');
    expect(own).toContain('konuşmaya özel');
    const all = knowledgeLine({ settings: { ...settings, banks: [] }, inherited: true });
    expect(all).toContain('izinli bütün bankalar');
    expect(all).toContain('genel ayar');
    expect(knowledgeLine({ settings: { ...settings, enabled: false }, inherited: true })).toContain(
      'kapalı',
    );
    expect(knowledgeLine(null)).toBe('');
    expect(knowledgeLine(undefined)).toBe('');
  });
});
