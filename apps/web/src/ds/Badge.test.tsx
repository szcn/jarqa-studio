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

  it('tells identifiers from words', () => {
    for (const id of ['web-ui', 'api_test', 'skill.save', 'a/b', 'x:1'])
      expect(MACHINE_ID.test(id)).toBe(true);
    for (const word of ['bitti', 'girdi', 'İptal', 'yanıt bekliyor', 'GET', '-a', 'a-'])
      expect(MACHINE_ID.test(word)).toBe(false);
  });
});
