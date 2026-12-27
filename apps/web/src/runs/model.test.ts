import { describe, expect, it } from 'vitest';
import { ApiClientError } from '../api/client';
import { t } from '../i18n';
import { READ_FAILURES } from './testing';
import {
  aiJudgement,
  assertion,
  finishedCase,
  finishedRun,
  runAt,
  runCounts,
  testCase,
  testRun,
} from '../test/runs';
import {
  activeAgent,
  runScopedSkills,
  blockedCases,
  describeControlFailure,
  elapsedMs,
  failedCases,
  filterRuns,
  isNotFound,
  resultCounts,
  runProgress,
  summarizeAssertions,
} from './model';

describe('elapsedMs', () => {
  it('uses the server duration of an ended run and counts a live run from its start', () => {
    expect(elapsedMs(finishedRun(), Date.parse(runAt(9999)))).toBe(59_000);
    expect(elapsedMs(testRun(), Date.parse(runAt(31)))).toBe(30_000);
    // A clock behind the server's never shows a negative time.
    expect(elapsedMs(testRun(), Date.parse(runAt(0)))).toBe(0);
  });

  it('has no duration before the run starts', () => {
    expect(elapsedMs(testRun('r', { state: 'created', startedAt: null }), Date.now())).toBeNull();
  });
});

describe('runProgress', () => {
  it('gives a percentage only to a replay, whose total is known in advance', () => {
    const counts = runCounts({ total: 4, passed: 1, open: 3 });
    expect(runProgress(testRun('r', { mode: 'replay', counts }))).toEqual({
      done: 1,
      total: 4,
      percent: 25,
    });
    expect(runProgress(testRun('r', { mode: 'agent', counts }))).toEqual({
      done: 1,
      total: 4,
      percent: null,
    });
  });

  it('is absent while the run has no tests', () => {
    expect(runProgress(testRun('r', { counts: runCounts() }))).toBeNull();
    expect(runProgress(testRun('r', { mode: 'replay', counts: runCounts() }))).toBeNull();
  });
});

describe('activeAgent', () => {
  it('is the agent calling tools now, with only its own skills', () => {
    const run = testRun('r', {
      agents: [
        { id: 'yonlendirici', name: 'Yönlendirici', version: null },
        { id: 'ui-uzmani', name: 'UI uzmanı', version: '2.0.0' },
      ],
      skills: [
        { name: 'genel-kurallar', version: null, revision: 1, agentId: 'yonlendirici' },
        { name: 'form-kurallari', version: '1.0.0', revision: 3, agentId: 'ui-uzmani' },
      ],
      currentAgentId: 'ui-uzmani',
    });
    const agent = activeAgent(run);
    expect(agent?.name).toBe('UI uzmanı');
    expect(agent?.skills.map((skill) => skill.name)).toEqual(['form-kurallari']);
  });

  it('is null when no agent is calling tools, and keeps an unknown id as the name', () => {
    expect(activeAgent(testRun('r', { currentAgentId: null }))).toBeNull();
    expect(activeAgent(testRun('r', { currentAgentId: 'bilinmeyen' }))).toMatchObject({
      id: 'bilinmeyen',
      name: 'bilinmeyen',
      skills: [],
    });
  });
});

describe('runScopedSkills', () => {
  it('is the skills given to the run alone, which no agent carries', () => {
    const run = testRun('r', {
      skills: [
        { name: 'genel-kurallar', version: null, revision: 1, agentId: 'yonlendirici' },
        { name: 'kampanya-kurallari', version: null, revision: 2, agentId: null },
      ],
      currentAgentId: 'yonlendirici',
    });
    expect(runScopedSkills(run).map((skill) => skill.name)).toEqual(['kampanya-kurallari']);
    expect(activeAgent(run)?.skills.map((skill) => skill.name)).toEqual(['genel-kurallar']);
  });
});

describe('results', () => {
  it('lists only non-zero result counts, failures first', () => {
    const counts = runCounts({ total: 6, passed: 3, failed: 1, blocked: 2 });
    expect(resultCounts(counts)).toEqual([
      { result: 'failed', count: 1 },
      { result: 'blocked', count: 2 },
      { result: 'passed', count: 3 },
    ]);
    expect(resultCounts(runCounts())).toEqual([]);
  });

  it('separates failed and errored tests (rerun scope) from blocked ones', () => {
    const cases = [
      finishedCase('a', 'passed'),
      finishedCase('b', 'failed'),
      finishedCase('c', 'error'),
      finishedCase('d', 'blocked'),
      testCase('e'),
    ];
    expect(failedCases(cases).map((c) => c.id)).toEqual(['b', 'c']);
    expect(blockedCases(cases).map((c) => c.id)).toEqual(['d']);
  });

  it('counts measured assertions apart from AI judgements; an AI "failed" is not a failed assertion', () => {
    const summary = summarizeAssertions([
      assertion('a1'),
      assertion('a2', { status: 'failed', failureReason: 'Metin farklı' }),
      assertion('a3', { status: 'error' }),
      aiJudgement('j1'),
      aiJudgement('j2', { status: 'failed' }),
    ]);
    expect(summary.deterministic).toEqual({
      total: 3,
      passed: 1,
      failed: 1,
      inconclusive: 0,
      error: 1,
    });
    expect(summary.ai).toMatchObject({ total: 2, passed: 1, failed: 1 });
    expect(summary.failed.map((item) => item.id)).toEqual(['a2']);
  });
});

describe('filterRuns', () => {
  const runs = [
    testRun('live'),
    testRun('paused', { state: 'paused' }),
    finishedRun('ok', 'passed'),
    finishedRun('bad', 'failed'),
    testRun('stopped', { state: 'cancelled', finishedAt: runAt(9) }),
  ];
  const ids = (
    phase: 'all' | 'live' | 'ended',
    result: Parameters<typeof filterRuns>[1]['result'],
  ) => filterRuns(runs, { phase, result }).map((run) => run.id);

  it('filters by lifecycle and by result independently', () => {
    expect(ids('all', 'all')).toHaveLength(5);
    expect(ids('live', 'all')).toEqual(['live', 'paused']);
    expect(ids('ended', 'all')).toEqual(['ok', 'bad', 'stopped']);
    expect(ids('all', 'failed')).toEqual(['bad']);
    expect(ids('all', 'none')).toEqual(['live', 'paused', 'stopped']);
    expect(ids('ended', 'none')).toEqual(['stopped']);
    expect(ids('live', 'passed')).toEqual([]);
  });
});

describe('describeControlFailure', () => {
  it('shows a 409 as a refusal with the server reason, anything else as a failed request', () => {
    const refused = describeControlFailure(
      new ApiClientError('api', 'Koşu şu an duraklatılamaz', {
        status: 409,
        code: 'conflict',
        serverCode: 'conflict',
      }),
    );
    expect(refused).toEqual({
      refused: true,
      message: t('run.controls.refused', { reason: 'Koşu şu an duraklatılamaz' }),
      detail: null,
    });

    const failed = describeControlFailure(new ApiClientError('network', 'fetch failed'));
    expect(failed.refused).toBe(false);
    expect(failed.message).toBe(t('run.controls.failed'));
    expect(describeControlFailure(new Error('x'))).toMatchObject({
      refused: false,
      detail: `${t('common.failure.unexpected')}\nx`,
    });
  });

  // #211: every run panel (controls, instructions, rerun, retract) tells a failure the shared way.
  it.each(READ_FAILURES)('tells a $name failure with the shared sentence', (failure) => {
    const told = describeControlFailure(failure.error());
    if (failure.name === '409') {
      expect(told).toEqual({
        refused: true,
        message: t('run.controls.refused', { reason: failure.detail }),
        detail: null,
      });
      return;
    }
    expect(told.refused).toBe(false);
    expect(told.message).toBe(t('run.controls.failed'));
    expect(told.detail?.split('\n')[0]).toBe(failure.summary);
    expect(told.detail).toContain(failure.detail);
  });

  it('recognises a missing run', () => {
    expect(isNotFound(new ApiClientError('api', 'yok', { status: 404, code: 'not_found' }))).toBe(
      true,
    );
    expect(isNotFound(new Error('x'))).toBe(false);
  });
});
