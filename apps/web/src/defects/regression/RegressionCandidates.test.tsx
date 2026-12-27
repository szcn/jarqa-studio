import type { ConversationJiraContext, JiraRegressionCandidate } from '@studio/contracts';
import { ConversationJiraContext as ContextSchema } from '@studio/contracts';
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../api/client';
import { jiraApi } from '../../api/jira';
import { jiraKeys, staleJiraKeysForEvent } from '../../api/jiraQueries';
import { t } from '../../i18n';
import { mountAt } from '../../runs/rerun/testing';
import { online, resetRunTests } from '../../runs/testing';
import { RegressionCandidates } from './RegressionCandidates';
import { candidatesOfContext, orderedCandidates } from './model';

beforeEach(online);
afterEach(resetRunTests);

const at = (minute: number) => `2026-12-19T10:${String(minute).padStart(2, '0')}:00.000Z`;

const candidate = (
  runId: string,
  over: Partial<JiraRegressionCandidate> = {},
): JiraRegressionCandidate => ({
  runId,
  key: 'DEMO-1',
  relation: 'same_issue',
  finishedAt: at(1),
  verdict: 'failed',
  ...over,
});

const context = (over: Partial<ConversationJiraContext> = {}): ConversationJiraContext => ({
  ...ContextSchema.parse({
    conversationId: 'c-1',
    focus: { connectionId: 'jc-1', issueKey: 'DEMO-1', readId: 'jr-1', setAt: at(0) },
    read: null,
    proposals: [],
    questions: [],
    runs: [],
  }),
  ...over,
});

describe('regression candidate rules', () => {
  it('uses the conversation`s list only for its focus issue and connection', () => {
    const items = [candidate('run-1')];
    const ctx = context({ regressionCandidates: items });
    expect(candidatesOfContext(ctx, 'DEMO-1')).toBe(items);
    expect(candidatesOfContext(ctx, 'DEMO-1', 'jc-1')).toBe(items);
    expect(candidatesOfContext(ctx, 'DEMO-1', 'jc-2')).toBeNull();
    expect(candidatesOfContext(ctx, 'DEMO-2')).toBeNull();
    expect(candidatesOfContext(context({ focus: null }), 'DEMO-1')).toBeNull();
    expect(candidatesOfContext(undefined, 'DEMO-1')).toBeNull();
  });

  it('lists the issue`s own runs first, newest first', () => {
    const ordered = orderedCandidates([
      candidate('run-linked', { relation: 'linked_issue', key: 'DEMO-4', finishedAt: at(9) }),
      candidate('run-old', { finishedAt: at(1) }),
      candidate('run-new', { finishedAt: at(5) }),
    ]);
    expect(ordered.map((item) => item.runId)).toEqual(['run-new', 'run-old', 'run-linked']);
  });

  it('a newly linked run makes the candidates stale', () => {
    const keys = staleJiraKeysForEvent({
      type: 'jira.run.linked',
      payload: { runId: 'run-1' },
    } as never);
    expect(keys).toContainEqual(jiraKeys.regressions);
    expect(jiraKeys.regression('DEMO-1', 'jc-1').slice(0, 2)).toEqual([...jiraKeys.regressions]);
  });
});

describe('RegressionCandidates', () => {
  it('reads the issue`s candidates and shows verdict, relation, report link and rerun', async () => {
    const read = vi.spyOn(jiraApi.issues, 'regressionCandidates').mockResolvedValue({
      items: [
        candidate('run-linked', {
          relation: 'linked_issue',
          key: 'DEMO-4',
          verdict: 'passed',
          finishedAt: at(9),
        }),
        candidate('run-1'),
      ],
    });
    const context = vi.spyOn(jiraApi.conversation, 'context');
    await mountAt('/', <RegressionCandidates issueKey="DEMO-1" connectionId="jc-1" />);
    const rows = await screen.findAllByTestId('regression-candidate');
    expect(read).toHaveBeenCalledWith('DEMO-1', 'jc-1', expect.anything());
    expect(context).not.toHaveBeenCalled();
    expect(screen.getByTestId('regression-candidates').getAttribute('data-source')).toBe('issue');
    expect(rows.map((row) => row.getAttribute('data-run-id'))).toEqual(['run-1', 'run-linked']);
    expect(rows[0]!.textContent).toContain(t('report.verdict.overall.failed'));
    expect(rows[0]!.textContent).toContain(t('jira.regression.relation.same_issue'));
    expect(rows[1]!.textContent).toContain('DEMO-4');
    expect(rows[1]!.textContent).toContain(t('jira.regression.relation.linked_issue'));
    expect(rows[1]!.textContent).toContain(t('report.verdict.overall.passed'));
    expect(screen.getByTestId('regression-count').textContent).toBe(
      t('jira.regression.count', { count: 2 }),
    );
    const link = within(rows[0]!).getByTestId('regression-report-link');
    expect(link.getAttribute('href')).toBe('/runs/run-1/report');
    const rerun = within(rows[0]!).getByTestId('rerun-open');
    expect(rerun.getAttribute('data-run-id')).toBe('run-1');
    expect(rerun.getAttribute('aria-haspopup')).toBe('dialog');
    expect(rerun.getAttribute('aria-label')).toBe(
      t('jira.regression.rerunOf', { key: 'DEMO-1', id: 'run-1' }),
    );
    // The accessible names begin with the words on the control (WCAG 2.5.3).
    expect(rerun.getAttribute('aria-label')).toContain(rerun.textContent);
    expect(link.getAttribute('aria-label')).toContain(link.textContent);
    // A group with a heading in the panel; never a second landmark of the page.
    const list = screen.getByTestId('regression-candidates');
    expect(list.getAttribute('role')).toBe('group');
    expect(list.tagName).toBe('DIV');
    expect(within(list).getByRole('heading', { level: 4 }).textContent).toBe(
      t('jira.regression.title'),
    );
  });

  it('in the chat card the title is a plain line: no heading level is skipped there', async () => {
    vi.spyOn(jiraApi.issues, 'regressionCandidates').mockResolvedValue({
      items: [candidate('run-1')],
    });
    await mountAt('/', <RegressionCandidates issueKey="DEMO-1" heading={false} />);
    await screen.findAllByTestId('regression-candidate');
    const list = screen.getByTestId('regression-candidates');
    expect(within(list).queryByRole('heading')).toBeNull();
    expect(list.textContent).toContain(t('jira.regression.title'));
  });

  it('opens the FAZ 6 rerun dialog of the candidate`s run; nothing starts by itself', async () => {
    vi.spyOn(jiraApi.issues, 'regressionCandidates').mockResolvedValue({
      items: [candidate('run-1')],
    });
    const { user } = await mountAt('/', <RegressionCandidates issueKey="DEMO-1" />);
    await user.click(await screen.findByTestId('rerun-open'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toBeTruthy();
    expect(screen.getByTestId('rerun-open').getAttribute('data-run-id')).toBe('run-1');
  });

  it('in a conversation whose focus is the issue, uses the context`s list without a second read', async () => {
    const read = vi.spyOn(jiraApi.issues, 'regressionCandidates');
    vi.spyOn(jiraApi.conversation, 'context').mockResolvedValue(
      context({ regressionCandidates: [candidate('run-ctx', { verdict: 'inconclusive' })] }),
    );
    await mountAt('/', <RegressionCandidates issueKey="DEMO-1" conversationId="c-1" />);
    const row = await screen.findByTestId('regression-candidate');
    expect(row.getAttribute('data-run-id')).toBe('run-ctx');
    expect(row.textContent).toContain(t('report.verdict.overall.inconclusive'));
    expect(screen.getByTestId('regression-candidates').getAttribute('data-source')).toBe(
      'conversation',
    );
    expect(read).not.toHaveBeenCalled();
  });

  it('asks the issue`s own route when the conversation is focused on another issue', async () => {
    const read = vi
      .spyOn(jiraApi.issues, 'regressionCandidates')
      .mockResolvedValue({ items: [candidate('run-9', { key: 'DEMO-4' })] });
    vi.spyOn(jiraApi.conversation, 'context').mockResolvedValue(
      context({ regressionCandidates: [candidate('run-ctx')] }),
    );
    await mountAt('/', <RegressionCandidates issueKey="DEMO-4" conversationId="c-1" />);
    const row = await screen.findByTestId('regression-candidate');
    expect(row.getAttribute('data-run-id')).toBe('run-9');
    expect(read).toHaveBeenCalledWith('DEMO-4', undefined, expect.anything());
  });

  it('says so when there is no candidate', async () => {
    vi.spyOn(jiraApi.issues, 'regressionCandidates').mockResolvedValue({ items: [] });
    await mountAt('/', <RegressionCandidates issueKey="DEMO-2" />);
    expect((await screen.findByTestId('regression-empty')).textContent).toBe(
      t('jira.regression.empty'),
    );
    expect(screen.queryByTestId('rerun-open')).toBeNull();
  });

  it('a failed read is named and can be tried again', async () => {
    const read = vi
      .spyOn(jiraApi.issues, 'regressionCandidates')
      .mockRejectedValueOnce(new ApiClientError('api', 'olmadı', { status: 500 }))
      .mockResolvedValue({ items: [candidate('run-1')] });
    const { user } = await mountAt('/', <RegressionCandidates issueKey="DEMO-1" />);
    const error = await screen.findByTestId('regression-error');
    expect(error.textContent).toContain(t('jira.regression.failed'));
    await user.click(screen.getByTestId('regression-retry'));
    await screen.findByTestId('regression-candidate');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('lists five and opens the rest on request', async () => {
    vi.spyOn(jiraApi.issues, 'regressionCandidates').mockResolvedValue({
      items: Array.from({ length: 7 }, (_, index) =>
        candidate(`run-${index}`, { finishedAt: at(index) }),
      ),
    });
    const { user } = await mountAt('/', <RegressionCandidates issueKey="DEMO-1" />);
    await waitFor(() => expect(screen.getAllByTestId('regression-candidate')).toHaveLength(5));
    const toggle = screen.getByTestId('regression-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await user.click(toggle);
    expect(screen.getAllByTestId('regression-candidate')).toHaveLength(7);
    expect(screen.getByTestId('regression-toggle').textContent).toBe(t('jira.regression.showLess'));
  });
});
