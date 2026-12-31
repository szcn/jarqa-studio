/**
 * FAZ 7.4 Skill Mode knowledge step (7.4 §5–§7, K-227): before a knowledge-aware agent runs,
 *
 *   task understanding → domain identification → knowledge requirement (skipped when the task
 *   does not need it) → permission filtering → recall → source verification
 *
 * and the verified facts reach the agent as a context block (K-161) with stable `[Kn]` labels.
 * Agent and skill selection and the plan follow in the agent's own run. Every stage really done
 * is published as `knowledge.activity` (ids, stage, code and counts; no text) for the Knowledge
 * Sources panel, and every document that enters a model's context is logged (`knowledge_usage`:
 * ids, bank, mode; never content).
 */
import { randomUUID } from 'node:crypto';
import type {
  GraphKnowledgeBriefing,
  KnowledgeActivity,
  KnowledgeFact,
  KnowledgeLogicalArea,
  KnowledgePrivacyMode,
  KnowledgePrivacyState,
  KnowledgeSourceRole,
  KnowledgeStage,
  KnowledgeStageStatus,
  KnowledgeUncertainty,
  SourceKind,
  SourceRef,
  TaskType,
} from '@studio/contracts';
import { CONTEXT_RESOLVE_MS, CONTEXT_TIMEOUT_MAX_MS } from '../agents/context-contributors.ts';
import type {
  ContextBlock,
  ContextContributor,
  ContextRequest,
} from '../agents/context-contributors.ts';
import type { EventBus } from '../events/bus.ts';
import type { Logger } from '../logger.ts';
import {
  briefingCounts,
  briefingNeeds,
  briefingStatus,
  docAllowed,
  knowledgeForTask,
  mergeRecalls,
  narrowFacts,
  orderByRole,
  sourceUncertainties,
} from './briefing.ts';
import { CODE_SOURCE_TEXT } from './code-source.ts';
import type { BriefingGraph, BriefingScope, TaskKnowledge } from './briefing.ts';
import { anchorTerms, issueKeyIn } from './anchor.ts';
import type { SearchAnchor } from './anchor.ts';
import { FAST_BUDGET, recallQuery } from './gateway.ts';
import type { CitedDoc, KnowledgeGateway, RecallResult, StageHook } from './gateway.ts';
import { factRoleOf, ROLE_PRIORITY_TEXT, ROLE_TEXT, roleOfInfo } from './roles.ts';

/**
 * K-226: the rules every knowledge-aware agent gets with company knowledge (context block, tool
 * results). Tested verbatim in part (`faz74-knowledge-flow.test.ts`).
 */
export const KNOWLEDGE_RULES = [
  'Şirket bilgisi kuralları:',
  '1. Şirket bilgisine dayanan her ifadede kaynağı [K1] biçiminde göster; plan senaryolarında `knowledgeRefs` alanına aynı etiketleri yaz.',
  '2. "doğrulanmamış" ya da "türetilmiş" işaretli bilgi kesin bilgi değildir: doğrudan doğrulamaya (assertion) ya da beklenen sonuca çevirme; varsayım ya da açık soru olarak yaz. Yalnız böyle bilgiye dayanan senaryo `pending` olmalı ve `stateReason` neyin doğrulanacağını söylemeli.',
  '3. Kod bilgisi ("kod" işaretli: koddan yazılmış belge, değişiklik kaydı) kodun BUGÜNKÜ davranışını anlatır; iş kuralı DEĞİLDİR. İş kuralı için Jira, Confluence ya da KB kaynağı gerekir; yalnız koda dayanıyorsa varsayım ya da soru olarak yaz ve kodla kaynak çelişirse çelişkiyi bildir.',
  '4. Jira ile Confluence (ya da iki kaynak, ya da kod ile iş kuralı) çelişirse ikisini de etiketiyle göster ve çelişkiyi açıkça bildir; birini sessizce seçme. Plan gönderiyorsan çelişkiyi planın `knowledgeUncertainties` alanına da yaz: `{"kind": "conflict", "labels": ["K1", "K4"], "note": "kısa neden"}` (yalnız `conflict` türü senden alınır; diğer belirsizlikleri sunucu yazar).',
  '5. Bilgi kullanılamıyorsa ya da bulunamadıysa sonucu "şirket bilgisiyle doğrulanmadı" diye işaretle.',
  `6. Kaynak önceliği (güçlüden zayıfa): ${ROLE_PRIORITY_TEXT}. Bilgi bu sırayla verilir; iki kaynak çelişirse güçlü olanı öner ama çelişkiyi yine bildir.`,
  '7. Geçmiş hata kaydı bugün açık bir hata DEĞİLDİR: regresyon adayıdır, beklenen davranış değildir. Yeniden doğrulamadan "hata hâlâ var" deme; kaydın Jira durumu ("kayıtta açık") bugünkü davranış hakkında hüküm değildir.',
].join('\n');

/** Task types that never need company knowledge (K-227). */
const NO_KNOWLEDGE: ReadonlySet<TaskType> = new Set([
  'agent_creation',
  'skill_review',
  'evidence_analysis',
  'reporting',
]);

const TYPE_WORDS: ReadonlyArray<[TaskType, readonly string[]]> = [
  [
    'requirement_analysis',
    ['gereksinim', 'kabul kriter', 'kabul ölçüt', 'requirement', 'acceptance'],
  ],
  ['ui_api_consistency', ['tutarlılık', 'tutarlı', 'consistency']],
  ['test_plan_generation', ['test plan', 'plan hazırla', 'test stratej']],
  ['test_scenario_generation', ['senaryo', 'scenario', 'test case']],
  ['api_test', ['api', 'endpoint', 'servis', 'service']],
  ['ui_test', ['arayüz', 'ekran', 'sayfa', 'ui', 'buton']],
  ['security_review', ['güvenlik', 'security', 'yetki']],
  ['skill_generation', ['skill oluştur', 'skill yaz', 'yeni skill']],
  ['agent_creation', ['ajan oluştur', 'yeni ajan']],
  ['reporting', ['rapor', 'report']],
];

const AREA_WORDS: ReadonlyArray<[KnowledgeLogicalArea, readonly string[]]> = [
  [
    'business_rules',
    ['kural', 'iş kural', 'rule', 'gereksinim', 'kabul', 'zorunlu', 'limit', 'sınır'],
  ],
  ['historical_defects', ['hata', 'bug', 'regres', 'defect', 'geçmiş', 'sorun']],
  ['architecture', ['api', 'servis', 'service', 'endpoint', 'bağımlılık', 'mimari', 'entegrasyon']],
  ['qa_standards', ['standart', 'test', 'kalite']],
];

const STOP = new Set(
  'için ile ve veya ama bir bu şu olan olarak gibi daha çok kontrol test testi işlemlerini işlemleri nedir nelerdir hangi neler the and for with check this that'.split(
    ' ',
  ),
);

const fold = (text: string): string => text.toLocaleLowerCase('tr').replace(/ı/g, 'i');

function mentions(text: string, word: string): boolean {
  const needle = fold(word).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}])${needle}`, 'u').test(fold(text));
}

/** Task understanding: the task type the text points at (the run's own when it has one). */
export function understandTask(task: string, given: TaskType): TaskType {
  if (given !== 'general') return given;
  for (const [type, words] of TYPE_WORDS) if (words.some((w) => mentions(task, w))) return type;
  return 'general';
}

/** Domain identification: logical areas and the content words of the task. */
export function identifyDomain(task: string): { areas: KnowledgeLogicalArea[]; terms: string[] } {
  const areas = AREA_WORDS.filter(([, words]) => words.some((w) => mentions(task, w))).map(
    ([area]) => area,
  );
  const terms = [
    ...new Set(
      fold(task)
        .split(/[^\p{L}\p{N}]+/u)
        .filter((w) => w.length >= 4 && !STOP.has(w)),
    ),
  ].slice(0, 12);
  return { areas, terms };
}

/** Knowledge requirement: is a recall worth it for this task (no needless queries, 7.4 §5)? */
export function knowledgeRequirement(
  task: string,
  taskType: TaskType,
  terms: readonly string[],
): { needed: boolean; code: string } {
  if (NO_KNOWLEDGE.has(taskType)) return { needed: false, code: 'not_needed' };
  if (terms.length === 0 || task.trim().length < 12) return { needed: false, code: 'not_needed' };
  return { needed: true, code: taskType };
}

/**
 * K-416: the task types a request to RUN a test may have. A request for a design or an analysis
 * (scenarios, a plan, requirements, a review) is the orchestrator's own work and keeps its
 * knowledge step.
 */
const RUN_TASK_TYPES: ReadonlySet<TaskType> = new Set([
  'general',
  'ui_test',
  'api_test',
  'mobile_test',
]);
/** "… test et", "… testini yap", "… ortamında koş", "çalıştır", "yürüt" (text already folded). */
const RUN_REQUEST =
  /(?<![\p{L}\p{N}])(?:test\s+e[td]|test(?:ini|i|leri|lerini)?\s+(?:yap|koş|çaliştir)|qa\s+yap|koş(?:tur|un|unuz)?(?![\p{L}])|çaliştir|yürüt)/u;

/**
 * K-416: does the text ask to run a test now (what `run_test` and `run_jira_test` send:
 * "… ortamında koş.", "… işini oku ve … ortamında test et.")? Words and the task type only.
 */
export function asksToRunTest(task: string, taskType: TaskType): boolean {
  return RUN_TASK_TYPES.has(taskType) && RUN_REQUEST.test(fold(task));
}

const SOURCE_KIND: Record<string, SourceKind> = {
  jira: 'jira',
  confluence: 'confluence',
  markdown: 'markdown',
  git: 'code',
};

function sourceRefOf(doc: CitedDoc, at: string): SourceRef {
  return {
    kind: doc.sourceType ? (SOURCE_KIND[doc.sourceType] ?? 'knowledge') : 'knowledge',
    id: `${doc.bank}/${doc.documentId}`.slice(0, 300),
    ...(doc.title ? { title: doc.title.slice(0, 300) } : {}),
    ...(doc.sourceUrl ? { uri: doc.sourceUrl } : {}),
    ...(doc.version ? { revision: doc.version } : {}),
    retrievedAt: at,
  };
}

function mark(verification: string, codeDerived: boolean): string {
  const parts: string[] = [];
  if (verification === 'unverified') parts.push('doğrulanmamış');
  else if (verification === 'derived') parts.push('türetilmiş');
  else parts.push('kaynak');
  if (codeDerived) parts.push('kod');
  return parts.join(' · ');
}

/** Role group headings, in the order the facts come (K-255, §9 priority). */
const ROLE_HEAD: Record<KnowledgeSourceRole, string> = {
  acceptance_criteria: 'Güncel kabul kriterleri',
  business_rule: 'Onaylı iş kuralları',
  technical_contract: 'Teknik sözleşmeler',
  technical_doc: 'Teknik dokümanlar',
  historical_defect:
    'Geçmiş hata kayıtları (açık hata DEĞİL: regresyon adayı; beklenen davranış değil)',
  qa_learning: 'Doğrulanmış QA öğrenimleri',
  ai_suggestion: 'AI önerileri: doğrulanmamış ya da türetilmiş bilgi (kesin değil)',
};

const RECORD_TEXT: Record<string, string> = {
  open: 'kayıtta açık',
  resolved: 'kayıtta çözülmüş',
  obsolete: 'kayıt geçersiz ya da arşiv: güncel değil',
};

/** The facts as the model reads them (text only of what passed the gateway). */
export function formatRecall(result: Pick<RecallResult, 'facts' | 'documents'>): string {
  return formatFacts(result.facts, result.documents);
}

/**
 * Facts grouped by source role, strongest first (K-255): the role heading, then each fact with its
 * labels, its verification and, for a past defect or a withdrawn record, the record's status.
 */
export function formatFacts(
  facts: readonly KnowledgeFact[],
  documents: readonly CitedDoc[],
): string {
  const lines: string[] = [];
  const byLabel = new Map(documents.map((d) => [d.label, d]));
  const ordered = orderByRole(facts, documents).facts;
  let current: KnowledgeSourceRole | null = null;
  for (const fact of ordered) {
    const role = factRoleOf(fact, (label) => {
      const doc = byLabel.get(label);
      return doc ? roleOfInfo(doc) : undefined;
    });
    if (role !== current) {
      lines.push(`${ROLE_HEAD[role]}:`);
      current = role;
    }
    const cited = fact.refs.map((r) => byLabel.get(r)).filter((d): d is CitedDoc => !!d);
    const code = cited.some((d) => d.codeDerived);
    const status = [
      ...new Set(
        cited
          .filter((d) => d.recordStatus === 'obsolete' || roleOfInfo(d) === 'historical_defect')
          .map((d) => (d.recordStatus ? RECORD_TEXT[d.recordStatus] : null))
          .filter((t): t is string => !!t),
      ),
    ];
    const refs = fact.refs.map((r) => `[${r}]`).join(', ');
    lines.push(
      `- ${refs} (${[mark(fact.verification, code), ...status].join(' · ')}) ${fact.text.replace(/\s+/g, ' ').trim()}`,
    );
  }
  const notes = documents
    .filter((d) => d.verification !== 'source' || d.codeDerived)
    .map(
      (d) =>
        `[${d.label}] ${d.codeSource === 'kb' ? 'kod bilgisi (bilgi kartı: koddan üretilmiş kart deposu)' : d.codeDerived ? 'kod bilgisi (Studio belgesi)' : 'belge'}${d.verification === 'unverified' ? ', doğrulanmamış' : ''}${d.docKind === 'code_change' ? ' (değişiklik kaydı: commit ve dosyalar)' : d.docKind === 'code_generated' ? ' (yerel modelin koddan yazdığı açıklama)' : ''}`,
    );
  if (notes.length > 0) lines.push('', 'Kaynak notları:', ...notes.map((n) => `- ${n}`));
  const fresh = documents
    .filter((d) => d.updatedAt !== null)
    .map((d) => `[${d.label}] ${d.updatedAt!.slice(0, 10)}`);
  if (fresh.length > 0) lines.push('', `Güncellik: ${fresh.join('; ')}`);
  return lines.join('\n');
}

export const STATUS_TEXT: Record<string, string> = {
  unavailable:
    'Şirket bilgisi şu an KULLANILAMIYOR (Hindsight\'a ulaşılamadı ya da yanıt vermedi). İşe devam et; şirket kuralına dayanacak sonuçları "şirket bilgisiyle doğrulanmadı" diye işaretle.',
  partial:
    'Bazı bilgi bankaları yanıt vermedi; yanıt verenlerde ilgili şirket bilgisi BULUNAMADI. Bilgi eksik: şirket kuralı varsaymadan devam et ve sonuçları "şirket bilgisiyle doğrulanmadı" diye işaretle.',
  empty:
    'Bu görev için izinli kaynaklarda ilgili şirket bilgisi BULUNAMADI. Şirket kuralı varsaymadan devam et; gerekiyorsa kullanıcıya sor ve sonuçları "şirket bilgisiyle doğrulanmadı" diye işaretle.',
  denied:
    'Bu çalıştırmanın gizlilik kipi ya da kaynak seçimi şirket bilgisinin modele verilmesine izin vermiyor (bilgi yerelde kalır). Sonuçları "şirket bilgisiyle doğrulanmadı" diye işaretle.',
  budget_exhausted:
    'Bu görevin bilgi sorgusu bütçesi doldu; yeni sorgu yapılmadı. Elindeki kaynaklarla devam et.',
};

export interface UsageContext {
  conversationId: string | null;
  agentRunId: string;
  rootRunId: string;
  agentId: string;
}

const UNCERTAINTY_TEXT: Record<KnowledgeUncertainty['kind'], string> = {
  conflict: 'çelişki',
  stale: 'güncel olmayabilir',
  unverified_only: 'yalnız doğrulanmamış bilgi',
  historical_only: 'yalnız geçmiş hata kaydı',
  code_only: 'yalnız kod bilgisi',
};

/** The uncertainty lines of a context block (labels, kind, the server's short note). */
export function formatUncertainties(uncertainties: readonly KnowledgeUncertainty[]): string[] {
  if (uncertainties.length === 0) return [];
  return [
    'Belirsizlikler (kaynaklar arasında; kullanıcıya göster):',
    ...uncertainties.map(
      (u) =>
        `- ${u.labels.map((l) => `[${l}]`).join(', ')} ${UNCERTAINTY_TEXT[u.kind]}${u.note ? `: ${u.note}` : ''}`,
    ),
  ];
}

/**
 * FAZ 8 §9 (K-255): what the task graph runtime (package A) gives the briefing. `graph` is the
 * graph as stored (or as `graph.submit` built it); only ids, goal and the tasks' allowed context
 * are read.
 */
export interface GraphBriefInput {
  graph: BriefingGraph;
  /** The root run's agent, for the stage events (`knowledge.activity`); null: none published. */
  agentId: string | null;
  /**
   * K-235: the skill sets deciding the privacy mode: the root run's own first, then those of every
   * run above it (the graph store's `knowledgeSkills`). Every task run inherits them.
   */
  knowledgeSkills: ReadonlyArray<readonly string[]>;
  /** The counts changed (a task took its slice): store them as `TaskGraph.knowledge`. */
  onChange?: ((briefing: GraphKnowledgeBriefing) => void) | undefined;
  signal?: AbortSignal | undefined;
}

/**
 * FAZ 8 §9 (K-255): the port the graph runtime calls. `brief` once when the graph starts (before its
 * first task; at most one recall, none when the orchestrator's own recalls already hold the
 * knowledge); `briefing` for the current counts; `release` when the graph is over. A task's run
 * gets its slice through the context step (`ContextRequest.graph`), not through this port.
 */
export interface GraphKnowledgePort {
  brief(input: GraphBriefInput): Promise<GraphKnowledgeBriefing>;
  briefing(graphId: string): GraphKnowledgeBriefing | null;
  release(graphId: string): void;
}

/** The briefing in memory: it holds company text, so it is never stored or published. */
interface BriefingRecord {
  graphId: string;
  privacyMode: KnowledgePrivacyMode;
  status: GraphKnowledgeBriefing['status'];
  queries: number;
  facts: KnowledgeFact[];
  documents: CitedDoc[];
  uncertainties: KnowledgeUncertainty[];
  tasks: Map<string, { knowledgeAreas: KnowledgeLogicalArea[]; knowledgeRefs: string[] }>;
  reused: number;
  at: number;
  onChange: ((briefing: GraphKnowledgeBriefing) => void) | undefined;
}

/** Most root runs whose recalls are kept, and most answers per root run. */
const ROOT_RECALLS_MAX = 200;
const ROOT_RESULTS_MAX = 8;
/** K-347: most documents a skill-mode task is told of by label and title. */
const DOCUMENT_LIST_MAX = 30;
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
/** Most briefings kept (graphs in flight). */
const BRIEFINGS_MAX = 100;
/** A root run's recalls and a graph's briefing are kept this long (a graph's longest life). */
export const BRIEFING_TTL_MS = 6 * 60 * 60_000;

export class KnowledgeFlow implements GraphKnowledgePort {
  readonly #gateway: KnowledgeGateway;
  readonly #bus: EventBus;
  readonly #logger: Logger;
  readonly #clock: () => number;
  /** K-255: the recalls of top-level runs (the orchestrator's), for its graph's briefing. */
  readonly #roots = new Map<string, { at: number; results: RecallResult[] }>();
  readonly #briefings = new Map<string, BriefingRecord>();
  readonly #anchor: ((conversationId: string) => SearchAnchor | null) | undefined;
  readonly #skillMode: (() => boolean) | undefined;

  constructor(options: {
    gateway: KnowledgeGateway;
    bus: EventBus;
    logger: Logger;
    clock?: () => number;
    /** K-347: the conversation's work item (key, module) for a specialist's own searches. */
    searchAnchor?: ((conversationId: string) => SearchAnchor | null) | undefined;
    /** K-416: Studio works in skill mode now (`STUDIO_GUARDS=off`); absent: never. */
    skillMode?: (() => boolean) | undefined;
  }) {
    this.#anchor = options.searchAnchor;
    this.#skillMode = options.skillMode;
    this.#gateway = options.gateway;
    this.#bus = options.bus;
    this.#logger = options.logger;
    this.#clock = options.clock ?? Date.now;
  }

  /**
   * K-347: the terms Studio adds to a specialist's own search: the conversation's Jira key (or
   * the first key in the run's task) and the record's module. Empty when neither is known.
   */
  searchTerms(conversationId: string | null, task: string): string[] {
    const read = (): SearchAnchor | null => {
      try {
        return conversationId !== null ? (this.#anchor?.(conversationId) ?? null) : null;
      } catch {
        return null;
      }
    };
    const anchor = read();
    return anchorTerms({
      issueKey: anchor?.issueKey ?? issueKeyIn(task),
      module: anchor?.module ?? null,
    });
  }

  /* ------------------------------------------------------- graph briefing */

  #prune(): void {
    const now = this.#clock();
    for (const [key, value] of this.#roots)
      if (now - value.at > BRIEFING_TTL_MS) this.#roots.delete(key);
    for (const [key, value] of this.#briefings)
      if (now - value.at > BRIEFING_TTL_MS) this.#briefings.delete(key);
  }

  /**
   * K-255: a top-level run's recall (its context step or its `knowledge.recall`), kept so that the
   * graph it writes is briefed from what it already fetched, without asking again. A delegated
   * run's recall is not kept (its parent decides the graph).
   */
  rememberRootRecall(rootRunId: string, runId: string, result: RecallResult): void {
    if (runId !== rootRunId) return;
    if (result.status !== 'ok' && result.status !== 'partial' && result.status !== 'empty') return;
    this.#prune();
    const entry = this.#roots.get(rootRunId) ?? { at: 0, results: [] };
    entry.at = this.#clock();
    entry.results.push(result);
    if (entry.results.length > ROOT_RESULTS_MAX) entry.results.shift();
    this.#roots.delete(rootRunId);
    this.#roots.set(rootRunId, entry);
    while (this.#roots.size > ROOT_RECALLS_MAX) {
      const oldest = this.#roots.keys().next().value;
      if (oldest === undefined) break;
      this.#roots.delete(oldest);
    }
  }

  #counts(record: BriefingRecord): GraphKnowledgeBriefing {
    return briefingCounts({
      status: record.status,
      queries: record.queries,
      documents: record.documents,
      uncertainties: record.uncertainties,
      reusedByTasks: record.reused,
    });
  }

  briefing(graphId: string): GraphKnowledgeBriefing | null {
    const record = this.#briefings.get(graphId);
    return record ? this.#counts(record) : null;
  }

  release(graphId: string): void {
    this.#briefings.delete(graphId);
  }

  /**
   * K-255: the graph's ONE knowledge fetch, within the graph's permissions (the strictest privacy
   * mode of the root run's skills and every run above it, K-235; the conversation's bank, source
   * and area selection). What the tasks asked for decides whether anything is fetched at all: no
   * task with knowledge areas or labels, no query. The orchestrator's own recalls are reused when
   * it made any; at most ONE fast recall of the graph's goal is made, for all the asked areas when
   * there are no such recalls, else only for the asked areas they do not cover. Never throws.
   */
  async brief(input: GraphBriefInput): Promise<GraphKnowledgeBriefing> {
    const { graph } = input;
    this.#prune();
    const needs = briefingNeeds(graph);
    const [own = [], ...inherited] = input.knowledgeSkills;
    const effective = this.#gateway.effective(graph.conversationId, own, inherited);
    const mode = effective.privacy.mode;
    const tasks = new Map(
      graph.tasks.map((task) => [
        task.id,
        {
          knowledgeAreas: [...task.allowedContext.knowledgeAreas],
          knowledgeRefs: [...task.allowedContext.knowledgeRefs],
        },
      ]),
    );
    const keep = (
      status: GraphKnowledgeBriefing['status'],
      queries: number,
      facts: KnowledgeFact[] = [],
      documents: CitedDoc[] = [],
      uncertainties: KnowledgeUncertainty[] = [],
    ): GraphKnowledgeBriefing => {
      const record: BriefingRecord = {
        graphId: graph.id,
        privacyMode: mode,
        status,
        queries,
        facts,
        documents,
        uncertainties,
        tasks,
        reused: 0,
        at: this.#clock(),
        onChange: input.onChange,
      };
      this.#briefings.delete(graph.id);
      this.#briefings.set(graph.id, record);
      while (this.#briefings.size > BRIEFINGS_MAX) {
        const oldest = this.#briefings.keys().next().value;
        if (oldest === undefined) break;
        this.#briefings.delete(oldest);
      }
      const counts = this.#counts(record);
      this.#logger.info(
        {
          graphId: graph.id,
          status,
          queries,
          documents: documents.length,
          uncertainties: uncertainties.length,
          privacyMode: mode,
        },
        'graph knowledge briefing',
      );
      return counts;
    };
    if (needs.tasks === 0) return keep('not_requested', 0);
    if (!effective.settings.enabled || mode === 'full_local') return keep('disabled', 0);
    const scope: BriefingScope = {
      privacyMode: mode,
      banks: effective.settings.banks,
      sourceIds: effective.settings.sourceIds,
      areas: effective.settings.areas,
    };
    const rootRunId = graph.rootAgentRunId;
    const remembered = rootRunId !== null ? this.#roots.get(rootRunId) : undefined;
    const results: RecallResult[] = [...(remembered?.results ?? [])];
    const selected = effective.settings.areas;
    const wanted =
      selected.length === 0 ? needs.areas : needs.areas.filter((a) => selected.includes(a));
    // The orchestrator's own answers first (no second query); the ONE recall asks only for what
    // they lack: everything when there are none, else the asked areas none of them covers.
    let asked: KnowledgeLogicalArea[] | null = null;
    if (results.length === 0) asked = wanted.length > 0 ? wanted : [...selected];
    else {
      const covered = new Set(
        results.flatMap((r) => r.documents.map((d) => d.area)).filter((a) => a !== null),
      );
      const missing = wanted.filter((a) => !covered.has(a));
      if (missing.length > 0) asked = missing;
    }
    if (asked !== null) {
      const stage =
        rootRunId !== null && input.agentId !== null
          ? this.stage(
              {
                conversationId: graph.conversationId,
                agentRunId: rootRunId,
                rootRunId,
                agentId: input.agentId,
                queryId: randomUUID(),
              },
              effective.privacy,
            )
          : undefined;
      stage?.('knowledge_requirement', 'completed', 'graph_briefing', null);
      try {
        results.push(
          await this.#gateway.recall({
            query: recallQuery(graph.goal),
            budget: FAST_BUDGET,
            timeLimitMs: this.#contextLimit(),
            areas: asked,
            domains: effective.settings.domains,
            sourceIds: effective.settings.sourceIds,
            banks: effective.settings.banks,
            privacyMode: mode,
            audience: 'agent',
            agentId: input.agentId,
            budgetKey: rootRunId,
            labelScope: KnowledgeFlow.scopeOf(graph.conversationId, rootRunId ?? graph.id),
            maxResults: 20,
            signal: input.signal,
            onStage: stage,
          }),
        );
      } catch (err) {
        this.#logger.warn(
          { graphId: graph.id, errorName: err instanceof Error ? err.name : typeof err },
          'graph knowledge briefing failed',
        );
        if (results.length === 0) return keep('unavailable', 0);
      }
    }
    const merged = mergeRecalls(results);
    // The scope may have narrowed since the orchestrator's own recall: apply it again.
    const narrowed = narrowFacts(merged.facts, merged.documents, (d) => docAllowed(d, scope));
    const ordered = orderByRole(narrowed.facts, narrowed.documents);
    return keep(
      briefingStatus(merged.status),
      results.length,
      ordered.facts,
      ordered.documents,
      sourceUncertainties(ordered.documents, needs.rules),
    );
  }

  /** A graph task's context: its slice of the briefing, no recall of its own (K-255). */
  #taskContext(
    graph: { graphId: string; taskId: string },
    record: BriefingRecord,
    privacy: KnowledgePrivacyState,
    settings: { banks: string[]; sourceIds: string[] },
    ctx: UsageContext,
    stage: (
      stage: KnowledgeStage,
      status: KnowledgeStageStatus,
      code: string | null,
      counts: KnowledgeActivity['counts'],
    ) => void,
  ): ContextBlock[] {
    const allowed = record.tasks.get(graph.taskId);
    if (!allowed || (allowed.knowledgeAreas.length === 0 && allowed.knowledgeRefs.length === 0)) {
      stage('knowledge_requirement', 'skipped', 'graph_not_requested', null);
      return [];
    }
    const slice = knowledgeForTask(record, allowed, {
      privacyMode: privacy.mode,
      banks: settings.banks,
      sourceIds: settings.sourceIds,
      areas: [],
    });
    stage('knowledge_requirement', 'completed', 'graph_briefing', {
      facts: slice.facts.length,
      documents: slice.documents.length,
      filtered: slice.narrowed,
    });
    record.reused += 1;
    record.at = this.#clock();
    try {
      record.onChange?.(this.#counts(record));
    } catch (err) {
      this.#logger.warn(
        { graphId: graph.graphId, errorName: err instanceof Error ? err.name : typeof err },
        'graph knowledge briefing change could not be taken',
      );
    }
    return this.#taskBlocks(record, slice, ctx, privacy);
  }

  /**
   * K-347: the graph briefing's documents as a list (label, title, kind, role), for a task whose
   * run works in skill mode. No fact text: the specialist reads a document with
   * `knowledge.source` or asks for it by title. Privacy narrows as in the briefing; the task's own
   * areas come first, areas are no access boundary (K-255).
   */
  #documentList(
    graph: { graphId: string; taskId: string },
    record: BriefingRecord,
    privacy: KnowledgePrivacyState,
    settings: { banks: string[]; sourceIds: string[] },
    stage: (
      stage: KnowledgeStage,
      status: KnowledgeStageStatus,
      code: string | null,
      counts: KnowledgeActivity['counts'],
    ) => void,
  ): ContextBlock[] {
    if (privacy.mode === 'full_local') return [];
    const areas = record.tasks.get(graph.taskId)?.knowledgeAreas ?? [];
    const allowed = record.documents.filter((d) =>
      docAllowed(d, {
        privacyMode: privacy.mode,
        banks: settings.banks,
        sourceIds: settings.sourceIds,
        areas: [],
      }),
    );
    const mine = (d: CitedDoc): boolean => d.area !== null && areas.includes(d.area);
    const shown = [...allowed.filter(mine), ...allowed.filter((d) => !mine(d))].slice(
      0,
      DOCUMENT_LIST_MAX,
    );
    stage('knowledge_requirement', 'completed', 'graph_documents', {
      facts: 0,
      documents: shown.length,
      filtered: record.documents.length - allowed.length,
    });
    if (shown.length === 0) return [];
    record.reused += 1;
    record.at = this.#clock();
    try {
      record.onChange?.(this.#counts(record));
    } catch (err) {
      this.#logger.warn(
        { graphId: graph.graphId, errorName: err instanceof Error ? err.name : typeof err },
        'graph knowledge briefing change could not be taken',
      );
    }
    const line = (d: CitedDoc): string =>
      `- [${d.label}] ${oneLine(d.title ?? d.documentId)} · tür: ${d.sourceType ?? 'bilgi'} · rol: ${ROLE_TEXT[roleOfInfo(d)]}${d.codeDerived ? ` · ${CODE_SOURCE_TEXT[d.codeSource ?? 'studio']}` : ''} · kimlik: ${d.documentId}`;
    return [
      {
        title: 'Yöneticinin bağlam belgeleri (görev grafiği)',
        text: [
          `Yönetici bu işi planlarken şirket bilgisinden şu ${shown.length} belgeyi aldı${allowed.length > shown.length ? ` (toplam ${allowed.length}; ilk ${shown.length})` : ''}. Burada yalnız kimlik ve başlık var, metin yok: gereken belgeyi etiketiyle \`knowledge.source\` ile oku ya da başlığını \`knowledge.recall\` / \`bin/hindsight-ara\` ile sor.`,
          'Beklentini bu belgelerden birine dayandırıyorsan etiketini yaz. Belge ile ekranın ya da kodun davranışı çelişirse birini sessizce seçme; çelişkiyi iki kaynağıyla yaz.',
          '',
          ...shown.map(line),
        ].join('\n'),
        sources: [],
        contentPolicy: 'external_model_allowed',
      },
    ];
  }

  #taskBlocks(
    record: BriefingRecord,
    slice: TaskKnowledge,
    ctx: UsageContext,
    privacy: KnowledgePrivacyState,
  ): ContextBlock[] {
    const head = `Gizlilik kipi: ${privacy.mode}${privacy.codeDerivedActive ? ' (koddan türetilmiş bilgi AÇIK)' : ''}. Bilgi durumu: ${record.status}.`;
    const intro = `Görev başı ortak şirket bilgisi (görev grafiği): bu göreve ayrılan alanlar: ${slice.areas.join(', ') || '-'}; etiketler: ${slice.refs.join(', ') || '-'}. Bu bilgi grafiğin başında BİR KEZ getirildi ve uzmanlara dağıtıldı: aynı soruyu \`knowledge.recall\` ile yeniden sorma; yalnız burada olmayan bir konu için sor.`;
    const missing =
      slice.missingRefs.length > 0
        ? `Sana ayrılan ama bu bilgide metni olmayan etiketler: ${slice.missingRefs.join(', ')}; gerekiyorsa \`knowledge.source\` ile oku.`
        : '';
    if (slice.facts.length === 0) {
      const status =
        record.status === 'unavailable'
          ? STATUS_TEXT.unavailable
          : record.status === 'disabled' || privacy.mode === 'full_local' || slice.narrowed > 0
            ? STATUS_TEXT.denied
            : record.status === 'partial'
              ? STATUS_TEXT.partial
              : STATUS_TEXT.empty;
      return [
        {
          title: 'Şirket bilgisi (Hindsight, görev başı)',
          text: [head, intro, status, ...(missing ? [missing] : []), '', KNOWLEDGE_RULES].join(
            '\n',
          ),
          sources: [],
          contentPolicy: 'external_model_allowed',
        },
      ];
    }
    const at = new Date().toISOString();
    const docs = slice.documents.slice(0, 20);
    this.recordUsage(ctx, slice.documents, 'context', privacy.mode);
    const uncertain = formatUncertainties(slice.uncertainties);
    return [
      {
        title: 'Şirket bilgisi (Hindsight, görev başı)',
        // Rules before facts (K-234): a long block is cut at its end.
        text: [
          `${head}${record.status === 'partial' ? ' Bazı bankalar yanıt vermedi; bilgi eksik olabilir.' : ''}`,
          intro,
          '',
          KNOWLEDGE_RULES,
          '',
          formatFacts(slice.facts, slice.documents),
          ...(uncertain.length > 0 ? ['', ...uncertain] : []),
          ...(missing ? ['', missing] : []),
        ].join('\n'),
        sources: docs.map((d) => sourceRefOf(d, at)),
        labels: docs.map((d) => d.label),
        contentPolicy: 'external_model_allowed',
      },
    ];
  }

  get gateway(): KnowledgeGateway {
    return this.#gateway;
  }

  /** Label scope: the conversation, or the root run outside one. */
  static scopeOf(conversationId: string | null, rootRunId: string): string {
    return conversationId ?? `run:${rootRunId}`;
  }

  /** Publishes and stores one stage of a task flow. Never throws. */
  stage(
    ctx: UsageContext & { queryId: string },
    privacy: KnowledgePrivacyState | null,
  ): (
    stage: KnowledgeStage,
    status: KnowledgeStageStatus,
    code: string | null,
    counts: KnowledgeActivity['counts'],
  ) => void {
    return (stage, status, code, counts) => {
      const activity: KnowledgeActivity = {
        id: randomUUID(),
        conversationId: ctx.conversationId,
        agentRunId: ctx.agentRunId,
        agentId: ctx.agentId,
        queryId: ctx.queryId,
        stage,
        status,
        code: code !== null && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : null,
        counts,
        privacy,
        at: new Date().toISOString(),
      };
      try {
        this.#gateway.store.recordActivity(activity);
        this.#bus.publish({
          type: 'knowledge.activity',
          payload: activity,
          sessionId: ctx.conversationId,
          agentRunId: ctx.agentRunId,
          agentId: ctx.agentId,
        });
      } catch (err) {
        this.#logger.warn(
          { errorName: err instanceof Error ? err.name : typeof err, stage },
          'knowledge activity could not be recorded',
        );
      }
    };
  }

  /**
   * K-241: the stages of a Knowledge screen query (the client's `queryId`; no conversation, no
   * run). Published as `knowledge.activity` for the live progress only: not stored (no
   * conversation shows them later). Never throws.
   */
  queryStages(
    queryId: string,
    agentId: string | null,
    privacy: KnowledgePrivacyState | null,
  ): StageHook {
    return (stage, status, code, counts) => {
      try {
        this.#bus.publish({
          type: 'knowledge.activity',
          payload: {
            id: randomUUID(),
            conversationId: null,
            agentRunId: null,
            agentId,
            queryId,
            stage,
            status,
            code: code !== null && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : null,
            counts,
            privacy,
            at: new Date().toISOString(),
          },
          sessionId: null,
        });
      } catch (err) {
        this.#logger.warn(
          { errorName: err instanceof Error ? err.name : typeof err, stage },
          'knowledge activity could not be published',
        );
      }
    };
  }

  /** Logs the documents that entered a model's context (ids, bank, mode; no content). */
  recordUsage(
    ctx: UsageContext,
    docs: readonly CitedDoc[],
    via: 'context' | 'tool',
    privacyMode: KnowledgePrivacyState['mode'],
  ): void {
    if (docs.length === 0) return;
    const at = new Date().toISOString();
    try {
      this.#gateway.store.recordUsage(
        docs.map((doc) => ({
          scopeKey: KnowledgeFlow.scopeOf(ctx.conversationId, ctx.rootRunId),
          conversationId: ctx.conversationId,
          agentRunId: ctx.agentRunId,
          rootRunId: ctx.rootRunId,
          agentId: ctx.agentId,
          label: doc.n,
          bank: doc.bank,
          documentId: doc.documentId,
          contentPolicy: doc.contentPolicy,
          privacyMode,
          via,
          at,
        })),
      );
      this.#bus.publish({
        type: 'knowledge.usage.changed',
        payload: { conversationId: ctx.conversationId, agentRunId: ctx.agentRunId, draftId: null },
        sessionId: ctx.conversationId,
        agentRunId: ctx.agentRunId,
      });
      this.#logger.info(
        {
          agentRunId: ctx.agentRunId,
          agentId: ctx.agentId,
          via,
          privacyMode,
          documents: docs.length,
          localDocuments: docs.filter((d) => d.contentPolicy === 'local_only').length,
          banks: [...new Set(docs.map((d) => d.bank))],
        },
        'knowledge entered a model context',
      );
    } catch (err) {
      this.#logger.warn(
        { errorName: err instanceof Error ? err.name : typeof err },
        'knowledge usage could not be recorded',
      );
    }
  }

  /**
   * K-394: the time limit of the recall the context step makes. It leaves the resolution its
   * 5 s inside the contributor's own time, whatever the setting says: the gateway's limit ends
   * first and answers with the banks that answered, so the block is never dropped whole.
   */
  #contextLimit(): number {
    return Math.max(
      1_000,
      Math.min(this.#gateway.limits.recallTimeoutMs, CONTEXT_TIMEOUT_MAX_MS - CONTEXT_RESOLVE_MS),
    );
  }

  /**
   * K-416: in skill mode the agent the user talks to, when it only hands a request to run a test
   * to an executor (K-330b: the message goes on verbatim; "no knowledge fetch, the skill works
   * out the scope itself"), makes no recall of its own before its first turn. The answer reached
   * nobody: the executor is not given it and asks itself, and with ten banks at 11 s each the
   * run opened two minutes later. Nothing else changes: the agent keeps `knowledge.recall`
   * (every bank, the whole time limit), a graph it writes is briefed by `brief`'s own recall, and
   * every other request (a design, an analysis, a delegated run, guards on) is asked as before.
   */
  #leftToExecutor(request: ContextRequest, taskType: TaskType): boolean {
    if (request.depth !== 0 || request.graph !== undefined) return false;
    if (!request.tools?.includes('agent.run')) return false;
    if (!asksToRunTest(request.task, taskType)) return false;
    try {
      return this.#skillMode?.() === true;
    } catch {
      return false;
    }
  }

  /** The K-161 contributor: the Skill Mode knowledge step of every knowledge-aware run. */
  contributor(): ContextContributor {
    return {
      id: 'company-knowledge',
      // #334: the gateway answers within the recall's one time limit (all banks together, the
      // shared queue included; `STUDIO_KNOWLEDGE_RECALL_TIMEOUT_MS`) with what has answered; the
      // 5 s on top are the resolution's, so the block is never dropped for a slow bank.
      // K-394: the contributor's time is never more than the context step allows, and the
      // recall's own limit (below) always ends first: what answered by then is kept.
      timeoutMs: Math.min(
        this.#gateway.limits.recallTimeoutMs + CONTEXT_RESOLVE_MS,
        CONTEXT_TIMEOUT_MAX_MS,
      ),
      contribute: (request, signal) => this.contribute(request, signal),
    };
  }

  async contribute(request: ContextRequest, signal: AbortSignal): Promise<ContextBlock[]> {
    // Only agents whose definition lists the knowledge tool get knowledge (the permission).
    if (!request.tools?.includes('knowledge.recall')) return [];
    const rootRunId = request.rootRunId ?? request.runId;
    const ctx: UsageContext & { queryId: string } = {
      conversationId: request.conversationId,
      agentRunId: request.runId,
      rootRunId,
      agentId: request.agentId,
      queryId: randomUUID(),
    };
    // K-235: the same skill set as the knowledge tools, capped by the runs above this one.
    const effective = this.#gateway.effective(
      request.conversationId,
      request.skills ?? [],
      request.inheritedSkills ?? [],
    );
    const stage = this.stage(ctx, effective.privacy);
    const taskType = understandTask(request.task, request.taskType);
    stage('task_understanding', 'completed', taskType, null);
    if (!effective.settings.enabled) {
      stage('knowledge_requirement', 'skipped', 'disabled', null);
      return [];
    }
    // K-347: a skill-mode task gets the manager's documents by label and title only; never a
    // recall of its own here (K-330b: the skill asks itself).
    if (request.briefingDocuments === true) {
      const record = request.graph ? this.#briefings.get(request.graph.graphId) : undefined;
      if (!request.graph || !record) return [];
      return this.#documentList(
        request.graph,
        record,
        effective.privacy,
        effective.settings,
        stage,
      );
    }
    // K-255: a task graph task takes its slice of the graph's briefing; it does not ask again.
    if (request.graph) {
      const record = this.#briefings.get(request.graph.graphId);
      if (record)
        return this.#taskContext(
          request.graph,
          record,
          effective.privacy,
          effective.settings,
          ctx,
          stage,
        );
    }
    const domain = identifyDomain(request.task);
    // #344: the task's key terms are terms, not documents.
    stage('domain_identification', 'completed', domain.areas[0] ?? 'general', {
      facts: 0,
      documents: 0,
      filtered: 0,
      terms: domain.terms.length,
    });
    const requirement = knowledgeRequirement(request.task, taskType, domain.terms);
    if (!requirement.needed) {
      stage('knowledge_requirement', 'skipped', requirement.code, null);
      return [];
    }
    if (this.#leftToExecutor(request, taskType)) {
      stage('knowledge_requirement', 'skipped', 'not_needed', null);
      this.#logger.info(
        { agentRunId: request.runId, agentId: request.agentId, taskType },
        'knowledge step left to the executor (skill mode, a request to run a test)',
      );
      return [];
    }
    stage('knowledge_requirement', 'completed', requirement.code, null);
    const hook: StageHook = (s, st, code, counts) => stage(s, st, code, counts);
    const result = await this.#gateway.recall({
      // The task's opening, not the whole task: the reranker pairs the question with every
      // candidate, so a long question makes every bank slower (PERFORMANCE §8.1).
      query: recallQuery(request.task),
      // The fast tier: the agent can ask deeper itself (`knowledge.recall` with `depth: "deep"`).
      budget: FAST_BUDGET,
      timeLimitMs: this.#contextLimit(),
      areas: effective.settings.areas,
      domains: effective.settings.domains,
      sourceIds: effective.settings.sourceIds,
      banks: effective.settings.banks,
      privacyMode: effective.privacy.mode,
      audience: 'agent',
      agentId: request.agentId,
      budgetKey: rootRunId,
      labelScope: KnowledgeFlow.scopeOf(request.conversationId, rootRunId),
      maxResults: 12,
      signal,
      onStage: hook,
    });
    this.rememberRootRecall(rootRunId, request.runId, result);
    return this.blocks(result, ctx, effective.privacy, 'context');
  }

  /** The context block of a recall, with the usage logged. */
  blocks(
    result: RecallResult,
    ctx: UsageContext,
    privacy: KnowledgePrivacyState,
    via: 'context' | 'tool',
  ): ContextBlock[] {
    const status = STATUS_TEXT[result.status];
    const head = `Gizlilik kipi: ${privacy.mode}${privacy.codeDerivedActive ? ' (koddan türetilmiş bilgi AÇIK)' : ''}. Bilgi durumu: ${result.status}.`;
    if (result.facts.length === 0)
      return [
        {
          title: 'Şirket bilgisi (Hindsight)',
          text: `${head}\n${status ?? STATUS_TEXT.empty}\n\n${KNOWLEDGE_RULES}`,
          sources: [],
          contentPolicy: 'external_model_allowed',
        },
      ];
    const at = new Date().toISOString();
    // The block names at most 20 sources (CONTEXT_SOURCES_MAX), but every document a fact in the
    // text cites entered the context: all of them are logged (K-234).
    const docs = result.documents.slice(0, 20);
    this.recordUsage(ctx, result.documents, via, privacy.mode);
    return [
      {
        title: 'Şirket bilgisi (Hindsight)',
        // The gateway already applied the privacy mode and the K-222 guard: what is here may
        // go to the external model under this mode (K-221). The rules come BEFORE the facts: a
        // long block is cut at its end (CONTEXT_BLOCK_TEXT_MAX), and the rules must stay (K-234).
        text: `${head}${result.status === 'partial' ? ' Bazı bankalar yanıt vermedi; bilgi eksik olabilir.' : ''}\n\n${KNOWLEDGE_RULES}\n\n${formatRecall(result)}`,
        sources: docs.map((d) => sourceRefOf(d, at)),
        labels: docs.map((d) => d.label),
        contentPolicy: 'external_model_allowed',
      },
    ];
  }
}
