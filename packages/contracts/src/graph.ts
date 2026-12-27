/**
 * FAZ 8 §3, §4, §11: görev grafiği (K-245, K-246).
 *
 * Akış: QA Orchestrator görevi uzman görevlerine böler ve grafiği BİR KEZ `graph.submit` aracıyla
 * yazar (`TaskGraphSpec`). Sunucu (paket A) önce şekli (`graphShapeIssues`: yinelenen görev,
 * bilinmeyen bağımlılık, döngü), sonra katalogu (ajan, araç, skill, ortam) denetler; çalıştırılamaz
 * görevler ve onlara bağlı olanlar başlamadan `blocked` olur. Zamanlayıcı modelsiz çalışır: DAG'ı
 * `ParallelPolicy` tavanlarıyla yürütür; aynı veri kapsamında (`RunDataScope`) yazan görevler
 * sırayla, okuyanlar paralel koşar; bir görev hata verirse yalnız ona bağlı görevler atlanır.
 *
 * Yaşam döngüsü (`status`) hükümden (`verdict`) ayrıdır: `completed` "geçti" demek değildir;
 * hükmü yalnız motor türetir (K-052).
 *
 * Göç numaraları (önceden ayrıldı, K-245): 0016 → paket A (görev grafiği), 0017 → paket C
 * (bileşim ve taslak önerileri), 0018 → paket F (bağımsız inceleme).
 */
import { z } from 'zod';
import { GraphTaskId, Id, Timestamp } from './common.ts';
import { DefinitionName } from './definition.ts';
import { StudioTool, TaskType } from './agent.ts';
import { Verdict } from './status.ts';
import { RunDataScope } from './execution.ts';
import { KnowledgeLogicalArea, KnowledgeRefLabel, KnowledgeSourceRole } from './knowledge-refs.ts';
import { AgentSelectionRationale } from './orchestration.ts';
import { WorkspaceViewKind } from './workspace.ts';
import { PinnedSkill } from './composition.ts';

/* ------------------------------------------------------------- politika */

/**
 * §4 paralel yürütme politikası. Sunucu yapılandırmadan okur (`GET /api/graph-policy`); grafik
 * başlarken o anki değerin kopyası grafiğe yazılır. Yalıtım alanları değişmezdir (literal): bir
 * sürüm onları gevşetirse sözleşme değişir.
 */
export const ParallelPolicy = z.object({
  /** Bir grafikte aynı anda yürüyen görev (model çağrısı) sayısı. */
  maxConcurrentTasks: z.number().int().min(1).max(8),
  /** Aynı anda canlı test koşusu tutan (yürütücü) görev sayısı; `STUDIO_MAX_TEST_RUNS`'ı aşamaz. */
  maxConcurrentExecutors: z.number().int().min(1).max(8),
  /**
   * Bir konuşmada aynı anda canlı test koşusu sayısı. 1: FAZ 4 kuralı (K-058, `run_exists`).
   * Grafikte görev başına koşu açıldığı için paket G bunu ölçerek yükseltir.
   */
  maxLiveRunsPerConversation: z.number().int().min(1).max(8),
  maxTasksPerGraph: z.number().int().min(1).max(24),
  /** Görev başına hata sonrası yeniden deneme (bilgi isteme turu sayılmaz). */
  maxRetriesPerTask: z.number().int().min(0).max(3),
  /** Görev başına `task.needs_input` turu. */
  maxInputRoundsPerTask: z.number().int().min(0).max(3),
  /** Grafiğin toplam süre tavanı; kullanıcı yanıtı beklenen süre sayılmaz (K-058 gibi). */
  maxGraphDurationMs: z
    .number()
    .int()
    .min(60_000)
    .max(4 * 3_600_000),
  isolation: z.object({
    /** Her görev kendi bağlamıyla çalışır; başka görevin konuşmasını taşımaz (K-043). */
    context: z.literal('independent'),
    /** Yürütücü görev kendi test koşusunu ve tarayıcı bağlamını alır. */
    browser: z.literal('per_task_context'),
    /** Kanıt koşuya bağlıdır; görevler arası paylaşılmaz. */
    evidence: z.literal('per_run'),
    /** Görevin araçları = tanım ∩ `requiredTools` ∩ çalışan; alt ajan yetki EKLEYEMEZ. */
    tools: z.literal('narrowing_only'),
    /** Aynı veri kapsamında yazanlar sırayla, okuyanlar paralel. */
    dataScope: z.literal('serialize_writers'),
    /** Bir görev düşerse yalnız ona (dolaylı) bağlı görevler atlanır. */
    failure: z.literal('skip_dependents'),
    /** Üst koşum durursa bütün görevler, alt çalıştırmalar, koşular ve tarayıcı bağlamları kapanır. */
    cancellation: z.literal('cascade'),
  }),
});
export type ParallelPolicy = z.infer<typeof ParallelPolicy>;

export const DEFAULT_PARALLEL_POLICY: ParallelPolicy = {
  maxConcurrentTasks: 4,
  maxConcurrentExecutors: 2,
  maxLiveRunsPerConversation: 2,
  maxTasksPerGraph: 24,
  maxRetriesPerTask: 1,
  maxInputRoundsPerTask: 2,
  maxGraphDurationMs: 3_600_000,
  isolation: {
    context: 'independent',
    browser: 'per_task_context',
    evidence: 'per_run',
    tools: 'narrowing_only',
    dataScope: 'serialize_writers',
    failure: 'skip_dependents',
    cancellation: 'cascade',
  },
};

/* --------------------------------------------------------------- görev */

/** §3 örnek görev türleri. Ajan seçimi `taskType`'a bakar; `kind` görünüm ve gruplama içindir. */
export const GraphTaskKind = z.enum([
  'requirement_analysis',
  'knowledge_retrieval',
  'business_rules',
  'defect_history',
  'impact_analysis',
  'risk_assessment',
  'skill_composition',
  'ui_test_planning',
  'api_test_planning',
  'mobile_validation',
  'regression_analysis',
  'execution',
  'independent_verification',
  'reporting',
  'other',
]);
export type GraphTaskKind = z.infer<typeof GraphTaskKind>;

/**
 * #440 (K-312): yürütmeyen görev türleri (analiz, planlama, bileşim, rapor). `requiredTools` boşken
 * bu türdeki göreve ajanın YÜRÜTME araçları (`run.*`, `browser.*`, `http.*`, `test.compare`)
 * verilmez; görev yürütmeyecekse onları adıyla istemesi gerekir. Böylece planlama görevi yürütücü
 * sayılmaz ve "test koşusu yok" (`no_test_run`) gerekçesiyle `inconclusive` olmaz; yürütücü
 * görevler (K-265) kendi koşularını açmayı sürdürür. Öteki türler (`execution`,
 * `mobile_validation`, `regression_analysis`, `independent_verification`, `other`) değişmez.
 */
export const NON_EXECUTING_TASK_KINDS: readonly GraphTaskKind[] = [
  'requirement_analysis',
  'knowledge_retrieval',
  'business_rules',
  'defect_history',
  'impact_analysis',
  'risk_assessment',
  'skill_composition',
  'ui_test_planning',
  'api_test_planning',
  'reporting',
];

/** Görev bütçesi (§3 "execution budget", §4 "resource budget"). */
export const TaskBudget = z.object({
  maxTurns: z.number().int().min(1).max(200),
  maxDurationMs: z.number().int().min(10_000).max(3_600_000),
  maxToolCalls: z.number().int().min(1).max(400),
  /** Görevin kendi bilgi sorgusu; görev başı ortak getirim (§9) bundan düşmez. */
  maxKnowledgeQueries: z.number().int().min(0).max(10),
});
export type TaskBudget = z.infer<typeof TaskBudget>;

export const DEFAULT_TASK_BUDGET: TaskBudget = {
  maxTurns: 40,
  maxDurationMs: 900_000,
  maxToolCalls: 120,
  maxKnowledgeQueries: 2,
};

/**
 * Göreve verilecek bağlam (§3 "allowed context"). Görev yalnız bunları alır; konuşma geçmişi
 * hiçbir göreve gitmez (bağımsız bağlam).
 */
export const TaskAllowedContext = z.strictObject({
  /** Bağımlı olduğu görevlerin çıktı özetleri. */
  dependencyOutputs: z.boolean().default(true),
  /** Görev başı bilgi getiriminden (§9) bu alanlara düşen parçalar. */
  knowledgeAreas: z
    .array(KnowledgeLogicalArea)
    .max(KnowledgeLogicalArea.options.length)
    .default([]),
  /** Ayrıca verilecek bilgi etiketleri (`K1` …). */
  knowledgeRefs: z.array(KnowledgeRefLabel).max(20).default([]),
  /** Konuşmanın odak Jira kaydı (içerik politikası uygulanır, K-120). */
  jiraIssue: z.boolean().default(false),
  /** Bağlı test planı taslağı. */
  testPlanDraftId: Id.nullable().default(null),
});
export type TaskAllowedContext = z.infer<typeof TaskAllowedContext>;

/* ------------------------------------------------------------ kabul kriterleri (K-348) */

/** Kriterin kimliği: yöneticinin verdiği kısa ad (`C1`, `E3`, `AC-2`). */
export const GraphCriterionId = z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,29}$/);

/**
 * K-348: işin bir kabul kriteri, TAM metniyle. Grafiğin `goal` alanına sığması gerekmez; uzmana
 * görev metninde ayrı bir veri bloğu olarak gider.
 */
export const GraphCriterion = z.strictObject({
  id: GraphCriterionId,
  text: z.string().min(1).max(2000),
});
export type GraphCriterion = z.infer<typeof GraphCriterion>;

/** Sınanamayan kriter ve nedeni (yönetici planlarken ya da uzman koşuyu kapatırken yazar). */
export const GraphUntestableCriterion = z.strictObject({
  id: GraphCriterionId,
  reason: z.string().min(10).max(600),
});
export type GraphUntestableCriterion = z.infer<typeof GraphUntestableCriterion>;

/** Uzmanın koşuyu kapatırken bildirdiği eşleme: kriter → onu sınayan testler. */
export const GraphCriterionMapping = z.strictObject({
  id: GraphCriterionId,
  tests: z.array(z.string().min(1).max(300)).min(1).max(20),
});
export type GraphCriterionMapping = z.infer<typeof GraphCriterionMapping>;

/** Bir görevin kriter kapsamı bildirimi (görevin koşusu kapanırken sunucu yazar). */
export const GraphCriteriaReport = z.object({
  mapped: z.array(GraphCriterionMapping).max(60),
  untestable: z.array(GraphUntestableCriterion).max(60),
});
export type GraphCriteriaReport = z.infer<typeof GraphCriteriaReport>;

/** Grafiğin kriterleri: tam liste ve yöneticinin planlarken "sınanamaz" dedikleri. */
export const GraphCriteria = z.object({
  items: z.array(GraphCriterion).min(1).max(60),
  untestable: z.array(GraphUntestableCriterion).max(60),
});
export type GraphCriteria = z.infer<typeof GraphCriteria>;

/**
 * Modelin yazdığı görev (`graph.submit` girdisinin parçası). Sunucu doğrular; ajanın yazmadığı
 * alanlar (durum, deneme, kimlikler) `GraphTask`'tadır.
 */
export const GraphTaskSpec = z.strictObject({
  id: GraphTaskId,
  title: z.string().min(1).max(200),
  kind: GraphTaskKind,
  taskType: TaskType,
  /** Atanan ajan. Kullanıcı başlamadan önce değiştirebilir (`SetGraphTaskAgentRequest`). */
  agentId: DefinitionName,
  /** Ajanın atanmış skill'lerinin yerine verilecek kütüphane skill'leri; boşsa tanımınkiler. */
  requiredSkills: z.array(DefinitionName).max(20).default([]),
  /** Göreve özel bileşik skill (§7): skill taslağı olarak duran bileşim. Başlarken sabitlenir. */
  compositionId: Id.nullable().default(null),
  dependsOn: z.array(GraphTaskId).max(20).default([]),
  /** Görsel gruplama etiketi (ör. `analysis`, `validation`); zamanlayıcı kullanmaz. */
  parallelGroup: z
    .string()
    .regex(/^[a-z][a-z0-9_-]{0,39}$/)
    .nullable()
    .default(null),
  /**
   * Görevin gerektirdiği araçlar; ajanın tanımında olmayan araç VERİLMEZ (yetki daraltma). Boşsa
   * ajanın araçları verilir; yürütmeyen türdeki göreve (`NON_EXECUTING_TASK_KINDS`) yürütme araçları
   * yalnız burada adıyla istenirse verilir (#440, K-312).
   */
  requiredTools: z.array(StudioTool).max(StudioTool.options.length).default([]),
  allowedContext: TaskAllowedContext.default({
    dependencyOutputs: true,
    knowledgeAreas: [],
    knowledgeRefs: [],
    jiraIssue: false,
    testPlanDraftId: null,
  }),
  budget: TaskBudget.default(DEFAULT_TASK_BUDGET),
  expectedOutput: z.string().min(1).max(600),
  evidenceRequirements: z.array(z.string().max(300)).max(10).default([]),
  completionCriteria: z.array(z.string().max(300)).min(1).max(10),
  /** Test verisine dokunan görevde veri kapsamı; dokunmayan (analiz, rapor) görevde null. */
  dataScope: RunDataScope.nullable().default(null),
  /** Workspace Agent için görünüm ipucu (§10); öneri olarak kullanılır, emir değildir. */
  viewHint: WorkspaceViewKind.nullable().default(null),
  /**
   * K-348 (eklemeli): bu görevin kapsaması gereken kriterlerin kimlikleri
   * (`TaskGraphSpec.criteria[].id`). Görevin koşusu, her biri bir teste eşlenmeden ya da
   * "sınanamaz + neden" yazılmadan `run.finish` ile kapanmaz.
   */
  criteria: z.array(GraphCriterionId).max(60).optional(),
});
export type GraphTaskSpec = z.infer<typeof GraphTaskSpec>;

/** `graph.submit` girdisi: görev grafiği. */
export const TaskGraphSpec = z.strictObject({
  title: z.string().min(1).max(200),
  /** Görevin anlaşılması (kısa). */
  goal: z.string().min(1).max(2000),
  tasks: z.array(GraphTaskSpec).min(1).max(24),
  /**
   * K-348 (eklemeli): işin kabul kriterleri, TAM metinleriyle (`goal` sınırına girmez). Verildiyse
   * her kriter en az bir görevin `criteria` listesinde ya da `untestableCriteria` içinde olmalıdır
   * (`graphCriteriaProblems`); değilse grafik kabul edilmez.
   */
  criteria: z.array(GraphCriterion).max(60).optional(),
  untestableCriteria: z.array(GraphUntestableCriterion).max(60).optional(),
});
export type TaskGraphSpec = z.infer<typeof TaskGraphSpec>;

/**
 * K-348: kriterlerin görevlere eşlenmesindeki sorunlar (saf; boşsa sorun yok). Yinelenen kimlik,
 * bilinmeyen kimliğe başvuru, hem görevde hem "sınanamaz"da olan ve hiçbir yere eşlenmemiş kriter.
 */
export function graphCriteriaProblems(spec: {
  criteria?: ReadonlyArray<{ id: string }> | undefined;
  untestableCriteria?: ReadonlyArray<{ id: string }> | undefined;
  tasks: ReadonlyArray<{ id: string; criteria?: readonly string[] | undefined }>;
}): string[] {
  const problems: string[] = [];
  const criteria = spec.criteria ?? [];
  const untestable = spec.untestableCriteria ?? [];
  const known = new Set<string>();
  for (const { id } of criteria) {
    if (known.has(id)) problems.push(`criteria: "${id}" kimliği yineleniyor`);
    known.add(id);
  }
  const assigned = new Set<string>();
  for (const task of spec.tasks)
    for (const id of task.criteria ?? []) {
      if (!known.has(id))
        problems.push(`tasks.${task.id}.criteria: "${id}" grafiğin \`criteria\` listesinde yok`);
      assigned.add(id);
    }
  const declared = new Set<string>();
  for (const { id } of untestable) {
    if (!known.has(id))
      problems.push(`untestableCriteria: "${id}" grafiğin \`criteria\` listesinde yok`);
    else if (assigned.has(id))
      problems.push(`untestableCriteria: "${id}" bir göreve de verilmiş; ya sınanır ya sınanamaz`);
    declared.add(id);
  }
  for (const { id } of criteria)
    if (!assigned.has(id) && !declared.has(id))
      problems.push(
        `criteria: "${id}" hiçbir göreve eşlenmedi; bir görevin \`criteria\` listesine ekle ya da \`untestableCriteria\` içinde nedenini yaz`,
      );
  return problems.slice(0, 30);
}

/* ------------------------------------------------------------ doğrulama */

/**
 * Grafik bulguları. Şekil kodları (ilk altı) sözleşmenin `graphShapeIssues` işleviyle, katalog
 * kodları sunucuda (paket A) bulunur. `error` olan görev ve ona bağlı görevler `blocked` olur.
 */
export const GraphIssueCode = z.enum([
  'duplicate_task',
  'unknown_dependency',
  'self_dependency',
  'cycle',
  'too_many_tasks',
  'empty_graph',
  'agent_missing',
  'agent_unusable',
  'tool_not_in_definition',
  'tool_unavailable',
  'skill_missing',
  'skill_invalid',
  'composition_missing',
  'environment_missing',
  'data_scope_forbidden',
  'dependency_unrunnable',
  /**
   * K-313 (uyarı, hata değil): görevin `requiredTools`'undaki `user.ask`, soru sorabilen ajan için
   * görev sorusuna (`task.needs_input`) çevrildi; ek izin verilmez (K-275).
   */
  'tool_normalized',
]);
export type GraphIssueCode = z.infer<typeof GraphIssueCode>;

export const GraphIssue = z.object({
  code: GraphIssueCode,
  severity: z.enum(['error', 'warning']),
  taskId: GraphTaskId.nullable(),
  /** Kısa, sır ve içerik taşımayan açıklama (ör. ajan ya da araç adı). */
  detail: z.string().max(300),
});
export type GraphIssue = z.infer<typeof GraphIssue>;

interface ShapeTask {
  readonly id: string;
  readonly dependsOn: readonly string[];
}

/**
 * Grafiğin şekil denetimi; katalogsuz, saf. Yinelenen kimlik, bilinmeyen ya da kendine bağımlılık
 * ve döngü (Kahn) bulur. Döngüdeki ya da döngüye bağlı her görev ayrı bir `cycle` bulgusu alır.
 */
export function graphShapeIssues(tasks: readonly ShapeTask[], maxTasks = 24): GraphIssue[] {
  const issues: GraphIssue[] = [];
  const error = (code: GraphIssueCode, taskId: string | null, detail: string): void => {
    issues.push({ code, severity: 'error', taskId, detail });
  };
  if (tasks.length === 0) error('empty_graph', null, '');
  if (tasks.length > maxTasks) error('too_many_tasks', null, String(tasks.length));
  const ids = new Set<string>();
  for (const task of tasks) {
    if (ids.has(task.id)) error('duplicate_task', task.id, task.id);
    ids.add(task.id);
  }
  const deps = new Map<string, string[]>();
  for (const task of tasks) {
    const known: string[] = [];
    for (const dep of new Set(task.dependsOn)) {
      if (dep === task.id) error('self_dependency', task.id, dep);
      else if (!ids.has(dep)) error('unknown_dependency', task.id, dep);
      else known.push(dep);
    }
    deps.set(task.id, [...(deps.get(task.id) ?? []), ...known]);
  }
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const [id, list] of deps) {
    indegree.set(id, list.length);
    for (const dep of list) dependents.set(dep, [...(dependents.get(dep) ?? []), id]);
  }
  const queue = [...indegree].filter(([, n]) => n === 0).map(([id]) => id);
  const done = new Set<string>();
  while (queue.length > 0) {
    const id = queue.shift()!;
    done.add(id);
    for (const next of dependents.get(id) ?? []) {
      const left = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, left);
      if (left === 0) queue.push(next);
    }
  }
  for (const id of deps.keys()) if (!done.has(id)) error('cycle', id, id);
  return issues;
}

/**
 * Çalıştırılamaz görevlerin kapanışı: `blocked` görevler ve onlara doğrudan ya da dolaylı bağlı
 * her görev. Döngüsüz grafik varsayılmaz (döngüde de sonlanır).
 */
export function unrunnableClosure(
  tasks: readonly ShapeTask[],
  blocked: Iterable<string>,
): Set<string> {
  const out = new Set(blocked);
  let changed = true;
  while (changed) {
    changed = false;
    for (const task of tasks) {
      if (!out.has(task.id) && task.dependsOn.some((dep) => out.has(dep))) {
        out.add(task.id);
        changed = true;
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------- durum */

export const GraphTaskStatus = z.enum([
  /** Bağımlılıkları henüz bitmedi. */
  'pending',
  /** Çalıştırılabilir; yuva ya da veri kapsamı kilidi bekliyor olabilir (`waitingOn`). */
  'ready',
  'running',
  /** Alt ajan bilgi istedi (`task.needs_input`); yanıt gelince yalnız bu görev yeniden yürür. */
  'waiting_for_input',
  /** İş bitti; sonuç `verdict`'te (yürütme görevi) ya da çıktı özetinde. */
  'completed',
  /** Deneme hakkı bitti ya da kurtarılamaz hata (`reasonCode`). */
  'failed',
  'cancelled',
  /** Bağımlılığı düştü, iptal edildi ya da atlandı; hiç başlamadı. */
  'skipped',
  /** Doğrulamada çalıştırılamaz bulundu (`GraphIssue`); hiç başlamadı. */
  'blocked',
]);
export type GraphTaskStatus = z.infer<typeof GraphTaskStatus>;

export const GRAPH_TASK_TERMINAL = [
  'completed',
  'failed',
  'cancelled',
  'skipped',
  'blocked',
] as const satisfies readonly GraphTaskStatus[];

export function isGraphTaskTerminal(status: GraphTaskStatus): boolean {
  return (GRAPH_TASK_TERMINAL as readonly GraphTaskStatus[]).includes(status);
}

/**
 * `pending` / `ready` / `waiting_for_input` görevin neyi beklediği (canlı görünüm, §11). K-291:
 * `running` görev de `data_scope` taşıyabilir: ajanı çalışıyor, koşusu motorda kilidi bekliyor.
 */
export const GraphWaitingOn = z.enum([
  'dependencies',
  'concurrency_slot',
  'executor_slot',
  'data_scope',
  'user_input',
  'retry',
]);
export type GraphWaitingOn = z.infer<typeof GraphWaitingOn>;

/** Başarısız, atlanmış, engellenmiş ya da iptal edilmiş görevin makine okunur nedeni. */
export const GraphTaskReasonCode = z.enum([
  'dependency_failed',
  'dependency_cancelled',
  'dependency_skipped',
  'dependency_blocked',
  'validation',
  'budget_turns',
  'budget_duration',
  'budget_tool_calls',
  'retries_exhausted',
  'input_rounds_exhausted',
  'provider_error',
  'agent_error',
  'question_dismissed',
  'user_cancelled',
  'parent_cancelled',
  'shutdown',
  /**
   * #425 (K-292): `completed` görevin makine denetimi tutmadı; hüküm `passed` olamaz
   * (`inconclusive`, motor `failed` dediyse `failed` kalır). Yürütücü görevin test koşusu yok.
   */
  'no_test_run',
  /** #425: kanıt gereksinimi olan yürütücü görevin koşusunda hiç kanıt yok. */
  'evidence_missing',
]);
export type GraphTaskReasonCode = z.infer<typeof GraphTaskReasonCode>;

/**
 * Sunucunun tuttuğu görev: model girdisi + yürütme durumu. Okuma şemasıdır, katı değildir: yeni
 * sunucunun eklediği alan eski istemciyi bozmaz.
 */
export const GraphTask = z.object({
  ...GraphTaskSpec.shape,
  status: GraphTaskStatus,
  waitingOn: GraphWaitingOn.nullable(),
  reasonCode: GraphTaskReasonCode.nullable(),
  /** Yürütme görevinin motor hükmü (K-052); model yazamaz. Diğer görevlerde null. */
  verdict: Verdict.nullable(),
  /** Deneme sayısı (ilk deneme 1); bilgi isteme turları ayrıca sayılır. */
  attempts: z.number().int().nonnegative(),
  inputRounds: z.number().int().nonnegative(),
  /** Her denemenin ajan çalıştırması, sırayla (`AgentRun.id`). */
  agentRunIds: z.array(Id).max(10),
  /** Görevin kendi test koşusu (görev başına koşu); yürütmeyen görevde null. */
  testRunId: Id.nullable(),
  /** Açık `needs_input` sorusu; yoksa null. */
  questionId: Id.nullable(),
  /** Başlarken sabitlenen skill sürümleri (§7 "çalışan koşumun skill sürümünü sabitle"). */
  pinnedSkills: z.array(PinnedSkill).max(21),
  /** Sunulan araçlar: tanım ∩ `requiredTools` (boşsa tanım) ∩ çalışan. Yetki yükseltme yok. */
  grantedTools: z.array(StudioTool).max(StudioTool.options.length),
  /** Seçim gerekçesi (paket B); kullanıcı değiştirdiyse `override` dolu. */
  rationale: AgentSelectionRationale.nullable(),
  override: z.object({ previousAgentId: DefinitionName, at: Timestamp }).nullable(),
  /** Kullanılan bilgi etiketleri ve kanıt başvuruları (içerik yok). */
  knowledgeRefs: z.array(KnowledgeRefLabel).max(50),
  evidence: z.object({
    count: z.number().int().nonnegative(),
    /** İlk 50 kanıt kimliği; tamamı `GET /api/test-runs/:testRunId/evidence`. */
    ids: z.array(Id).max(50),
  }),
  /** Ajanın çıktı özeti (REST'te; olaya girmez). */
  outputSummary: z.string().max(4000).nullable(),
  /** K-348 (eklemeli): görevin koşusu kapanırken bildirilen kriter kapsamı; yoksa alan yok. */
  criteriaReport: GraphCriteriaReport.optional(),
  queuedAt: Timestamp.nullable(),
  startedAt: Timestamp.nullable(),
  finishedAt: Timestamp.nullable(),
  /** Bitmiş görevde gerçek süre; kullanıcı yanıtı beklenen süre sayılmaz. */
  durationMs: z.number().int().nonnegative().nullable(),
});
export type GraphTask = z.infer<typeof GraphTask>;

export const GraphEdge = z.object({
  from: GraphTaskId,
  to: GraphTaskId,
  /** `dependency`: `dependsOn`. `data_scope`: aynı kapsamda yazan iki görevin zamanlayıcı sırası. */
  kind: z.enum(['dependency', 'data_scope']),
});
export type GraphEdge = z.infer<typeof GraphEdge>;

export const GraphStatus = z.enum([
  /** Doğrulandı, başlamadı; kullanıcı ajanları değiştirebilir. */
  'planned',
  'running',
  /** Yürüyen görev yok; en az bir görev kullanıcı yanıtı bekliyor. */
  'waiting_for_input',
  /** Her görev son durumda (sonuçlar görevlerde). */
  'completed',
  'cancelled',
  /** Zamanlayıcı ya da altyapı arızası (`reasonCode`). */
  'failed',
  /** Şekil ya da katalog denetimi hiçbir görevi çalıştırılabilir bırakmadı. */
  'invalid',
]);
export type GraphStatus = z.infer<typeof GraphStatus>;

export const GraphCounts = z.object({
  total: z.number().int().nonnegative(),
  pending: z.number().int().nonnegative(),
  ready: z.number().int().nonnegative(),
  running: z.number().int().nonnegative(),
  waitingForInput: z.number().int().nonnegative(),
  completed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  cancelled: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  blocked: z.number().int().nonnegative(),
});
export type GraphCounts = z.infer<typeof GraphCounts>;

/**
 * §9 görev başı bilgi getirimi (paket D): BİR getirim yapılır, sonuç uzmanlara alan ve rol
 * süzgeciyle dağıtılır; aynı sorgu görevlerde tekrarlanmaz. Yalnız sayı ve kod.
 */
export const GraphKnowledgeBriefing = z.object({
  status: z.enum(['not_requested', 'disabled', 'unavailable', 'partial', 'ready']),
  queries: z.number().int().nonnegative(),
  documents: z.number().int().nonnegative(),
  byRole: z.partialRecord(KnowledgeSourceRole, z.number().int().nonnegative()),
  uncertainties: z.number().int().nonnegative(),
  /** Görevlerin bilgi isteği önbellekten karşılandı (tekrarlanmayan sorgu sayısı). */
  reusedByTasks: z.number().int().nonnegative(),
});
export type GraphKnowledgeBriefing = z.infer<typeof GraphKnowledgeBriefing>;

export const TaskGraph = z.object({
  id: Id,
  conversationId: Id.nullable(),
  /** Grafiği yazan orkestratör çalıştırması (`AgentRun.id`). */
  rootAgentRunId: Id.nullable(),
  /** Grafiği doğuran seçim taslağı (`TaskSelection.id`); yoksa null. */
  selectionId: Id.nullable(),
  title: z.string().max(200),
  goal: z.string().max(2000),
  status: GraphStatus,
  reasonCode: GraphTaskReasonCode.nullable(),
  issues: z.array(GraphIssue).max(100),
  /** Başlarken kopyalanan etkin politika. */
  policy: ParallelPolicy,
  tasks: z.array(GraphTask).min(1).max(24),
  edges: z.array(GraphEdge).max(500),
  counts: GraphCounts,
  knowledge: GraphKnowledgeBriefing.nullable(),
  /** K-348 (eklemeli): işin kabul kriterleri; yönetici vermediyse null ya da alan yok. */
  criteria: GraphCriteria.nullable().optional(),
  /** Her değişiklikte bir artar; olaydaki `revision` ile sıra denetlenir. */
  revision: z.number().int().positive(),
  createdAt: Timestamp,
  startedAt: Timestamp.nullable(),
  finishedAt: Timestamp.nullable(),
});
export type TaskGraph = z.infer<typeof TaskGraph>;

/** Görev durumlarından sayılar (sunucu ve arayüz aynı işlevi kullanır). */
export function countGraphTasks(tasks: ReadonlyArray<{ status: GraphTaskStatus }>): GraphCounts {
  const counts: GraphCounts = {
    total: tasks.length,
    pending: 0,
    ready: 0,
    running: 0,
    waitingForInput: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    skipped: 0,
    blocked: 0,
  };
  for (const { status } of tasks) {
    if (status === 'waiting_for_input') counts.waitingForInput += 1;
    else counts[status] += 1;
  }
  return counts;
}

/* -------------------------------------------------------- canlı görünüm */

/**
 * §11: bir görevin canlı satırı (paket E birleştirir; salt okunur). Sahte ilerleme yok: yüzde
 * yoktur; süre `startedAt`'tan `asOf`'a ya da `finishedAt`'a hesaplanır.
 */
export const GraphLiveTask = z.object({
  taskId: GraphTaskId,
  agentId: DefinitionName,
  status: GraphTaskStatus,
  waitingOn: GraphWaitingOn.nullable(),
  /** Bekleyen bağımlılıklar (henüz bitmemiş `dependsOn`). */
  waitingFor: z.array(GraphTaskId).max(20),
  agentRunId: Id.nullable(),
  testRunId: Id.nullable(),
  skills: z.array(PinnedSkill).max(21),
  knowledgeRefs: z.array(KnowledgeRefLabel).max(50),
  toolCalls: z.object({
    total: z.number().int().nonnegative(),
    running: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    denied: z.number().int().nonnegative(),
    last: z
      .object({
        tool: z.string().max(120),
        status: z.enum(['running', 'completed', 'failed', 'denied']),
        startedAt: Timestamp,
      })
      .nullable(),
  }),
  evidenceCount: z.number().int().nonnegative(),
  /** Görevin koşusunda açık tarayıcı bağlamı ve son karesi (`GET /api/test-runs/:id/frame`). */
  browser: z.object({
    open: z.boolean(),
    frameSequence: z.number().int().nonnegative().nullable(),
  }),
  reasonCode: GraphTaskReasonCode.nullable(),
  startedAt: Timestamp.nullable(),
  finishedAt: Timestamp.nullable(),
  /*
   * FAZ 8 E (eklemeli, K-256). Sunucu hep doldurur; isteğe bağlı olmaları eski kayıtlar içindir.
   */
  /** Görevin başlığı ve türü (`GraphTaskSpec`); panel ikinci bir istek atmadan satırı çizer. */
  title: z.string().max(200).optional(),
  kind: GraphTaskKind.optional(),
  /** Deneme sayısı (`GraphTask.attempts`). */
  attempts: z.number().int().nonnegative().optional(),
  /** Yürütme görevinin motor hükmü (`GraphTask.verdict`); diğerlerinde null. */
  verdict: Verdict.nullable().optional(),
  /** Açık `needs_input` sorusu (`GraphTask.questionId`). */
  questionId: Id.nullable().optional(),
  /**
   * Geçen süre (ms), yalnız zaman damgalarından: bitmiş görevde `durationMs` (yoksa
   * `finishedAt − startedAt`), süren görevde `asOf − startedAt`; başlamamışta null. Yüzde yok.
   */
  elapsedMs: z.number().int().nonnegative().nullable().optional(),
  /** Görevin canlı test koşusunun şu anki adımı (`TestRun.currentStep`); koşu bitince null. */
  currentStep: z.string().max(300).nullable().optional(),
});
export type GraphLiveTask = z.infer<typeof GraphLiveTask>;

/** `GET /api/graphs/:id/live` → `GraphLiveView`. */
export const GraphLiveView = z.object({
  graphId: Id,
  status: GraphStatus,
  revision: z.number().int().positive(),
  counts: GraphCounts,
  tasks: z.array(GraphLiveTask).max(24),
  edges: z.array(GraphEdge).max(500),
  /** Okumanın anı; süreler buna göre hesaplanır. */
  asOf: Timestamp,
  /* FAZ 8 E (eklemeli, K-256): grafiğin konuşması ve zamanları (`TaskGraph`). */
  conversationId: Id.nullable().optional(),
  startedAt: Timestamp.nullable().optional(),
  finishedAt: Timestamp.nullable().optional(),
  /** Grafiğin geçen süresi (ms): `finishedAt` ya da `asOf` − `startedAt`; başlamamışta null. */
  elapsedMs: z.number().int().nonnegative().nullable().optional(),
});
export type GraphLiveView = z.infer<typeof GraphLiveView>;

/* ------------------------------------------------------------------ API */

/**
 * Uçlar (paket A; canlı görünüm paket E):
 * - `GET /api/graph-policy` → `ParallelPolicy` (etkin değerler).
 * - `GET /api/conversations/:id/graphs` → `GraphListResponse` (yeniden eskiye).
 * - `GET /api/graphs/:id` → `TaskGraph`. Bilinmeyen 404.
 * - `GET /api/graphs/:id/live` → `GraphLiveView`.
 * - `POST /api/graphs/:id/start` → `TaskGraph`; `planned` değilse 409 `graph_started`.
 * - `POST /api/graphs/:id/cancel` → `TaskGraph`; bitmiş grafikte olduğu gibi döner (yinelenebilir).
 * - `PUT /api/graphs/:id/tasks/:taskId/agent` (`SetGraphTaskAgentRequest`) → `TaskGraph`.
 *   Görev `pending` / `ready` değilse 409 `graph_started`; `baseRevision` eskiyse 409
 *   `stale_revision`; ajan yoksa ya da kullanılamazsa 400 `graph_invalid` (bulgu ayrıntıda).
 * Grafik `graph.submit` aracıyla oluşur; REST'ten oluşturma yoktur.
 */
export const GraphListResponse = z.object({ items: z.array(TaskGraph) });
export type GraphListResponse = z.infer<typeof GraphListResponse>;

export const SetGraphTaskAgentRequest = z.strictObject({
  agentId: DefinitionName,
  /** `TaskGraph.revision`. */
  baseRevision: z.number().int().positive(),
});
export type SetGraphTaskAgentRequest = z.infer<typeof SetGraphTaskAgentRequest>;
