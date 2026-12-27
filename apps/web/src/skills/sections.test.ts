import { describe, expect, it } from 'vitest';
import { bulletItems, withBullet, withoutBullet } from './sections';

describe('bulletItems', () => {
  it('reads a flat list, joining indented continuation lines to their item', () => {
    expect(bulletItems('- bir\n- iki\n  devamı\n\n* üç\n')?.map((item) => item.text)).toEqual([
      'bir',
      'iki\ndevamı',
      'üç',
    ]);
  });

  it('is null for anything that is not only a list, and empty for an empty body', () => {
    expect(bulletItems('Bir paragraf.\n- madde\n')).toBeNull();
    expect(bulletItems('- madde\n\n### Alt başlık\n')).toBeNull();
    expect(bulletItems('\n')).toEqual([]);
  });
});

describe('withBullet / withoutBullet', () => {
  it('appends one item and leaves the existing lines byte for byte', () => {
    const body = '- Yürütülmemiş senaryo "tasarlandı" olarak işaretlenir.\n';
    expect(withBullet(body, '  Yeni   kural. ')).toBe(
      '- Yürütülmemiş senaryo "tasarlandı" olarak işaretlenir.\n- Yeni kural.',
    );
  });

  it('keeps the marker the list already uses and starts a list in an empty body', () => {
    expect(withBullet('* bir\n', 'iki')).toBe('* bir\n* iki');
    expect(withBullet('', 'ilk')).toBe('- ilk');
  });

  it('removes one item together with its continuation lines', () => {
    expect(withoutBullet('- bir\n- iki\n  devamı\n- üç', 1)).toBe('- bir\n- üç');
    expect(withoutBullet('- bir', 4)).toBe('- bir');
  });
});
