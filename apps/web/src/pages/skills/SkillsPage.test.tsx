import { ExecutionEvent } from '@studio/contracts';
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../api/client';
import { startDefinitionSync } from '../../api/definitionQueries';
import { queryClient } from '../../api/queries';
import { skillsApi } from '../../api/skills';
import { initialConnectionState } from '../../connection/machine';
import { useConnection } from '../../connection/monitor';
import { t } from '../../i18n';
import { skillDetail, skillSummary } from '../../test/definitions';
import * as transfer from '../../skills/transfer';
import { matchesSkill, skillStatus } from './SkillsPage';
import { mountSkillRoutes } from './testRouter';

const ITEMS = [
  skillSummary('form-dogrulama', {
    title: 'Form doğrulama',
    description: 'Form alanlarını sınar.',
    source: 'builtin',
    tags: ['form'],
  }),
  skillSummary('api-sozlesme', {
    title: 'API sözleşmesi',
    description: 'Uç noktaları sınar.',
    version: '2.1.0',
    domain: 'api',
    warningCount: 2,
  }),
  skillSummary('bozuk', { title: 'Bozuk skill', valid: false, errorCount: 3 }),
];

function mockList(
  active = ITEMS,
  archived = [skillSummary('eski', { title: 'Eski', archived: true })],
) {
  return vi
    .spyOn(skillsApi, 'list')
    .mockImplementation(({ archived: wanted } = {}) =>
      Promise.resolve({ items: wanted ? archived : active }),
    );
}

const row = (name: string) => screen.findByTestId(`skill-row-${name}`);

beforeEach(() =>
  useConnection.setState({ ...initialConnectionState, health: 'ok', bootId: 'boot-1' }),
);
afterEach(() => {
  queryClient.clear();
  useConnection.setState(initialConnectionState);
});

describe('SkillsPage', () => {
  it('lists what the server returns: name, description, version, status, built-in badge, last change', async () => {
    mockList();
    await mountSkillRoutes('/skills');
    const builtin = await row('form-dogrulama');
    expect(builtin.textContent).toContain('Form doğrulama');
    expect(builtin.textContent).toContain('Form alanlarını sınar.');
    expect(builtin.textContent).toContain('v1.0.0');
    expect(within(builtin).getByText(t('skills.source.builtin'))).toBeTruthy();
    expect(builtin.textContent).toContain(t('skills.status.valid'));
    expect(builtin.textContent).toContain('2026');

    const user = await row('api-sozlesme');
    expect(within(user).queryByText(t('skills.source.builtin'))).toBeNull();
    expect(user.textContent).toContain(t('skills.status.warnings', { n: 2 }));
    expect((await row('bozuk')).textContent).toContain(t('skills.status.invalid', { n: 3 }));
    expect(within(builtin).getByRole('link', { name: 'Form doğrulama' }).getAttribute('href')).toBe(
      '/skills/form-dogrulama',
    );
  });

  it('searches over title, name, description, domain and tags', async () => {
    mockList();
    const { user } = await mountSkillRoutes('/skills');
    await row('bozuk');
    await user.type(screen.getByTestId('skills-search'), 'SÖZLEŞ');
    await waitFor(() => expect(screen.queryByTestId('skill-row-bozuk')).toBeNull());
    expect(screen.getByTestId('skill-row-api-sozlesme')).toBeTruthy();
    expect(screen.getByTestId('skills-count').textContent).toBe(
      t('skills.list.count', { shown: 1, total: 3 }),
    );
    await user.clear(screen.getByTestId('skills-search'));
    await user.type(screen.getByTestId('skills-search'), 'hiçbiri');
    expect(await screen.findByText(t('skills.list.noMatch'))).toBeTruthy();
  });

  it('matches Turkish letters without regard to case', () => {
    expect(matchesSkill(ITEMS[0]!, 'DOĞRULAMA')).toBe(true);
    expect(matchesSkill(ITEMS[1]!, 'api')).toBe(true);
    expect(matchesSkill(ITEMS[1]!, 'form')).toBe(false);
    expect(skillStatus(skillSummary('a', { archived: true })).label).toBe(
      t('skills.status.archived'),
    );
  });

  it('shows archived skills on their own shelf and takes one out of the archive', async () => {
    const list = mockList();
    const archive = vi
      .spyOn(skillsApi, 'archive')
      .mockResolvedValue(skillDetail('eski', { skill: { archived: false } }));
    const { user } = await mountSkillRoutes('/skills');
    await row('bozuk');
    await user.click(screen.getByTestId('skills-shelf'));
    await user.click(await screen.findByRole('option', { name: t('skills.list.shelfArchived') }));
    const archived = await row('eski');
    expect(list).toHaveBeenCalledWith({ archived: true });
    expect(archived.textContent).toContain(t('skills.status.archived'));
    await user.click(
      within(archived).getByRole('button', { name: t('skills.actions.menu', { title: 'Eski' }) }),
    );
    await user.click(await screen.findByRole('menuitem', { name: t('skills.actions.unarchive') }));
    await waitFor(() => expect(archive).toHaveBeenCalledWith('eski', false));
  });

  it('does not offer deleting a built-in, and deletes a user skill only after confirmation', async () => {
    mockList();
    const remove = vi.spyOn(skillsApi, 'remove').mockResolvedValue(undefined);
    const { user } = await mountSkillRoutes('/skills');
    await user.click(
      within(await row('form-dogrulama')).getByRole('button', {
        name: t('skills.actions.menu', { title: 'Form doğrulama' }),
      }),
    );
    const builtinDelete = await screen.findByRole('menuitem', { name: t('skills.actions.delete') });
    expect(builtinDelete.getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('menuitem', { name: t('skills.actions.duplicateEdit') })).toBeTruthy();
    await user.keyboard('{Escape}');

    await user.click(
      within(await row('bozuk')).getByRole('button', {
        name: t('skills.actions.menu', { title: 'Bozuk skill' }),
      }),
    );
    await user.click(await screen.findByRole('menuitem', { name: t('skills.actions.delete') }));
    expect(remove).not.toHaveBeenCalled();
    await user.click(await screen.findByTestId('delete-accept'));
    await waitFor(() => expect(remove).toHaveBeenCalledWith('bozuk'));
  });

  it('exports through the server and hands the bundle to the browser as a download', async () => {
    mockList();
    const bundle = {
      format: 'jarqa-skill/1' as const,
      name: 'bozuk',
      files: [{ path: 'SKILL.md', encoding: 'utf8' as const, content: 'x' }],
    };
    vi.spyOn(skillsApi, 'export').mockResolvedValue(bundle);
    const download = vi.spyOn(transfer, 'downloadBundle').mockImplementation(() => {});
    const { user } = await mountSkillRoutes('/skills');
    await user.click(
      within(await row('bozuk')).getByRole('button', {
        name: t('skills.actions.menu', { title: 'Bozuk skill' }),
      }),
    );
    await user.click(await screen.findByRole('menuitem', { name: t('skills.actions.export') }));
    await waitFor(() => expect(download).toHaveBeenCalledWith(bundle));
  });

  it('reads the list again when the server announces skill.changed', async () => {
    const list = mockList();
    const listeners = new Set<(event: ExecutionEvent) => void>();
    const stop = startDefinitionSync({
      onEvent: (listener: (event: ExecutionEvent) => void) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
      onSyncNeeded: () => () => {},
      onBootChanged: () => () => {},
    } as unknown as Parameters<typeof startDefinitionSync>[0]);
    await mountSkillRoutes('/skills');
    await row('bozuk');
    list.mockResolvedValue({ items: [skillSummary('yeni-gelen', { title: 'Yeni gelen' })] });
    const event = ExecutionEvent.parse({
      v: 1,
      id: 'e1',
      timestamp: '2026-12-19T08:00:00.000Z',
      sequence: 1,
      sessionId: null,
      runId: null,
      agentId: null,
      stepId: null,
      type: 'skill.changed',
      payload: { name: 'yeni-gelen', revision: 1 },
    });
    listeners.forEach((listener) => listener(event));
    expect(await row('yeni-gelen')).toBeTruthy();
    stop();
  });

  it('says that loading failed and offers a retry; an empty library is not an error', async () => {
    const list = vi
      .spyOn(skillsApi, 'list')
      .mockRejectedValueOnce(new ApiClientError('network', 'fetch'))
      .mockResolvedValue({ items: [] });
    const { user } = await mountSkillRoutes('/skills');
    expect(await screen.findByText(t('skills.list.loadFailed'))).toBeTruthy();
    await user.click(screen.getByRole('button', { name: t('common.retry') }));
    expect(await screen.findByText(t('skills.list.empty'))).toBeTruthy();
    expect(list).toHaveBeenCalledTimes(2);
  });
});
