/**
 * FAZ 7.4 karşılaştırmalı kabul betiğinin ölçüm araçları (`tests/real/faz74-compare-support.ts`):
 * sentetik girdiyle. Olumlu sonuç uydurulmaz: eksik koşu "incomplete", bilgisiz "açık" koşu
 * açıkça bildirilir.
 */
import { describe, expect, it } from 'vitest';
import { compare, measure } from './support/faz74-compare-support.ts';
import type { RunInput } from './support/faz74-compare-support.ts';

const base = (label: 'off' | 'on', extra: Partial<RunInput> = {}): RunInput => ({
  label,
  wallMs: 60_000,
  plan: {
    requirements: [
      { id: 'R1', testable: true },
      { id: 'R2', testable: true },
      { id: 'R3', testable: false },
    ],
    scenarios: [
      { id: 'S1', type: 'positive', state: 'designed', covers: ['R1'] },
      { id: 'S2', type: 'negative', state: 'pending', covers: ['R1', 'R2'] },
    ],
  },
  agentRuns: [
    {
      id: 'a',
      agentId: 'qa-orchestrator',
      parentRunId: null,
      status: 'completed',
      startedAt: 'x',
      finishedAt: 'y',
      usage: { inputTokens: 100, outputTokens: 20 },
      toolCalls: [{ tool: 'plan.submit' }],
    },
  ],
  usedSources: [],
  activity: [],
  testRuns: [],
  userTurns: 1,
  error: null,
  ...extra,
});

describe('compare tooling', () => {
  it('measures scenarios, AC coverage, sources, regression and resources (counts only)', () => {
    const on = measure(
      base('on', {
        wallMs: 90_000,
        plan: {
          requirements: [{ id: 'R1' }, { id: 'R2' }],
          scenarios: [
            {
              id: 'S1',
              type: 'positive',
              state: 'designed',
              covers: ['R1'],
              knowledgeRefs: ['K1'],
              knowledgeBasis: 'source',
            },
            {
              id: 'S2',
              type: 'negative',
              state: 'designed',
              covers: ['R2'],
              knowledgeRefs: ['K2'],
              knowledgeBasis: 'source',
            },
            {
              id: 'S3',
              type: 'regression',
              state: 'pending',
              covers: [],
              knowledgeRefs: ['K3'],
              knowledgeBasis: 'code_only',
            },
          ],
          knowledgeSources: [
            { label: 'K1', bank: 'b-jira', docKind: 'document' },
            { label: 'K2', bank: 'b-jira', docKind: 'document' },
            { label: 'K3', bank: 'b-code-local', docKind: 'code_change', codeDerived: true },
          ],
        },
        usedSources: [
          {
            label: 'K1',
            document: { bank: 'b-jira', area: 'business_rules' },
            uses: 1,
            via: ['context'],
          },
          {
            label: 'K2',
            document: { bank: 'b-jira', area: 'historical_defects' },
            uses: 2,
            via: ['context', 'tool'],
          },
          {
            label: 'K3',
            document: { bank: 'b-code-local', contentPolicy: 'local_only' },
            uses: 1,
            via: ['tool'],
          },
        ],
        activity: [
          { stage: 'knowledge_requirement', status: 'completed', counts: null },
          {
            stage: 'source_verification',
            status: 'completed',
            counts: { facts: 8, documents: 3, filtered: 2 },
          },
        ],
        testRuns: [{ status: 'completed', verdict: 'passed' }],
      }),
    );
    expect(on).toMatchObject({
      planPresent: true,
      scenarios: 3,
      scenariosByType: { positive: 1, negative: 1, regression: 1 },
      requirements: 2,
      acCoverage: 1,
      sourcedScenarios: 2,
      scenariosWithRefs: 3,
      basis: { source: 2, code_only: 1 },
      // S2 cites a historical-defect source, S3 is a regression scenario.
      regressionScenarios: 2,
      planSources: 3,
      planSourcesByKind: { document: 2, code_change: 1 },
      usedSources: 3,
      usedSourcesByBank: { 'b-jira': 2, 'b-code-local': 1 },
      localSourcesUsed: 1,
      factsInContext: 8,
      filteredByGateway: 2,
      testRuns: 1,
      testRunVerdicts: { passed: 1 },
      inputTokens: 100,
      outputTokens: 20,
    });
    const off = measure(base('off'));
    expect(off.acCoverage).toBe(0.667);
    const result = compare(off, on);
    expect(result.status).toBe('complete');
    expect(result.deltas).toMatchObject({ scenarios: 1, sourcedScenarios: 2, wallMs: 30_000 });
    expect(result.findings.join('\n')).toContain('Kaynak dayanaklı senaryo: kapalı 0, açık 2');
    // Counts only: no scenario titles or texts exist in the metrics.
    expect(JSON.stringify(on)).not.toMatch(/"(title|text|documentId)"/);
  });

  it('never reports a missing run as a result; says so when knowledge was not used', () => {
    const off = measure(base('off'));
    const on = measure(base('on', { plan: null, error: 'tur süre sınırını aştı' }));
    const result = compare(off, on);
    expect(result.status).toBe('incomplete');
    expect(result.missing).toEqual([
      'on: koşu hatası (tur süre sınırını aştı)',
      'on: plan taslağı yok',
    ]);
    expect(result.findings[0]).toContain('hiçbir bilgi kaynağı modele verilmedi');
    expect(result.findings.join(' ')).not.toContain('Senaryo sayısı');
  });

  it('flags knowledge used while it was off', () => {
    const off = measure(
      base('off', {
        usedSources: [{ label: 'K1', document: { bank: 'b' }, uses: 1, via: ['context'] }],
      }),
    );
    const result = compare(off, measure(base('on')));
    expect(result.findings.join(' ')).toContain('ayar uygulanmamış');
  });
});
