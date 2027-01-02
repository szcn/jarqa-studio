import type { AdminKey } from '@studio/contracts';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deploymentApi } from '../api/deployment';
import { ToastProvider } from '../ds';
import { t } from '../i18n';
import { AdminKeySettings } from './AdminKeySettings';

const KEY = 'jsa_' + 'S'.repeat(43);
const key = (over: Partial<AdminKey> = {}): AdminKey => ({
  id: 'a1b2c3d4e5f6',
  scope: 'vault:write',
  createdAt: '2026-12-30T09:00:00.000Z',
  expiresAt: '2027-03-30T09:00:00.000Z',
  lastUsedAt: null,
  revokedAt: null,
  active: true,
  recent: [],
  ...over,
});

function mount() {
  render(
    <ToastProvider closeLabel={t('common.close')}>
      <AdminKeySettings />
    </ToastProvider>,
  );
  return userEvent.setup();
}

afterEach(() => vi.restoreAllMocks());

describe('AdminKeySettings (K-375)', () => {
  it('renders nothing for anybody but an administrator of a shared installation', async () => {
    const get = vi
      .spyOn(deploymentApi, 'adminKeys')
      .mockResolvedValue({ available: false, items: [] });
    const { container } = render(<AdminKeySettings />);
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(container.textContent).toBe('');
  });

  it('issues a key for the chosen time: shown once, gone after "Tamam"', async () => {
    vi.spyOn(deploymentApi, 'adminKeys').mockResolvedValue({ available: true, items: [] });
    const post = vi.spyOn(deploymentApi, 'issueAdminKey').mockResolvedValue({ ...key(), key: KEY });
    const user = mount();
    expect((await screen.findByTestId('admin-key-empty')).textContent).toBe(
      t('settings.adminKey.empty'),
    );
    await user.click(screen.getByTestId('admin-key-days-30'));
    await user.click(screen.getByTestId('admin-key-issue'));
    expect(post).toHaveBeenCalledWith({ scope: 'vault:write', days: 30 });
    expect(((await screen.findByTestId('admin-key-value')) as HTMLInputElement).value).toBe(KEY);
    expect(screen.getByTestId('admin-key-once').textContent).toBe(t('settings.adminKey.once'));
    expect(screen.getAllByTestId('admin-key-row')).toHaveLength(1);
    await user.click(screen.getByTestId('admin-key-done'));
    expect(screen.queryByTestId('admin-key-value')).toBeNull();
    expect(document.body.innerHTML).not.toContain(KEY);
  });

  it('lists what a key did, by name, and revokes it', async () => {
    vi.spyOn(deploymentApi, 'adminKeys').mockResolvedValue({
      available: true,
      items: [
        key({
          lastUsedAt: '2026-12-30T09:30:00.000Z',
          recent: [
            {
              at: '2026-12-30T09:30:00.000Z',
              action: 'created',
              environmentId: '00000000-0000-4000-8000-000000000001',
              environmentName: 'test-ortami',
              name: 'ilan_hesap',
            },
          ],
        }),
      ],
    });
    const remove = vi.spyOn(deploymentApi, 'revokeAdminKey').mockResolvedValue(undefined);
    const user = mount();
    const recent = await screen.findByTestId('admin-key-recent');
    expect(recent.textContent).toContain('ilan_hesap');
    expect(recent.textContent).toContain('test-ortami');
    await user.click(screen.getByTestId('admin-key-revoke'));
    expect(remove).toHaveBeenCalledWith('a1b2c3d4e5f6');
    // The row stays, ended, with what the key did.
    expect((await screen.findByTestId('admin-key-ended')).textContent).toContain(
      t('settings.adminKey.revokedAt', { time: '' }).trim(),
    );
    expect(screen.queryByTestId('admin-key-revoke')).toBeNull();
    expect(screen.getByTestId('admin-key-recent').textContent).toContain('ilan_hesap');
  });

  it('K-398: a key that reads test runs says what it sees; its trail names the runs', async () => {
    const reading = key({
      scope: 'runs:read',
      recent: [
        {
          at: '2026-12-31T09:30:00.000Z',
          action: 'read',
          runId: '00000000-0000-4000-8000-000000000002',
          name: 'Yönetim paneli',
        },
      ],
    });
    vi.spyOn(deploymentApi, 'adminKeys').mockResolvedValue({ available: true, items: [reading] });
    const post = vi
      .spyOn(deploymentApi, 'issueAdminKey')
      .mockResolvedValue({ ...reading, id: 'f6e5d4c3b2a1', key: KEY });
    const user = mount();
    expect((await screen.findByTestId('admin-key-recent')).textContent).toContain(
      '"Yönetim paneli" koşusu okundu',
    );
    const note = () => screen.getByTestId('admin-key-scope-note').textContent;
    expect(note()).toBe(t('settings.adminKey.scopeNote.vault:write'));
    await user.click(screen.getByTestId('admin-key-scope-runs-read'));
    expect(note()).toBe(t('settings.adminKey.scopeNote.runs:read'));
    await user.click(screen.getByTestId('admin-key-days-7'));
    await user.click(screen.getByTestId('admin-key-issue'));
    expect(post).toHaveBeenCalledWith({ scope: 'runs:read', days: 7 });
  });

  it('K-436: a key for another system says whom it can act for; its trail names the people', async () => {
    const system = key({
      scope: 'tests:run',
      recent: [{ at: '2026-12-31T09:30:00.000Z', action: 'act', name: 'ayse@example.test' }],
    });
    vi.spyOn(deploymentApi, 'adminKeys').mockResolvedValue({ available: true, items: [system] });
    const post = vi
      .spyOn(deploymentApi, 'issueAdminKey')
      .mockResolvedValue({ ...system, id: 'f6e5d4c3b2a1', key: KEY });
    const user = mount();
    expect((await screen.findByTestId('admin-key-recent')).textContent).toContain(
      'ayse@example.test adına çalıştı',
    );
    await user.click(screen.getByTestId('admin-key-scope-tests-run'));
    expect(screen.getByTestId('admin-key-scope-note').textContent).toBe(
      t('settings.adminKey.scopeNote.tests:run'),
    );
    await user.click(screen.getByTestId('admin-key-issue'));
    expect(post).toHaveBeenCalledWith({ scope: 'tests:run', days: 90 });
    expect((await screen.findByTestId('admin-key-once')).textContent).toBe(
      t('settings.adminKey.onceSystem'),
    );
  });

  it("K-456: the development agent's key is one of its own, and is kept like another system's", async () => {
    vi.spyOn(deploymentApi, 'adminKeys').mockResolvedValue({ available: true, items: [] });
    const post = vi
      .spyOn(deploymentApi, 'issueAdminKey')
      .mockResolvedValue({ ...key({ scope: 'fixes:write' }), key: KEY });
    const user = mount();
    await user.click(await screen.findByTestId('admin-key-scope-fixes-write'));
    expect(screen.getByTestId('admin-key-scope-note').textContent).toBe(
      t('settings.adminKey.scopeNote.fixes:write'),
    );
    await user.click(screen.getByTestId('admin-key-issue'));
    expect(post).toHaveBeenCalledWith({ scope: 'fixes:write', days: 90 });
    expect((await screen.findByTestId('admin-key-once')).textContent).toBe(
      t('settings.adminKey.onceSystem'),
    );
    expect(screen.getByTestId('admin-key-row').textContent).toContain(
      t('settings.adminKey.scope.fixes:write'),
    );
  });

  it('says why when the server refuses (the fourth key)', async () => {
    vi.spyOn(deploymentApi, 'adminKeys').mockResolvedValue({ available: true, items: [] });
    vi.spyOn(deploymentApi, 'issueAdminKey').mockRejectedValue(new Error('x'));
    const user = mount();
    await user.click(await screen.findByTestId('admin-key-issue'));
    expect((await screen.findByTestId('admin-key-error')).textContent).toBe(
      t('settings.adminKey.issueFailed'),
    );
  });
});
