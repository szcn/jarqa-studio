import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { CodeBlock } from './CodeBlock';

const labelOf = (label: string) => {
  render(<CodeBlock code="x" label={label} copyLabel="Kopyala" copiedLabel="Kopyalandı" />);
  return screen.getByText(label);
};

describe('CodeBlock: the caption is upper-cased in its own language', () => {
  it('a Turkish caption keeps the page’s language ("BİLDİRİMİ")', () => {
    expect(labelOf('Uygulama bildirimi (JSON)').getAttribute('lang')).toBeNull();
  });

  it.each(['json', 'typescript', 'AGENT.md'])('%s is machine text', (label) => {
    expect(labelOf(label).getAttribute('lang')).toBe('en');
  });
});
