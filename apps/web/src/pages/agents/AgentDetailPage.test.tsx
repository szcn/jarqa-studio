import type { AgentDetail, AgentRun, PreviewAgentResponse } from '@studio/contracts';
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  conflictError,
  mockAgentReads,
  mountAgents,
  online,
  resetAgentTests,
} from '../../agents/testing';
import { agentsApi } from '../../api/agents';
import { ApiClientError } from '../../api/client';
import { definitionKeys } from '../../api/definitionQueries';
import { queryClient } from '../../api/queries';
import { t } from '../../i18n';
import { agentDetail, agentRun, revision } from '../../test/definitions';

const saved = agentDetail('benim-ajan', {
  definition: { name: 'Benim ajan', role: 'Uzman', skills: ['form-kurallari'] },
  markdown: '---\nname: benim-ajan\n---\n\nKayıtlı yönerge.\n',
});
const builtin = agentDetail('yerlesik-ajan', {
  definition: { name: 'Yerleşik ajan' },
  agent: { source: 'builtin' },
});

/** The server's rendering of a definition, as `preview` would answer. */
function mockPreview(over: Partial<PreviewAgentResponse> = {}) {
  return vi.spyOn(agentsApi, 'preview').mockImplementation(async ({ definition }) => ({
    valid: true,
    definition,
    issues: [],
    markdown: `---\nname: ${definition.id}\nrole: ${definition.role}\n---\n\nÖnizleme metni.\n`,
    ...over,
  }));
}

const nextRevision = (detail: AgentDetail, definition = detail.definition): AgentDetail =>
  agentDetail(detail.agent.id, {
    definition,
    agent: { revision: detail.agent.revision + 1, source: detail.agent.source },
    markdown: `${detail.markdown}# r${detail.agent.revision + 1}\n`,
  });

const editor = () => screen.findByTestId('agent-editor');
const tab = (id: string) => screen.getByTestId(`agent-tab-${id}-trigger`);
const previewState = () => screen.getByTestId('agent-preview-state').getAttribute('data-preview');
const saveButton = () => screen.getByTestId('agent-save') as HTMLButtonElement;

async function mountDetail(detail: AgentDetail = saved, runs: AgentRun[] = []) {
  const reads = mockAgentReads({ details: [detail], runs });
  const mounted = await mountAgents(`/agents/${detail.agent.id}`);
  await editor();
  return { ...mounted, reads };
}

beforeEach(online);
afterEach(resetAgentTests);

describe('/agents/$agentId: reading', () => {
  it('shows the saved agent and asks for no preview while nothing is edited', async () => {
    const preview = mockPreview();
    const { user } = await mountDetail();
    expect(screen.getByTestId('agent-name').textContent).toBe('Benim ajan');
    expect(screen.getByTestId('agent-revision').textContent).toBe(
      t('agents.editor.revision', { revision: 1, version: '1.0.0' }),
    );
    expect((await editor()).getAttribute('data-dirty')).toBe('false');
    expect(saveButton().disabled).toBe(true);

    await user.click(tab('markdown'));
    expect(screen.getByTestId('agent-markdown').textContent).toContain('Kayıtlı yönerge.');
    expect(preview).not.toHaveBeenCalled();
  });

  it('shows the saved issues of an invalid agent as the server reports them', async () => {
    await mountDetail(
      agentDetail('bozuk-ajan', {
        agent: { valid: false, errorCount: 1 },
        issues: [
          {
            severity: 'error',
            code: 'capabilities.unknown',
            message: 'Tanınmayan yetenek: "uçmak"',
            line: 7,
          },
        ],
      }),
    );
    const issues = screen.getByTestId('agent-issues');
    expect(issues.textContent).toContain('Tanınmayan yetenek: "uçmak"');
    expect(issues.textContent).toContain('capabilities.unknown');
    expect(issues.textContent).toContain(t('agents.issues.line', { line: 7 }));
    expect(screen.getByTestId('agent-preview-state').getAttribute('data-valid')).toBe('false');
  });

  it('says when the agent does not exist', async () => {
    mockAgentReads({ details: [] });
    await mountAgents('/agents/olmayan');
    expect((await screen.findByTestId('agent-not-found')).textContent).toContain(
      t('agents.notFound.title'),
    );
  });
});

describe('/agents/$agentId: editing', () => {
  it('previews every change on the server and shows its markdown, issues and validity', async () => {
    const preview = mockPreview({
      issues: [{ severity: 'warning', code: 'role.short', message: 'Rol çok kısa' }],
    });
    const { user } = await mountDetail();

    const role = screen.getByTestId('agent-field-role');
    await user.clear(role);
    await user.type(role, 'Form uzmanı');
    expect((await editor()).getAttribute('data-dirty')).toBe('true');
    await waitFor(() => expect(previewState()).toBe('ready'));

    // The structured definition and the saved file go to the server; no text is built here.
    const body = preview.mock.lastCall![0];
    expect(body.baseMarkdown).toBe(saved.markdown);
    expect(body.definition).toEqual({ ...saved.definition, role: 'Form uzmanı' });
    expect(screen.getByTestId('agent-issues').textContent).toContain('Rol çok kısa');
    expect(screen.getByTestId('agent-issue-counts').textContent).toBe(
      t('agents.editor.issueCounts', { errors: 0, warnings: 1 }),
    );
    expect(saveButton().disabled).toBe(false);

    await user.click(tab('markdown'));
    const markdown = screen.getByTestId('agent-markdown').textContent;
    expect(markdown).toContain('role: Form uzmanı');
    expect(markdown).toContain('Önizleme metni.');
  });

  it('does not let an invalid preview be saved', async () => {
    mockPreview({
      valid: false,
      issues: [{ severity: 'error', code: 'instructions.empty', message: 'Gövde boş' }],
    });
    const { user } = await mountDetail();
    await user.clear(screen.getByTestId('agent-field-instructions'));
    await waitFor(() => expect(previewState()).toBe('ready'));
    expect(screen.getByTestId('agent-preview-state').getAttribute('data-valid')).toBe('false');
    expect(screen.getByTestId('agent-issues').textContent).toContain('Gövde boş');
    expect(saveButton().disabled).toBe(true);
  });

  it('holds back preview and save while a field breaks the contract', async () => {
    const preview = mockPreview();
    const { user } = await mountDetail();
    await user.clear(screen.getByTestId('agent-field-name'));
    expect(screen.getByTestId('agent-field-problems').textContent).toBe(
      t('agents.editor.fieldProblems'),
    );
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(preview).not.toHaveBeenCalled();
    expect(saveButton().disabled).toBe(true);
  });

  it('saves the definition with the revision the edits started from', async () => {
    mockPreview();
    const { user } = await mountDetail();
    const update = vi
      .spyOn(agentsApi, 'update')
      .mockImplementation(async (_id, body) => nextRevision(saved, body.definition));

    const role = screen.getByTestId('agent-field-role');
    await user.clear(role);
    await user.type(role, 'Form uzmanı');
    await waitFor(() => expect(saveButton().disabled).toBe(false));
    await user.click(saveButton());

    await waitFor(async () => expect((await editor()).getAttribute('data-revision')).toBe('2'));
    expect(update).toHaveBeenCalledExactlyOnceWith('benim-ajan', {
      definition: { ...saved.definition, role: 'Form uzmanı' },
      baseRevision: 1,
    });
    expect((await editor()).getAttribute('data-dirty')).toBe('false');
    expect((screen.getByTestId('agent-field-role') as HTMLInputElement).value).toBe('Form uzmanı');
  });

  it('discards unsaved edits', async () => {
    mockPreview();
    const { user } = await mountDetail();
    await user.type(screen.getByTestId('agent-field-role'), ' ek');
    await user.click(screen.getByTestId('agent-discard'));
    expect((screen.getByTestId('agent-field-role') as HTMLInputElement).value).toBe('Uzman');
    expect((await editor()).getAttribute('data-dirty')).toBe('false');
  });

  it('edits capabilities, task types and tool permissions from the closed sets', async () => {
    const preview = mockPreview();
    const { user } = await mountDetail();

    await user.click(tab('capabilities'));
    await user.click(screen.getByTestId('agent-capability-risk_analysis'));
    await user.click(tab('tasks'));
    await user.click(screen.getByTestId('agent-task-test_scenario_generation'));
    await user.click(screen.getByTestId('agent-task-qa_review'));
    await user.click(tab('tools'));
    expect((await screen.findByTestId('agent-tools-summary')).textContent).toBe(
      t('agents.tools.summary', { allowed: 2, denied: 3 }),
    );
    // A tool this version does not have can be allowed, and is marked as not offered.
    await user.click(screen.getByTestId('agent-tool-browser.open'));
    await user.click(screen.getByTestId('agent-tool-skill.list'));
    expect(screen.getByTestId('agent-tool-state-skill.list').textContent).toBe(
      t('agents.tools.denied'),
    );
    expect(screen.getByTestId('agent-tools-unavailable')).toBeTruthy();
    expect(screen.getByTestId('agent-tab-tools').textContent).toContain(
      `${t('agents.tools.unavailable')} · ${t('common.phase', { n: 4 })}`,
    );
    // K-314: a tool of this version whose module is off on this server is not called missing.
    expect(screen.getByTestId('agent-tab-tools').textContent).toContain(
      t('agents.tools.turnedOff'),
    );

    await waitFor(() => expect(previewState()).toBe('ready'));
    expect(preview.mock.lastCall![0].definition).toMatchObject({
      capabilities: ['test_design', 'risk_analysis'],
      supportedTasks: ['qa_review'],
      allowedTools: ['skill.read', 'browser.open'],
    });
  });
});

describe('/agents/$agentId: conflicts', () => {
  it('names a stale revision, then lets the edits move onto the newest revision', async () => {
    mockPreview();
    const { user, reads } = await mountDetail();
    const theirs = nextRevision(saved, { ...saved.definition, description: 'Başkası değiştirdi.' });
    const update = vi.spyOn(agentsApi, 'update').mockImplementationOnce(async () => {
      // Someone else saved first: the next read returns their revision.
      reads.details.set('benim-ajan', theirs);
      throw conflictError('stale_revision');
    });

    const role = screen.getByTestId('agent-field-role');
    await user.clear(role);
    await user.type(role, 'Benim rolüm');
    await waitFor(() => expect(saveButton().disabled).toBe(false));
    await user.click(saveButton());

    const error = await screen.findByTestId('agent-error');
    expect(error.getAttribute('data-conflict')).toBe('stale_revision');
    expect(error.textContent).toContain(t('agents.errors.staleRevision'));
    const stale = await screen.findByTestId('agent-stale');
    expect(stale.textContent).toContain(t('agents.editor.staleTitle', { revision: 2 }));
    // Saving over a revision that is no longer the newest is not offered.
    expect(saveButton().disabled).toBe(true);

    await user.click(screen.getByTestId('agent-stale-keep'));
    expect((screen.getByTestId('agent-field-role') as HTMLInputElement).value).toBe('Benim rolüm');
    expect((screen.getByTestId('agent-field-description') as HTMLTextAreaElement).value).toBe(
      'Başkası değiştirdi.',
    );
    update.mockImplementation(async (_id, body) => nextRevision(theirs, body.definition));
    await waitFor(() => expect(saveButton().disabled).toBe(false));
    await user.click(saveButton());
    await waitFor(async () => expect((await editor()).getAttribute('data-revision')).toBe('3'));
    expect(update).toHaveBeenLastCalledWith('benim-ajan', {
      definition: { ...theirs.definition, role: 'Benim rolüm' },
      baseRevision: 2,
    });
  });

  it('warns at once when the agent changes elsewhere during an edit, and can load the latest', async () => {
    mockPreview();
    const { user } = await mountDetail();
    await user.type(screen.getByTestId('agent-field-role'), ' ek');

    // What `agent.changed` leads to: the cache holds the newer revision.
    const theirs = nextRevision(saved, { ...saved.definition, role: 'Onların rolü' });
    queryClient.setQueryData(definitionKeys.agent('benim-ajan'), theirs);
    await screen.findByTestId('agent-stale');
    await user.click(screen.getByTestId('agent-stale-reload'));

    expect((screen.getByTestId('agent-field-role') as HTMLInputElement).value).toBe('Onların rolü');
    expect((await editor()).getAttribute('data-revision')).toBe('2');
    expect(screen.queryByTestId('agent-stale')).toBeNull();
  });

  it('follows a change made elsewhere silently while nothing is edited', async () => {
    await mountDetail();
    queryClient.setQueryData(
      definitionKeys.agent('benim-ajan'),
      nextRevision(saved, { ...saved.definition, name: 'Yeni ad' }),
    );
    await waitFor(() => expect(screen.getByTestId('agent-name').textContent).toBe('Yeni ad'));
    expect(screen.queryByTestId('agent-stale')).toBeNull();
  });

  it('shows the validation details when the server refuses a save', async () => {
    mockPreview();
    const { user } = await mountDetail();
    vi.spyOn(agentsApi, 'update').mockRejectedValue(
      new ApiClientError('api', 'Tanım geçersiz; kaydedilmedi', {
        status: 400,
        code: 'validation_failed',
        details: [{ path: 'tools.unknown', message: 'Tanınmayan araç' }],
      }),
    );
    await user.type(screen.getByTestId('agent-field-role'), ' ek');
    await waitFor(() => expect(saveButton().disabled).toBe(false));
    await user.click(saveButton());
    const error = await screen.findByTestId('agent-error');
    expect(error.textContent).toContain(t('agents.errors.invalid'));
    expect(error.textContent).toContain('tools.unknown: Tanınmayan araç');
    expect((await editor()).getAttribute('data-dirty')).toBe('true');
  });
});

describe('/agents/$agentId: built-in agent', () => {
  it('is read-only and is changed through "duplicate and edit"', async () => {
    const preview = mockPreview();
    const { user, reads, router } = await mountDetail(builtin);
    expect(screen.getByTestId('agent-readonly').textContent).toContain(t('agents.editor.readOnly'));
    expect(screen.queryByTestId('agent-save')).toBeNull();
    expect((screen.getByTestId('agent-field-role') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByTestId('agent-field-instructions') as HTMLTextAreaElement).disabled).toBe(
      true,
    );
    await user.click(tab('tools'));
    expect(
      ((await screen.findByTestId('agent-tool-skill.list')) as HTMLInputElement).disabled,
    ).toBe(true);
    await user.click(tab('skills'));
    expect(await screen.findByTestId('agent-skills-readonly')).toBeTruthy();
    expect(screen.queryByTestId('agent-skills-save')).toBeNull();
    await user.click(tab('history'));
    expect(screen.queryByTestId('agent-rollback')).toBeNull();
    expect(preview).not.toHaveBeenCalled();

    const copy = agentDetail('yerlesik-kopya', { definition: { name: 'Yerleşik ajan (kopya)' } });
    const duplicate = vi.spyOn(agentsApi, 'duplicate').mockImplementation(async () => {
      reads.details.set('yerlesik-kopya', copy);
      return copy;
    });
    await user.click(screen.getByTestId('agent-duplicate-edit'));
    const input = await screen.findByTestId('agent-duplicate-id');
    await user.clear(input);
    await user.type(input, 'yerlesik-kopya');
    await user.click(screen.getByTestId('agent-duplicate-submit'));

    await waitFor(() => expect(router.state.location.pathname).toBe('/agents/yerlesik-kopya'));
    expect(duplicate).toHaveBeenCalledExactlyOnceWith('yerlesik-ajan', 'yerlesik-kopya');
    await waitFor(() =>
      expect(screen.getByTestId('agent-name').textContent).toBe('Yerleşik ajan (kopya)'),
    );
    // The copy is the user's: it can be edited.
    expect((screen.getByTestId('agent-field-role') as HTMLInputElement).disabled).toBe(false);
  });
});

describe('/agents/$agentId: skills', () => {
  it('assigns skills through their own write and keeps unsaved edits', async () => {
    mockPreview();
    const { user } = await mountDetail();
    const assignSkills = vi
      .spyOn(agentsApi, 'assignSkills')
      .mockImplementation(async (_id, body) =>
        nextRevision(saved, { ...saved.definition, skills: body.skills }),
      );
    await user.type(screen.getByTestId('agent-field-role'), ' ek');

    await user.click(tab('skills'));
    const assigned = (await screen.findByTestId('agent-skill-form-kurallari')) as HTMLInputElement;
    expect(assigned.checked).toBe(true);
    // An invalid skill cannot be newly assigned.
    expect((screen.getByTestId('agent-skill-bozuk-skill') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByTestId('agent-skills-save') as HTMLButtonElement).disabled).toBe(true);

    await user.click(screen.getByTestId('agent-skill-api-sozlesmesi'));
    await user.click(screen.getByTestId('agent-skills-save'));

    await waitFor(async () => expect((await editor()).getAttribute('data-revision')).toBe('2'));
    expect(assignSkills).toHaveBeenCalledExactlyOnceWith('benim-ajan', {
      skills: ['form-kurallari', 'api-sozlesmesi'],
      baseRevision: 1,
    });
    // The role edit survived the assignment and now sits on revision 2.
    expect((await editor()).getAttribute('data-dirty')).toBe('true');
    expect(screen.queryByTestId('agent-stale')).toBeNull();
    await user.click(tab('general'));
    expect((screen.getByTestId('agent-field-role') as HTMLInputElement).value).toBe('Uzman ek');
  });

  it('marks assigned skills the library does not have, and explains a refused assignment', async () => {
    const { user } = await mountDetail(
      agentDetail('benim-ajan', {
        definition: { skills: ['silinmis-skill'] },
        agent: { missingSkills: ['silinmis-skill'] },
      }),
    );
    vi.spyOn(agentsApi, 'assignSkills').mockRejectedValue(
      new ApiClientError('api', 'Skill ataması geçersiz', {
        status: 400,
        code: 'validation_failed',
        details: [{ path: 'body.skills.0', message: '"silinmis-skill" adında bir skill yok' }],
      }),
    );
    await user.click(tab('skills'));
    expect((await screen.findByTestId('agent-skills-missing')).textContent).toContain(
      'silinmis-skill',
    );
    const orphan = (await screen.findByTestId('agent-skill-silinmis-skill')) as HTMLInputElement;
    expect(orphan.checked).toBe(true);
    await user.click(screen.getByTestId('agent-skill-form-kurallari'));
    await user.click(screen.getByTestId('agent-skills-save'));
    expect((await screen.findByTestId('agent-skills-save-error')).textContent).toContain(
      '"silinmis-skill" adında bir skill yok',
    );
  });
});

describe('/agents/$agentId: history', () => {
  const withHistory = agentDetail('benim-ajan', {
    agent: { revision: 3 },
    revisions: [
      revision(1, { origin: 'duplicate' }),
      revision(2),
      revision(3, { note: 'Skill ataması' }),
    ],
  });

  it('lists revisions, shows the diff of two of them and goes back after confirmation', async () => {
    const reads = mockAgentReads({ details: [withHistory] });
    const diff = vi.spyOn(agentsApi, 'diff').mockResolvedValue({
      from: 2,
      to: 3,
      added: 1,
      removed: 1,
      hunks: [
        {
          lines: [
            { kind: 'removed', text: 'skills: []', oldLine: 4, newLine: null },
            { kind: 'added', text: 'skills: [form-kurallari]', oldLine: null, newLine: 4 },
          ],
        },
      ],
    });
    const rolledBack = agentDetail('benim-ajan', {
      agent: { revision: 4 },
      definition: { role: 'Eski rol' },
    });
    const rollback = vi.spyOn(agentsApi, 'rollback').mockImplementation(async () => {
      reads.details.set('benim-ajan', rolledBack);
      return rolledBack;
    });
    const { user } = await mountAgents('/agents/benim-ajan');
    await editor();
    await user.click(tab('history'));

    const rows = within(screen.getByTestId('agent-revisions')).getAllByRole('listitem');
    expect(rows.map((item) => item.getAttribute('data-testid'))).toEqual([
      'agent-revision-3',
      'agent-revision-2',
      'agent-revision-1',
    ]);
    expect(rows[0]!.textContent).toContain(t('agents.history.current'));
    expect(rows[0]!.textContent).toContain('Skill ataması');
    expect(rows[2]!.textContent).toContain(t('agents.history.origin.duplicate'));
    // The newest revision has nothing to go back to.
    expect(within(rows[0]!).queryByTestId('agent-rollback')).toBeNull();

    const view = await screen.findByTestId('agent-diff');
    expect(diff).toHaveBeenCalledWith('benim-ajan', 2, 3);
    expect(view.textContent).toContain('skills: [form-kurallari]');

    await user.click(within(rows[2]!).getByTestId('agent-rollback'));
    expect(rollback).not.toHaveBeenCalled();
    await user.click(await screen.findByTestId('agent-rollback-confirm-accept'));
    await waitFor(async () => expect((await editor()).getAttribute('data-revision')).toBe('4'));
    expect(rollback).toHaveBeenCalledExactlyOnceWith('benim-ajan', 1);
  });

  it('explains a refused rollback', async () => {
    mockAgentReads({ details: [withHistory] });
    vi.spyOn(agentsApi, 'diff').mockResolvedValue({
      from: 2,
      to: 3,
      added: 0,
      removed: 0,
      hunks: [],
    });
    vi.spyOn(agentsApi, 'rollback').mockRejectedValue(
      new ApiClientError('api', 'Revizyon bulunamadı', { status: 400, code: 'validation_failed' }),
    );
    const { user } = await mountAgents('/agents/benim-ajan');
    await editor();
    await user.click(tab('history'));
    await user.click(screen.getAllByTestId('agent-rollback')[0]!);
    await user.click(await screen.findByTestId('agent-rollback-confirm-accept'));
    const error = await screen.findByTestId('agent-rollback-error');
    expect(error.textContent).toContain(t('agents.errors.invalid'));
    expect(error.textContent).toContain('Revizyon bulunamadı');
  });
});

describe('/agents/$agentId: trial task and runs', () => {
  const call = (id: string, tool: string, status: 'completed' | 'denied') => ({
    id,
    tool,
    status,
    summary: tool === 'Bash' ? 'ls' : 'skill: form-kurallari',
    detail: null,
    startedAt: '2026-12-19T08:00:01.000Z',
    finishedAt: '2026-12-19T08:00:02.000Z',
  });

  it('starts a real run on demand, follows it and shows refused tool calls', async () => {
    const { user, reads } = await mountDetail();
    const running = agentRun('run-9', { agentId: 'benim-ajan', input: 'Formu incele' });
    let current = running;
    reads.getRun.mockImplementation(async () => current);
    const startRun = vi.spyOn(agentsApi, 'startRun').mockResolvedValue(running);

    await user.click(tab('trial'));
    const start = screen.getByTestId('agent-trial-start') as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    expect(startRun).not.toHaveBeenCalled();
    await user.type(screen.getByTestId('agent-trial-input'), 'Formu incele');
    await user.click(start);
    // B71-17: a real model call is confirmed first; nothing has started yet.
    expect(startRun).not.toHaveBeenCalled();
    await user.click(await screen.findByTestId('agent-trial-confirm-accept'));

    const view = await screen.findByTestId('run-view');
    expect(startRun).toHaveBeenCalledExactlyOnceWith('benim-ajan', {
      input: 'Formu incele',
      taskType: 'test_scenario_generation',
    });
    expect(view.getAttribute('data-status')).toBe('running');
    expect(within(view).getByTestId('run-cancel')).toBeTruthy();
    expect(within(view).getByTestId('run-no-output').textContent).toBe(
      t('agents.run.outputPending'),
    );

    // `tool.denied` and `agent.run.completed` invalidate the run; the next read has the record.
    current = agentRun('run-9', {
      agentId: 'benim-ajan',
      input: 'Formu incele',
      status: 'completed',
      finishedAt: '2026-12-19T08:00:05.000Z',
      output: 'Bitti.',
      skills: [{ name: 'form-kurallari', revision: 2 }],
      skippedSkills: [{ name: 'eski-skill', reason: 'archived' }],
      toolCalls: [call('t1', 'skill.read', 'completed'), call('t2', 'Bash', 'denied')],
    });
    await queryClient.invalidateQueries({ queryKey: definitionKeys.run('run-9') });
    await waitFor(() => expect(view.getAttribute('data-status')).toBe('completed'));
    expect(within(view).queryByTestId('run-cancel')).toBeNull();
    expect(within(view).getByTestId('run-denied').textContent).toBe(
      t('agents.run.deniedSummary', { count: 1, tools: 'Bash' }),
    );
    const calls = within(view).getAllByTestId('run-tool-call');
    expect(calls.map((item) => item.getAttribute('data-status'))).toEqual(['completed', 'denied']);
    expect(calls[1]!.textContent).toContain(t('agents.run.tool.denied'));
    expect(calls[1]!.textContent).toContain(t('agents.run.deniedNote'));
    expect(within(view).getByTestId('run-skills').textContent).toContain(
      t('agents.run.skillRevision', { name: 'form-kurallari', revision: 2 }),
    );
    expect(within(view).getByTestId('run-skipped-skills').textContent).toContain(
      t('agents.run.skipReason.archived'),
    );
    await waitFor(() => expect(within(view).getByTestId('run-output').textContent).toBe('Bitti.'));

    // The run in view survives a look at another tab.
    await user.click(tab('general'));
    await user.click(tab('trial'));
    expect(screen.getByTestId('run-view').getAttribute('data-run')).toBe('run-9');
  });

  it('cancels a running trial', async () => {
    const { user, reads } = await mountDetail();
    const running = agentRun('run-9', { agentId: 'benim-ajan' });
    reads.getRun.mockResolvedValue(running);
    vi.spyOn(agentsApi, 'startRun').mockResolvedValue(running);
    const cancelRun = vi
      .spyOn(agentsApi, 'cancelRun')
      .mockResolvedValue({ ...running, status: 'cancelled', finishedAt: running.startedAt });
    await user.click(tab('trial'));
    await user.type(screen.getByTestId('agent-trial-input'), 'Bekle');
    await user.click(screen.getByTestId('agent-trial-start'));
    await user.click(await screen.findByTestId('agent-trial-confirm-accept'));
    await user.click(await screen.findByTestId('run-cancel'));
    await waitFor(() =>
      expect(screen.getByTestId('run-view').getAttribute('data-status')).toBe('cancelled'),
    );
    expect(cancelRun).toHaveBeenCalledExactlyOnceWith('run-9');
    expect(screen.getByTestId('run-cancelled')).toBeTruthy();
  });

  it('shows the reason the server gives when a run is refused (every run slot taken)', async () => {
    const { user } = await mountDetail();
    const reason = 'Aynı anda en çok 4 ajan çalıştırması yürütülebilir ve hepsi dolu.';
    vi.spyOn(agentsApi, 'startRun').mockRejectedValue(conflictError(undefined, reason));
    await user.click(tab('trial'));
    await user.type(screen.getByTestId('agent-trial-input'), 'Formu incele');
    await user.click(screen.getByTestId('agent-trial-start'));
    await user.click(await screen.findByTestId('agent-trial-confirm-accept'));
    const refused = await screen.findByTestId('agent-trial-refused');
    expect(refused.textContent).toContain(t('agents.trial.refused'));
    expect(refused.textContent).toContain(reason);
    expect(screen.queryByTestId('run-view')).toBeNull();
    // The task text is kept for another try.
    expect((screen.getByTestId('agent-trial-input') as HTMLTextAreaElement).value).toBe(
      'Formu incele',
    );
  });

  it('does not offer a trial for an agent that is not enabled, and warns about unsaved edits', async () => {
    mockPreview();
    const { user } = await mountDetail(
      agentDetail('benim-ajan', { definition: { status: 'disabled' } }),
    );
    await user.click(tab('trial'));
    expect(screen.getByTestId('agent-trial-blocked').textContent).toContain(
      t('agents.trial.notEnabled'),
    );
    expect((screen.getByTestId('agent-trial-input') as HTMLTextAreaElement).disabled).toBe(true);
    await user.click(tab('general'));
    await user.type(screen.getByTestId('agent-field-role'), ' ek');
    await user.click(tab('trial'));
    expect(screen.getByTestId('agent-trial-unsaved')).toBeTruthy();
  });

  it('lists the run history newest first and labels interrupted and timed-out runs', async () => {
    const runs = [
      agentRun('run-1', {
        agentId: 'benim-ajan',
        status: 'completed',
        input: 'İlk görev',
        startedAt: '2026-12-19T08:00:00.000Z',
        finishedAt: '2026-12-19T08:00:42.000Z',
        toolCalls: [call('t1', 'Bash', 'denied')],
      }),
      agentRun('run-2', {
        agentId: 'benim-ajan',
        status: 'interrupted',
        input: 'Yarıda kalan',
        startedAt: '2026-12-19T09:00:00.000Z',
        finishedAt: '2026-12-19T09:00:10.000Z',
      }),
      agentRun('run-3', {
        agentId: 'benim-ajan',
        status: 'failed',
        input: 'Uzun süren',
        parentRunId: 'run-0',
        startedAt: '2026-12-19T10:00:00.000Z',
        finishedAt: '2026-12-19T10:10:00.000Z',
        error: { code: 'timeout', message: 'Süre sınırı aşıldı', retryable: true },
      }),
    ];
    const { user } = await mountDetail(saved, runs);
    await user.click(tab('runs'));

    const rows = await screen.findAllByTestId('agent-run-row');
    expect(rows.map((item) => item.getAttribute('data-run'))).toEqual(['run-3', 'run-2', 'run-1']);
    expect(within(rows[0]!).getByTestId('run-status').textContent).toBe(
      t('agents.run.status.failed'),
    );
    expect(rows[0]!.textContent).toContain(t('agents.run.timeoutBadge'));
    expect(within(rows[1]!).getByTestId('run-status').textContent).toBe(
      t('agents.run.status.interrupted'),
    );
    expect(rows[2]!.textContent).toContain(t('agents.runs.denied', { count: 1 }));
    expect(rows[2]!.textContent).toContain('42 sn');

    await user.click(within(rows[0]!).getByTestId('agent-run-toggle'));
    const failed = await within(rows[0]!).findByTestId('run-view');
    expect(within(failed).getByTestId('run-error').textContent).toContain(
      t('agents.run.timeoutTitle'),
    );
    expect(within(failed).getByTestId('run-error').textContent).toContain('Süre sınırı aşıldı');
    expect(failed.textContent).toContain(t('agents.run.delegated'));

    await user.click(within(rows[1]!).getByTestId('agent-run-toggle'));
    const interrupted = await within(rows[1]!).findByTestId('run-view');
    expect(within(interrupted).getByTestId('run-interrupted').textContent).toContain(
      t('agents.run.interruptedNote'),
    );
    // One run is open at a time.
    expect(within(rows[0]!).queryByTestId('run-view')).toBeNull();
  });

  it('says when the agent has no runs', async () => {
    const { user } = await mountDetail();
    await user.click(tab('runs'));
    expect((await screen.findByTestId('agent-runs-empty')).textContent).toContain(
      t('agents.runs.empty'),
    );
  });
});

describe('/agents/$agentId: status, validation and delete', () => {
  it('changes status from the page and keeps unsaved edits', async () => {
    mockPreview();
    const { user } = await mountDetail();
    const setStatus = vi
      .spyOn(agentsApi, 'setStatus')
      .mockImplementation(async (_id, status) =>
        nextRevision(saved, { ...saved.definition, status }),
      );
    await user.type(screen.getByTestId('agent-field-role'), ' ek');
    await user.click(screen.getByTestId('agent-actions'));
    await user.click(await screen.findByRole('menuitem', { name: t('agents.actions.disable') }));

    await waitFor(() =>
      expect(screen.getByTestId('agent-status').getAttribute('data-status')).toBe('disabled'),
    );
    expect(setStatus).toHaveBeenCalledExactlyOnceWith('benim-ajan', 'disabled');
    expect((screen.getByTestId('agent-field-role') as HTMLInputElement).value).toBe('Uzman ek');
    expect(screen.queryByTestId('agent-stale')).toBeNull();
  });

  it('validates the text the server rendered', async () => {
    const { user } = await mountDetail();
    const validate = vi.spyOn(agentsApi, 'validate').mockResolvedValue({
      valid: false,
      definition: null,
      issues: [{ severity: 'error', code: 'x.y', message: 'Bozuk' }],
    });
    await user.click(screen.getByTestId('agent-validate'));
    const result = await screen.findByTestId('agent-validation');
    expect(validate).toHaveBeenCalledExactlyOnceWith(saved.markdown);
    expect(result.getAttribute('data-valid')).toBe('false');
    expect(result.textContent).toBe(t('agents.editor.validateFailed', { errors: 1, warnings: 0 }));
  });

  it('deletes after confirmation and returns to the list', async () => {
    const { user, reads, router } = await mountDetail();
    const remove = vi.spyOn(agentsApi, 'remove').mockImplementation(async (id) => {
      reads.details.delete(id);
    });
    await user.click(screen.getByTestId('agent-actions'));
    await user.click(await screen.findByRole('menuitem', { name: t('agents.actions.delete') }));
    await user.click(await screen.findByTestId('agent-delete-confirm-accept'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/agents'));
    expect(remove).toHaveBeenCalledExactlyOnceWith('benim-ajan');
  });
});
