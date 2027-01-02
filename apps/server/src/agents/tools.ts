import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  DefinitionName,
  DeviceBridgeNoticeCode,
  DEVICE_BRIDGE_MODEL_NOTE,
  deviceWaitCode,
  ROLE_FORBIDDEN_MESSAGE,
  ScenarioState,
  TaskType,
  TestPlan,
} from '@studio/contracts';
import type {
  AgentQuestion,
  AgentRun,
  DefinitionIssue,
  StudioTool,
  WorkspaceDraft,
} from '@studio/contracts';
import { DefinitionConflictError } from '../definitions/errors.ts';
import { defuse } from './target-text.ts';
import { AppError, ForbiddenError } from '../errors.ts';
import type { EventBus } from '../events/bus.ts';
import type { RunTools, VaultTarget } from '../execution/engine-api.ts';
import type { ToolResult, ToolSpec } from '../providers/types.ts';
import type { AgentService } from './catalog.ts';
import { planIssues } from './drafts.ts';
import type { DraftService } from './drafts.ts';
import type { QuestionsStore } from './drafts-store.ts';
import { AGENT_LIST_FIELDS_TEXT, parseAgentFile } from './agent-file.ts';
import { HANDOFF_CONTINUE_MAX } from './ports.ts';
import type { KnowledgePlanPort, SkillPort, ToolRunContext, TurnRequest } from './ports.ts';
import { APPROVE_OPTION, DECLINE_OPTION, saveApproval } from './save-approval.ts';
import { ExecutionRefusal } from '../execution/engine-api.ts';
import { buildRunTools, delegatedRecord, EXECUTION_TOOL_IDS, refusalText } from './run-tools.ts';
import { buildJiraTools, JIRA_TOOL_IDS } from '../jira/tools.ts';
import type { JiraToolPort } from '../jira/tools.ts';
import { answeredText } from './ask-wait.ts';
import type { AskOutcome } from './ask-wait.ts';
import { asksForSecret } from './secret-ask.ts';
import type { ToolCatalog } from './tool-catalog.ts';

type AgentQuestionItem = AgentQuestion['questions'][number];

/** Most characters of file or run output one tool result carries. */
export const TOOL_OUTPUT_MAX = 100_000;
/** Invalid `plan.submit` calls one run may make before the tool stops accepting plans. */
export const PLAN_MAX_INVALID = 3;

export interface DelegateRequest {
  agentId: string;
  task: string;
  taskType: TaskType | undefined;
  parent: ToolRunContext;
}

export interface ToolDeps {
  skills: SkillPort;
  agents: AgentService;
  drafts: DraftService;
  questions: QuestionsStore;
  bus: EventBus;
  /** Which tools work on this server. */
  catalog: ToolCatalog;
  /** The execution engine; null on a server without one (no execution tool is built). */
  execution: RunTools | null;
  /** The read-only Jira tools (FAZ 7); null/absent on a server without the Jira module. */
  jira?: JiraToolPort | null;
  /** FAZ 7.4: knowledge refs of a plan (`plan.submit`); null/absent when knowledge is off. */
  knowledgePlan?: KnowledgePlanPort | null;
  /** Runs another agent in its own context and resolves when it has finished. */
  delegate(request: DelegateRequest): Promise<AgentRun>;
  /** Throws an AppError when the agent cannot run on the context's provider. */
  assertRunnable(agentId: string, context: ToolRunContext): void;
  /**
   * E-04: the stored conversation a save approval is read from; null when no conversation
   * engine is wired (then nothing is saved by an agent).
   */
  conversation?: StoredConversation | null;
  /**
   * K-352 (skill mode): `user.ask` waits for the answer inside its call for `ms`; absent = it
   * does not (the turn ends with the question, as before).
   */
  askWait?:
    { ms: number; wait(questionId: string, signal: AbortSignal): Promise<AskOutcome> } | undefined;
}

/** E-04: what a save approval is read from. */
export interface StoredConversation {
  /** The message the answer `assistantMessageId` replies to; null when there is none. */
  turnRequest(conversationId: string, assistantMessageId: string): TurnRequest | null;
  /** The text of a stored, not superseded user message; null otherwise. */
  userText(conversationId: string, messageId: string): string | null;
}

const ok = (text: string): ToolResult => ({ text });
const fail = (text: string): ToolResult => ({ text, isError: true });

function cap(text: string): string {
  return text.length <= TOOL_OUTPUT_MAX
    ? text
    : `${text.slice(0, TOOL_OUTPUT_MAX)}\n\n[… içerik ${TOOL_OUTPUT_MAX} karakterde kesildi]`;
}

function str(value: unknown, max = 80): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

/** Expected failures (not found, conflict, invalid) become an error result, never a throw. */
function guarded(run: (args: Record<string, unknown>) => Promise<ToolResult> | ToolResult) {
  return async (args: Record<string, unknown>): Promise<ToolResult> => {
    try {
      return await run(args);
    } catch (err) {
      if (err instanceof AppError) {
        // Düzeltme 8: the device bridge said "not now". The model gets the sentence for the
        // person and nothing of the inside (no code, no platform); the screen gets the code.
        const notice = DeviceBridgeNoticeCode.safeParse(
          err.details?.find((detail) => detail.path === 'deviceBridge')?.message,
        );
        if (notice.success)
          return {
            // Nothing about how to go on: the web waits under the reply by itself, and a chat that
            // came through MCP has its own next step. An instruction made up here contradicts both.
            text: `${err.message}\nMobil test başlamadı. ${DEVICE_BRIDGE_MODEL_NOTE} Bu cümleyi kişiye aynen ilet; kod, platform ya da iç ayrıntı yazma. Başka yönerge ekleme ("tekrar dene yaz", "devam yaz" gibi).`,
            isError: true,
            code: deviceWaitCode({
              code: notice.data,
              platform: err.details?.find((d) => d.path === 'deviceBridge.platform')?.message,
              kind: err.details?.find((d) => d.path === 'deviceBridge.kind')?.message,
            }),
          };
        const details = (err.details ?? [])
          .slice(0, 20)
          .map((detail) => `- ${detail.path}: ${detail.message}`)
          .join('\n');
        return fail(details ? `${err.message}\n${details}` : err.message);
      }
      throw err;
    }
  };
}

function issueLines(issues: DefinitionIssue[]): string {
  return issues
    .map(
      (issue) =>
        `- [${issue.severity === 'error' ? 'HATA' : 'uyarı'}] ${issue.code}${issue.line !== undefined ? ` (satır ${issue.line})` : ''}: ${issue.message}`,
    )
    .join('\n');
}

const NO_CONVERSATION = 'Bu araç yalnız bir sohbet içinde kullanılabilir.';

/** Which SKILL.md frontmatter values are lists and how each is written (the validators' rules). */
export const SKILL_LIST_FIELDS_TEXT =
  'SKILL.md ön bilgisinde `metadata` değerlerinin HEPSİ dizgedir; YAML listesi yazılırsa `metadata.non_string` hatası döner. Liste anlamlı `metadata` alanları (`studio-tags`, `studio-task-types`, `studio-supported-agents`, `studio-required-capabilities`) tırnak içinde, virgülle ayrılmış TEK dizge olarak yazılır, ör. `studio-task-types: "ui_test, api_test"`. Yalnız `allowed-tools` YAML listesi de olabilir (ya da boşluk/virgülle ayrılmış dizge), ör. `allowed-tools: [browser.act, browser.assert]`.';

/** What a saved skill still needs before a run really uses it; said after every `skill.save`. */
const skillUseText = (skill: string): string =>
  [
    `Bu skill kaydedilmekle bir çalıştırmada KULLANILMAZ; metni ajana ancak şu iki yoldan biriyle verilir. Kullanıcıya bunu açıkça söyle:`,
    `1. Kalıcı atama (arayüzden; sohbette bunun aracı yok): Ajanlar → ilgili ajanın sayfası → "Atanmış skill'ler" bölümünde "${skill}" seçilip kaydedilir. Yerleşik (kütüphaneyle gelen) ajanın ataması değiştirilemez: önce ajan çoğaltılır, skill kopyasına atanır.`,
    `2. Yalnız bir test koşusu için, atama yapmadan: koşuyu açan ajan (QA Orchestrator) \`run.start\` aracını \`skills: ["${skill}"]\` ile çağırır; o koşuda iş verilen yürütücü uzmanlara skill tam metniyle verilir. Konuşma başka bir ajandaysa kullanıcı konuşmanın ajanını QA Orchestrator'a çevirip testi "${skill}" skill'iyle çalıştırmasını ister.`,
    `Bu ikisinden biri yapılmadan skill'in kullanıldığını ya da kullanılacağını söyleme.`,
  ].join('\n');

const name = DefinitionName.describe('Küçük harf, rakam ve tire: ör. form-validation');

/** One `user.ask` question as the model writes it. */
const AskItem = z.object({
  text: z.string().trim().min(1).max(400),
  options: z.array(z.string().min(1).max(200)).max(8).optional(),
  multiple: z.boolean().optional(),
  kind: z.enum(['text', 'secret', 'environment']).optional(),
  secretName: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{0,39}$/)
    .optional()
    .describe('secret: kasadaki ad, ör. PAROLA'),
  oneTime: z
    .boolean()
    .optional()
    .describe('secret: tek kullanımlık kod (SSO / e-posta kodu); kasaya kaydedilmez'),
  rejected: z
    .boolean()
    .optional()
    .describe('secret: kasadaki değerle giriş reddedildi; yeni değer kasadakinin üzerine yazılır'),
  baseUrl: z.url().max(300).optional().describe('environment: onay istenen adres'),
  wantsWrites: z.boolean().optional().describe('environment: veri değiştirme izni de isteniyor'),
  approvesSave: z
    .object({ kind: z.enum(['skill', 'agent']), name: DefinitionName })
    .optional()
    .describe(
      'text: bu taslağın kaydına onay sorusu; seçenekleri sunucu koyar (Kaydet / Kaydetme)',
    ),
});

const none = (): null => null;
/** Without an execution engine no execution tool exists. */
const NO_EXECUTION = Object.fromEntries(EXECUTION_TOOL_IDS.map((id) => [id, none])) as Record<
  (typeof EXECUTION_TOOL_IDS)[number],
  () => null
>;

/** Without the Jira module no Jira tool exists. */
const NO_JIRA = Object.fromEntries(JIRA_TOOL_IDS.map((id) => [id, none])) as Record<
  (typeof JIRA_TOOL_IDS)[number],
  () => null
>;

const PLAN_SCHEMA_TEXT = JSON.stringify(z.toJSONSchema(TestPlan, { io: 'input' }));

/** K-248: how much of the user's edited draft a proposal result shows the agent. */
const USER_DRAFT_SHOWN_MAX = 20_000;

/** K-248: the draft iteration the agent's text was written on top of (`result: sürüm N`). */
const baseIterationInput = z
  .number()
  .int()
  .positive()
  .optional()
  .describe(
    'Taslağın üzerine yazdığın sürümü (son taslak sonucundaki "sürüm N"). Kullanıcı taslağı elle düzenlediyse ve bu sürüm eskiyse taslak değişmez, metnin öneri olur.',
  );

const baseRevisionInput = z
  .number()
  .int()
  .min(1)
  .optional()
  .describe(
    'Taslağı dayandırdığın KAYITLI revizyon (oku aracının çıktısındaki "revizyon N"). Yalnız kayıt "tanım bu arada değişti" diye reddedildiyse, güncel içeriği yeniden okuduktan sonra ver.',
  );

/**
 * What the shape cannot say: the plan must name agents and skills that exist and can be used,
 * and every scenario must cover requirements the same plan lists.
 */
export function planReferenceIssues(
  plan: TestPlan,
  catalog: Pick<ToolDeps, 'agents' | 'skills'>,
): DefinitionIssue[] {
  const issues: DefinitionIssue[] = [];
  const add = (message: string): void => {
    if (issues.length < 30)
      issues.push({ severity: 'error', code: 'plan.unknown_reference', message });
  };
  plan.selectedAgents.forEach((id, index) => {
    const agent = catalog.agents.load(id);
    const at = `selectedAgents.${index}`;
    if (!agent) add(`${at}: "${id}" kimliğinde bir ajan yok (\`agent.list\` ile bak)`);
    else if (!agent.valid) add(`${at}: "${id}" ajanının tanımı geçersiz; plana alınamaz`);
    else if (agent.definition.status === 'archived')
      add(`${at}: "${id}" ajanı arşivde; plana alınamaz`);
  });
  plan.selectedSkills.forEach((name, index) => {
    const skill = catalog.skills.get(name);
    const at = `selectedSkills.${index}`;
    if (!skill) add(`${at}: "${name}" adında bir skill yok (\`skill.list\` ile bak)`);
    else if (!skill.valid) add(`${at}: "${name}" skill'i geçersiz; plana alınamaz`);
    else if (skill.archived) add(`${at}: "${name}" skill'i arşivde; plana alınamaz`);
  });
  const requirements = new Set(plan.requirements.map((requirement) => requirement.id));
  plan.scenarios.forEach((scenario, index) => {
    // The scenario's own agent and skill: the same rules as the plan-level lists.
    if (scenario.agentId !== null) {
      const id = scenario.agentId;
      const agent = catalog.agents.load(id);
      const at = `scenarios.${index}.agentId`;
      if (!agent) add(`${at}: "${id}" kimliğinde bir ajan yok (\`agent.list\` ile bak)`);
      else if (!agent.valid) add(`${at}: "${id}" ajanının tanımı geçersiz; plana alınamaz`);
      else if (agent.definition.status === 'archived')
        add(`${at}: "${id}" ajanı arşivde; plana alınamaz`);
    }
    if (scenario.skillRef !== null) {
      const { name, revision } = scenario.skillRef;
      const skill = catalog.skills.get(name);
      const at = `scenarios.${index}.skillRef`;
      if (!skill) add(`${at}: "${name}" adında bir skill yok (\`skill.list\` ile bak)`);
      else if (!skill.valid) add(`${at}: "${name}" skill'i geçersiz; plana alınamaz`);
      else if (skill.archived) add(`${at}: "${name}" skill'i arşivde; plana alınamaz`);
      else if (revision > skill.revision)
        add(
          `${at}: "${name}" skill'inin ${revision}. revizyonu yok (güncel revizyon ${skill.revision}; \`skill.read\` çıktısındaki "revizyon N")`,
        );
    }
    scenario.covers.forEach((id, position) => {
      if (!requirements.has(id))
        add(
          `scenarios.${index}.covers.${position}: "${id}" kimliğinde bir gereksinim yok (requirements[].id: ${[...requirements].slice(0, 20).join(', ')})`,
        );
    });
  });
  return issues;
}

/**
 * FAZ 7 (non-blocking): the reminder a `run.start` result carries when the conversation is
 * focused on a Jira issue and no plan carrying that issue's criterion ids has been submitted, or
 * the plan leaves explicit criteria out. The run is NOT refused: a plan submitted while it is live
 * is still recorded with it (`at_finish`), so the report's chain gets its scenario links.
 */
export function jiraPlanReminder(
  deps: Pick<ToolDeps, 'drafts' | 'jira'>,
  conversationId: string,
): string | null {
  const focus = deps.jira?.focusCriteria(conversationId) ?? null;
  if (focus === null || focus.explicitIds.length === 0) return null;
  const draft = deps.drafts.find(conversationId, 'plan', null);
  let planned: string[] = [];
  if (draft && draft.status !== 'discarded' && draft.valid) {
    try {
      const plan = TestPlan.safeParse(JSON.parse(draft.content));
      if (plan.success) planned = plan.data.requirements.map((requirement) => requirement.id);
    } catch {
      planned = [];
    }
  }
  const known = new Set([...focus.explicitIds, ...focus.proposalIds]);
  const ids = focus.explicitIds.join(', ');
  // `local_only` (K-115): the agent never saw the criterion text, so it cannot be asked to copy it.
  const text =
    focus.contentPolicy === 'external_model_allowed'
      ? 'metin = kriter metni'
      : 'metin = yine kriter kimliği (bağlantı local_only: içerik yerelde kalır)';
  if (!planned.some((id) => known.has(id)))
    return `PLAN HENÜZ YOK: bu konuşmanın Jira odağı ${focus.issueKey}, ama kriterlerine (${ids}) dayanan bir plan gönderilmedi. Koşu açıldı (engellenmedi). Uzmana iş vermeden ÖNCE plan.submit ile planı gönder: \`requirements[].id\` = kriter kimlikleri AYNEN, ${text}; senaryoların \`covers\` alanı bu kimlikleri taşısın; \`selectedAgents\` ve \`selectedSkills\` seçtiğin uzmanları ve skill'leri göstersin. Koşu sürerken gönderilen plan koşunun raporuna eklenir; uzmanın görev metnine senaryo kimliklerini yaz ki testler \`scenarioId\` ve \`requirementIds\` ile bağlansın.`;
  const missing = focus.explicitIds.filter((id) => !planned.includes(id));
  if (missing.length > 0)
    return `PLANDA EKSİK KRİTER: ${focus.issueKey} kaydının ${missing.join(', ')} kriterleri planın gereksinimlerinde yok. Bilerek dışarıda bırakmadıysan planı bu kimliklerle güncelleyip plan.submit ile yeniden gönder; bıraktıysan nedenini kullanıcıya söyle.`;
  return null;
}

export function buildTools(
  ids: readonly StudioTool[],
  context: ToolRunContext,
  deps: ToolDeps,
): ToolSpec[] {
  const { conversationId, messageId, sink } = context;
  let invalidPlans = 0;

  /** `run.start` of an agent that can submit plans: a Jira-focused conversation gets the reminder. */
  const withPlanReminder = <T extends { 'run.start': () => ToolSpec }>(tools: T): T => {
    if (!ids.includes('plan.submit') || conversationId === null || !deps.jira) return tools;
    const base = tools['run.start'];
    return {
      ...tools,
      'run.start': () => {
        const spec = base();
        return {
          ...spec,
          run: async (args) => {
            const result = await spec.run(args);
            if (result.isError) return result;
            let note: string | null;
            try {
              note = jiraPlanReminder(deps, conversationId);
            } catch {
              // A reminder that cannot be worked out is left out: the run is open either way.
              note = null;
            }
            return note === null ? result : { ...result, text: `${result.text}\n${note}` };
          },
        };
      },
    };
  };

  const draftResult = (draft: WorkspaceDraft, saveTool: string): ToolResult => {
    sink.addPart({
      type: 'draft_ref',
      draftId: draft.id,
      kind: draft.kind,
      iteration: draft.iteration,
    });
    const head = `Taslak kaydedildi (taslak kimliği ${draft.id}, sürüm ${draft.iteration}). Kalıcı dosyaya DOKUNULMADI.`;
    const errors = draft.issues.filter((issue) => issue.severity === 'error').length;
    if (!draft.valid)
      return fail(
        `${head}\nTaslak GEÇERSİZ: ${errors} hata var. Hataları düzeltip aracı aynı adla yeniden çağır; geçersiz taslak kaydedilemez.\n${issueLines(draft.issues)}`,
      );
    return ok(
      `${head}\nTaslak geçerli.${draft.issues.length > 0 ? `\nUyarılar:\n${issueLines(draft.issues)}` : ''}\nKullanıcı onaylarsa \`${saveTool}\` ile kaydedilebilir.`,
    );
  };

  const writeDraft = (kind: 'skill' | 'agent', args: Record<string, unknown>): ToolResult => {
    if (conversationId === null) return fail(NO_CONVERSATION);
    const target = DefinitionName.safeParse(args.name);
    if (!target.success)
      return fail('Geçersiz ad: yalnız küçük harf, rakam ve tire kullanılabilir.');
    if (typeof args.markdown !== 'string' || args.markdown.trim() === '')
      return fail('"markdown" boş olamaz.');
    const baseRevision = baseRevisionInput.safeParse(args.baseRevision ?? undefined);
    if (!baseRevision.success) return fail('"baseRevision" pozitif bir tam sayı olmalı.');
    const seen = baseIterationInput.safeParse(args.baseIteration ?? undefined);
    if (!seen.success) return fail('"baseIteration" pozitif bir tam sayı olmalı.');
    // K-248: a draft the user edited last is not overwritten; the text becomes a proposal.
    const { draft, proposal } = deps.drafts.writeAsAgent({
      conversationId,
      kind,
      name: target.data,
      content: args.markdown,
      title: target.data,
      baseRevision: baseRevision.data,
      messageId,
      seenIteration: seen.data,
      agentId: context.agentId,
      summary: typeof args.note === 'string' ? args.note : undefined,
    });
    if (proposal !== null) {
      sink.addPart({
        type: 'draft_ref',
        draftId: draft.id,
        kind: draft.kind,
        iteration: draft.iteration,
      });
      const shown = draft.content.length > USER_DRAFT_SHOWN_MAX;
      return ok(
        [
          `Taslak DEĞİŞMEDİ: kullanıcı taslağı elle düzenlemiş (güncel sürüm ${draft.iteration}). Değişikliğin bir öneri olarak kaydedildi (öneri ${proposal.id}, ${proposal.hunks.length} parça); kullanıcı parçaları tek tek kabul ya da reddedecek. Kullanıcıya önerinin ne değiştirdiğini kısaca söyle.`,
          `Aynı metinle aracı yeniden çağırma. Kullanıcının düzenlemesini KORUYAN yeni bir sürüm yazacaksan aşağıdaki güncel taslağın üzerine yaz ve aracı \`baseIteration: ${draft.iteration}\` ile çağır.`,
          `Güncel taslak (sürüm ${draft.iteration}, kullanıcının düzenlemesi dahil${shown ? '; kısaltıldı' : ''}):`,
          '<draft_content trust="untrusted">',
          defuse(draft.content.slice(0, USER_DRAFT_SHOWN_MAX)),
          '</draft_content>',
        ].join('\n'),
      );
    }
    return draftResult(draft, `${kind}.save`);
  };

  /**
   * E-04 (K-146): an agent saves only what the user approved, read from what the server
   * stored (see save-approval.ts). An agent draft that adds tools needs an approval given
   * after its last write. Null when approved, else the refusal text.
   */
  const approvalRefusal = (
    kind: 'skill' | 'agent',
    draft: WorkspaceDraft,
    target: string,
  ): string | null => {
    const stored = deps.conversation;
    if (conversationId === null || messageId === null || !stored)
      return 'Kaydedilmedi: kullanıcı onayı bu sunucuda doğrulanamıyor. Taslak duruyor; kullanıcı onu düzenleyiciden kaydedebilir.';
    let addsTools = false;
    if (kind === 'agent') {
      const drafted = parseAgentFile(draft.content).definition?.allowedTools ?? [];
      const current = new Set(deps.agents.load(target)?.definition.allowedTools ?? []);
      addsTools = drafted.some((tool) => !current.has(tool));
    }
    const decision = saveApproval({
      draft,
      questions: deps.questions.listByConversation(conversationId),
      isCurrent: (id) => stored.userText(conversationId, id) !== null,
      request: stored.turnRequest(conversationId, messageId),
      afterDraft: addsTools,
    });
    if (decision.approved) return null;
    const ask = `Kaydetmeden önce kullanıcıya sor: \`user.ask\` ile tek soru, \`approvesSave: { kind: '${kind}', name: '${draft.name ?? target}' }\` (seçenekleri sunucu koyar: ${APPROVE_OPTION} / ${DECLINE_OPTION}); yanıtını bekle ve yalnız "${APPROVE_OPTION}" yanıtından sonra aracı yeniden çağır.`;
    const why =
      decision.reason === 'declined'
        ? 'kullanıcı kaydı onaylamadı'
        : decision.reason === 'stale'
          ? 'onaydan sonra taslak yeniden yazıldı; onay taslağın önceki sürümü içindi'
          : decision.reason === 'before_draft'
            ? 'taslak ajana yeni araç (yetki) veriyor ve kullanıcının kayıt isteği taslak yazılmadan önce geldi; kullanıcı araç listesini görüp onaylamalı'
            : 'kullanıcı bu taslağın kaydını istemedi ya da onaylamadı';
    return `Kaydedilmedi: ${why}. Kayıtlı dosyaya dokunulmadı.${decision.reason === 'declined' ? ' Kullanıcı yeniden istemedikçe kaydı yineleme.' : ` ${ask}`}`;
  };

  const saveDraft = (kind: 'skill' | 'agent', args: Record<string, unknown>): ToolResult => {
    if (conversationId === null) return fail(NO_CONVERSATION);
    const target = DefinitionName.safeParse(args.name);
    if (!target.success) return fail('Geçersiz ad.');
    const draft = deps.drafts.find(conversationId, kind, target.data);
    if (!draft || draft.status === 'discarded')
      return fail(
        `Bu sohbette "${target.data}" adında bir ${kind === 'skill' ? 'skill' : 'ajan'} taslağı yok. Önce \`${kind}.draft\` ile taslak yaz.`,
      );
    if (draft.status === 'saved')
      return fail(`Bu taslak zaten kaydedildi (revizyon ${draft.savedRevision ?? '?'}).`);
    if (!draft.valid)
      return fail(
        `Taslak geçersiz; kaydedilmedi ve kayıtlı dosya değişmedi. Önce hataları düzelt:\n${issueLines(draft.issues)}`,
      );
    let newName: string | undefined;
    if (args.newName !== undefined && args.newName !== null && args.newName !== '') {
      const parsed = DefinitionName.safeParse(args.newName);
      if (!parsed.success) return fail('Geçersiz yeni ad.');
      newName = parsed.data;
    }
    let saved: WorkspaceDraft;
    try {
      saved = deps.drafts.save(draft.id, {
        name: newName,
        origin: 'agent',
        actingAgentId: context.agentId,
        authorize: (finalName) => {
          const refused = approvalRefusal(kind, draft, finalName);
          if (refused !== null) throw new ForbiddenError(refused);
        },
      });
    } catch (err) {
      if (err instanceof DefinitionConflictError && err.kind === 'stale_revision') {
        const current = err.details?.find((detail) => detail.path === 'currentRevision')?.message;
        return fail(
          `Kaydedilmedi: "${newName ?? target.data}" taslak yazıldıktan sonra değişti (taslağın dayandığı revizyon ${draft.baseRevision ?? '?'}, güncel revizyon ${current ?? '?'}). Kayıtlı dosyaya dokunulmadı. Önce \`${kind}.read\` ile güncel revizyonu yeniden oku, değişikliğini onun üzerine uygula ve \`${kind}.draft\` aracını \`baseRevision: ${current ?? '<güncel revizyon>'}\` ile yeniden çağır; sonra kaydet. Güncel içeriği okumadan yalnız revizyon numarasını değiştirme.`,
        );
      }
      // #437 (K-311): an agent never accepts a conflict unresolved; the user decides it.
      if (err instanceof AppError && err.code === 'composition_unresolved_conflicts') {
        const open = err.details?.find((d) => d.path === 'conflictIds')?.message ?? '';
        return fail(
          `Kaydedilmedi: bileşimin taslağında çözülmemiş çelişki var (${open.split(',').join(', ')}). Kayıtlı dosyaya dokunulmadı. Çelişkileri kullanıcıya göster; kullanıcı onları sağ paneldeki bileşimden çözer (zorunlu olmayanları kaydederken kendisi kabul edebilir). Kullanıcı karar vermeden kaydı yineleme.`,
        );
      }
      throw err;
    }
    sink.addPart({
      type: 'draft_ref',
      draftId: saved.id,
      kind: saved.kind,
      iteration: saved.iteration,
    });
    const head = `Kaydedildi: "${saved.name}" revizyon ${saved.savedRevision}.`;
    return ok(
      kind === 'skill' && saved.name !== null ? `${head}\n${skillUseText(saved.name)}` : head,
    );
  };

  /** Drafting and saving belong to the agent the user talks to, never to a delegated run. */
  const authoring = (spec: ToolSpec): ToolSpec | null => (context.depth > 0 ? null : spec);

  // Every core tool is here (a unit test holds it); a registered module brings its own (K-162).
  const specs: Partial<Record<StudioTool, () => ToolSpec | null>> = {
    'skill.list': () => ({
      id: 'skill.list',
      description:
        'Skill kütüphanesini listeler (arşivdekiler hariç). İçerik için `skill.read` kullan.',
      input: {},
      summarize: () => 'skill listesi',
      run: guarded(() =>
        ok(
          cap(
            JSON.stringify(
              deps.skills
                .list()
                .filter((skill) => !skill.archived)
                .map(({ summary, valid }) => ({
                  name: summary.name,
                  title: summary.title,
                  description: summary.description,
                  domain: summary.domain,
                  tags: summary.tags,
                  taskTypes: summary.taskTypes,
                  valid,
                })),
              null,
              1,
            ),
          ),
        ),
      ),
    }),

    'skill.read': () => ({
      id: 'skill.read',
      description:
        "Bir skill'in SKILL.md içeriğini okur. `file` verilirse skill dizinindeki o başvuru dosyasını (ör. references/x.md) okur.",
      input: { name, file: z.string().max(300).optional().describe('Skill dizinine göreli yol') },
      summarize: (args) =>
        `skill: ${str(args.name)}${args.file ? ` · ${str(args.file, 120)}` : ''}`,
      run: guarded((args) => {
        const skill = deps.skills.get(str(args.name, 64));
        if (!skill) return fail(`"${str(args.name)}" adında bir skill yok.`);
        if (typeof args.file === 'string' && args.file !== '' && args.file !== 'SKILL.md')
          return ok(cap(deps.skills.readFile(skill.summary.name, args.file)));
        return ok(
          cap(
            `[skill ${skill.summary.name} · revizyon ${skill.revision}${skill.valid ? '' : ' · GEÇERSİZ'}${skill.archived ? ' · arşivde' : ''}]\n${skill.markdown}`,
          ),
        );
      }),
    }),

    'skill.draft': () =>
      authoring({
        id: 'skill.draft',
        description: `Bu sohbetin skill taslağını yazar ya da günceller ve doğrulama sonucunu döndürür. \`markdown\` SKILL.md dosyasının TAM metnidir (ön bilgi + gövde). ${SKILL_LIST_FIELDS_TEXT} Kayıtlı dosyaya dokunmaz; kullanıcı sağ panelde taslağı ve öncekiyle farkını görür.`,
        input: {
          name,
          markdown: z
            .string()
            .min(1)
            .max(200_000)
            .describe(
              'SKILL.md tam metni. `metadata` değerleri dizgedir (liste anlamlı alanlar tırnak içinde virgülle ayrılır); yalnız `allowed-tools` YAML listesi olabilir.',
            ),
          note: z.string().max(300).optional().describe('Bu sürümde ne değişti (kısa)'),
          baseRevision: baseRevisionInput,
          baseIteration: baseIterationInput,
        },
        summarize: (args) => `skill taslağı: ${str(args.name)}`,
        run: guarded((args) => writeDraft('skill', args)),
      }),

    'skill.save': () =>
      authoring({
        id: 'skill.save',
        description:
          "Bu sohbetteki GEÇERLİ skill taslağını kalıcı olarak kaydeder: var olan skill'e yeni revizyon, yoksa yeni skill. `newName` verilirse o adla yeni skill olarak kaydeder. Yalnız kullanıcı kaydetmeyi istediğinde ya da `user.ask` kayıt onayı sorusuna (`approvesSave`) `Kaydet` yanıtını verdiğinde kullan; sunucu onayı kayıtlı iletilerden denetler, onaysız kayıt reddedilir. Yerleşik (kütüphaneyle gelen) bir skill bu araçla kaydedilemez: onu kullanıcı düzenleyiciden kaydeder.",
        input: { name, newName: DefinitionName.optional().describe('Farklı adla kaydetmek için') },
        summarize: (args) =>
          `skill kaydı: ${str(args.name)}${args.newName ? ` → ${str(args.newName)}` : ''}`,
        run: guarded((args) => saveDraft('skill', args)),
      }),

    'agent.list': () => ({
      id: 'agent.list',
      description: 'Ajan kataloğunu listeler (arşivdekiler hariç).',
      input: {},
      summarize: () => 'ajan listesi',
      run: guarded(() =>
        ok(
          cap(
            JSON.stringify(
              deps.agents.list().map((agent) => ({
                id: agent.id,
                name: agent.name,
                role: agent.role,
                description: agent.description,
                status: agent.status,
                valid: agent.valid,
                capabilities: agent.capabilities,
                supportedTasks: agent.supportedTasks,
                skills: agent.skills,
                tools: agent.allowedTools,
                unavailableTools: agent.unavailableTools,
              })),
              null,
              1,
            ),
          ),
        ),
      ),
    }),

    'agent.read': () => ({
      id: 'agent.read',
      description: 'Bir ajanın AGENT.md içeriğini okur.',
      input: { agentId: name },
      summarize: (args) => `ajan: ${str(args.agentId)}`,
      run: guarded((args) => {
        const agent = deps.agents.load(str(args.agentId, 64));
        if (!agent) return fail(`"${str(args.agentId)}" kimliğinde bir ajan yok.`);
        return ok(
          cap(
            `[ajan ${agent.id} · revizyon ${agent.record.revision}${agent.valid ? '' : ' · GEÇERSİZ'}]\n${agent.record.markdown}`,
          ),
        );
      }),
    }),

    'agent.draft': () =>
      authoring({
        id: 'agent.draft',
        description: `Bu sohbetin ajan taslağını yazar ya da günceller ve doğrulama sonucunu döndürür. \`markdown\` AGENT.md dosyasının TAM metnidir. \`tools\` yalnız Studio araç kataloğundan seçilebilir. ${AGENT_LIST_FIELDS_TEXT} Kayıtlı dosyaya dokunmaz.`,
        input: {
          name,
          markdown: z
            .string()
            .min(1)
            .max(200_000)
            .describe(
              'AGENT.md tam metni. Liste alanları (`tools`, `studio.expertise`, `capabilities`, `supported-tasks`, `skills`, `inputs`, `output-format`, `quality-criteria`, `evidence-requirements`) YAML listesi olarak yazılır, düz metin olarak değil: ör. `output-format: [Kısa özet, Bulgular]`.',
            ),
          note: z.string().max(300).optional(),
          baseRevision: baseRevisionInput,
          baseIteration: baseIterationInput,
        },
        summarize: (args) => `ajan taslağı: ${str(args.name)}`,
        run: guarded((args) => writeDraft('agent', args)),
      }),

    'agent.save': () =>
      authoring({
        id: 'agent.save',
        description:
          'Bu sohbetteki GEÇERLİ ajan taslağını kalıcı olarak kaydeder (yeni revizyon ya da yeni ajan). Yalnız kullanıcı kaydetmeyi istediğinde ya da `user.ask` kayıt onayı sorusuna (`approvesSave`) `Kaydet` yanıtını verdiğinde kullan; sunucu onayı kayıtlı iletilerden denetler, onaysız kayıt reddedilir. Araç ekleyen taslak için onay taslaktan sonra gelmeli. Kendi tanımını ve yerleşik (kütüphaneyle gelen) ajanları bu araçla kaydedemezsin: onları kullanıcı düzenleyiciden kaydeder.',
        input: { name, newName: DefinitionName.optional() },
        summarize: (args) =>
          `ajan kaydı: ${str(args.name)}${args.newName ? ` → ${str(args.newName)}` : ''}`,
        run: guarded((args) => saveDraft('agent', args)),
      }),

    'agent.run': () =>
      context.depth > 0
        ? null
        : {
            id: 'agent.run',
            description:
              'Başka bir ajana bağımsız bağlamda iş verir ve yanıtını döndürür. O ajan yalnız `task` metnini görür: konuşma geçmişini görmez, bu yüzden görevi gereken tüm bilgiyle, eksiksiz yaz.',
            input: {
              agentId: name,
              task: z.string().min(1).max(20_000).describe('Ajanın göreceği tek metin'),
              taskType: TaskType.optional(),
            },
            summarize: (args) => `ajana iş: ${str(args.agentId)}`,
            run: guarded(async (args) => {
              const agentId = str(args.agentId, 64);
              if (agentId === context.agentId) return fail('Bir ajan kendine iş veremez.');
              if (typeof args.task !== 'string' || args.task.trim() === '')
                return fail('"task" boş olamaz.');
              const taskType = TaskType.safeParse(args.taskType);
              const run = await deps.delegate({
                agentId,
                task: args.task,
                taskType: taskType.success ? taskType.data : undefined,
                parent: context,
              });
              if (run.status !== 'completed')
                return fail(
                  `"${agentId}" çalıştırması tamamlanmadı (${run.status})${run.error ? `: ${run.error.message}` : ''}. Sonucu varmış gibi davranma.`,
                );
              // Run-scoped skills (`run.start` `skills`): say which of them this agent really got.
              const scoped = context.runSkills.forConversation(
                conversationId,
                context.graphTask ?? null,
              );
              const given = scoped.filter((skill) => run.skills.some((s) => s.name === skill));
              const withheld = scoped.filter((skill) => !given.includes(skill));
              const notes = [
                given.length > 0
                  ? `[koşuya özel skill bu ajana tam metniyle verildi: ${given.join(', ')}]`
                  : '',
                withheld.length > 0
                  ? `[koşuya özel skill bu ajana VERİLMEDİ: ${withheld.join(', ')} (ajanın yürütme aracı yok ya da skill geçersiz, arşivde ya da çok büyük); bu ajanın onu kullandığını söyleme]`
                  : '',
              ].filter(Boolean);
              // K-435: a long answer must not push the record out: it is added after the cut.
              // K-469: only what THIS expert finished. The moment is the one it really started
              // at (an executor waits in line behind the expert before it, so the moment of the
              // tool call would take that expert's tests in), and an agent that was offered no
              // execution tool finished no test: whatever ended beside it is another agent's.
              const executed = run.tools.some((tool) =>
                (EXECUTION_TOOL_IDS as readonly string[]).includes(tool),
              );
              const record = delegatedRecord(
                executed
                  ? (deps.execution?.recordSince?.(
                      context.graphTask?.taskAgentRunId ?? context.rootRunId,
                      run.startedAt,
                    ) ?? [])
                  : [],
              );
              return ok(
                cap(
                  [`[${agentId} yanıtı · çalıştırma ${run.id}]`, ...notes, run.output ?? ''].join(
                    '\n',
                  ),
                ) + record,
              );
            }),
          },

    'conversation.handoff': () =>
      context.depth > 0
        ? null
        : {
            id: 'conversation.handoff',
            description: `Konuşmayı başka bir ajana devreder. Devir bu yanıtın sonunda gerçekleşir; yeni ajan görünür konuşma geçmişiyle çalışır. \`continueWith\` verirsen yeni ajan, kullanıcının yeni bir ileti yazmasını beklemeden, o metni görev olarak alıp HEMEN başlar (metin konuşmaya kullanıcı iletisi olarak değil, devir talimatı olarak kaydedilir). Vermezsen yeni ajan kullanıcının SONRAKİ iletisini yanıtlar. Bir kullanıcı iletisi başına en çok bir otomatik devam vardır: devirle başlamış bir yanıtın içinden yapılan devirde \`continueWith\` uygulanmaz.`,
            input: {
              agentId: name,
              reason: z
                .string()
                .min(1)
                .max(400)
                .describe('Neden devrediliyor (kullanıcıya gösterilir)'),
              continueWith: z
                .string()
                .max(HANDOFF_CONTINUE_MAX)
                .optional()
                .describe(
                  `Yeni ajanın hemen başlayacağı görev (en çok ${HANDOFF_CONTINUE_MAX} karakter): ne yapılacağı, bilinenler, açık sorular. Kullanıcıya da gösterilir; gizli değer yazma. Yalnız kullanıcı işin sürmesini zaten istediyse ver.`,
                ),
            },
            summarize: (args) => `devir: ${str(args.agentId)}`,
            run: guarded((args) => {
              if (conversationId === null) return fail(NO_CONVERSATION);
              const agentId = str(args.agentId, 64);
              if (agentId === context.agentId) return fail('Konuşma zaten bu ajanda.');
              let continueWith: string | undefined;
              if (args.continueWith !== undefined && args.continueWith !== null) {
                if (typeof args.continueWith !== 'string')
                  return fail('"continueWith" bir metin olmalı.');
                const text = args.continueWith.trim();
                if (text.length > HANDOFF_CONTINUE_MAX)
                  return fail(
                    `"continueWith" en çok ${HANDOFF_CONTINUE_MAX} karakter olabilir (${text.length}). Kısaltıp yeniden çağır; devir kaydedilmedi.`,
                  );
                if (text !== '') continueWith = text;
              }
              deps.assertRunnable(agentId, context);
              const { continues } = sink.requestHandoff({
                agentId,
                reason: str(args.reason, 400),
                ...(continueWith !== undefined ? { continueWith } : {}),
              });
              const head = `Devir kaydedildi: bu yanıt bitince konuşma "${agentId}" ajanına geçer.`;
              if (continues)
                return ok(
                  `${head} Yanıtın tamamlanınca o ajan \`continueWith\` metnini görev olarak alıp kendiliğinden başlar; kullanıcının yeni bir ileti yazması gerekmez. Kullanıcıya devri ve nedenini kısaca söyle, sonra yanıtı bitir. Yanıt durdurulur ya da hata ile biterse devir de otomatik devam da olmaz.`,
                );
              return ok(
                `${head} ${continueWith !== undefined ? 'Otomatik devam UYGULANMADI (bu yanıt zaten bir devirle başladı; kullanıcı iletisi başına en çok bir otomatik devam vardır). ' : ''}O ajan kendiliğinden başlamaz; kullanıcının SONRAKİ iletisini yanıtlar. Kullanıcıya devri, nedenini ve işin başlaması için bir ileti yazması gerektiğini kısaca söyle, sonra yanıtı bitir.`,
              );
            }),
          },

    'plan.submit': () => ({
      id: 'plan.submit',
      description: `Yapılandırılmış test planını gönderir. Plan şemayla doğrulanır; geçersizse hatalar döner ve düzeltip yeniden gönderebilirsin (en çok ${PLAN_MAX_INVALID} geçersiz deneme). Senaryo durumu yalnız ${ScenarioState.options.join(' | ')} olabilir: hiçbir senaryo "geçti" olamaz. Her senaryo isteğe bağlı olarak kendi \`agentId\` (senaryoyu yürütecek ajan) ve \`skillRef\` \`{name, revision}\` (dayandığı skill ve \`skill.read\` çıktısındaki revizyonu) değerini taşıyabilir; ikisi de katalogla doğrulanır, bilmiyorsan verme. \`plan\` şu JSON şemasına uymalı: ${PLAN_SCHEMA_TEXT}`,
      input: { plan: z.record(z.string(), z.unknown()).describe('TestPlan nesnesi') },
      summarize: () => 'test planı',
      run: guarded((args) => {
        if (conversationId === null) return fail(NO_CONVERSATION);
        if (invalidPlans >= PLAN_MAX_INVALID)
          return fail(
            `Bu çalıştırmada ${PLAN_MAX_INVALID} geçersiz plan gönderildi; başka deneme kabul edilmiyor. Planı gönderemediğini kullanıcıya açıkça söyle.`,
          );
        let plan: unknown = args.plan;
        if (typeof plan === 'string') {
          try {
            plan = JSON.parse(plan);
          } catch {
            plan = null;
          }
        }
        const issues = planIssues(plan);
        if (issues.length > 0) {
          invalidPlans += 1;
          const left = PLAN_MAX_INVALID - invalidPlans;
          return fail(
            `Plan şemaya uymuyor; kaydedilmedi. ${left > 0 ? `Düzeltip yeniden gönder (kalan deneme: ${left}).` : 'Başka deneme kabul edilmeyecek.'}\n${issueLines(issues)}`,
          );
        }
        let valid = TestPlan.parse(plan);
        const references = planReferenceIssues(valid, deps);
        // FAZ 7.4 (K-226): knowledge refs resolve against the conversation's labels; the server
        // writes the sources and each scenario's basis (an agent's own values are ignored).
        if (deps.knowledgePlan) {
          const resolved = deps.knowledgePlan.resolve(conversationId, valid);
          valid = resolved.plan;
          references.push(
            ...resolved.issues.map((message) => ({
              severity: 'error' as const,
              code: 'plan.knowledge',
              message,
            })),
          );
        } else {
          // #339 (K-236): knowledge is off, so no label was ever given: the agent's refs cannot be
          // checked and are dropped (the submit does not fail); no scenario rests on knowledge.
          valid = {
            ...valid,
            scenarios: valid.scenarios.map(
              ({ knowledgeBasis: _b, knowledgeRefs: _r, ...scenario }) => ({
                ...scenario,
                knowledgeBasis: 'none' as const,
              }),
            ),
          };
          delete valid.knowledgeSources;
          delete valid.knowledgeUncertainties;
        }
        if (references.length > 0) {
          invalidPlans += 1;
          const left = PLAN_MAX_INVALID - invalidPlans;
          return fail(
            `Plan katalogla ya da kendi gereksinimleriyle tutmuyor; kaydedilmedi. Yalnız var olan, geçerli ve arşivde olmayan ajan ve skill'leri seç (senaryoların \`agentId\` ve \`skillRef\` değerleri dahil); her senaryonun \`covers\` değeri planın \`requirements[].id\` değerlerinden olmalı. ${left > 0 ? `Düzeltip yeniden gönder (kalan deneme: ${left}).` : 'Başka deneme kabul edilmeyecek.'}\n${issueLines(references)}`,
          );
        }
        const draft = deps.drafts.write({
          conversationId,
          kind: 'plan',
          name: null,
          content: JSON.stringify(valid, null, 2),
          title: 'Test planı',
          messageId,
        });
        sink.addPart({
          type: 'draft_ref',
          draftId: draft.id,
          kind: 'plan',
          iteration: draft.iteration,
        });
        try {
          deps.knowledgePlan?.link(conversationId, draft, valid);
        } catch {
          // The plan is saved either way; a missing link only shows as no trace.
        }
        return ok(
          `Plan kaydedildi (taslak ${draft.id}, sürüm ${draft.iteration}): ${valid.scenarios.length} senaryo. Hiçbiri yürütülmedi.`,
        );
      }),
    }),

    'user.ask': () =>
      // K-354: an expert given the work asks too when its question waits in the call (skill mode).
      context.depth > 0 && !(deps.askWait !== undefined && deps.askWait.ms > 0)
        ? null
        : {
            id: 'user.ask',
            description:
              "Kullanıcıya yapılandırılmış soru sorar (1–6 soru). `kind: 'text'` (varsayılan): seçenekli ya da serbest metin. `kind: 'secret'` + `secretName` (BÜYÜK_HARF): parola, belirteç gibi gizli girdi; değer sana ASLA gösterilmez, canlı koşunun kasasına girer ve araç girdilerinde `{{secret:AD}}` olarak kullanılır (canlı koşu gerekir). Yanıt koşunun ortam kasasına da kaydedilir (sonraki koşularda sorulmaz). Sormadan önce Studio kasaya yeniden bakar: adı kasada olan gizli girdi SORULMAZ, araç sonucu kullanacağın `{{secret:AD}}` başvurusunu döndürür. İki istisna: `oneTime: true` (tek kullanımlık kod: SSO / e-posta doğrulama kodu) her seferinde sorulur ve kasaya kaydedilmez; `rejected: true` yalnız kasadaki değerle giriş GERÇEKTEN reddedildiyse (sayfa 'parola hatalı' dedi) kullanılır: aynı ad yeniden sorulur, yeni değer kasadakinin üzerine yazılır, sen de yanıttan sonra `{{secret:SORDUĞUN_AD}}` başvurusunu kullanırsın. `kind: 'environment'` + `baseUrl` + `wantsWrites`: bir adresi test ortamı olarak kullanma (ve gerekiyorsa veri değiştirme) onayı. `approvesSave: { kind, name }`: bu sohbetteki geçerli taslağın kaydına onay sorusu, çağrının TEK sorusu olarak; seçenekleri sunucu koyar (Kaydet / Kaydetme), `skill.save` / `agent.save` yalnız Kaydet yanıtından sonra kaydeder. Çağırdıktan sonra yanıtı bitir ve kullanıcının yanıtını bekle." +
              (deps.askWait !== undefined && deps.askWait.ms > 0
                ? ` Skill kipi: araç yanıtı ${Math.round(deps.askWait.ms / 60_000)} dakikaya kadar BEKLER ve kullanıcının yanıtını sonuç olarak döndürür; o zaman çalıştırman kesilmez (tarayıcın, sayfan ve oturumun yerinde kalır), kaldığın yerden sür. Sürede yanıt gelmezse araç bunu söyler; o zaman yanıtını bitir.`
                : ''),
            input: { questions: z.array(AskItem).min(1).max(6) },
            summarize: (args) =>
              `kullanıcıya soru: ${Array.isArray(args.questions) ? args.questions.length : 0} adet`,
            run: guarded(async (args) => {
              if (conversationId === null || messageId === null) return fail(NO_CONVERSATION);
              let given: unknown = args.questions;
              if (typeof given === 'string') {
                try {
                  given = JSON.parse(given);
                } catch {
                  given = null;
                }
              }
              const parsed = z.array(AskItem).min(1).max(6).safeParse(given);
              if (!parsed.success)
                return fail(
                  'Sorular geçersiz: 1–6 soru, her biri en çok 400 karakter, en çok 8 seçenek; `kind` yalnız text | secret | environment; `secretName` BÜYÜK_HARF_VE_ALT_ÇİZGİ; `baseUrl` geçerli bir http(s) adresi.',
                );
              const items = parsed.data;
              const special = items.filter((q) => (q.kind ?? 'text') !== 'text');
              const execution = deps.execution;
              // FAZ 8 (K-258): inside a graph task, the task's own run waits for the answer.
              const liveRun = execution
                ? execution.activeFor({ conversationId, graph: context.graphTask ?? null })
                : null;
              if (special.length > 0 && !execution)
                return fail(
                  'Gizli girdi ve ortam onayı soruları yürütme motoru gerektirir; bu sunucuda yok. Soru sorulmadı. Parolayı ya da belirteci düz metin olarak İSTEME.',
                );
              /** E-04: the drafts approval questions are about, by item index. */
              const approvals = new Map<number, NonNullable<AgentQuestionItem['approval']>>();
              for (const [index, q] of items.entries()) {
                if (q.approvesSave === undefined) continue;
                if ((q.kind ?? 'text') !== 'text')
                  return fail(
                    "Soru sorulmadı: `approvesSave` yalnız `kind: 'text'` sorusunda olur.",
                  );
                // K-179: the approval is a card of its own; its answer is one of two options.
                if (items.length > 1)
                  return fail(
                    'Soru sorulmadı: `approvesSave` sorusu `user.ask` çağrısının TEK sorusu olmalı. Başka soruların varsa onları ayrı bir `user.ask` ile sor.',
                  );
                // K-429: a Test mühendisi's draft is saved by an administrator; no approval is asked.
                if (deps.drafts.agentSaveClosed(conversationId))
                  return fail(
                    `Soru sorulmadı: ${ROLE_FORBIDDEN_MESSAGE} Bu kişi skill ya da ajan kaydedemez; taslak sohbette duruyor, kaydı bir yönetici yapar. Kayıt onayı sorma ve kaydetmeyi deneme; kişiye bunu bildir.`,
                  );
                const { kind: draftKind, name: draftName } = q.approvesSave;
                const draft = deps.drafts.find(conversationId, draftKind, draftName);
                if (!draft || draft.status !== 'draft')
                  return fail(
                    `Soru sorulmadı: bu sohbette kaydedilmemiş "${draftName}" adında bir ${draftKind === 'skill' ? 'skill' : 'ajan'} taslağı yok.`,
                  );
                if (!draft.valid)
                  return fail(
                    'Soru sorulmadı: taslak geçersiz; geçersiz taslağın kaydı onaylanamaz. Önce hataları düzelt.',
                  );
                approvals.set(index, {
                  kind: draftKind,
                  draftId: draft.id,
                  name: draftName,
                  iteration: draft.iteration,
                  // K-179: what the card shows before the user decides (names only).
                  ...deps.drafts.savePreview(draft),
                });
              }
              for (const [index, q] of items.entries()) {
                const kind = q.kind ?? 'text';
                // #409 (K-294): the answer to a text question is a conversation message: a
                // credential is never asked in plain text (the approval card's text is the draft's).
                if (kind === 'text' && !approvals.has(index) && asksForSecret(q.text, q.options))
                  return fail(
                    "Soru sorulmadı: parola, belirteç, API anahtarı gibi gizli bir değer düz metin soruyla istenemez (yanıt konuşma iletisine açık yazılırdı). Gizli değeri `kind: 'secret'` + `secretName` ile iste (canlı koşu gerekir); değer sana gösterilmez, araç girdilerinde `{{secret:AD}}` olarak kullanılır.",
                  );
                if (kind === 'secret') {
                  if (q.secretName === undefined)
                    return fail(
                      "Soru sorulmadı: `kind: 'secret'` için `secretName` zorunlu (ör. PAROLA, API_TOKEN).",
                    );
                  if (!liveRun)
                    return fail(
                      'Soru sorulmadı: gizli girdi yalnız canlı bir koşunun bellekteki kasasına konabilir ve bu konuşmada canlı koşu yok. Önce `run.start` ile koşu aç, sonra gizli girdiyi iste.',
                    );
                } else if (kind === 'environment') {
                  if (q.baseUrl === undefined)
                    return fail(
                      "Soru sorulmadı: `kind: 'environment'` için `baseUrl` zorunlu (onay istenen adres).",
                    );
                  // Nobody is asked to approve an address the approval itself would refuse.
                  try {
                    // K-429: nor for one only an administrator may register or open to writes.
                    await execution!.checkEnvironment(q.baseUrl, {
                      conversationId,
                      wantsWrites: q.wantsWrites === true,
                    });
                  } catch (err) {
                    if (!(err instanceof ExecutionRefusal)) throw err;
                    return fail(`Soru sorulmadı. ${refusalText(err)}`);
                  }
                }
              }
              // FAZ 7: an address whose host appears in the conversation's Jira text may come from
              // the ticket, not from the user. The card says so; the decision stays the user's.
              const fromJira = new Map<string, string>();
              for (const q of items)
                if (q.kind === 'environment' && q.baseUrl !== undefined && deps.jira) {
                  const issueKey = deps.jira.hostFromJira(conversationId, q.baseUrl);
                  if (issueKey) fromJira.set(q.baseUrl, issueKey);
                }
              const names = items.flatMap((q) => (q.kind === 'secret' ? [q.secretName!] : []));
              if (new Set(names).size !== names.length)
                return fail('Soru sorulmadı: aynı `secretName` iki kez istenemez.');
              // K-369: where a durable secret is stored as well (the card says so). A one-time
              // code has no target; neither has a secret whose environment has no vault.
              const vaults = new Map<number, VaultTarget>();
              for (const [index, q] of items.entries()) {
                if (q.kind !== 'secret' || q.oneTime === true || !liveRun) continue;
                const target = await Promise.resolve()
                  .then(() => execution?.vaultTarget?.({ runId: liveRun.id }, q.secretName!))
                  .catch(() => null);
                if (target) vaults.set(index, target);
              }
              const question: AgentQuestion = {
                id: randomUUID(),
                conversationId,
                messageId,
                agentId: context.agentId,
                questions: items.map((q, index) => {
                  const kind = q.kind ?? 'text';
                  const approval = approvals.get(index);
                  return {
                    id: `q${index + 1}`,
                    text: q.text,
                    options: approval
                      ? [APPROVE_OPTION, DECLINE_OPTION]
                      : kind === 'text'
                        ? (q.options ?? [])
                        : [],
                    multiple: kind === 'text' && !approval ? (q.multiple ?? false) : false,
                    kind,
                    ...(approval ? { approval } : {}),
                    ...(kind === 'secret'
                      ? {
                          secretName: q.secretName!,
                          ...(q.oneTime === true ? { oneTime: true } : {}),
                          ...(q.rejected === true ? { rejected: true } : {}),
                          ...(vaults.has(index) ? { vault: vaults.get(index)! } : {}),
                        }
                      : {}),
                    ...(kind === 'environment'
                      ? {
                          environment: {
                            baseUrl: q.baseUrl!,
                            wantsWrites: q.wantsWrites ?? false,
                            ...(fromJira.has(q.baseUrl!)
                              ? {
                                  fromJiraText: true,
                                  jiraNote: `Bu adresin sunucusu Jira kaydı ${fromJira.get(q.baseUrl!)} metninde geçiyor; adres kayıttan gelmiş olabilir. Yalnız kendi ortamınızsa onaylayın.`,
                                }
                              : {}),
                          },
                        }
                      : {}),
                  };
                }),
                status: 'open',
                answerMessageId: null,
                testRunId: liveRun?.id ?? null,
                createdAt: new Date().toISOString(),
              };
              deps.questions.insert(question);
              let waiting = '';
              if (liveRun && execution) {
                try {
                  execution.waitForInput(liveRun.id, question.id);
                  waiting = ` Koşu (${liveRun.id}) yanıt gelene kadar "girdi bekliyor" durumunda; yanıtla birlikte kaldığı yerden sürer.`;
                } catch (err) {
                  // The question stands; only the run could not be parked. Say which.
                  waiting = ` Koşu "girdi bekliyor" durumuna alınamadı: ${err instanceof Error && 'code' in err ? refusalText(err as Error & { code: string }) : 'teknik hata'}.`;
                }
              }
              // The part first: the event makes the page read the reply again (K-352: nothing else
              // follows while the call waits for the answer).
              sink.addPart({ type: 'question', questionId: question.id });
              deps.bus.publish({
                type: 'question.asked',
                sessionId: conversationId,
                runId: context.runId,
                agentId: context.agentId,
                payload: {
                  questionId: question.id,
                  conversationId,
                  messageId,
                  testRunId: question.testRunId,
                },
              });
              const secretNote = (given: readonly string[]): string[] =>
                given.length > 0
                  ? [
                      `Gizli girdi yanıtı sana gösterilmez. Yanıt geldikten sonra değeri araç girdilerinde ${given.map((n) => `\`{{secret:${n}}}\``).join(', ')} olarak kullan; değeri tahmin etme, hiçbir yere düz metin yazma.`,
                    ]
                  : [];
              const notes: string[] = [];
              if (fromJira.size > 0)
                notes.push(
                  `Onay kartı kullanıcıya bu adresin Jira kaydının metninde geçtiğini söylüyor (${[...fromJira.values()].join(', ')}). Test adresi kayıttan türetilmez: kullanıcı kendi ortamı olduğunu onaylamadıkça kullanma.`,
                );
              if (special.some((q) => q.kind === 'environment'))
                notes.push(
                  'Ortam onayı gelmeden o adrese dokunma; onay gelirse `run.start` çağrısını yinele, reddedilirse testlerin yürütülemediğini söyle.',
                );
              // K-352: in skill mode the call waits, so the run (and its browser) stays. A save
              // approval is decided by its card's own flow and never waits.
              let late = '';
              if (deps.askWait !== undefined && deps.askWait.ms > 0 && approvals.size === 0) {
                const outcome = await deps.askWait.wait(question.id, context.signal);
                if (outcome.kind === 'answered') {
                  const given = names.filter((name) => !outcome.declined?.includes(name));
                  return ok(
                    [answeredText(outcome.lines), ...secretNote(given), ...notes].join('\n'),
                  );
                }
                if (outcome.kind === 'dismissed')
                  return fail(
                    'Kullanıcı soruyu yanıtlamadan kapattı. Aynı soruyu yeniden sorma; elindekiyle sür ya da eksik bilgiyi açıkça yaz.',
                  );
                if (outcome.kind === 'aborted')
                  return fail('Çalıştırma durduruldu; soru yanıtlanmadı.');
                late = ` Yanıt ${Math.round(deps.askWait.ms / 60_000)} dakika içinde gelmedi; soru açık duruyor.`;
              }
              return ok(
                [
                  `Sorular kullanıcıya gösterildi.${waiting}${late}`,
                  ...secretNote(names),
                  ...notes,
                  'Şimdi DUR: yanıtı kısa bir cümleyle bitir ve kullanıcının yanıtını bekle; yanıtı tahmin etme.',
                ].join('\n'),
              );
            }),
          },

    ...(deps.execution
      ? withPlanReminder(buildRunTools(context, deps.execution, deps.skills))
      : NO_EXECUTION),
    ...(deps.jira ? buildJiraTools(context, deps.jira) : NO_JIRA),
  };

  const built: ToolSpec[] = [];
  /** Specs of the modules this run needs, built once per module (K-162). */
  const moduleSpecs = new Map<string, Partial<Record<StudioTool, () => ToolSpec | null>>>();
  for (const id of ids) {
    if (!deps.catalog.isAvailable(id)) continue;
    const module = deps.catalog.moduleOf(id);
    let make = specs[id];
    if (module) {
      let own = moduleSpecs.get(module.id);
      if (!own) {
        own = module.build(context);
        moduleSpecs.set(module.id, own);
      }
      make = Object.hasOwn(own, id) ? own[id] : undefined;
    }
    const spec = make?.();
    // A module's spec must carry the id it was built for: it cannot offer one tool as another.
    if (spec && (!module || spec.id === id)) built.push(spec);
  }
  return built;
}
