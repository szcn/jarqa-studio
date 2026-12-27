import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { t } from '../i18n';
import { GuardsSetting } from './GuardsSetting';

describe('GuardsSetting', () => {
  it('korumalar kapalıyken uyarı tonunda skill-kipi bilgisini gösterir', () => {
    render(<GuardsSetting guards="off" />);
    const badge = screen.getByTestId('settings-guards');
    expect(badge.getAttribute('data-guards')).toBe('off');
    expect(screen.getByText(t('topbar.guards.off'))).toBeTruthy();
    expect(screen.getByText(t('topbar.guards.offHint'))).toBeTruthy();
  });

  it('korumalar açıkken açık durumu gösterir', () => {
    render(<GuardsSetting guards="on" />);
    expect(screen.getByTestId('settings-guards').getAttribute('data-guards')).toBe('on');
    expect(screen.getByText(t('topbar.guards.onHint'))).toBeTruthy();
  });

  it('durum bilinmiyorken (null) hiçbir şey çizmez', () => {
    const { container } = render(<GuardsSetting guards={null} />);
    expect(screen.queryByTestId('settings-guards')).toBeNull();
    expect(container.firstChild).toBeNull();
  });
});
