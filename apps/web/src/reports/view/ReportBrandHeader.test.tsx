import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { BrandOrganisation } from '@studio/contracts';
import { t } from '../../i18n';
import { ReportBrandHeader } from './ReportBrandHeader';

/** A made-up logo: a tiny SVG as the server would send it (a data: picture). */
const LOGO = `data:image/svg+xml;base64,${btoa(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 24"><rect width="120" height="24" fill="#246"/></svg>',
)}`;
const organisation = (name: string | null) => BrandOrganisation.parse({ name, logo: LOGO });

describe('the report header: JARQA on the left, the organisation on the right', () => {
  it('shows the JARQA mark and name first, then the organisation logo with its name as text', () => {
    render(<ReportBrandHeader organisation={organisation('Örnek A.Ş.')} />);
    const header = screen.getByTestId('report-brand');
    const [left, right] = [...header.children];
    expect(header.children).toHaveLength(2);
    expect(left!.getAttribute('data-testid')).toBe('report-brand-jarqa');
    expect(left!.querySelector('svg')).not.toBeNull();
    expect(left!.textContent).toBe('JARQA Studio');
    const logo = within(header).getByRole('img', { name: 'Örnek A.Ş.' });
    expect(logo).toBe(right);
    expect(logo.getAttribute('src')).toBe(LOGO);
    expect(logo.getAttribute('data-testid')).toBe('report-brand-organisation');
  });

  it('reads a general text when the organisation has no configured name', () => {
    render(<ReportBrandHeader organisation={organisation(null)} />);
    expect(t('report.brand.organisationLogo')).toBe('Kurum logosu');
    expect(screen.getByRole('img', { name: 'Kurum logosu' }).getAttribute('src')).toBe(LOGO);
  });

  it('leaves the right side empty without an organisation logo', () => {
    render(<ReportBrandHeader organisation={null} />);
    const header = screen.getByTestId('report-brand');
    expect(header.children).toHaveLength(1);
    expect(screen.getByTestId('report-brand-jarqa').textContent).toBe('JARQA Studio');
    expect(screen.queryByTestId('report-brand-organisation')).toBeNull();
    expect(within(header).queryByRole('img')).toBeNull();
  });
});
