import { screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { skillsApi } from '../../api/skills';
import { t } from '../../i18n';
import { skillDetail, skillSummary } from '../../test/definitions';
import { asRole, resetRole, WRITER_KINDS } from '../../test/roles';
import { mountSkillRoutes } from './testRouter';

const ITEMS = [
  skillSummary('form-dogrulama', { title: 'Form doğrulama', source: 'builtin' }),
  skillSummary('api-sozlesme', { title: 'API sözleşmesi' }),
];

const menuLabels = async (
  user: Awaited<ReturnType<typeof mountSkillRoutes>>['user'],
  trigger: HTMLElement,
) => {
  await user.click(trigger);
  return within(await screen.findByRole('menu'))
    .getAllByRole('menuitem')
    .map((item) => item.textContent);
};

afterEach(() => {
  vi.restoreAllMocks();
  resetRole();
});

describe('K-429: /skills by role', () => {
  it('a Test mühendisi reads the library: no new, no import, the menu opens and exports, one note', async () => {
    asRole('tester');
    vi.spyOn(skillsApi, 'list').mockResolvedValue({ items: ITEMS });
    const { user } = await mountSkillRoutes('/skills');
    const row = await screen.findByTestId('skill-row-api-sozlesme');
    expect(screen.queryByTestId('skills-new')).toBeNull();
    expect(screen.queryByTestId('skills-import')).toBeNull();
    expect(screen.getAllByTestId('shared-read-only')).toHaveLength(1);
    expect(screen.getByTestId('shared-read-only').textContent).toBe('Değişikliği yönetici yapar.');
    // Searching and filtering stay.
    expect(screen.getByTestId('skills-search')).toBeTruthy();
    expect(await menuLabels(user, within(row).getByRole('button'))).toEqual([
      t('skills.actions.open'),
      t('skills.actions.export'),
    ]);
  });

  it.each(WRITER_KINDS)('%s: new, import and the whole menu, no note, as before', async (kind) => {
    asRole(kind);
    vi.spyOn(skillsApi, 'list').mockResolvedValue({ items: ITEMS });
    const { user } = await mountSkillRoutes('/skills');
    const row = await screen.findByTestId('skill-row-api-sozlesme');
    expect(screen.getByTestId('skills-new')).toBeTruthy();
    expect(screen.getByTestId('skills-import')).toBeTruthy();
    expect(screen.queryByTestId('shared-read-only')).toBeNull();
    expect(await menuLabels(user, within(row).getByRole('button'))).toEqual([
      t('skills.actions.open'),
      t('skills.actions.duplicate'),
      t('skills.actions.export'),
      t('skills.actions.archive'),
      t('skills.actions.delete'),
    ]);
  });
});

describe('K-429: /skills/$name by role', () => {
  it('a Test mühendisi reads a skill: it can be checked and exported, nothing edits it', async () => {
    asRole('tester');
    vi.spyOn(skillsApi, 'get').mockResolvedValue(skillDetail('ornek-skill'));
    const { user } = await mountSkillRoutes('/skills/ornek-skill');
    const page = await screen.findByTestId('skill-workspace-page');
    expect(within(page).getAllByTestId('shared-read-only')).toHaveLength(1);
    expect(screen.getByTestId('skill-validate')).toBeTruthy();
    expect(screen.queryByTestId('skill-duplicate-edit')).toBeNull();
    expect(screen.queryByTestId('skill-builtin-note')).toBeNull();
    expect(screen.queryByTestId('skill-save-bar')).toBeNull();
    // No "edit" control in the definition's own views.
    expect(within(screen.getByTestId('skill-workspace')).queryByRole('textbox')).toBeNull();
    expect(screen.queryByTestId('metadata-edit')).toBeNull();
    expect(await menuLabels(user, screen.getByTestId('skill-menu'))).toEqual([
      t('skills.actions.export'),
    ]);
  });

  it('a Test mühendisi on a built-in or archived skill is offered neither a copy nor "unarchive"', async () => {
    asRole('tester');
    vi.spyOn(skillsApi, 'get').mockResolvedValue(
      skillDetail('ornek-skill', { skill: { source: 'builtin', archived: true } }),
    );
    await mountSkillRoutes('/skills/ornek-skill');
    await screen.findByTestId('skill-workspace-page');
    expect(screen.getAllByTestId('shared-read-only')).toHaveLength(1);
    expect(screen.queryByTestId('skill-duplicate-edit')).toBeNull();
    const archived = screen.getByTestId('skill-archived-note');
    expect(within(archived).queryByRole('button')).toBeNull();
  });

  it.each(WRITER_KINDS)('%s: the whole menu and the edit controls, as before', async (kind) => {
    asRole(kind);
    vi.spyOn(skillsApi, 'get').mockResolvedValue(skillDetail('ornek-skill'));
    const { user } = await mountSkillRoutes('/skills/ornek-skill');
    await screen.findByTestId('skill-workspace-page');
    expect(screen.queryByTestId('shared-read-only')).toBeNull();
    expect(screen.getByTestId('metadata-edit')).toBeTruthy();
    expect(await menuLabels(user, screen.getByTestId('skill-menu'))).toEqual([
      t('skills.actions.duplicate'),
      t('skills.actions.export'),
      t('skills.actions.archive'),
      t('skills.actions.delete'),
    ]);
  });

  it.each(WRITER_KINDS)(
    '%s: a built-in skill is copied and an archived one restored, as before',
    async (kind) => {
      asRole(kind);
      vi.spyOn(skillsApi, 'get').mockResolvedValue(
        skillDetail('ornek-skill', { skill: { source: 'builtin', archived: true } }),
      );
      await mountSkillRoutes('/skills/ornek-skill');
      expect(await screen.findByTestId('skill-duplicate-edit')).toBeTruthy();
      expect(screen.getByTestId('skill-builtin-note')).toBeTruthy();
      expect(
        within(screen.getByTestId('skill-archived-note')).getByRole('button').textContent,
      ).toBe(t('skills.actions.unarchive'));
      expect(screen.queryByTestId('shared-read-only')).toBeNull();
    },
  );
});
