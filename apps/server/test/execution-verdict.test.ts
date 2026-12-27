import { describe, expect, it } from 'vitest';
import type { Assertion, FailureVerification, StepStatus } from '@studio/contracts';
import {
  applyVerification,
  classifyAttempts,
  countCases,
  deriveCaseResult,
  deriveRunResult,
  deriveUnfinishedCase,
} from '../src/execution/verdict.ts';
import type { CaseFacts } from '../src/execution/verdict.ts';

type A = Pick<Assertion, 'stepId' | 'status' | 'source' | 'evidenceIds'>;
const det = (status: A['status'], stepId = 's1', evidence = ['e1']): A => ({
  stepId,
  status,
  source: 'deterministic',
  evidenceIds: evidence,
});
const ai = (status: A['status'] = 'inconclusive'): A => ({
  stepId: 's1',
  status,
  source: 'ai_judgement',
  evidenceIds: [],
});
const step = (id: string, index: number, status: StepStatus = 'succeeded') => ({
  id,
  index,
  status,
  error: status === 'failed' ? 'öğe bulunamadı' : null,
});
const facts = (over: Partial<CaseFacts>): CaseFacts => ({
  steps: [step('s1', 0)],
  assertions: [],
  ...over,
});

describe('case result derivation', () => {
  it.each<[string, Partial<CaseFacts>, string]>([
    ['one passed assertion with evidence', { assertions: [det('passed')] }, 'passed'],
    ['passed and failed', { assertions: [det('passed'), det('failed')] }, 'failed'],
    ['only failed', { assertions: [det('failed')] }, 'failed'],
    ['assertion error', { assertions: [det('passed'), det('error')] }, 'error'],
    ['no assertions at all', {}, 'inconclusive'],
    ['only a model judgement', { assertions: [ai()] }, 'inconclusive'],
    ['a model judgement marked passed', { assertions: [ai('passed')] }, 'inconclusive'],
    [
      'passed assertion without evidence',
      { assertions: [det('passed', 's1', [])] },
      'inconclusive',
    ],
    [
      'one of two passed assertions lacks evidence',
      { assertions: [det('passed'), det('passed', 's1', [])] },
      'inconclusive',
    ],
    [
      'passed plus deterministic inconclusive',
      { assertions: [det('passed'), det('inconclusive')] },
      'passed',
    ],
    ['only deterministic inconclusive', { assertions: [det('inconclusive')] }, 'inconclusive'],
    [
      'technical step failure after the last pass',
      { steps: [step('s1', 0), step('s2', 1, 'failed')], assertions: [det('passed', 's1')] },
      'error',
    ],
    [
      'technical step failure made up for by a later pass',
      { steps: [step('s1', 0, 'failed'), step('s2', 1)], assertions: [det('passed', 's2')] },
      'passed',
    ],
    ['technical step failure and nothing measured', { steps: [step('s1', 0, 'failed')] }, 'error'],
    [
      'cancelled step is not a technical failure',
      { steps: [step('s1', 0, 'cancelled')] },
      'inconclusive',
    ],
    ['agent says blocked', { outcome: 'blocked', reason: 'giriş yok' }, 'blocked'],
    ['agent says skipped', { outcome: 'skipped', reason: 'kapsam dışı' }, 'skipped'],
    [
      'agent says inconclusive over a pass',
      { outcome: 'inconclusive', reason: 'emin değil', assertions: [det('passed')] },
      'inconclusive',
    ],
    [
      'agent outcome cannot hide a failed assertion',
      { outcome: 'skipped', reason: 'önemsiz', assertions: [det('failed')] },
      'failed',
    ],
    [
      'agent outcome wins over a technical error',
      { outcome: 'blocked', reason: 'ortam', steps: [step('s1', 0, 'failed')] },
      'blocked',
    ],
  ])('%s', (_name, over, expected) => {
    expect(deriveCaseResult(facts(over)).result).toBe(expected);
  });

  it('K-136: a pass that made up for failed steps says so; a clean pass has no reason', () => {
    const madeUp = deriveCaseResult(
      facts({
        steps: [step('s1', 0, 'failed'), step('s2', 1, 'failed'), step('s3', 2)],
        assertions: [det('passed', 's3')],
      }),
    );
    expect(madeUp).toEqual({
      result: 'passed',
      reason: '2 adım teknik hatayla bitti; sonraki başarılı doğrulama sonucu belirledi.',
    });
    const clean = deriveCaseResult(facts({ steps: [step('s1', 0)], assertions: [det('passed')] }));
    expect(clean).toEqual({ result: 'passed', reason: null });
  });

  it('keeps the agent reason and explains an overridden outcome', () => {
    expect(deriveCaseResult(facts({ outcome: 'blocked', reason: ' giriş yok ' })).reason).toBe(
      'giriş yok',
    );
    expect(
      deriveCaseResult(facts({ outcome: 'blocked', reason: 'x', assertions: [det('failed')] }))
        .reason,
    ).toMatch(/deterministik doğrulama başarısız/);
  });

  it('never derives passed without a passed deterministic assertion', () => {
    const statuses = ['passed', 'failed', 'inconclusive', 'error'] as const;
    for (const a of statuses)
      for (const b of statuses) {
        const result = deriveCaseResult(facts({ assertions: [ai(a), det(b, 's1', [])] })).result;
        expect(result).not.toBe('passed');
      }
  });

  it('an unfinished case is never passed', () => {
    expect(deriveUnfinishedCase(facts({ assertions: [det('passed')] }), 'kapatılmadı')).toEqual({
      result: 'inconclusive',
      reason: 'kapatılmadı',
    });
    expect(deriveUnfinishedCase(facts({ assertions: [det('failed')] }), 'x').result).toBe('failed');
    expect(deriveUnfinishedCase(facts({ steps: [step('s', 0, 'failed')] }), 'x').result).toBe(
      'error',
    );
  });
});

describe('verification', () => {
  const tech = { reproduced: false, technical: 'ağ' };
  const yes = { reproduced: true, technical: null };
  const no = { reproduced: false, technical: null };
  it.each([
    ['all reproduce', [yes, yes, yes], 'consistent', 'product_defect', 3],
    ['some reproduce', [yes, no, yes], 'intermittent', 'flaky', 2],
    ['none reproduce', [no, no, no], 'not_reproduced', 'inconclusive', 0],
    ['replay breaks', [tech, tech], 'not_verified', 'technical', 0],
    // A reproduction next to a broken attempt is never `technical`: the failure was measured.
    ['breaks after a reproduction', [yes, tech], 'intermittent', 'flaky', 1],
    ['breaks, reproduces, passes', [tech, yes, no], 'intermittent', 'flaky', 1],
    ['no attempts', [], 'not_verified', 'inconclusive', 0],
  ] as const)('%s', (_name, attempts, reproducibility, classification, failures) => {
    expect(classifyAttempts(attempts)).toEqual({
      attempts: attempts.length,
      failures,
      reproducibility,
      classification,
      technical: attempts.filter((a) => a.technical !== null).length,
    });
  });

  const verification = (
    classification: FailureVerification['classification'],
  ): FailureVerification => ({
    attempts: 3,
    failures: 2,
    reproducibility: 'intermittent',
    classification,
    note: 'not',
    verifiedAt: new Date().toISOString(),
  });
  it('adjusts a failed case by classification', () => {
    const failed = { result: 'failed', reason: null } as const;
    expect(applyVerification(failed, verification('flaky')).result).toBe('inconclusive');
    expect(applyVerification(failed, verification('flaky')).reason).toMatch(/Aralıklı/);
    // A replay that could not run never turns a measured failure into `error`.
    expect(applyVerification(failed, verification('technical'))).toMatchObject({
      result: 'failed',
      reason: expect.stringMatching(/Doğrulanmadı \(teknik\)/) as string,
    });
    // Reproduced in some attempts while others broke: still failed, partly verified.
    expect(applyVerification(failed, verification('flaky'), 1)).toMatchObject({
      result: 'failed',
      reason: expect.stringMatching(/Kısmen doğrulandı.*teknik/) as string,
    });
    expect(applyVerification(failed, verification('product_defect'))).toEqual(failed);
    expect(applyVerification(failed, verification('inconclusive'))).toMatchObject({
      result: 'failed',
      reason: expect.stringMatching(/Doğrulanmadı/) as string,
    });
    const passed = { result: 'passed', reason: null } as const;
    expect(applyVerification(passed, verification('technical'))).toEqual(passed);
  });
});

describe('run result derivation', () => {
  it.each([
    [[], 'inconclusive'],
    [['passed', 'passed'], 'passed'],
    [['passed', 'failed', 'error'], 'failed'],
    [['passed', 'error'], 'error'],
    [['passed', 'skipped'], 'inconclusive'],
    [['blocked', 'blocked', 'passed'], 'blocked'],
    [['blocked', 'passed'], 'inconclusive'],
    [['passed', 'cancelled'], 'inconclusive'],
    [['inconclusive'], 'inconclusive'],
  ] as const)('%j → %s', (results, expected) => {
    expect(deriveRunResult(results)).toBe(expected);
  });

  it('counts cases by result and open ones apart', () => {
    expect(
      countCases([
        { state: 'finished', result: 'passed' },
        { state: 'finished', result: 'failed' },
        { state: 'running', result: null },
        { state: 'pending', result: null },
      ]),
    ).toMatchObject({ total: 4, passed: 1, failed: 1, open: 2 });
  });
});
