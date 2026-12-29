import type BetterSqlite3 from 'better-sqlite3';
import { isRunTerminal } from '@studio/contracts';
import type { EvidenceType, RunSummary, TestCase, TestRun } from '@studio/contracts';

/** What the summary reads through; `RunStore` satisfies it. */
export interface SummarySource {
  getRun(id: string): TestRun | undefined;
  listCases(runId: string): TestCase[];
}

type Counted = { key: string | null; n: number };

/**
 * The run's derived read model (`GET /api/test-runs/:id/summary`): the result panel and the
 * FAZ 6 report read the same thing. Pure SELECTs over what the engine recorded: it starts
 * nothing, changes nothing and is derived again on every call, so it can never disagree with
 * the run. Returns undefined for an unknown run.
 */
export function summarizeRun(
  sqlite: BetterSqlite3.Database,
  source: SummarySource,
  runId: string,
): RunSummary | undefined {
  const run = source.getRun(runId);
  if (!run) return undefined;
  const cases = source.listCases(runId);
  const grouped = (sql: string): Counted[] => sqlite.prepare(sql).all(runId) as Counted[];
  const tally = (rows: Counted[]): Map<string, number> =>
    new Map(rows.flatMap((row) => (row.key === null ? [] : [[row.key, row.n] as const])));

  const stepStatus = tally(
    grouped('SELECT status AS key, count(*) AS n FROM run_steps WHERE run_id = ? GROUP BY status'),
  );
  const stepsByAgent = tally(
    grouped(
      'SELECT agent_id AS key, count(*) AS n FROM run_steps WHERE run_id = ? GROUP BY agent_id',
    ),
  );
  const assertionStatus = tally(
    grouped('SELECT status AS key, count(*) AS n FROM assertions WHERE run_id = ? GROUP BY status'),
  );
  const aiJudgements = (
    sqlite
      .prepare(`SELECT count(*) AS n FROM assertions WHERE run_id = ? AND source = 'ai_judgement'`)
      .get(runId) as { n: number }
  ).n;
  const evidenceByType = grouped(
    'SELECT type AS key, count(*) AS n FROM evidence WHERE run_id = ? GROUP BY type ORDER BY type',
  );
  const evidenceByCase = tally(
    grouped('SELECT case_id AS key, count(*) AS n FROM evidence WHERE run_id = ? GROUP BY case_id'),
  );
  const evidenceTotals = sqlite
    .prepare(
      `SELECT count(*) AS total, COALESCE(sum(size_bytes), 0) AS bytes,
              COALESCE(sum(missing), 0) AS missing, COALESCE(sum(sensitive), 0) AS sensitive
         FROM evidence WHERE run_id = ?`,
    )
    .get(runId) as { total: number; bytes: number; missing: number; sensitive: number };

  const byType: Partial<Record<EvidenceType, number>> = {};
  for (const row of evidenceByType) if (row.key !== null) byType[row.key as EvidenceType] = row.n;

  // Agents the run registered, then any other agent that executed a case or a step in it.
  const casesByAgent = new Map<string, number>();
  for (const item of cases)
    if (item.agentId !== null)
      casesByAgent.set(item.agentId, (casesByAgent.get(item.agentId) ?? 0) + 1);
  const agents: RunSummary['agents'] = run.agents.map((agent) => ({
    ...agent,
    cases: casesByAgent.get(agent.id) ?? 0,
    steps: stepsByAgent.get(agent.id) ?? 0,
  }));
  for (const id of new Set([...casesByAgent.keys(), ...stepsByAgent.keys()]))
    if (!agents.some((agent) => agent.id === id))
      agents.push({
        id,
        name: id,
        version: null,
        cases: casesByAgent.get(id) ?? 0,
        steps: stepsByAgent.get(id) ?? 0,
      });

  const sum = (map: Map<string, number>): number => [...map.values()].reduce((a, b) => a + b, 0);
  return {
    run,
    final: isRunTerminal(run.state),
    counts: run.counts,
    durationMs: run.durationMs,
    environmentName: run.environment.name,
    cases: cases.map((item) => ({
      id: item.id,
      index: item.index,
      title: item.title,
      kind: item.kind,
      technique: item.technique,
      ...(item.tags !== undefined ? { tags: item.tags } : {}),
      agentId: item.agentId,
      state: item.state,
      result: item.result,
      reason: item.resultReason,
      classification: item.verification?.classification ?? null,
      reproducibility: item.verification?.reproducibility ?? null,
      hasDefect: item.defect !== null,
      hasSideEffects: item.hasSideEffects,
      counts: item.counts,
      evidenceCount: evidenceByCase.get(item.id) ?? 0,
      durationMs:
        item.startedAt !== null && item.finishedAt !== null
          ? Math.max(0, Date.parse(item.finishedAt) - Date.parse(item.startedAt))
          : null,
    })),
    steps: { total: sum(stepStatus), failed: stepStatus.get('failed') ?? 0 },
    assertions: {
      total: sum(assertionStatus),
      passed: assertionStatus.get('passed') ?? 0,
      failed: assertionStatus.get('failed') ?? 0,
      inconclusive: assertionStatus.get('inconclusive') ?? 0,
      error: assertionStatus.get('error') ?? 0,
      aiJudgements,
    },
    evidence: {
      total: evidenceTotals.total,
      totalBytes: evidenceTotals.bytes,
      missing: evidenceTotals.missing,
      sensitive: evidenceTotals.sensitive,
      byType,
    },
    skills: run.skills,
    agents,
  };
}
