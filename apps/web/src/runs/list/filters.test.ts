import { describe, expect, it } from 'vitest';
import { finishedRun, testRun } from '../../test/runs';
import {
  activeFilterCount,
  dayEnd,
  dayStart,
  EMPTY_FILTER,
  filterKey,
  isRangeInverted,
  parseRunSearch,
  runOpenTarget,
  toRunSearch,
  type RunListFilter,
} from './filters';

const full: RunListFilter = {
  q: 'giriş api',
  from: '2026-12-01',
  to: '2026-12-19',
  environmentId: 'env-1',
  phase: 'ended',
  state: ['completed', 'cancelled'],
  result: ['failed', 'none'],
  agentId: 'ornek-ui-ajani',
  skill: 'ornek-skill',
  jira: 'DEMO-1',
};

describe('URL ↔ filter', () => {
  it('an empty address is no filter, and no filter is an empty address', () => {
    expect(parseRunSearch({})).toEqual(EMPTY_FILTER);
    expect(toRunSearch(EMPTY_FILTER)).toEqual({});
    expect(activeFilterCount(EMPTY_FILTER)).toBe(0);
  });

  it('round-trips every filter with the endpoint’s parameter names', () => {
    const search = toRunSearch(full);
    expect(search).toEqual({
      q: 'giriş api',
      from: '2026-12-01',
      to: '2026-12-19',
      environmentId: 'env-1',
      phase: 'ended',
      state: 'completed,cancelled',
      result: 'failed,none',
      agentId: 'ornek-ui-ajani',
      skill: 'ornek-skill',
      jira: 'DEMO-1',
    });
    expect(parseRunSearch(search)).toEqual(full);
    expect(activeFilterCount(full)).toBe(10);
  });

  it('takes a Jira key as typed or linked, upper-cased, and only when it is a key', () => {
    expect(parseRunSearch({ jira: 'demo-1' }).jira).toBe('DEMO-1');
    expect(parseRunSearch({ jira: ' MOB-1245 ' }).jira).toBe('MOB-1245');
    for (const bad of ['DEMO', 'DEMO-', '-1', 'DEMO-0', 'a b', '', 12, null])
      expect(parseRunSearch({ jira: bad }).jira).toBeNull();
    expect(toRunSearch({ ...EMPTY_FILTER, jira: 'DEMO-1' })).toEqual({ jira: 'DEMO-1' });
  });

  it('takes several states and results, once each, in one fixed order', () => {
    expect(parseRunSearch({ state: 'paused,running,paused', result: 'none,failed' })).toMatchObject(
      { state: ['running', 'paused'], result: ['failed', 'none'] },
    );
    // The router hands a JSON array over as an array.
    expect(parseRunSearch({ state: ['cancelled', 'completed'] }).state).toEqual([
      'completed',
      'cancelled',
    ]);
    expect(parseRunSearch({ result: 'cancelled' }).result).toEqual(['cancelled']);
  });

  it('reads the phase, also from an address written before `phase` existed', () => {
    expect(parseRunSearch({ phase: 'live' }).phase).toBe('live');
    expect(parseRunSearch({ state: 'ended' })).toMatchObject({ phase: 'ended', state: [] });
    expect(parseRunSearch({ phase: 'sonra' }).phase).toBeNull();
  });

  it('reads values the router parsed as JSON back as the text of the address', () => {
    expect(parseRunSearch({ q: 123, agentId: 42, skill: true })).toMatchObject({
      q: '123',
      agentId: '42',
      skill: 'true',
    });
  });

  it('drops what it does not understand instead of filtering by it', () => {
    expect(
      parseRunSearch({
        state: 'bitti',
        phase: 'hepsi',
        result: 'green,red',
        from: '2026-02-30',
        to: '19.12.2026',
        environmentId: '  ',
        agentId: { a: 1 },
        // Not a definition name: the endpoint would refuse it.
        skill: 'Bozuk Ad!',
        // Not a whole issue key: the endpoint matches exactly.
        jira: 'QA-',
        page: 3,
      }),
    ).toEqual(EMPTY_FILTER);
  });

  it('gives one address for one filter: fixed order, no blank search', () => {
    expect(toRunSearch({ ...EMPTY_FILTER, q: '   ' })).toEqual({});
    expect(Object.keys(toRunSearch(full))).toEqual([
      'q',
      'from',
      'to',
      'environmentId',
      'phase',
      'state',
      'result',
      'agentId',
      'skill',
      'jira',
    ]);
    expect(filterKey(parseRunSearch({ skill: 'x', q: 'a' }))).toBe(
      filterKey(parseRunSearch({ q: 'a', skill: 'x' })),
    );
  });

  it('caps the search text', () => {
    expect(parseRunSearch({ q: 'a'.repeat(500) }).q).toHaveLength(200);
  });
});

describe('days', () => {
  it('are whole local days: start inclusive, end exclusive', () => {
    expect(dayStart('2026-12-19')).toBe(new Date(2026, 11, 19).getTime());
    expect(dayEnd('2026-12-19')).toBe(new Date(2026, 11, 20).getTime());
    expect(dayEnd('2026-12-31')).toBe(new Date(2027, 0, 1).getTime());
    expect(dayStart('2026-13-01')).toBeNull();
    expect(dayStart('yarın')).toBeNull();
  });

  it('knows an inverted range', () => {
    expect(isRangeInverted({ from: '2026-12-19', to: '2026-12-01' })).toBe(true);
    expect(isRangeInverted({ from: '2026-12-19', to: '2026-12-19' })).toBe(false);
    expect(isRangeInverted({ from: null, to: '2026-12-01' })).toBe(false);
  });
});

describe('where a row opens', () => {
  it('a run that is still going opens on the live run screen', () => {
    for (const state of [
      'created',
      'planning',
      'preparing',
      'running',
      'waiting_for_input',
      'paused',
      'verifying',
    ] as const)
      expect(runOpenTarget(testRun('run-1', { state }))).toEqual({
        kind: 'live',
        to: '/runs/$runId',
        href: '/runs/run-1',
      });
  });

  it('an ended run opens on its report, whatever its result or how it ended', () => {
    expect(runOpenTarget(finishedRun('run-2', 'failed'))).toEqual({
      kind: 'report',
      to: '/runs/$runId/report',
      href: '/runs/run-2/report',
    });
    for (const state of ['cancelled', 'failed', 'error'] as const)
      expect(runOpenTarget(testRun('run-3', { state })).kind).toBe('report');
  });
});
