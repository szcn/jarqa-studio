/**
 * FAZ 7.4 (K-226, K-229): `plan.submit` and company knowledge. FAZ 8 §9 (K-255): every resolved
 * source carries its role and record status, and the plan its knowledge uncertainties.
 *
 *  - A scenario's `knowledgeRefs` (`K3`) must be labels this conversation was given; the server
 *    resolves them into `TestPlan.knowledgeSources` and writes each scenario's `knowledgeBasis`.
 *    Whatever the agent put in those two fields is ignored.
 *  - Unverified knowledge never becomes an assertion as is: a scenario resting ONLY on
 *    unverified / derived knowledge, or only on code knowledge (the code's current behaviour is not
 *    the business rule), cannot be `designed`; it must be `pending` with a reason.
 *  - The saved draft's scenario ↔ document links are stored for traceability.
 */
import type {
  KnowledgeBasis,
  KnowledgePlanSource,
  KnowledgeUncertainty,
  TestPlan,
} from '@studio/contracts';
import type { EventBus } from '../events/bus.ts';
import type { KnowledgePlanPort } from '../agents/ports.ts';
import type { GatewayStore, LabelRow } from './gateway-store.ts';
import { RULE_ROLES, roleOfInfo } from './roles.ts';

export function basisOf(sources: readonly KnowledgePlanSource[]): KnowledgeBasis {
  if (sources.length === 0) return 'none';
  if (sources.some((s) => s.verification === 'source' && !s.codeDerived)) return 'source';
  if (sources.every((s) => s.codeDerived)) return 'code_only';
  return 'unverified_only';
}

const planSource = (row: LabelRow): KnowledgePlanSource => ({
  label: `K${row.label}`,
  documentId: row.documentId,
  bank: row.bank,
  title: row.info.title,
  sourceType: row.info.sourceType,
  docKind: row.info.docKind,
  verification: row.info.verification,
  codeDerived: row.info.codeDerived,
  // K-255: the role the gateway wrote when the label was given (rules for an older label).
  role: roleOfInfo(row.info),
  recordStatus: row.info.recordStatus ?? null,
});

const NOTE_MAX = 300;
const note = (text: string): string =>
  text.length <= NOTE_MAX ? text : `${text.slice(0, 297)}...`;

/**
 * K-255: a plan's knowledge uncertainties from real signals only.
 *  - Server-derived, per scenario: rests only on past defect records (`historical_only`), only on
 *    code knowledge (`code_only`) or only on unverified / derived knowledge (`unverified_only`);
 *    per source: a withdrawn or archived record (`stale`).
 *  - Declared by the agent (`conflict`): two texts contradicting each other can only be seen by
 *    the model reading them. Its labels must be this conversation's and name two documents or more;
 *    a conflict between code knowledge and a rule (acceptance criterion / business rule) is noted
 *    as such. Every other kind the agent gives is ignored.
 */
export function planUncertainties(
  scenarios: ReadonlyArray<{ id: string; sources: readonly KnowledgePlanSource[] }>,
  declared: ReadonlyArray<{
    labels: string[];
    note: string | null;
    sources: KnowledgePlanSource[];
  }>,
): KnowledgeUncertainty[] {
  const out: KnowledgeUncertainty[] = [];
  const seen = new Set<string>();
  const add = (u: KnowledgeUncertainty) => {
    const key = `${u.kind}:${[...u.labels].sort().join(',')}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(u);
  };
  for (const item of declared) {
    const code = item.sources.some((s) => s.codeDerived);
    const rule = item.sources.some(
      (s) => !s.codeDerived && RULE_ROLES.has(s.role ?? 'ai_suggestion'),
    );
    const given = item.note?.trim() ?? '';
    add({
      kind: 'conflict',
      labels: item.labels,
      note:
        note(
          code && rule ? `Kod ↔ iş kuralı: ${given || 'kodun davranışı kuralla uyuşmuyor'}` : given,
        ) || null,
    });
  }
  const stale = new Map<string, KnowledgePlanSource>();
  for (const scenario of scenarios) {
    const { sources } = scenario;
    for (const s of sources)
      if (s.recordStatus === 'obsolete' && s.role !== 'historical_defect') stale.set(s.label, s);
    if (sources.length === 0) continue;
    const labels = sources.map((s) => s.label).slice(0, 20);
    const basis = basisOf(sources);
    if (sources.every((s) => s.role === 'historical_defect'))
      add({
        kind: 'historical_only',
        labels,
        note: note(
          `${scenario.id}: yalnız geçmiş hata kaydına dayanıyor; regresyon adayıdır, beklenen davranış ya da açık hata değildir.`,
        ),
      });
    else if (basis === 'code_only')
      add({
        kind: 'code_only',
        labels,
        note: note(
          `${scenario.id}: yalnız kod bilgisine dayanıyor; kodun bugünkü davranışı iş kuralı değildir.`,
        ),
      });
    else if (basis === 'unverified_only')
      add({
        kind: 'unverified_only',
        labels,
        note: note(`${scenario.id}: yalnız doğrulanmamış ya da türetilmiş bilgiye dayanıyor.`),
      });
  }
  for (const s of [...stale.values()].sort(
    (a, b) => Number(a.label.slice(1)) - Number(b.label.slice(1)),
  ))
    add({
      kind: 'stale',
      labels: [s.label],
      note: 'Kaynak kaydı kapalı ya da geçersiz (vazgeçilmiş, yinelenen, arşivlenmiş): güncel kural sayılmaz.',
    });
  return out.slice(0, 50);
}

/** The agent's declared conflicts of a plan, checked against the conversation's labels. */
function declaredConflicts(
  plan: TestPlan,
  labels: ReadonlyMap<string, LabelRow>,
  issues: string[],
): { labels: string[]; note: string | null; sources: KnowledgePlanSource[] }[] {
  const out: { labels: string[]; note: string | null; sources: KnowledgePlanSource[] }[] = [];
  (plan.knowledgeUncertainties ?? []).forEach((item, index) => {
    if (item.kind !== 'conflict') return;
    const refs = [...new Set(item.labels)];
    const unknown = refs.filter((ref) => !labels.has(ref));
    if (unknown.length > 0) {
      issues.push(
        `knowledgeUncertainties.${index}: ${unknown.join(', ')} bu konuşmada verilmiş bir bilgi kaynağı değil; yalnız bağlamdaki ya da knowledge.recall sonucundaki etiketleri kullan`,
      );
      return;
    }
    const sources = refs.map((ref) => planSource(labels.get(ref)!));
    if (new Set(sources.map((s) => `${s.bank}\u0000${s.documentId}`)).size < 2) {
      issues.push(
        `knowledgeUncertainties.${index}: çelişki en az iki ayrı kaynağın etiketini taşımalı`,
      );
      return;
    }
    out.push({ labels: refs, note: item.note, sources });
  });
  return out;
}

export function knowledgePlanPort(store: GatewayStore, bus: EventBus): KnowledgePlanPort {
  return {
    resolve(conversationId, plan) {
      const labels = new Map(store.labels(conversationId).map((row) => [`K${row.label}`, row]));
      const issues: string[] = [];
      const used = new Map<string, KnowledgePlanSource>();
      const perScenario: { id: string; sources: KnowledgePlanSource[] }[] = [];
      const scenarios = plan.scenarios.map((scenario, index) => {
        const refs = [...new Set(scenario.knowledgeRefs ?? [])];
        const sources: KnowledgePlanSource[] = [];
        for (const ref of refs) {
          const row = labels.get(ref);
          if (!row) {
            issues.push(
              `scenarios.${index} (${scenario.id}): ${ref} bu konuşmada verilmiş bir bilgi kaynağı değil; yalnız bağlamdaki ya da knowledge.recall sonucundaki etiketleri kullan`,
            );
            continue;
          }
          const source = planSource(row);
          sources.push(source);
          used.set(ref, source);
        }
        const basis = basisOf(sources);
        if ((basis === 'unverified_only' || basis === 'code_only') && scenario.state === 'designed')
          issues.push(
            `scenarios.${index} (${scenario.id}): yalnız ${basis === 'code_only' ? 'kod bilgisine (kodun bugünkü davranışı iş kuralı değildir)' : 'doğrulanmamış / türetilmiş bilgiye'} dayanıyor; "designed" olamaz. Kaynaklı bir iş kuralı ekle ya da senaryoyu "pending" yap ve stateReason'da neyin doğrulanacağını yaz`,
          );
        perScenario.push({ id: scenario.id, sources });
        return { ...scenario, knowledgeRefs: refs, knowledgeBasis: basis };
      });
      const declared = declaredConflicts(plan, labels, issues);
      for (const item of declared) for (const s of item.sources) used.set(s.label, s);
      const knowledgeSources = [...used.values()].sort(
        (a, b) => Number(a.label.slice(1)) - Number(b.label.slice(1)),
      );
      const knowledgeUncertainties = planUncertainties(perScenario, declared);
      const { knowledgeSources: _ignored, knowledgeUncertainties: _declared, ...rest } = plan;
      return {
        plan: {
          ...rest,
          scenarios,
          ...(knowledgeSources.length > 0 ? { knowledgeSources } : {}),
          ...(knowledgeUncertainties.length > 0 ? { knowledgeUncertainties } : {}),
        },
        issues: issues.slice(0, 20),
      };
    },
    link(conversationId, draft, plan) {
      const at = new Date().toISOString();
      const bySource = new Map((plan.knowledgeSources ?? []).map((s) => [s.label, s]));
      const rows = plan.scenarios.flatMap((scenario) =>
        (scenario.knowledgeRefs ?? []).flatMap((ref) => {
          const source = bySource.get(ref);
          if (!source) return [];
          return [
            {
              draftId: draft.id,
              iteration: draft.iteration,
              conversationId,
              scenarioId: scenario.id,
              scenarioTitle: scenario.title,
              label: Number(ref.slice(1)),
              bank: source.bank,
              documentId: source.documentId,
              basis: scenario.knowledgeBasis ?? 'none',
              linkedAt: at,
            },
          ];
        }),
      );
      store.replaceScenarioLinks(draft.id, draft.iteration, rows);
      if (rows.length > 0)
        bus.publish({
          type: 'knowledge.usage.changed',
          payload: { conversationId, agentRunId: null, draftId: draft.id },
          sessionId: conversationId,
        });
    },
  };
}
