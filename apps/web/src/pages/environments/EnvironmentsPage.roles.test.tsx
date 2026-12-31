import { render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { environmentsApi } from '../../api/environments';
import { ToastProvider, TooltipProvider } from '../../ds';
import { t } from '../../i18n';
import { asRole, resetRole, WRITER_KINDS, type RoleKind } from '../../test/roles';
import { environment } from '../../test/runs';
import EnvironmentsPage from './EnvironmentsPage';

const local = environment('env-1');

function mount(kind: RoleKind, items = [local]) {
  asRole(kind);
  vi.spyOn(environmentsApi, 'list').mockResolvedValue({ items });
  vi.spyOn(environmentsApi, 'secretNames').mockResolvedValue({ names: ['admin_user'] });
  render(
    <TooltipProvider>
      <ToastProvider closeLabel="Kapat">
        <EnvironmentsPage />
      </ToastProvider>
    </TooltipProvider>,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  resetRole();
});

describe('K-429: /environments by role', () => {
  it('the page sentence: a Test mühendisi is told to ask an administrator, not that they approve', async () => {
    mount('tester');
    await screen.findByTestId('environment-row-env-1');
    expect(screen.getByText(t('roles.environmentsDescription'))).toBeTruthy();
    expect(screen.queryByText(t('environments.description'))).toBeNull();
    expect(t('roles.environmentsDescription')).not.toContain('senden onay');
  });

  it.each(WRITER_KINDS)('%s: the page sentence is the one of before', async (kind) => {
    mount(kind);
    await screen.findByTestId('environment-row-env-1');
    expect(screen.getByText(t('environments.description'))).toBeTruthy();
    expect(screen.queryByText(t('roles.environmentsDescription'))).toBeNull();
  });

  it('a Test mühendisi reads the list: no add, edit or delete, one note, the vault read-only', async () => {
    mount('tester');
    const row = await screen.findByTestId('environment-row-env-1');
    expect(row.textContent).toContain(local.name);
    expect(within(row).getByTestId('environment-url').textContent).toBe(local.baseUrl);
    expect(screen.queryByTestId('environment-add')).toBeNull();
    expect(screen.queryByTestId('environment-edit')).toBeNull();
    expect(screen.queryByTestId('environment-remove')).toBeNull();
    const notes = screen.getAllByTestId('shared-read-only');
    expect(notes).toHaveLength(1);
    expect(notes[0]!.textContent).toBe('Değişikliği yönetici yapar.');
    // The vault follows K-427: names, the reason, no control.
    expect((await within(row).findByTestId('vault-entry')).getAttribute('data-name')).toBe(
      'admin_user',
    );
    expect(within(row).getByTestId('vault-read-only')).toBeTruthy();
    expect(within(row).queryByTestId('vault-add')).toBeNull();
    expect(within(row).queryByTestId('vault-entry-change')).toBeNull();
    expect(within(row).queryByTestId('vault-entry-remove')).toBeNull();
  });

  it('a Test mühendisi with no environment yet is not offered to add one', async () => {
    mount('tester', []);
    expect(await screen.findByText(t('environments.emptyTitle'))).toBeTruthy();
    expect(screen.queryByTestId('environment-add')).toBeNull();
    expect(screen.getByTestId('shared-read-only').textContent).toBe('Değişikliği yönetici yapar.');
    expect(screen.queryByText(t('environments.emptyBody'))).toBeNull();
  });

  it.each(WRITER_KINDS)('%s: every control, no note, as before', async (kind) => {
    mount(kind);
    const row = await screen.findByTestId('environment-row-env-1');
    expect(screen.getByTestId('environment-add').textContent).toBe(t('environments.add'));
    expect(within(row).getByTestId('environment-edit')).toBeTruthy();
    expect(within(row).getByTestId('environment-remove')).toBeTruthy();
    expect(await within(row).findByTestId('vault-add')).toBeTruthy();
    expect(within(row).queryByTestId('vault-read-only')).toBeNull();
    expect(screen.queryByTestId('shared-read-only')).toBeNull();
  });

  it.each(WRITER_KINDS)('%s: the empty list offers to add, as before', async (kind) => {
    mount(kind, []);
    expect(await screen.findByTestId('environment-add')).toBeTruthy();
    expect(screen.getByText(t('environments.emptyBody'))).toBeTruthy();
    expect(screen.queryByTestId('shared-read-only')).toBeNull();
  });
});
