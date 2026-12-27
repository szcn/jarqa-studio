import { describe, expect, it } from 'vitest';
import {
  analysisFor,
  contextFor,
  criteriaCount,
  descriptionText,
  groupCriteria,
  jiraDate,
  linkedRuns,
  mergeQuestions,
  newerChangedRead,
  panelSource,
  riskScore,
  siteOf,
  traceCoverage,
} from './model';
import { AC1, AC2, AC_AI, AC_ASSUMED, conversationContext, criterion, jiraRead } from './testing';

describe('panel source', () => {
  it('follows the most specific reference of the target', () => {
    expect(
      panelSource({ readId: 'r1', connectionId: 'c1', issueKey: 'DEMO-1', runId: 'run-1' }),
    ).toEqual({ via: 'read', readId: 'r1' });
    expect(panelSource({ connectionId: 'c1', issueKey: 'DEMO-1', runId: 'run-1' })).toEqual({
      via: 'issue',
      connectionId: 'c1',
      issueKey: 'DEMO-1',
    });
    expect(panelSource({ runId: 'run-1', conversationId: 'k1' })).toEqual({
      via: 'run',
      runId: 'run-1',
    });
    expect(panelSource({ conversationId: 'k1' })).toEqual({
      via: 'conversation',
      conversationId: 'k1',
    });
  });

  it('is nothing without a usable reference (a key without its connection is not one)', () => {
    expect(panelSource({})).toEqual({ via: 'none' });
    expect(panelSource({ issueKey: 'DEMO-1' })).toEqual({ via: 'none' });
  });
});

describe('criteria groups', () => {
  it('keeps the three kinds apart, each criterion once, in order', () => {
    const groups = groupCriteria(
      [criterion(AC2, { order: 1 }), criterion(AC1, { order: 0 })],
      [criterion(AC_AI, { kind: 'ai_suggested' }), criterion(AC_ASSUMED, { kind: 'assumption' })],
      // A run's frozen copy repeats what the other lists already have.
      [criterion(AC1), criterion(AC_AI, { kind: 'ai_suggested' })],
    );
    expect(groups.explicit.map((item) => item.id)).toEqual([AC1, AC2]);
    expect(groups.ai_suggested.map((item) => item.id)).toEqual([AC_AI]);
    expect(groups.assumption.map((item) => item.id)).toEqual([AC_ASSUMED]);
    expect(criteriaCount(groups)).toBe(4);
  });

  it('never moves a suggestion into the explicit group', () => {
    const groups = groupCriteria([criterion(AC_AI, { kind: 'ai_suggested' })]);
    expect(groups.explicit).toEqual([]);
  });
});

describe('coverage', () => {
  const trace = (status: 'verified' | 'failed' | 'not_in_plan') => ({
    criterionId: AC1,
    kind: 'explicit' as const,
    sourceField: 'description',
    sourceLabel: 'Açıklama',
    text: 'x',
    status,
    scenarioIds: [],
    caseIds: [],
    assertionIds: [],
    evidenceIds: [],
  });

  it('has no percentage when there are no criteria', () => {
    expect(traceCoverage([])).toEqual({ total: 0, verified: 0, percent: null });
  });

  it('counts only verified criteria', () => {
    expect(traceCoverage([trace('verified'), trace('failed'), trace('not_in_plan')])).toEqual({
      total: 3,
      verified: 1,
      percent: 33,
    });
  });
});

describe('newer read', () => {
  const shown = { id: 'r1', readAt: '2026-12-19T10:00:00.000Z', contentHash: 'a'.repeat(64) };

  it('is announced only when it is later and its content differs', () => {
    const later = { id: 'r2', readAt: '2026-12-19T11:00:00.000Z', contentHash: 'b'.repeat(64) };
    expect(newerChangedRead(shown, [later, shown])).toBe(later);
    expect(newerChangedRead(shown, [{ ...later, contentHash: shown.contentHash }, shown])).toBe(
      null,
    );
    expect(newerChangedRead(shown, [shown])).toBe(null);
    expect(newerChangedRead(shown, [])).toBe(null);
    // An older read that differs is history, not an update.
    expect(newerChangedRead(shown, [{ ...later, readAt: '2026-12-19T09:00:00.000Z' }, shown])).toBe(
      null,
    );
  });
});

describe('conversation context', () => {
  const read = jiraRead();

  it('counts only when its focus is the issue on screen', () => {
    const context = conversationContext(read);
    expect(contextFor(context, read)).toBe(context);
    expect(contextFor(context, { connectionId: 'conn-1', issueKey: 'DEMO-2' })).toBe(null);
    expect(contextFor(context, { connectionId: 'conn-2', issueKey: 'DEMO-1' })).toBe(null);
    expect(contextFor({ ...context, focus: null }, read)).toBe(null);
    expect(contextFor(undefined, read)).toBe(null);
  });

  it('lists the runs of this issue, newest link first', () => {
    const context = conversationContext(read, {
      runs: [
        { runId: 'a', readId: 'read-1', issueKey: 'DEMO-1', linkedAt: '2026-12-19T10:00:00.000Z' },
        { runId: 'x', readId: 'read-9', issueKey: 'DEMO-9', linkedAt: '2026-12-19T12:00:00.000Z' },
        { runId: 'b', readId: 'read-1', issueKey: 'DEMO-1', linkedAt: '2026-12-19T11:00:00.000Z' },
      ],
    });
    expect(linkedRuns(context, 'DEMO-1').map((run) => run.runId)).toEqual(['b', 'a']);
    expect(linkedRuns(null, 'DEMO-1')).toEqual([]);
  });

  it('merges open questions by id', () => {
    const question = (id: string) => ({
      id,
      kind: 'conflict' as const,
      text: id,
      criterionId: null,
      origin: 'server' as const,
      quotes: [],
    });
    expect(
      mergeQuestions([question('q1')], [question('q1'), question('q2')]).map((item) => item.id),
    ).toEqual(['q1', 'q2']);
  });
});

describe('values from Jira', () => {
  it('reads ISO dates, with the offset form Jira uses', () => {
    expect(jiraDate('2026-12-18T09:30:00.000+0300')?.toISOString()).toBe(
      '2026-12-18T06:30:00.000Z',
    );
    expect(jiraDate('2026-12-18T09:30:00Z')?.toISOString()).toBe('2026-12-18T09:30:00.000Z');
    expect(jiraDate('2026-12-18')).not.toBe(null);
  });

  it.each([
    '',
    'yarın',
    '<img src=x onerror=alert(1)>',
    'javascript:alert(1)',
    'https://staging.evil.example.test',
    '2026-13-45T99:99:99Z',
    '1734600000000',
    'Dec 18 2026',
    '2026-12-18T09:30:00Z; DROP TABLE',
  ])('refuses %j as a date', (value) => {
    expect(jiraDate(value)).toBe(null);
  });

  it('refuses null and undefined', () => {
    expect(jiraDate(null)).toBe(null);
    expect(jiraDate(undefined)).toBe(null);
  });

  it('names the site of an http(s) issue address and nothing else', () => {
    expect(siteOf('https://ornek.atlassian.net/browse/DEMO-1')).toBe('https://ornek.atlassian.net');
    expect(siteOf('http://127.0.0.1:8897/browse/DEMO-1')).toBe('http://127.0.0.1:8897');
    expect(siteOf('javascript:alert(1)')).toBe(null);
    expect(siteOf('https://user:pw@evil.example.test/browse/DEMO-1')).toBe(null);
    expect(siteOf('/browse/DEMO-1')).toBe(null);
  });
});

describe('description, scope and risk', () => {
  it('prefers the cleaned Markdown and falls back to the plain text of an older read', () => {
    expect(descriptionText({ description: 'düz', descriptionMarkdown: '# Başlık\n- bir' })).toBe(
      '# Başlık\n- bir',
    );
    expect(descriptionText({ description: 'düz', descriptionMarkdown: '  ' })).toBe('düz');
  });

  it('gives the analysis only for the read it was computed from', () => {
    const read = jiraRead('read-1');
    const analysis = {
      readId: 'read-1',
      scope: { inScope: [], outOfScope: [], basis: [] },
      risk: { level: 'low' as const, factors: [] },
    };
    const context = { ...conversationContext(read), analysis };
    expect(analysisFor(context, read)).toEqual({ state: 'ready', analysis });
    expect(analysisFor(context, { id: 'read-2' })).toEqual({ state: 'other_read' });
    expect(analysisFor(conversationContext(read), read)).toEqual({ state: 'none' });
    expect(analysisFor(null, read)).toEqual({ state: 'none' });
  });

  it('scores a risk as the sum of its weights, capped at 100', () => {
    const factor = (weight: number) => ({ code: 'priority' as const, weight, detail: '' });
    expect(riskScore({ factors: [] })).toBe(0);
    expect(riskScore({ factors: [factor(30), factor(10), factor(5)] })).toBe(45);
    expect(riskScore({ factors: [factor(60), factor(60)] })).toBe(100);
  });
});
