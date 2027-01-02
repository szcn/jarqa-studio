/**
 * Requirement → scenario → assertion → evidence (`docs/REPORTS.md`, "İzlenebilirlik"). Pure.
 * The chain is built from the plan recorded with the run and from the links each case was opened
 * with (`scenarioId`, `requirementIds`). Without a plan, a run linked to a Jira issue takes the
 * criteria linked with it as its requirement list; otherwise the cases' own requirement ids and
 * free-text bases are only listed. Without a list of requirements there is no coverage
 * percentage: nothing is invented.
 */
import type {
  ReportTraceability,
  RequirementStatus,
  TestCase,
  TestPlan,
  TestResult,
} from '@studio/contracts';

export interface TraceCase {
  id: string;
  state: TestCase['state'];
  result: TestResult | null;
  /** Free-text basis the case was opened with. */
  requirement: string | null;
  scenarioId: string | null;
  requirementIds: readonly string[];
  assertionIds: readonly string[];
  evidenceIds: readonly string[];
  /**
   * The pass is sound: a deterministic check and evidence for every passed check (the same
   * rule as the verdict). An unsound "passed" does not verify a requirement. Absent: sound.
   */
  soundPass?: boolean;
}

function statusOf(cases: readonly TraceCase[], planned: boolean): RequirementStatus {
  if (cases.some((c) => c.result === 'failed')) return 'failed';
  if (cases.some((c) => c.result === 'passed' && c.soundPass !== false)) return 'verified';
  if (cases.length > 0) return 'executed_unverified';
  return planned ? 'planned_not_run' : 'not_covered';
}

const unique = <T>(values: readonly T[]): T[] => [...new Set(values)];

/** The criteria a run was linked with (FAZ 7): its requirement list when it has no plan. */
export interface TraceRequirementSet {
  issueKey: string;
  criteria: readonly { id: string; text: string }[];
  /** K-441: how many attachments the issue had when the run was linked; absent: not known. */
  attachments?: number | undefined;
}

/** Status of one requirement from the cases linked to it; shared with the Jira run link. */
export function requirementStatus(
  cases: readonly Pick<TraceCase, 'result' | 'soundPass'>[],
  planned: boolean,
): RequirementStatus {
  return statusOf(cases as readonly TraceCase[], planned);
}

function fromIssue(issue: TraceRequirementSet, cases: readonly TraceCase[]): ReportTraceability {
  const known = new Set(issue.criteria.map((criterion) => criterion.id));
  const unknownReferences: ReportTraceability['unknownReferences'] = [];
  const unlinkedCaseIds: string[] = [];
  for (const item of cases) {
    for (const id of item.requirementIds)
      if (!known.has(id))
        unknownReferences.push({ caseId: item.id, reference: `gereksinim ${id}` });
    if (!item.requirementIds.some((id) => known.has(id))) unlinkedCaseIds.push(item.id);
  }
  const requirements = issue.criteria.map((criterion) => {
    const linked = cases.filter((c) => c.requirementIds.includes(criterion.id));
    return {
      id: criterion.id,
      text: criterion.text,
      testable: true,
      status: statusOf(linked, false),
      scenarioIds: [],
      caseIds: linked.map((c) => c.id),
      assertionIds: unique(linked.flatMap((c) => c.assertionIds)),
      evidenceIds: unique(linked.flatMap((c) => c.evidenceIds)),
    };
  });
  return {
    source: 'jira',
    note: `Koşunun test planı yok. Gereksinimler koşunun bağlı olduğu Jira kaydının (${issue.issueKey}) koşuyla saklanan kriterleridir; testler bunlara açılırken verdikleri gereksinim kimlikleriyle (requirementIds) bağlanır. Senaryo halkası yoktur.`,
    requirements,
    scenarios: [],
    unlinkedCaseIds,
    unknownReferences,
    coverage: {
      numerator: requirements.filter((r) => r.status === 'verified').length,
      denominator: requirements.length,
    },
    coverageReason: null,
  };
}

export function buildTraceability(
  plan: TestPlan | null,
  cases: readonly TraceCase[],
  issue: TraceRequirementSet | null = null,
): ReportTraceability {
  if (plan === null && issue !== null && issue.criteria.length > 0) return fromIssue(issue, cases);
  if (plan === null) {
    // No plan and no linked issue: only what the cases themselves declared. Requirement ids a
    // case named are listed under that id; a case without ids is listed under its free-text
    // basis. Never turned into a percentage.
    const groups = new Map<string, { id: string | null; text: string; cases: TraceCase[] }>();
    for (const item of cases) {
      const ids = unique(item.requirementIds.map((id) => id.trim()).filter((id) => id !== ''));
      if (ids.length > 0) {
        for (const id of ids) {
          const key = `id:${id}`;
          const group = groups.get(key) ?? { id, text: '', cases: [] };
          group.cases.push(item);
          groups.set(key, group);
        }
        continue;
      }
      const text = item.requirement?.trim() ?? '';
      if (text === '') continue;
      const key = `text:${text.toLocaleLowerCase('tr-TR').replace(/\s+/g, ' ')}`;
      const group = groups.get(key) ?? { id: null, text, cases: [] };
      group.cases.push(item);
      groups.set(key, group);
    }
    let free = 0;
    const requirements = [...groups.values()].map((group) => ({
      id: group.id ?? `D${(free += 1)}`,
      text: group.text,
      testable: true,
      status: statusOf(group.cases, false),
      scenarioIds: [],
      caseIds: group.cases.map((c) => c.id),
      assertionIds: unique(group.cases.flatMap((c) => c.assertionIds)),
      evidenceIds: unique(group.cases.flatMap((c) => c.evidenceIds)),
    }));
    return {
      source: requirements.length > 0 ? 'case_requirements' : 'none',
      note:
        requirements.length > 0
          ? 'Koşunun test planı yok. Aşağıdakiler testlerin açılırken verdiği gereksinim kimlikleri ve dayanak metinleridir; bir gereksinim listesi değildir.'
          : 'Koşunun test planı yok ve testler dayanak belirtmedi.',
      requirements,
      scenarios: [],
      unlinkedCaseIds: [],
      unknownReferences: [],
      coverage: null,
      coverageReason:
        'Kabul kriteri (gereksinim) listesi olmadığı için kapsam yüzdesi hesaplanmadı.',
    };
  }

  const scenarioById = new Map(plan.scenarios.map((scenario) => [scenario.id, scenario]));
  const requirementIds = new Set(plan.requirements.map((requirement) => requirement.id));
  const unknownReferences: ReportTraceability['unknownReferences'] = [];
  /** Requirement ids each case verifies: its own, plus what its scenario covers. */
  const coveredBy = new Map<string, Set<string>>();
  const unlinkedCaseIds: string[] = [];
  for (const item of cases) {
    const covered = new Set<string>();
    if (item.scenarioId !== null) {
      const scenario = scenarioById.get(item.scenarioId);
      if (scenario) for (const id of scenario.covers) covered.add(id);
      else unknownReferences.push({ caseId: item.id, reference: `senaryo ${item.scenarioId}` });
    }
    for (const id of item.requirementIds) {
      if (requirementIds.has(id)) covered.add(id);
      else unknownReferences.push({ caseId: item.id, reference: `gereksinim ${id}` });
    }
    coveredBy.set(item.id, covered);
    const linkedScenario = item.scenarioId !== null && scenarioById.has(item.scenarioId);
    if (!linkedScenario && covered.size === 0) unlinkedCaseIds.push(item.id);
  }

  const requirements = plan.requirements.map((requirement) => {
    const linked = cases.filter((c) => coveredBy.get(c.id)?.has(requirement.id));
    const scenarios = plan.scenarios.filter((s) => s.covers.includes(requirement.id));
    return {
      id: requirement.id,
      text: requirement.text,
      testable: requirement.testable,
      status: statusOf(linked, scenarios.length > 0),
      scenarioIds: scenarios.map((s) => s.id),
      caseIds: linked.map((c) => c.id),
      assertionIds: unique(linked.flatMap((c) => c.assertionIds)),
      evidenceIds: unique(linked.flatMap((c) => c.evidenceIds)),
    };
  });
  const scenarios = plan.scenarios.map((scenario) => {
    const linked = cases.filter((c) => c.scenarioId === scenario.id);
    return {
      id: scenario.id,
      title: scenario.title,
      covers: scenario.covers,
      plannedState: scenario.state,
      status: linked.length > 0 ? ('executed' as const) : ('not_run' as const),
      caseIds: linked.map((c) => c.id),
    };
  });

  const testable = requirements.filter((r) => r.testable);
  return {
    source: 'plan',
    note:
      unlinkedCaseIds.length === cases.length && cases.length > 0
        ? 'Testlerin hiçbiri plan senaryosuna ya da gereksinime bağlanmamış; gereksinimler "koşulmadı" görünür.'
        : null,
    requirements,
    scenarios,
    unlinkedCaseIds,
    unknownReferences,
    coverage:
      testable.length > 0
        ? {
            numerator: testable.filter((r) => r.status === 'verified').length,
            denominator: testable.length,
          }
        : null,
    coverageReason:
      testable.length > 0
        ? null
        : 'Planda sınanabilir gereksinim yok; kapsam yüzdesi hesaplanmadı.',
  };
}
