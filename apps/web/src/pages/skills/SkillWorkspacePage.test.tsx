import type { SkillDetail } from '@studio/contracts';
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../api/client';
import { queryClient } from '../../api/queries';
import { skillsApi } from '../../api/skills';
import { initialConnectionState } from '../../connection/machine';
import { useConnection } from '../../connection/monitor';
import { t } from '../../i18n';
import { skillDetail } from '../../test/definitions';
import { mountSkillRoutes } from './testRouter';

const RULES = {
  id: 'kurallar',
  kind: 'rules' as const,
  heading: 'Kurallar',
  level: 2,
  markdown: '- Eski kural.\n',
  startLine: 17,
  endLine: 19,
};

function withRules(over: Parameters<typeof skillDetail>[1] = {}): SkillDetail {
  const detail = skillDetail('ornek-skill', over);
  return {
    ...detail,
    markdown: `${detail.markdown}\n## Kurallar\n\n- Eski kural.\n`,
    document: { ...detail.document, sections: [...detail.document.sections, RULES] },
  };
}

const conflict = (kind: string) =>
  new ApiClientError('api', 'çakışma', {
    status: 409,
    code: 'conflict',
    details: [{ path: 'kind', message: kind }],
  });

async function addRule(user: Awaited<ReturnType<typeof mountSkillRoutes>>['user'], text: string) {
  await user.click(await screen.findByTestId('skill-tab-rules'));
  const form = screen.getByTestId('add-item-rules');
  await user.type(within(form).getByLabelText(t('skills.sections.addItem.rules')), text);
  await user.click(within(form).getByRole('button', { name: t('skills.sections.add') }));
}

beforeEach(() =>
  useConnection.setState({ ...initialConnectionState, health: 'ok', bootId: 'boot-1' }),
);
afterEach(() => {
  queryClient.clear();
  useConnection.setState(initialConnectionState);
});

describe('SkillWorkspacePage', () => {
  it('adds a rule through the server preview and saves it against the base revision', async () => {
    const detail = withRules({ skill: { revision: 2 } });
    const after = `${detail.markdown}- Yeni kural.\n`;
    vi.spyOn(skillsApi, 'get').mockResolvedValue(detail);
    const previewEdit = vi.spyOn(skillsApi, 'previewEdit').mockResolvedValue({
      markdown: after,
      document: {
        ...detail.document,
        sections: [
          ...detail.document.sections.slice(0, -1),
          { ...RULES, markdown: '- Eski kural.\n- Yeni kural.\n' },
        ],
      },
      issues: [],
      valid: true,
    });
    const update = vi
      .spyOn(skillsApi, 'update')
      .mockResolvedValue({ ...detail, markdown: after, skill: { ...detail.skill, revision: 3 } });
    const { user } = await mountSkillRoutes('/skills/ornek-skill');

    expect(screen.queryByTestId('skill-save-bar')).toBeNull();
    await addRule(user, 'Yeni kural.');
    expect(previewEdit).toHaveBeenCalledWith(detail.markdown, [
      { op: 'set_section', id: 'kurallar', markdown: '- Eski kural.\n- Yeni kural.' },
    ]);
    const bar = await screen.findByTestId('skill-save-bar');
    expect(bar.textContent).toContain(t('skills.save.pending', { n: 1 }));
    // The rule shown comes from the server's parsed answer.
    expect(screen.getByTestId('items-kurallar').textContent).toContain('Yeni kural.');
    expect(update).not.toHaveBeenCalled();

    // The Markdown view shows the server's text, the diff shows what would change.
    await user.click(screen.getByTestId('skill-tab-markdown'));
    expect(screen.getByTestId('skill-view-markdown').querySelector('code')?.textContent).toBe(
      after,
    );
    await user.click(screen.getByTestId('skill-tab-diff'));
    expect(
      (await screen.findByTestId('diff-view')).querySelector('tr[data-kind="added"]')?.textContent,
    ).toContain('- Yeni kural.');

    await user.type(screen.getByLabelText(t('skills.save.note')), 'Kural eklendi');
    await user.click(screen.getByTestId('skill-save'));
    await waitFor(() => expect(screen.queryByTestId('skill-save-bar')).toBeNull());
    expect(update).toHaveBeenCalledWith('ornek-skill', {
      markdown: after,
      baseRevision: 2,
      note: 'Kural eklendi',
    });
  });

  it('a built-in skill is read-only and suggests "duplicate and edit"', async () => {
    vi.spyOn(skillsApi, 'get').mockResolvedValue(withRules({ skill: { source: 'builtin' } }));
    const copy = skillDetail('ornek-skill-kopya');
    const duplicate = vi.spyOn(skillsApi, 'duplicate').mockResolvedValue(copy);
    const { user, router } = await mountSkillRoutes('/skills/ornek-skill');
    const note = await screen.findByTestId('skill-builtin-note');
    expect(note.textContent).toContain(t('skills.page.builtinBody'));
    expect(screen.queryByTestId('metadata-edit')).toBeNull();
    await user.click(screen.getByTestId('skill-tab-rules'));
    expect(screen.queryByTestId('add-item-rules')).toBeNull();
    await user.click(screen.getByTestId('skill-tab-history'));
    expect(screen.queryByText(t('skills.history.rollback'))).toBeNull();

    vi.spyOn(skillsApi, 'get').mockResolvedValue(copy);
    await user.click(screen.getByTestId('skill-duplicate-edit'));
    await user.click(await screen.findByTestId('duplicate-submit'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/skills/ornek-skill-kopya'));
    expect(duplicate).toHaveBeenCalledWith('ornek-skill', 'ornek-skill-kopya');
  });

  it('a refused save (someone else saved) keeps the changes and offers reload or diff', async () => {
    const detail = withRules({ skill: { revision: 2 } });
    const newer = withRules({ skill: { revision: 3 } });
    const get = vi.spyOn(skillsApi, 'get').mockResolvedValue(detail);
    vi.spyOn(skillsApi, 'previewEdit').mockResolvedValue({
      markdown: `${detail.markdown}- Benim kuralım.\n`,
      document: detail.document,
      issues: [],
      valid: true,
    });
    vi.spyOn(skillsApi, 'update').mockRejectedValue(conflict('stale_revision'));
    const { user } = await mountSkillRoutes('/skills/ornek-skill');
    await addRule(user, 'Benim kuralım.');
    get.mockResolvedValue(newer);
    await user.click(await screen.findByTestId('skill-save'));

    const stale = await screen.findByTestId('skill-stale');
    expect(stale.textContent).toContain(t('skills.stale.title'));
    await waitFor(() => expect(stale.textContent).toContain(t('skills.stale.body', { n: 3 })));
    // Nothing is lost and nothing can be saved over the newer revision by accident.
    expect(screen.getByTestId('skill-save-bar')).toBeTruthy();
    expect((screen.getByTestId('skill-save') as HTMLButtonElement).disabled).toBe(true);

    await user.click(screen.getByTestId('stale-diff'));
    expect(
      (await screen.findByTestId('diff-view')).querySelector('tr[data-kind="added"]')?.textContent,
    ).toContain('- Benim kuralım.');

    await user.click(screen.getByTestId('stale-reload'));
    expect(screen.queryByTestId('skill-stale')).toBeNull();
    expect(screen.queryByTestId('skill-save-bar')).toBeNull();
  });

  it('cannot save a preview with error-level issues, and shows them', async () => {
    const detail = withRules();
    vi.spyOn(skillsApi, 'get').mockResolvedValue(detail);
    vi.spyOn(skillsApi, 'previewEdit').mockResolvedValue({
      markdown: 'x',
      document: detail.document,
      issues: [{ severity: 'error', code: 'version.invalid', message: 'Sürüm semver değil' }],
      valid: false,
    });
    const { user } = await mountSkillRoutes('/skills/ornek-skill');
    await addRule(user, 'Kural');
    const bar = await screen.findByTestId('skill-save-bar');
    expect(bar.textContent).toContain(t('skills.save.blocked'));
    expect((screen.getByTestId('skill-save') as HTMLButtonElement).disabled).toBe(true);
    await user.click(screen.getByTestId('skill-tab-overview'));
    expect(screen.getByTestId('skill-issues').textContent).toContain('Sürüm semver değil');
    expect(screen.getByTestId('issue-label').textContent).toBe(
      t('skills.issueCode.version_invalid'),
    );
  });

  it('validates on the server and reports the result', async () => {
    const detail = withRules();
    vi.spyOn(skillsApi, 'get').mockResolvedValue(detail);
    const validate = vi.spyOn(skillsApi, 'validate').mockResolvedValue({
      document: detail.document,
      issues: [{ severity: 'warning', code: 'line.too_long', message: 'Uzun satır' }],
      valid: true,
    });
    const { user } = await mountSkillRoutes('/skills/ornek-skill');
    await user.click(await screen.findByTestId('skill-validate'));
    const result = await screen.findByTestId('skill-validation');
    expect(validate).toHaveBeenCalledWith(detail.markdown);
    expect(result.getAttribute('data-valid')).toBe('true');
    expect(result.textContent).toContain(t('skills.validate.counts', { errors: 0, warnings: 1 }));
  });

  it('rolls back to an older revision as a new one', async () => {
    const detail = withRules({ skill: { revision: 2 } });
    vi.spyOn(skillsApi, 'get').mockResolvedValue(detail);
    const rollback = vi
      .spyOn(skillsApi, 'rollback')
      .mockResolvedValue(withRules({ skill: { revision: 3 } }));
    const { user } = await mountSkillRoutes('/skills/ornek-skill');
    await user.click(await screen.findByTestId('skill-tab-history'));
    await user.click(screen.getByTestId('rollback-1'));
    await user.click(screen.getByTestId('rollback-accept'));
    await waitFor(() => expect(rollback).toHaveBeenCalledWith('ornek-skill', 1));
    expect(await screen.findByTestId('revision-3')).toBeTruthy();
  });

  it('says so when the skill does not exist', async () => {
    vi.spyOn(skillsApi, 'get').mockRejectedValue(
      new ApiClientError('api', 'yok', { status: 404, code: 'not_found' }),
    );
    await mountSkillRoutes('/skills/yok');
    expect(await screen.findByText(t('skills.page.notFound'))).toBeTruthy();
    expect(screen.getByText(t('skills.page.notFoundBody', { name: 'yok' }))).toBeTruthy();
  });
});
