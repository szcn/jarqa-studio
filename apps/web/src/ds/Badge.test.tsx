import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Badge, MACHINE_ID } from './Badge';

describe('Badge (#436)', () => {
  it('marks a machine identifier as English, so upper case keeps its dotless I', () => {
    render(
      <>
        <Badge>ui_test</Badge>
        <Badge>form-validation</Badge>
        <Badge>favori-ui@3</Badge>
        <Badge>taslak</Badge>
        <Badge>Gizli girdi</Badge>
      </>,
    );
    expect(screen.getByText('ui_test').getAttribute('lang')).toBe('en');
    expect(screen.getByText('form-validation').getAttribute('lang')).toBe('en');
    expect(screen.getByText('favori-ui@3').getAttribute('lang')).toBe('en');
    // Turkish words keep the page's language (and its İ).
    expect(screen.getByText('taslak').getAttribute('lang')).toBeNull();
    expect(screen.getByText('Gizli girdi').getAttribute('lang')).toBeNull();
  });

  it('gives a toned badge the tone dot and leaves a plain label without one (K-449)', () => {
    render(
      <>
        <Badge tone="success">Geçti</Badge>
        <Badge tone="neutral">Kapalı</Badge>
        <Badge>yerleşik</Badge>
        <Badge tone="ai" dot={false}>
          12
        </Badge>
        <Badge dot>Sürüm</Badge>
      </>,
    );
    const dotOf = (text: string) => screen.getByText(text).getAttribute('data-dot');
    const classOf = (text: string) => screen.getByText(text).className.split(' ');
    for (const text of ['Geçti', 'Kapalı', 'Sürüm']) {
      expect(dotOf(text)).toBe('true');
      expect(classOf(text)).toContain('pill-dot');
    }
    for (const text of ['yerleşik', '12']) {
      expect(dotOf(text)).toBe('false');
      expect(classOf(text)).not.toContain('pill-dot');
    }
    // A pill: fully rounded, no border, the tone's soft surface with its foreground.
    expect(classOf('Geçti')).toEqual(
      expect.arrayContaining(['rounded-full', 'bg-success-soft', 'text-success', 'font-semibold']),
    );
    expect(classOf('Geçti')).not.toContain('border');
    expect(classOf('12')).toEqual(expect.arrayContaining(['bg-ai-soft', 'text-ai']));
  });

  it('adds nothing to the text or the accessible name: the dot is drawn, not written', () => {
    render(
      <button type="button">
        <Badge tone="failure">Başarısız</Badge>
      </button>,
    );
    const badge = screen.getByText('Başarısız');
    expect(badge.childElementCount).toBe(0);
    expect(badge.textContent).toBe('Başarısız');
    expect(screen.getByRole('button', { name: 'Başarısız' })).toBeTruthy();
  });

  it('shows a label written in lower case in sentence case, by style only', () => {
    render(
      <>
        <Badge>gizli girdi</Badge>
        <Badge>ui_test</Badge>
        <Badge>iOS</Badge>
        <Badge>Yerleşik</Badge>
      </>,
    );
    expect(screen.getByText('gizli girdi').className).toContain('first-letter:uppercase');
    // The text itself is untouched; an identifier and a mixed-case name are not restyled.
    expect(screen.getByText('gizli girdi').textContent).toBe('gizli girdi');
    expect(screen.getByText('ui_test').parentElement?.className).not.toContain('first-letter');
    expect(screen.getByText('iOS').className).not.toContain('first-letter');
    expect(screen.getByText('Yerleşik').className).not.toContain('first-letter');
  });

  it('tells identifiers from words', () => {
    for (const id of ['web-ui', 'api_test', 'skill.save', 'a/b', 'x:1'])
      expect(MACHINE_ID.test(id)).toBe(true);
    for (const word of ['bitti', 'girdi', 'İptal', 'yanıt bekliyor', 'GET', '-a', 'a-'])
      expect(MACHINE_ID.test(word)).toBe(false);
  });
});
