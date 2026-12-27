import type { SkillDetail } from '@studio/contracts';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentsApi } from '../api/agents';
import { queryClient } from '../api/queries';
import { skillsApi } from '../api/skills';
import { toolsApi } from '../api/tools';
import { initialConnectionState } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { TooltipProvider } from '../ds';
import { t } from '../i18n';
import { agentSummary, revision, skillDetail, toolInfo } from '../test/definitions';
import { issueLabel } from './parts';
import { SKILL_TABS, SkillWorkspace, type SkillWorkspaceProps } from './SkillWorkspace';

const RULES = {
  id: 'kurallar',
  kind: 'rules' as const,
  heading: 'Kurallar',
  level: 2,
  markdown: '- Yürütülmemiş senaryo "tasarlandı" olarak işaretlenir.\n',
  startLine: 17,
  endLine: 19,
};

function detailWith(over: Partial<SkillDetail['document']> = {}): SkillDetail {
  const base = skillDetail('ornek-skill', { skill: { revision: 2 } });
  return { ...base, document: { ...base.document, ...over } };
}

function mount(props: Partial<SkillWorkspaceProps> = {}, detail = detailWith()) {
  const onEditOp = vi.fn().mockResolvedValue(true);
  render(
    <TooltipProvider>
      <SkillWorkspace
        mode="saved"
        definitionMarkdown={detail.markdown}
        definition={detail.document}
        issues={detail.issues}
        onEditOp={onEditOp}
        saved={{
          skill: detail.skill,
          markdown: detail.markdown,
          revisions: detail.revisions,
          files: detail.files,
        }}
        {...props}
      />
    </TooltipProvider>,
  );
  return { onEditOp, user: userEvent.setup(), detail };
}

const openTab = (user: ReturnType<typeof userEvent.setup>, id: (typeof SKILL_TABS)[number]) =>
  user.click(screen.getByTestId(`skill-tab-${id}`));

beforeEach(() =>
  useConnection.setState({ ...initialConnectionState, health: 'ok', bootId: 'boot-1' }),
);
afterEach(() => {
  queryClient.clear();
  useConnection.setState(initialConnectionState);
});

describe('SkillWorkspace', () => {
  it('has the eleven views as tabs and starts on the overview', () => {
    mount();
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual(
      SKILL_TABS.map((id) => t(`skills.tabs.${id}`)),
    );
    expect(tabs).toHaveLength(11);
    expect(screen.getByTestId('skill-view-overview')).toBeTruthy();
  });

  it('adds a rule as a set_section operation that keeps the existing lines', async () => {
    const detail = detailWith();
    detail.document.sections.push(RULES);
    const { onEditOp, user } = mount({}, detail);
    await openTab(user, 'rules');
    const form = screen.getByTestId('add-item-rules');
    await user.type(within(form).getByLabelText(t('skills.sections.addItem.rules')), 'Yeni kural.');
    await user.click(within(form).getByRole('button', { name: t('skills.sections.add') }));
    expect(onEditOp).toHaveBeenCalledWith([
      {
        op: 'set_section',
        id: 'kurallar',
        markdown: '- Yürütülmemiş senaryo "tasarlandı" olarak işaretlenir.\n- Yeni kural.',
      },
    ]);
    // Applied: the field is ready for the next rule.
    await waitFor(() =>
      expect(
        (within(form).getByLabelText(t('skills.sections.addItem.rules')) as HTMLInputElement).value,
      ).toBe(''),
    );
  });

  it('keeps the typed rule when the server refuses the operation', async () => {
    const detail = detailWith();
    detail.document.sections.push(RULES);
    const { onEditOp, user } = mount({}, detail);
    onEditOp.mockResolvedValue(false);
    await openTab(user, 'rules');
    const input = screen.getByLabelText(t('skills.sections.addItem.rules')) as HTMLInputElement;
    await user.type(input, 'Kural{Enter}');
    await waitFor(() => expect(onEditOp).toHaveBeenCalled());
    expect(input.value).toBe('Kural');
  });

  it('creates the rules section when the file has none', async () => {
    const { onEditOp, user } = mount();
    await openTab(user, 'rules');
    const block = screen.getByTestId('section-missing-rules');
    expect(block.textContent).toContain(t('skills.sections.missing'));
    await user.type(within(block).getByLabelText(t('skills.sections.addItem.rules')), 'İlk kural');
    await user.click(within(block).getByRole('button', { name: t('skills.sections.add') }));
    expect(onEditOp).toHaveBeenCalledWith([
      { op: 'add_section', kind: 'rules', heading: 'Kurallar', markdown: '- İlk kural' },
    ]);
  });

  it('removes one rule by rewriting only that section', async () => {
    const detail = detailWith();
    detail.document.sections.push({ ...RULES, markdown: '- bir\n- iki\n' });
    const { onEditOp, user } = mount({}, detail);
    await openTab(user, 'rules');
    await user.click(
      screen.getByRole('button', { name: t('skills.sections.removeItem', { text: 'bir' }) }),
    );
    expect(onEditOp).toHaveBeenCalledWith([
      { op: 'set_section', id: 'kurallar', markdown: '- iki\n' },
    ]);
  });

  it('draws the workflow from the steps and edits it with step operations', async () => {
    const { onEditOp, user } = mount();
    await openTab(user, 'workflow');
    const steps = screen.getAllByTestId('workflow-step');
    expect(steps.map((step) => within(step).getByRole('heading').textContent)).toEqual([
      'Girdiyi oku',
      'Sonucu yaz',
    ]);
    await user.click(
      screen.getByRole('button', { name: t('skills.workflow.moveDown', { title: 'Girdiyi oku' }) }),
    );
    expect(onEditOp).toHaveBeenLastCalledWith([{ op: 'move_step', from: 0, to: 1 }]);
    await user.click(
      screen.getByRole('button', {
        name: t('skills.workflow.removeStep', { title: 'Sonucu yaz' }),
      }),
    );
    expect(onEditOp).toHaveBeenLastCalledWith([{ op: 'remove_step', index: 1 }]);

    const add = screen.getByTestId('step-add-form');
    await user.type(within(add).getByLabelText(t('skills.workflow.stepTitle')), 'Raporla');
    await user.click(within(add).getByLabelText(t('skills.workflow.stepRequired')));
    await user.click(within(add).getByRole('button', { name: t('skills.workflow.addStep') }));
    expect(onEditOp).toHaveBeenLastCalledWith([
      { op: 'add_step', title: 'Raporla', detail: '', required: true },
    ]);
  });

  it('sends only the changed metadata fields', async () => {
    const { onEditOp, user } = mount();
    await user.click(screen.getByTestId('metadata-edit'));
    const form = screen.getByTestId('metadata-form');
    const title = within(form).getByLabelText(t('skills.fields.title'));
    await user.clear(title);
    await user.type(title, 'Yeni başlık');
    await user.type(within(form).getByLabelText(t('skills.fields.tags')), 'form, negatif');
    await user.click(within(form).getByRole('button', { name: t('skills.sections.apply') }));
    expect(onEditOp).toHaveBeenCalledWith([
      { op: 'set_metadata', field: 'title', value: 'Yeni başlık' },
      { op: 'set_metadata', field: 'tags', value: ['form', 'negatif'] },
    ]);
  });

  it('shows no edit control at all when read-only (built-in) or without a handler', async () => {
    const detail = detailWith();
    detail.document.sections.push(RULES);
    const { user } = mount({ readOnly: true }, detail);
    expect(screen.queryByTestId('metadata-edit')).toBeNull();
    await openTab(user, 'rules');
    expect(screen.queryByTestId('add-item-rules')).toBeNull();
    expect(screen.queryByRole('button', { name: /Kaldır/ })).toBeNull();
    await openTab(user, 'workflow');
    expect(screen.queryByTestId('step-add-form')).toBeNull();
    await openTab(user, 'instructions');
    expect(screen.queryByTestId('new-section-open')).toBeNull();
  });

  it('shows the given SKILL.md text as it is, read-only, with a copy action', async () => {
    const markdown = '---\nname: x\n# yorum korunur\nozel-alan: 1\n---\n\n## Amaç\n\nMetin.\n';
    const { user } = mount({ definitionMarkdown: markdown });
    await openTab(user, 'markdown');
    const view = screen.getByTestId('skill-view-markdown');
    expect(view.querySelector('code')?.textContent).toBe(markdown);
    expect(view.querySelector('textarea')).toBeNull();
    expect(within(view).getByRole('button', { name: t('common.copy') })).toBeTruthy();
    // The text differs from the file on disk: it is called a preview.
    expect(view.textContent).toContain(t('skills.markdown.preview'));
  });

  it('names unknown front matter keys as kept, and labels issues by code with a fallback', () => {
    const detail = detailWith({ unknownFrontmatterKeys: ['ozel-alan'] });
    mount(
      {
        issues: [
          {
            severity: 'warning',
            code: 'line.too_long',
            message: 'Satır 120 karakteri aşıyor',
            line: 14,
          },
          { severity: 'error', code: 'gelecek.kod', message: 'Yeni bir denetim' },
        ],
      },
      detail,
    );
    expect(screen.getByTestId('overview-unknown-keys').textContent).toContain('ozel-alan');
    const labels = screen.getAllByTestId('issue-label').map((label) => label.textContent);
    // Errors first.
    expect(labels).toEqual([t('skills.issues.unknownCode'), t('skills.issueCode.line_too_long')]);
    const list = screen.getByTestId('skill-issues');
    expect(list.textContent).toContain('Satır 120 karakteri aşıyor');
    expect(list.textContent).toContain('line.too_long');
    expect(list.textContent).toContain(t('skills.issues.line', { n: 14 }));
    expect(issueLabel('workflow.empty')).toBe(t('skills.issueCode.workflow_empty'));
  });

  it('lists the tool catalogue and toggles a tool through allowed-tools', async () => {
    vi.spyOn(toolsApi, 'list').mockResolvedValue({
      items: [
        toolInfo('skill.read', { title: 'Skill oku' }),
        toolInfo('browser.open', { title: 'Tarayıcı', available: false, plannedPhase: 4 }),
      ],
    });
    const detail = detailWith();
    detail.document.metadata.allowedTools = ['skill.read', 'eski.arac'];
    const { onEditOp, user } = mount({}, detail);
    await openTab(user, 'tools');
    const planned = await screen.findByText(t('skills.tools.planned', { n: 4 }));
    expect(planned).toBeTruthy();
    expect((screen.getByLabelText(/skill\.read/) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByTestId('tools-unknown').textContent).toContain('eski.arac');
    await user.click(screen.getByLabelText(/browser\.open/));
    expect(onEditOp).toHaveBeenCalledWith([
      {
        op: 'set_metadata',
        field: 'allowedTools',
        value: ['skill.read', 'eski.arac', 'browser.open'],
      },
    ]);
  });

  it('lists the agents that use the skill', async () => {
    vi.spyOn(agentsApi, 'list').mockResolvedValue({
      items: [
        agentSummary('ui-uzmani', { name: 'UI Uzmanı', skills: ['ornek-skill'] }),
        agentSummary('api-uzmani', { name: 'API Uzmanı', skills: [] }),
      ],
      tools: [],
      defaultAgentId: null,
    });
    const { user } = mount({
      linkAgent: (agentId, label) => <a href={`/agents/${agentId}`}>{label}</a>,
    });
    await openTab(user, 'agents');
    const using = screen.getByTestId('agents-using');
    const link = await within(using).findByRole('link', { name: 'UI Uzmanı' });
    expect(link.getAttribute('href')).toBe('/agents/ui-uzmani');
    expect(within(using).queryByText('API Uzmanı')).toBeNull();
  });

  it('compares a revision with the current one through the server diff', async () => {
    const diff = vi.spyOn(skillsApi, 'diff').mockResolvedValue({
      from: 1,
      to: 2,
      added: 1,
      removed: 0,
      hunks: [{ lines: [{ kind: 'added', text: '- yeni', oldLine: null, newLine: 9 }] }],
    });
    const { user } = mount();
    await openTab(user, 'history');
    expect(screen.getByTestId('revision-2').textContent).toContain(t('skills.history.current'));
    await user.click(screen.getByTestId('compare-1'));
    expect(await screen.findByTestId('diff-view')).toBeTruthy();
    expect(diff).toHaveBeenCalledWith('ornek-skill', 1, 2);
    expect(screen.getByTestId('diff-counts').textContent).toContain('+1');
  });

  it('rolls back after an in-page confirmation', async () => {
    const onRollback = vi.fn().mockResolvedValue(true);
    const detail = detailWith();
    const { user } = mount(
      {
        saved: {
          skill: detail.skill,
          markdown: detail.markdown,
          revisions: [revision(1), revision(2, { origin: 'agent', note: 'Ajan kaydı notu' })],
          files: detail.files,
          onRollback,
        },
      },
      detail,
    );
    await openTab(user, 'history');
    expect(screen.getByTestId('revision-2').textContent).toContain(t('skills.origin.agent'));
    expect(screen.queryByTestId('rollback-2')).toBeNull(); // the current revision
    await user.click(screen.getByTestId('rollback-1'));
    expect(onRollback).not.toHaveBeenCalled();
    await user.click(within(screen.getByTestId('rollback-confirm')).getByTestId('rollback-accept'));
    expect(onRollback).toHaveBeenCalledWith(1);
    await waitFor(() => expect(screen.queryByTestId('rollback-confirm')).toBeNull());
  });

  it('does not offer rollback over unsaved changes, and diffs them against the saved text', async () => {
    const detail = detailWith();
    const { user } = mount(
      {
        definitionMarkdown: `${detail.markdown}\n## Kurallar\n\n- yeni\n`,
        saved: {
          skill: detail.skill,
          markdown: detail.markdown,
          revisions: detail.revisions,
          files: detail.files,
          onRollback: vi.fn(),
        },
      },
      detail,
    );
    await openTab(user, 'history');
    expect(screen.getByTestId('history-dirty')).toBeTruthy();
    expect((screen.getByTestId('rollback-1') as HTMLButtonElement).disabled).toBe(true);
    await openTab(user, 'diff');
    const view = await screen.findByTestId('diff-view');
    expect(view.textContent).toContain(t('skills.diff.working'));
    expect(view.querySelectorAll('tr[data-kind="added"]').length).toBe(4);
  });

  it('draft mode: no saved history, diff against the previous iteration', async () => {
    const detail = detailWith();
    const { user } = mount({
      mode: 'draft',
      saved: undefined,
      previousMarkdown: detail.markdown.replace('2. Sonucu yaz\n', ''),
    });
    expect(screen.getByTestId('skill-workspace').getAttribute('data-mode')).toBe('draft');
    await openTab(user, 'history');
    expect(screen.getByTestId('skill-view-history').textContent).toContain(
      t('skills.history.draft'),
    );
    await openTab(user, 'diff');
    const view = screen.getByTestId('diff-view');
    expect(view.textContent).toContain(t('skills.diff.previousDraft'));
    expect(view.querySelector('tr[data-kind="added"]')?.textContent).toContain('2. Sonucu yaz');
    await openTab(user, 'agents');
    expect(screen.getByTestId('agents-using').textContent).toContain(t('skills.agents.usingDraft'));
  });
});
