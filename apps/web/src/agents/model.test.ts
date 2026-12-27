import { AgentDefinition } from '@studio/contracts';
import { describe, expect, it } from 'vitest';
import { ApiClientError } from '../api/client';
import { t } from '../i18n';
import { agentDefinition, agentRun } from '../test/definitions';
import {
  blankDefinition,
  changedFields,
  deniedCalls,
  describeFailure,
  fieldProblems,
  isValidId,
  latestRun,
  parseLines,
  rebaseDefinition,
  runDurationMs,
  sameDefinition,
  suggestId,
  toggleIn,
} from './model';
import { conflictError } from './testing';

describe('agent definitions', () => {
  it('names the fields in which two definitions differ', () => {
    const base = agentDefinition();
    expect(sameDefinition(base, { ...base })).toBe(true);
    expect(changedFields(base, { ...base, role: 'Başka', skills: ['a'] })).toEqual([
      'role',
      'skills',
    ]);
    expect(sameDefinition(base, { ...base, limits: { ...base.limits, maxTurns: 21 } })).toBe(false);
  });

  it('rebases unsaved edits onto a newer saved definition, field by field', () => {
    const oldBase = agentDefinition();
    const draft = { ...oldBase, role: 'Benim rolüm' };
    const newBase = {
      ...oldBase,
      skills: ['yeni-skill'],
      status: 'disabled' as const,
      version: '1.0.1',
    };
    expect(rebaseDefinition(draft, oldBase, newBase)).toEqual({
      ...newBase,
      role: 'Benim rolüm',
    });
    // Without unsaved edits the result is simply the newer definition.
    expect(rebaseDefinition(oldBase, oldBase, newBase)).toEqual(newBase);
  });

  it('builds a blank definition that satisfies the contract', () => {
    const blank = blankDefinition({
      id: 'odeme-uzmani',
      name: ' Ödeme Uzmanı ',
      role: 'Rol',
      description: 'Açıklama',
      instructions: ' Yönerge ',
    });
    expect(AgentDefinition.parse(blank)).toEqual(blank);
    expect(blank.name).toBe('Ödeme Uzmanı');
    expect(blank.instructions).toBe('Yönerge');
    expect(blank.allowedTools).toEqual([]);
  });

  it('reports schema problems by field', () => {
    const base = agentDefinition();
    expect(fieldProblems(base)).toEqual({});
    const problems = fieldProblems({
      ...base,
      name: '',
      version: 'bir',
      limits: { maxTurns: Number.NaN, maxDurationMs: 600_000 },
    });
    expect(Object.keys(problems).sort()).toEqual(['limits', 'name', 'version']);
  });

  it('parses one list item per non-empty line and toggles set members in order', () => {
    expect(parseLines(' bir \n\n iki\n')).toEqual(['bir', 'iki']);
    expect(toggleIn(['a', 'b'], 'c', true)).toEqual(['a', 'b', 'c']);
    expect(toggleIn(['a', 'b'], 'a', true)).toEqual(['b', 'a']);
    expect(toggleIn(['a', 'b'], 'a', false)).toEqual(['b']);
  });

  it('suggests a valid id from a Turkish display name', () => {
    expect(suggestId('Ödeme Uzmanı')).toBe('odeme-uzmani');
    expect(suggestId('  IŞIK & Çağrı / v2 ')).toBe('isik-cagri-v2');
    expect(isValidId(suggestId('Ödeme Uzmanı'))).toBe(true);
    expect(isValidId('Odeme')).toBe(false);
    expect(isValidId('')).toBe(false);
    expect(suggestId('x'.repeat(80))).toHaveLength(64);
  });
});

describe('runs', () => {
  it('finds the latest run, its duration and its denied calls', () => {
    const first = agentRun('r1', { startedAt: '2026-12-19T08:00:00.000Z' });
    const second = agentRun('r2', {
      status: 'completed',
      startedAt: '2026-12-19T09:00:00.000Z',
      finishedAt: '2026-12-19T09:00:42.000Z',
      toolCalls: [
        {
          id: 't1',
          tool: 'Bash',
          status: 'denied',
          summary: 'ls',
          detail: null,
          startedAt: '2026-12-19T09:00:01.000Z',
          finishedAt: '2026-12-19T09:00:01.000Z',
        },
        {
          id: 't2',
          tool: 'skill.read',
          status: 'completed',
          summary: 'form',
          detail: null,
          startedAt: '2026-12-19T09:00:02.000Z',
          finishedAt: '2026-12-19T09:00:03.000Z',
        },
      ],
    });
    expect(latestRun([])).toBeNull();
    expect(latestRun([second, first])?.id).toBe('r2');
    expect(runDurationMs(first)).toBeNull();
    expect(runDurationMs(second)).toBe(42_000);
    expect(deniedCalls(second).map((call) => call.tool)).toEqual(['Bash']);
  });
});

describe('describeFailure', () => {
  it('names each conflict by its reason', () => {
    expect(describeFailure(conflictError('stale_revision'))).toMatchObject({
      conflict: 'stale_revision',
      message: t('agents.errors.staleRevision'),
    });
    expect(describeFailure(conflictError('name_conflict')).message).toBe(
      t('agents.errors.nameConflict'),
    );
    expect(describeFailure(conflictError('version_conflict')).message).toBe(
      t('agents.errors.versionConflict'),
    );
    expect(describeFailure(conflictError('builtin_read_only')).message).toBe(
      t('agents.errors.builtinReadOnly'),
    );
    expect(describeFailure(conflictError())).toMatchObject({
      conflict: 'other',
      message: t('agents.errors.conflict'),
    });
    // The kind itself is not repeated as a detail line.
    expect(describeFailure(conflictError('name_conflict')).detail).toBe('İstek: r-1');
  });

  it('lists validation details and keeps the request id', () => {
    const failure = describeFailure(
      new ApiClientError('api', 'Tanım geçersiz; kaydedilmedi', {
        status: 400,
        code: 'validation_failed',
        requestId: 'r-9',
        details: [{ path: 'instructions.empty', message: 'Gövde boş' }],
      }),
    );
    expect(failure.conflict).toBeNull();
    expect(failure.message).toBe(t('agents.errors.invalid'));
    expect(failure.detail).toBe('instructions.empty: Gövde boş\nİstek: r-9');
  });

  it('tells an unreachable server from an unexpected failure', () => {
    expect(describeFailure(new ApiClientError('network', 'x')).message).toBe(
      t('agents.errors.unreachable'),
    );
    expect(describeFailure(new Error('patladı'))).toEqual({
      conflict: null,
      message: t('agents.errors.unexpected'),
      detail: 'patladı',
    });
  });
});
