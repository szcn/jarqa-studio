/**
 * FAZ 7.4 karşılaştırmalı kabul betiğinin (`faz74-knowledge-compare.ts`) saf ölçüm işlevleri.
 * Birim testi: `apps/server/test/faz74-compare-tooling.test.ts`.
 *
 * Ölçüler YALNIZ sayıdır: senaryo başlığı, gereksinim metni, belge metni ya da belge kimliği
 * çıktıya girmez (şirket içeriği çıktıya, belgeye, commit'e girmez). Banka adları sayılır.
 *
 * Olumlu sonuç UYDURULMAZ: bir koşuda plan yoksa karşılaştırma "eksik" döner; fark yoksa "fark
 * yok" der; bilgi açık koşuda bilgi kullanılmadıysa bunu açıkça yazar.
 */

export interface PlanLike {
  requirements?: { id: string; testable?: boolean }[];
  scenarios?: {
    id: string;
    type?: string;
    state?: string;
    covers?: string[];
    knowledgeRefs?: string[];
    knowledgeBasis?: string;
  }[];
  knowledgeSources?: {
    label: string;
    bank: string;
    docKind?: string;
    verification?: string;
    codeDerived?: boolean;
  }[];
}

export interface AgentRunLike {
  id: string;
  agentId: string;
  parentRunId: string | null;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number } | null;
  toolCalls: { tool: string; status?: string }[];
}

export interface UsedSourceLike {
  label: string;
  document: { bank: string; contentPolicy?: string; area?: string | null; codeDerived?: boolean };
  uses: number;
  via: string[];
}

export interface ActivityLike {
  stage: string;
  status: string;
  counts: { facts: number; documents: number; filtered: number } | null;
}

export interface TestRunLike {
  status: string;
  verdict?: string | null;
}

export interface RunInput {
  label: 'off' | 'on';
  wallMs: number;
  plan: PlanLike | null;
  agentRuns: AgentRunLike[];
  usedSources: UsedSourceLike[];
  activity: ActivityLike[];
  testRuns: TestRunLike[];
  userTurns: number;
  error: string | null;
}

export interface RunMetrics {
  label: 'off' | 'on';
  planPresent: boolean;
  scenarios: number;
  scenariosByType: Record<string, number>;
  scenariosByState: Record<string, number>;
  requirements: number;
  testableRequirements: number;
  /** Kabul ölçütü (gereksinim) kapsamı: en az bir senaryonun `covers` ettiği gereksinim oranı. */
  acCoverage: number | null;
  /** İş kuralı dayanaklı senaryolar (`knowledgeBasis: source`). */
  sourcedScenarios: number;
  scenariosWithRefs: number;
  basis: Record<string, number>;
  /** Gerileme kapsamı: `regression` türü ya da geçmiş hata kaynağına dayanan senaryolar. */
  regressionScenarios: number;
  planSources: number;
  planSourcesByKind: Record<string, number>;
  usedSources: number;
  usedSourcesByBank: Record<string, number>;
  localSourcesUsed: number;
  knowledgeToolCalls: number;
  knowledgeStages: Record<string, string>;
  factsInContext: number;
  filteredByGateway: number;
  testRuns: number;
  testRunVerdicts: Record<string, number>;
  agentRuns: number;
  delegatedRuns: number;
  failedRuns: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  wallMs: number;
  userTurns: number;
  error: string | null;
}

const tally = (values: string[]): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const v of values) out[v] = (out[v] ?? 0) + 1;
  return out;
};

export function measure(run: RunInput): RunMetrics {
  const plan = run.plan;
  const scenarios = plan?.scenarios ?? [];
  const requirements = plan?.requirements ?? [];
  const covered = new Set(scenarios.flatMap((s) => s.covers ?? []));
  const sources = plan?.knowledgeSources ?? [];
  // Geçmiş hata kaynakları: konuşmada kullanılan, alanı `historical_defects` olan etiketler.
  const historical = new Set(
    run.usedSources.filter((s) => s.document.area === 'historical_defects').map((s) => s.label),
  );
  const regression = scenarios.filter(
    (s) => s.type === 'regression' || (s.knowledgeRefs ?? []).some((ref) => historical.has(ref)),
  ).length;
  const stages: Record<string, string> = {};
  let facts = 0;
  let filtered = 0;
  for (const a of run.activity) {
    stages[a.stage] = a.status;
    if (a.stage === 'source_verification' && a.counts) {
      facts += a.counts.facts;
      filtered += a.counts.filtered;
    }
  }
  const usage = run.agentRuns.map((r) => r.usage).filter((u) => u !== null);
  const calls = run.agentRuns.flatMap((r) => r.toolCalls);
  return {
    label: run.label,
    planPresent: plan !== null,
    scenarios: scenarios.length,
    scenariosByType: tally(scenarios.map((s) => s.type ?? 'unknown')),
    scenariosByState: tally(scenarios.map((s) => s.state ?? 'unknown')),
    requirements: requirements.length,
    testableRequirements: requirements.filter((r) => r.testable !== false).length,
    acCoverage:
      requirements.length === 0
        ? null
        : Math.round(
            (requirements.filter((r) => covered.has(r.id)).length / requirements.length) * 1000,
          ) / 1000,
    sourcedScenarios: scenarios.filter((s) => s.knowledgeBasis === 'source').length,
    scenariosWithRefs: scenarios.filter((s) => (s.knowledgeRefs ?? []).length > 0).length,
    basis: tally(scenarios.map((s) => s.knowledgeBasis ?? 'none')),
    regressionScenarios: regression,
    planSources: sources.length,
    planSourcesByKind: tally(sources.map((s) => s.docKind ?? 'document')),
    usedSources: run.usedSources.length,
    usedSourcesByBank: tally(run.usedSources.map((s) => s.document.bank)),
    localSourcesUsed: run.usedSources.filter((s) => s.document.contentPolicy === 'local_only')
      .length,
    knowledgeToolCalls: calls.filter((c) => c.tool.startsWith('knowledge.')).length,
    knowledgeStages: stages,
    factsInContext: facts,
    filteredByGateway: filtered,
    testRuns: run.testRuns.length,
    testRunVerdicts: tally(run.testRuns.map((t) => t.verdict ?? t.status)),
    agentRuns: run.agentRuns.length,
    delegatedRuns: run.agentRuns.filter((r) => r.parentRunId !== null).length,
    failedRuns: run.agentRuns.filter((r) => r.status === 'failed').length,
    toolCalls: calls.length,
    inputTokens: usage.reduce((n, u) => n + u.inputTokens, 0),
    outputTokens: usage.reduce((n, u) => n + u.outputTokens, 0),
    cacheReadTokens: usage.reduce((n, u) => n + (u.cacheReadTokens ?? 0), 0),
    wallMs: run.wallMs,
    userTurns: run.userTurns,
    error: run.error,
  };
}

export interface Comparison {
  status: 'complete' | 'incomplete';
  /** Neden eksik (plan yok, koşu hatası). */
  missing: string[];
  deltas: Record<string, number | null>;
  findings: string[];
}

const NUMERIC: (keyof RunMetrics)[] = [
  'scenarios',
  'requirements',
  'acCoverage',
  'sourcedScenarios',
  'scenariosWithRefs',
  'regressionScenarios',
  'planSources',
  'usedSources',
  'knowledgeToolCalls',
  'testRuns',
  'agentRuns',
  'toolCalls',
  'inputTokens',
  'outputTokens',
  'wallMs',
];

/** Bilgi kapalı (`off`) ile açık (`on`) koşunun farkı; yalnız ölçülenden söz eder. */
export function compare(off: RunMetrics, on: RunMetrics): Comparison {
  const missing: string[] = [];
  for (const m of [off, on]) {
    if (m.error) missing.push(`${m.label}: koşu hatası (${m.error})`);
    if (!m.planPresent) missing.push(`${m.label}: plan taslağı yok`);
  }
  const deltas: Record<string, number | null> = {};
  for (const key of NUMERIC) {
    const a = off[key];
    const b = on[key];
    deltas[key] =
      typeof a === 'number' && typeof b === 'number' ? Math.round((b - a) * 1000) / 1000 : null;
  }
  const findings: string[] = [];
  if (on.usedSources === 0 && on.knowledgeToolCalls === 0)
    findings.push(
      'Bilgi açık koşuda hiçbir bilgi kaynağı modele verilmedi; karşılaştırma bilginin etkisini ölçmüyor.',
    );
  if (off.usedSources > 0)
    findings.push('Bilgi kapalı koşuda bilgi kaynağı kullanıldı: ayar uygulanmamış (hata).');
  if (missing.length === 0) {
    const d = (k: string) => deltas[k] ?? 0;
    findings.push(
      d('scenarios') === 0
        ? 'Senaryo sayısında fark yok.'
        : `Senaryo sayısı farkı: ${d('scenarios') > 0 ? '+' : ''}${d('scenarios')}.`,
    );
    findings.push(
      `Kaynak dayanaklı senaryo: kapalı ${off.sourcedScenarios}, açık ${on.sourcedScenarios}.`,
    );
    findings.push(
      `Gerileme senaryosu: kapalı ${off.regressionScenarios}, açık ${on.regressionScenarios}.`,
    );
    findings.push(
      `Kabul ölçütü kapsamı: kapalı ${off.acCoverage ?? '-'}, açık ${on.acCoverage ?? '-'} (gereksinim sayıları ${off.requirements} / ${on.requirements}; farklı gereksinim kümeleri doğrudan karşılaştırılamaz).`,
    );
    findings.push(
      `Süre farkı: ${Math.round(d('wallMs') / 1000)} sn; çıktı belirteci farkı: ${d('outputTokens')}.`,
    );
  }
  return { status: missing.length === 0 ? 'complete' : 'incomplete', missing, deltas, findings };
}
