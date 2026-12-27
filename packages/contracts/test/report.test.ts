import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BROWSER_CONFIG,
  ExecutionEvent,
  RerunPlanQuery,
  RerunRequest,
  RerunResponse,
  RunNarrative,
  RunSnapshot,
  SNAPSHOT_CAPTURE_FAILED_NOTE,
  TestCase,
  TestRunListQuery,
  TestRunListResponse,
} from '../src/index.ts';

describe('FAZ 6 sözleşmeleri', () => {
  it('parametresiz koşu listesi sorgusu eskisi gibi geçerlidir', () => {
    expect(TestRunListQuery.parse({})).toEqual({ limit: 50 });
    expect(TestRunListResponse.parse({ items: [] })).toEqual({ items: [] });
  });

  it('virgüllü durum ve sonuç süzgeçlerini diziye çevirir, bilinmeyen değeri reddeder', () => {
    const query = TestRunListQuery.parse({
      state: 'completed, cancelled',
      result: 'failed',
      limit: '20',
      from: '2026-01-01T00:00:00.000Z',
    });
    expect(query.state).toEqual(['completed', 'cancelled']);
    expect(query.result).toEqual(['failed']);
    expect(query.limit).toBe(20);
    expect(TestRunListQuery.safeParse({ state: 'bitti' }).success).toBe(false);
    expect(TestRunListQuery.safeParse({ limit: '500' }).success).toBe(false);
    expect(TestRunListQuery.safeParse({ from: 'dün' }).success).toBe(false);
  });

  it('yinelenen parametreyi, phase kısaltmasını ve result=none değerini kabul eder', () => {
    const query = TestRunListQuery.parse({
      state: ['completed', 'failed,error'],
      phase: 'ended',
      result: 'none,failed',
      includeTotal: '1',
    });
    expect(query.state).toEqual(['completed', 'failed', 'error']);
    expect(query.result).toEqual(['none', 'failed']);
    expect(TestRunListQuery.safeParse({ phase: 'bitti' }).success).toBe(false);
  });

  it('yeniden koşu planı sorgusu test kimliklerini ayırır', () => {
    expect(RerunPlanQuery.parse({ caseIds: 'a,b' })).toEqual({
      scope: 'all',
      caseIds: ['a', 'b'],
      allowSideEffects: '0',
    });
  });

  it('senaryo bağlantısı olmayan eski test kaydı geçerli kalır', () => {
    const base = {
      id: 'c1',
      runId: 'r1',
      index: 0,
      title: 'Giriş',
      kind: 'ui',
      technique: 'positive',
      requirement: null,
      expected: 'Giriş yapılır',
      state: 'finished',
      result: 'passed',
      resultReason: null,
      agentId: null,
      hasSideEffects: false,
      verification: null,
      defect: null,
      counts: { steps: 1, assertions: 1, passed: 1, failed: 0 },
      startedAt: null,
      finishedAt: null,
    };
    expect(TestCase.parse(base).scenarioId).toBeUndefined();
    expect(TestCase.parse({ ...base, scenarioId: 'S1', requirementIds: ['R1'] })).toMatchObject({
      scenarioId: 'S1',
      requirementIds: ['R1'],
    });
  });

  it('anlatım başvurusuz ifade taşıyamaz', () => {
    const narrative = {
      runId: 'r1',
      status: 'ready',
      providerKind: 'claude-local',
      model: 'sonnet',
      generatedAt: '2026-01-01T00:00:00.000Z',
      summary: [{ text: 'Bir test kaldı.', citations: [], droppedCitations: 0 }],
      recommendations: [],
      droppedStatements: 0,
      stale: false,
      error: null,
    };
    expect(RunNarrative.safeParse(narrative).success).toBe(false);
    narrative.summary[0]!.citations.push({ kind: 'case', id: 'c1', label: 'Giriş' } as never);
    // `references` is an addition: absent (an earlier server) and present both parse.
    expect(RunNarrative.safeParse(narrative).success).toBe(true);
    expect(
      RunNarrative.parse({ ...narrative, references: [{ evidenceId: 'e1', label: 'Ekran' }] })
        .references,
    ).toEqual([{ evidenceId: 'e1', label: 'Ekran' }]);
  });

  it('eski yeniden koşu yanıtı (rerun alanı yok) geçerli kalır', () => {
    expect(RerunResponse.shape.rerun.safeParse(undefined).success).toBe(true);
  });

  it('FAZ 6 ekleri: eksik sürüm seçeneği doğrulanır, anlatım olayı ayrıştırılır', () => {
    expect(RerunRequest.parse({}).onMissingVersion).toBeUndefined();
    expect(RerunRequest.parse({ onMissingVersion: 'exclude_cases' }).onMissingVersion).toBe(
      'exclude_cases',
    );
    expect(RerunRequest.safeParse({ onMissingVersion: 'use_current' }).success).toBe(false);
    expect(RerunPlanQuery.parse({ onMissingVersion: 'replay_recorded' }).onMissingVersion).toBe(
      'replay_recorded',
    );
    const id = '00000000-0000-4000-8000-000000000001';
    const event = ExecutionEvent.parse({
      v: 1,
      id,
      timestamp: '2026-12-19T00:00:00.000Z',
      sequence: 1,
      sessionId: null,
      runId: null,
      agentId: null,
      stepId: null,
      testRunId: id,
      type: 'report.narrative.updated',
      payload: { testRunId: id, status: 'generating' },
    });
    expect(event.type).toBe('report.narrative.updated');
    expect(
      ExecutionEvent.safeParse({ ...event, payload: { testRunId: id, status: 'bilinmez' } })
        .success,
    ).toBe(false);
  });

  it('anlık görüntünün yokluk nedeni ek alandır; eski yanıt da geçerlidir', () => {
    const snapshot = {
      runId: '00000000-0000-4000-8000-000000000001',
      status: 'absent',
      note: SNAPSHOT_CAPTURE_FAILED_NOTE,
      capturedAt: null,
      task: 'görev',
      title: 'koşu',
      environment: {
        id: '00000000-0000-4000-8000-000000000002',
        name: 'Yerel',
        baseUrl: 'http://127.0.0.1:8890',
        kind: 'local',
        allowWrites: false,
      },
      browser: DEFAULT_BROWSER_CONFIG,
      limits: { maxSteps: 10, maxDurationMs: 60_000, maxEvidenceBytes: 1_000_000 },
      provider: { kind: null, model: null },
      agents: [],
      skills: [],
      plan: null,
      scope: null,
      inheritedFrom: null,
    };
    const parse = (value: unknown) => RunSnapshot.safeParse(value);
    const base = parse(snapshot);
    expect(base.error?.issues ?? []).toEqual([]);
    expect(parse({ ...snapshot, absentReason: 'capture_failed' }).success).toBe(true);
    expect(parse({ ...snapshot, absentReason: null }).success).toBe(true);
    expect(parse({ ...snapshot, absentReason: 'bilinmez' }).success).toBe(false);
  });
});
