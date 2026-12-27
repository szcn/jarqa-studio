import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { t } from '../i18n';
import { IdentityRequired } from './IdentityRequired';

describe('IdentityRequired', () => {
  it('explains that the person must sign in through company SSO', () => {
    render(<IdentityRequired />);
    expect(screen.getByTestId('identity-required')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(
      t('deployment.identityRequiredTitle'),
    );
    expect(screen.getByText(t('deployment.identityRequiredBody'))).toBeTruthy();
  });
});
