/**
 * FAZ 8 §9 (K-255): the task graph's knowledge briefing. Company knowledge is fetched ONCE for a
 * graph, at its start, within the graph's permissions; the QA Orchestrator's graph distributes it to
 * the experts by each task's allowed context (`TaskAllowedContext.knowledgeAreas` /
 * `knowledgeRefs`), so the experts do not ask the same question again.
 *
 * This module is pure (no I/O): what a graph needs, merging recall answers into one briefing, the
 * briefing's counts (`GraphKnowledgeBriefing`), its uncertainties and a task's slice of it. The
 * fetch, the in-memory record and the task's context block live in `KnowledgeFlow` (`flow.ts`),
 * which implements `GraphKnowledgePort` for the graph runtime (package A).
 *
 * The briefing's text is company content: it lives in memory only (like the gateway's cache), never
 * in the graph store, an event or a log. `GraphKnowledgeBriefing` carries counts only.
 */
import type {
  GraphKnowledgeBriefing,
  GraphTaskKind,
  KnowledgeFact,
  KnowledgeLogicalArea,
  KnowledgePrivacyMode,
  KnowledgeQueryStatus,
  KnowledgeSourceRole,
  KnowledgeUncertainty,
} from '@studio/contracts';
import { agentAccess } from './gateway.ts';
import type { CitedDoc, RecallResult } from './gateway.ts';
import { byRolePriority, factRoleOf, RULE_ROLES, roleOfInfo } from './roles.ts';

/** The part of a graph task the briefing reads (a `GraphTaskSpec` or a stored `GraphTask`). */
export interface BriefingTask {
  id: string;
  kind?: GraphTaskKind | undefined;
  allowedContext: {
    knowledgeAreas: readonly KnowledgeLogicalArea[];
    knowledgeRefs: readonly string[];
  };
}

/** The part of a graph the briefing reads (a `TaskGraph`, or what `graph.submit` built). */
export interface BriefingGraph {
  id: string;
  conversationId: string | null;
  rootAgentRunId: string | null;
  goal: string;
  tasks: readonly BriefingTask[];
}

/** What the graph's tasks asked for: the union of their areas and labels. */
export interface BriefingNeeds {
  areas: KnowledgeLogicalArea[];
  refs: string[];
  /** Tasks that asked for anything. */
  tasks: number;
  /** A task looks for what the product SHOULD do (rules area or a rule-shaped task). */
  rules: boolean;
}

/** Task kinds whose work rests on business rules / acceptance criteria. */
const RULE_TASKS: ReadonlySet<GraphTaskKind> = new Set([
  'requirement_analysis',
  'business_rules',
  'ui_test_planning',
  'api_test_planning',
]);

export function briefingNeeds(graph: Pick<BriefingGraph, 'tasks'>): BriefingNeeds {
  const areas = new Set<KnowledgeLogicalArea>();
  const refs = new Set<string>();
  let tasks = 0;
  let rules = false;
  for (const task of graph.tasks) {
    const { knowledgeAreas, knowledgeRefs } = task.allowedContext;
    if (knowledgeAreas.length === 0 && knowledgeRefs.length === 0) continue;
    tasks += 1;
    for (const area of knowledgeAreas) areas.add(area);
    for (const ref of knowledgeRefs) refs.add(ref);
    if (
      knowledgeAreas.includes('business_rules') ||
      knowledgeAreas.includes('qa_standards') ||
      (task.kind !== undefined && RULE_TASKS.has(task.kind))
    )
      rules = true;
  }
  return { areas: [...areas], refs: [...refs], tasks, rules };
}

/** The scope a briefing's documents must stay within (the conversation's own selection). */
export interface BriefingScope {
  privacyMode: KnowledgePrivacyMode;
  banks: readonly string[];
  sourceIds: readonly string[];
  areas: readonly KnowledgeLogicalArea[];
}

/** May this document go to an external model under this scope (K-221 / K-232)? */
export function docAllowed(doc: CitedDoc, scope: BriefingScope): boolean {
  if (agentAccess(scope.privacyMode, doc.contentPolicy) === 'denied') return false;
  if (scope.banks.length > 0 && !scope.banks.includes(doc.bank)) return false;
  if (
    scope.sourceIds.length > 0 &&
    (doc.sourceId === null || !scope.sourceIds.includes(doc.sourceId))
  )
    return false;
  if (scope.areas.length > 0 && (doc.area === null || !scope.areas.includes(doc.area)))
    return false;
  return true;
}

/**
 * Keeps the facts whose sources ALL pass (an observation blends its sources: one forbidden source
 * drops it, K-230) and the documents those facts cite. Counts what was dropped.
 */
export function narrowFacts(
  facts: readonly KnowledgeFact[],
  documents: readonly CitedDoc[],
  allowed: (doc: CitedDoc) => boolean,
): { facts: KnowledgeFact[]; documents: CitedDoc[]; dropped: number } {
  const byLabel = new Map(documents.map((d) => [d.label, d]));
  const kept = facts.filter((fact) =>
    fact.refs.every((ref) => {
      const doc = byLabel.get(ref);
      return doc !== undefined && allowed(doc);
    }),
  );
  const used = new Set(kept.flatMap((f) => f.refs));
  const docs = documents.filter((d) => used.has(d.label));
  return { facts: kept, documents: docs, dropped: documents.length - docs.length };
}

/** Facts and documents in role order (stronger first), relevance order kept within a role. */
export function orderByRole(
  facts: readonly KnowledgeFact[],
  documents: readonly CitedDoc[],
): { facts: KnowledgeFact[]; documents: CitedDoc[] } {
  const roles = new Map(documents.map((d) => [d.label, roleOfInfo(d)]));
  return {
    facts: [...facts].sort(
      byRolePriority((f: KnowledgeFact) => factRoleOf(f, (l) => roles.get(l))),
    ),
    documents: [...documents].sort(byRolePriority<CitedDoc>(roleOfInfo, (a, b) => a.n - b.n)),
  };
}

/**
 * Several recall answers of one label scope as one: facts by id, documents by label (the same
 * scope gives the same document the same label). The status is the best a briefing can claim.
 */
export function mergeRecalls(results: readonly RecallResult[]): {
  status: KnowledgeQueryStatus;
  facts: KnowledgeFact[];
  documents: CitedDoc[];
} {
  const facts = new Map<string, KnowledgeFact>();
  const docs = new Map<string, CitedDoc>();
  for (const result of results) {
    for (const doc of result.documents) if (!docs.has(doc.label)) docs.set(doc.label, doc);
    for (const fact of result.facts) if (!facts.has(fact.id)) facts.set(fact.id, fact);
  }
  const statuses = results.map((r) => r.status);
  const status: KnowledgeQueryStatus =
    statuses.length === 0
      ? 'empty'
      : facts.size > 0
        ? statuses.includes('partial') || statuses.includes('unavailable')
          ? 'partial'
          : 'ok'
        : ((
            ['partial', 'unavailable', 'budget_exhausted', 'denied', 'disabled', 'empty'] as const
          ).find((s) => statuses.includes(s)) ?? 'empty');
  return { status, ...orderByRole([...facts.values()], [...docs.values()]) };
}

const STALE_NOTE =
  'Kaynak kaydı kapalı ya da geçersiz (vazgeçilmiş, yinelenen, arşivlenmiş): güncel kural sayılmaz.';

/**
 * The uncertainties a set of sources shows by itself (real signals only, no text read):
 *  - `stale`: a source whose record is withdrawn or archived (`recordStatus: obsolete`; a past
 *    defect's closed status is its normal state, not staleness);
 *  - missing rule: the work looks for what the product SHOULD do (`rules`) and none of the sources
 *    is an acceptance criterion or business rule: when they are all code (`code_only`), all past
 *    defects (`historical_only`) or all unverified (`unverified_only`), that is shown with their
 *    labels. No sources at all shows as zero documents, not as an uncertainty (no label to show).
 * Conflicts between texts are not here: only a model reading both can tell (the plan's declared
 * `conflict`, `plan-port.ts`).
 */
export function sourceUncertainties(
  documents: readonly CitedDoc[],
  rules: boolean,
): KnowledgeUncertainty[] {
  const out: KnowledgeUncertainty[] = [];
  for (const doc of documents)
    if (doc.recordStatus === 'obsolete' && roleOfInfo(doc) !== 'historical_defect')
      out.push({ kind: 'stale', labels: [doc.label], note: STALE_NOTE });
  if (rules && documents.length > 0 && !documents.some((d) => RULE_ROLES.has(roleOfInfo(d)))) {
    const labels = documents.map((d) => d.label).slice(0, 20);
    const roles = documents.map(roleOfInfo);
    if (documents.every((d) => d.codeDerived))
      out.push({
        kind: 'code_only',
        labels,
        note: 'İş kuralı kaynağı yok; yalnız kod bilgisi var: kodun bugünkü davranışı iş kuralı değildir.',
      });
    else if (roles.every((r) => r === 'historical_defect'))
      out.push({
        kind: 'historical_only',
        labels,
        note: 'İş kuralı kaynağı yok; yalnız geçmiş hata kayıtları var: regresyon adayıdır, beklenen davranış değildir.',
      });
    else if (roles.every((r) => r === 'ai_suggestion'))
      out.push({
        kind: 'unverified_only',
        labels,
        note: 'İş kuralı kaynağı yok; yalnız doğrulanmamış ya da türetilmiş bilgi var.',
      });
  }
  return out.slice(0, 50);
}

/** Documents per role (only roles that occur). */
export function countByRole(
  documents: readonly CitedDoc[],
): Partial<Record<KnowledgeSourceRole, number>> {
  const out: Partial<Record<KnowledgeSourceRole, number>> = {};
  for (const doc of documents) {
    const role = roleOfInfo(doc);
    out[role] = (out[role] ?? 0) + 1;
  }
  return out;
}

/** The briefing as the graph shows it (counts and codes only). */
export function briefingCounts(input: {
  status: GraphKnowledgeBriefing['status'];
  queries: number;
  documents: readonly CitedDoc[];
  uncertainties: readonly KnowledgeUncertainty[];
  reusedByTasks: number;
}): GraphKnowledgeBriefing {
  return {
    status: input.status,
    queries: input.queries,
    documents: input.documents.length,
    byRole: countByRole(input.documents),
    uncertainties: input.uncertainties.length,
    reusedByTasks: input.reusedByTasks,
  };
}

/** The graph's briefing status from the merged recall's status. */
export function briefingStatus(status: KnowledgeQueryStatus): GraphKnowledgeBriefing['status'] {
  switch (status) {
    case 'ok':
    case 'empty':
      return 'ready';
    case 'partial':
      return 'partial';
    case 'denied':
    case 'disabled':
      return 'disabled';
    default:
      return 'unavailable';
  }
}

/** What one task of the graph receives from the briefing. */
export interface TaskKnowledge {
  areas: KnowledgeLogicalArea[];
  refs: string[];
  facts: KnowledgeFact[];
  documents: CitedDoc[];
  /** Labels the task was given that the briefing holds no text of (`knowledge.source` reads them). */
  missingRefs: string[];
  uncertainties: KnowledgeUncertainty[];
  /** Documents of the slice the task's (stricter) privacy mode withheld. */
  narrowed: number;
}

/**
 * A task's slice of the briefing (pure): the documents of its areas and its labels, under the
 * task's OWN effective privacy mode (K-235: strictest of the task's skills and every run above it,
 * so never looser than the graph's), with the facts that cite them, in role order. Areas are no
 * access boundary (banks are): a fact citing one document of the task's area and one of another
 * area is given whole, unless a privacy rule withholds one of its sources.
 */
export function knowledgeForTask(
  briefing: {
    facts: readonly KnowledgeFact[];
    documents: readonly CitedDoc[];
    uncertainties: readonly KnowledgeUncertainty[];
  },
  allowed: BriefingTask['allowedContext'],
  scope: BriefingScope,
): TaskKnowledge {
  const areas = [...new Set(allowed.knowledgeAreas)];
  const refs = [...new Set(allowed.knowledgeRefs)];
  const empty: TaskKnowledge = {
    areas,
    refs,
    facts: [],
    documents: [],
    missingRefs: [],
    uncertainties: [],
    narrowed: 0,
  };
  if (areas.length === 0 && refs.length === 0) return empty;
  if (scope.privacyMode === 'full_local') return { ...empty, missingRefs: refs };
  const wanted = (d: CitedDoc) =>
    (d.area !== null && areas.includes(d.area)) || refs.includes(d.label);
  const byLabel = new Map(briefing.documents.map((d) => [d.label, d]));
  const inSlice = briefing.facts.filter((f) =>
    f.refs.some((ref) => {
      const doc = byLabel.get(ref);
      return doc !== undefined && wanted(doc);
    }),
  );
  const sliceDocs = briefing.documents.filter((d) => inSlice.some((f) => f.refs.includes(d.label)));
  // Only privacy narrows here: the briefing already holds the conversation's selection.
  const narrowed = narrowFacts(inSlice, sliceDocs, (d) => docAllowed(d, { ...scope, areas: [] }));
  const ordered = orderByRole(narrowed.facts, narrowed.documents);
  const labels = new Set(ordered.documents.map((d) => d.label));
  return {
    areas,
    refs,
    ...ordered,
    missingRefs: refs.filter((ref) => !labels.has(ref)),
    uncertainties: briefing.uncertainties.filter((u) => u.labels.some((l) => labels.has(l))),
    narrowed: narrowed.dropped,
  };
}
