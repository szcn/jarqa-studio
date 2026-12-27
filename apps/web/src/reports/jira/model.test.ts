import { describe, expect, it } from 'vitest';
import {
  countByStatus,
  CRITERION_STATUS,
  jiraInstant,
  orderedCriteria,
  recheckState,
  safeHttpUrl,
  type CriterionStatus,
} from './model';

const trace = (criterionId: string, status: CriterionStatus) => ({
  criterionId,
  kind: 'explicit' as const,
  sourceField: 'description',
  sourceLabel: 'Açıklama',
  text: criterionId,
  status,
  scenarioIds: [],
  caseIds: [],
  assertionIds: [],
  evidenceIds: [],
});

describe('criteria of a linked issue', () => {
  it('names a criterion the plan left out as that, never as a failure', () => {
    expect(CRITERION_STATUS.not_in_plan.labelKey).toBe('report.trace.status.not_in_plan');
    expect(CRITERION_STATUS.not_in_plan.tone).not.toBe('failure');
    expect(CRITERION_STATUS.verified.tone).toBe('success');
  });

  it('orders by status, measured first and the plan gap last', () => {
    const all = [
      trace('AC-1', 'not_in_plan'),
      trace('AC-2', 'failed'),
      trace('AC-3', 'verified'),
      trace('AC-4', 'not_in_plan'),
    ];
    expect(orderedCriteria(all).map((item) => item.criterionId)).toEqual([
      'AC-3',
      'AC-2',
      'AC-1',
      'AC-4',
    ]);
    expect(countByStatus(all, 'not_in_plan')).toBe(2);
  });
});

describe('what Jira sent', () => {
  it('shows a real instant as one and anything else as the text it is', () => {
    expect(jiraInstant('2026-12-19T10:00:00.000+0000').iso).toBe('2026-12-19T10:00:00.000Z');
    expect(jiraInstant('<img src=x>')).toEqual({ text: '<img src=x>', iso: null });
    expect(jiraInstant('yesterday').iso).toBeNull();
  });

  it('links http and https only', () => {
    expect(safeHttpUrl('https://ornek.atlassian.net/browse/DEMO-1')).toBe(
      'https://ornek.atlassian.net/browse/DEMO-1',
    );
    expect(safeHttpUrl('javascript:alert(1)')).toBeNull();
    expect(safeHttpUrl('data:text/html,x')).toBeNull();
    expect(safeHttpUrl('not a url')).toBeNull();
  });

  it('says whether the issue was read again and what that found', () => {
    const latest = { readId: 'jr-2', readAt: '2026-12-19T11:00:00.000Z', jiraUpdated: 'x' };
    const diff = (changed: boolean) => ({ changed }) as Parameters<typeof recheckState>[0]['diff'];
    expect(recheckState({ latest: null, diff: null })).toBe('never');
    expect(recheckState({ latest, diff: diff(false) })).toBe('unchanged');
    expect(recheckState({ latest, diff: diff(true) })).toBe('changed');
  });
});
