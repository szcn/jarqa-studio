/**
 * Yürütme motorunun ajan araçlarına ve uçlara sunduğu yüz. Araçlar (`agents/tools.ts`) yalnız
 * bu arayüzü bilir; motor (`engine.ts`) uygular. Kurallar: `docs/EXECUTION.md`.
 *
 * Her yöntem gerçek yürütmenin sonucunu döner; model hiçbir sonucu kendisi yazamaz.
 * Hata sözleşmesi: beklenen engeller (ortam izni yok, tavan aşıldı, koşu duraklatılamaz…)
 * `ExecutionRefusal` olarak atılır ve araç sonucu olarak ajana açıklanır; diğer hatalar
 * teknik arızadır.
 */
import type {
  AgentRunVerdictValue,
  ApiAssertionSpec,
  ApiOperation,
  Assertion,
  BrowserAction,
  DefectReport,
  Evidence,
  FailureVerification,
  HttpRequestSpec,
  Json,
  Reproducibility,
  ReviewReverify,
  RunDataScope,
  RunInstruction,
  RunStep,
  Target,
  TestCase,
  TestRun,
  UiAssertionSpec,
  Viewport,
} from '@studio/contracts';

import type { ActResult, HttpExchange, LocatorProblem, PageObservation } from './ports.ts';
import type { CaseReportFields } from './report-fields.ts';

/**
 * K-429: yalnız yöneticinin değiştirebileceği ortam durumu (kayıtlı değil, yazma izni kapalı)
 * için ret kodu. Kendi kodu: ajan, kişinin veremeyeceği bir onayı sormaya yönlendirilmez.
 */
export const ENVIRONMENT_ADMIN_ONLY = 'environment_admin_only';

export class ExecutionRefusal extends Error {
  /**
   * `environment_unknown`: adres kayıtlı bir ortama ait değil (ajan onay sormalı).
   * `environment_unreachable`: ortam yanıt vermiyor. `writes_not_allowed`, `limit_reached`,
   * `run_not_active`, `no_open_case`, `run_exists`, `too_many_runs`, `not_repeatable`,
   * `secret_unknown`, `invalid_state`, `not_owner` (koşuyu sahibi olmayan ajan kapatmak istedi).
   * FAZ 8 (K-258): `conversation_run_limit` (konuşmada canlı koşu tavanı dolu),
   * `data_scope_mismatch` (görevin veri kapsamı başka bir ortamın).
   */
  code: string;
  details: Record<string, Json>;
  constructor(code: string, message: string, details: Record<string, Json> = {}) {
    super(message);
    this.name = 'ExecutionRefusal';
    this.code = code;
    this.details = details;
  }
}

/**
 * FAZ 8 (K-258): çağıran ajan bir görev grafiği görevinin içinde çalışıyor. Görev başına ayrı
 * koşu açılır; koşu bu kimliklerle ve veri kapsamıyla kaydedilir (`TestRun.graphId`,
 * `graphTaskId`, `dataScope`). Paket A görevin ajan çalıştırmasını başlatırken
 * `ToolRunContext.graphTask`'a yazar; görevin içinde iş verilen uzmanlara da aynısı geçer.
 */
export interface RunGraphBinding {
  graphId: string;
  graphTaskId: string;
  /** Görevin bildirdiği veri kapsamı; null: görev test verisine dokunmaz diye planlandı. */
  dataScope: RunDataScope | null;
}

/** `activeFor` sorgusu: konuşma düzeyi koşu ya da görev koşusu. */
export interface RunLookup {
  conversationId: string | null;
  graph?: RunGraphBinding | null;
}

/** Etkin eşzamanlılık tavanları (`ParallelPolicy`'nin motor tarafı; K-259 ölçümü). */
export interface ParallelLimits {
  /** Sunucuda aynı anda canlı koşu (`STUDIO_MAX_TEST_RUNS`). */
  maxTestRuns: number;
  /** Bir grafikte aynı anda canlı koşu tutan görev (`STUDIO_MAX_CONCURRENT_EXECUTORS`). */
  maxConcurrentExecutors: number;
  /** Bir konuşmada aynı anda canlı koşu (`STUDIO_MAX_LIVE_RUNS_PER_CONVERSATION`). */
  maxLiveRunsPerConversation: number;
}

/**
 * FAZ 8 §12 (K-259): bağımsız incelemenin kontrollü yeniden doğrulaması. Paket F'nin
 * `review.reverify` aracı çağırır. Bitmiş koşunun seçilen testleri modelsiz, yan etkisiz yeniden
 * yürütülür (her deneme kayıtlı bir `replay` koşusudur, `rerunOf` = kaynak). Sınırlar motorda
 * da uygulanır: kaynak koşu başına en çok `REVIEW_MAX_ROUNDS` tur, tur başına en çok
 * `REVIEW_MAX_REVERIFY_CASES` test. Motorun test sonucu DEĞİŞMEZ; yalnız ölçüm döner.
 */
export interface ReverifyRequest {
  testRunId: string;
  caseIds: string[];
  /** Tur başına deneme (her biri ayrı yeniden koşu); 1–3, varsayılan 1. */
  attempts?: number;
  /** İnceleyici grafik görevindeyse yeniden koşu o göreve bağlanır (kapsam her zaman `read`). */
  graph?: RunGraphBinding | null;
  /** İnceleyicinin çalıştırması durursa yeniden koşu da durur. */
  signal?: AbortSignal;
}

export type ReverifyRefusedCode = NonNullable<ReviewReverify['refusedCode']>;

export interface ReverifyOutcome {
  status: 'done' | 'refused';
  refusedCode: ReverifyRefusedCode | null;
  /** Kısa, içeriksiz açıklama (ret nedeni ya da özet). */
  detail: string;
  /** Kaynak koşunun bu turu (1'den); ret edilen istek tur saymaz (null). */
  round: number | null;
  /** Kaynak testin sonucuna göre yinelenebilirlik (bkz. `docs/EXECUTION.md` "Yeniden doğrulama"). */
  results: { caseId: string; reproducibility: Reproducibility; attempts: number }[];
  /** Turun yeniden koşuları (kanıt ve adımlar orada). */
  replayRunIds: string[];
}

/** Araç çağrısının bağlamı. */
export interface RunCaller {
  /** FAZ 8: grafik görevi; yoksa konuşma düzeyi koşu (K-058 kuralı). */
  graph?: RunGraphBinding | null;
  conversationId: string | null;
  agentId: string;
  /**
   * Çağıran ajanın kimliği ve istemine yerleştirilmiş skill'leri. Koşuya sonradan katılan
   * (iş devredilen) ajan ilk araç çağrısında koşunun `agents` ve `skills` kaydına eklenir.
   */
  agent?: { id: string; name: string; version: string | null };
  skills?: { name: string; version: string | null; revision: number }[];
  agentRunId: string | null;
  /**
   * Çağıran ajan çalıştırmasının kendi kimliği. Koşuyu süren (açan) ajanda `agentRunId` ile
   * aynıdır; `agent.run` ile iş verilen uzmanda farklıdır. Koşuyu yalnız sahibi kapatır
   * (`finish`, FAZ 7.1 D-01). Verilmezse (ajan dışı çağıran) sahiplik denetlenmez.
   */
  runId?: string | null;
  messageId: string | null;
  signal: AbortSignal;
}

/** Her araç sonucuna eklenen ortak bölüm. */
export interface StepEnvelope {
  step: RunStep;
  /** Bu çağrıyla ajana teslim edilen kullanıcı talimatları. */
  instructions: RunInstruction[];
  /** Kalan tavan bilgisi (ajan kendini ayarlasın diye). */
  budget: { stepsLeft: number; msLeft: number };
}

export interface AssertionEnvelope extends StepEnvelope {
  assertions: Assertion[];
}

/**
 * K-369: where a durable secret answered on a question card is stored: the vault of the
 * environment the asking run works against. `entry` is the name in that vault (the entry that
 * differs only by case when there is one, else the asked name in lower case).
 */
export interface VaultTarget {
  environmentId: string;
  environmentName: string;
  entry: string;
  overwrites: boolean;
}

/**
 * `resumeAfterInput` ne yaptıysa geri alır (yanıtı taşıyan ileti gönderilemediyse): verilen
 * sırlar kasadan çıkar, ortam onayı geri alınır, koşu yeniden soruyu bekler.
 */
export interface InputReceipt {
  rollback(): void;
  /**
   * K-369: ortam kasasına da yazılan gizli yanıtlar (soru maddesi kimliğiyle). Yazılamayan ya da
   * yazılması istenmeyen yanıt burada yer almaz. Değer taşımaz.
   */
  saved?: {
    id: string;
    environmentId: string;
    environmentName: string;
    entry: string;
    overwrote: boolean;
  }[];
  /**
   * `environment` yanıtlarının GERÇEK sonucu (soru maddesi kimliğiyle): ortam kayıtlı ve
   * yazma izni şu. Onaylanamayan adres burada yer almaz; `resumeAfterInput` onu reddeder.
   */
  approvals: { id: string; baseUrl: string; allowWrites: boolean }[];
}

/** What a case is opened with. The plan links are optional and only recorded, never judged. */
export type CaseInput = Pick<
  TestCase,
  'title' | 'kind' | 'technique' | 'requirement' | 'expected'
> &
  Pick<Partial<TestCase>, 'scenarioId' | 'requirementIds' | 'tags' | 'platform' | 'testType'>;

/**
 * K-385: what the agent wrote for the report, as it wrote it: the engine masks it, cuts it and
 * leaves out what does not fit (`report-fields.ts`). `appVersion`: the tested app's version on
 * this test's platform.
 */
export type CaseReportInput = Partial<Record<keyof CaseReportFields | 'appVersion', unknown>>;

export interface RunTools {
  /** Konuşmanın canlı, konuşma düzeyi (grafik dışı) koşusu; yoksa null. */
  active(conversationId: string): TestRun | null;

  /** FAZ 8: çağıranın koşusu: grafik görevindeyse görevin koşusu, değilse `active()`. */
  activeFor(lookup: RunLookup): TestRun | null;

  /**
   * K-435: bu ajan çalıştırmasının koşularında `since`'ten beri biten testler (koşu kapanmış olsa
   * da). Geri çekilen test yoktur. İşi veren ajan, uzmanın sözünün yanında kaydı da görür.
   */
  recordSince?(agentRunId: string, since: string): { run: TestRun; cases: TestCase[] }[];

  /**
   * K-348: koşunun testlerinin bağlandığı gereksinim / kriter kimlikleri (`requirementIds`);
   * ajanın geri çektiği test sayılmaz.
   */
  coveredRequirements?(runId: string): string[];

  /** K-349: koşunun testlerinin teknikleri (`negative`, `boundary` …); geri çekilen sayılmaz. */
  caseTechniques?(runId: string): string[];

  start(
    input: {
      title: string;
      task: string;
      baseUrl: string;
      viewport?: Viewport;
      mobile?: boolean;
      headed?: boolean;
      /**
       * `agentId` verilmezse skill koşuyu açan ajanındır. `null`: koşuya özel skill (tek bir
       * ajanın kalıcı ataması değil; koşuda iş verilen uzmanlara dağıtılır).
       */
      skills: { name: string; version: string | null; revision: number; agentId?: string | null }[];
      agent: { id: string; name: string; version: string | null };
    },
    caller: RunCaller,
  ): Promise<{ run: TestRun }>;

  beginCase(
    runId: string,
    /** FAZ 6: `scenarioId` / `requirementIds` koşunun planına bağlantıdır (isteğe bağlı). */
    input: CaseInput,
    caller: RunCaller,
  ): Promise<{ testCase: TestCase } & Omit<StepEnvelope, 'step'>>;

  /**
   * K-340 (skill kipi): açık testin son Playwright MCP ölçümünü (`browser_evaluate`,
   * `browser_network_requests`) beklenenle karşılaştırır ve deterministik doğrulama olarak
   * kaydeder. Karşılaştırılan değer Studio'nun sağlayıcı akışından kaydettiği araç çıktısıdır.
   * K-434: masaüstü ve mobil tarayıcının ölçümleri ayrı durur; `browser` hangisi olduğunu söyler.
   * İsteğe bağlı: sahte motorlar uygulamak zorunda değil.
   */
  checkMeasured?(
    runId: string,
    input: {
      description: string;
      source?: 'evaluate' | 'network' | 'screen' | undefined;
      browser?: 'desktop' | 'mobile' | undefined;
      expect:
        | { equals: string | number | boolean | null }
        | { contains: string }
        | { notContains: string };
    },
    caller: RunCaller,
  ): Promise<{
    assertion: Assertion;
    measured: {
      tool: 'evaluate' | 'network' | 'screen';
      browser: 'desktop' | 'mobile' | null;
      title: string;
    };
  }>;

  /** Açık testi kapatır; sonucu motor türetir. */
  endCase(
    runId: string,
    /** `passed` / `failed` only with guards off (K-330); refused otherwise. */
    input: {
      outcome?: 'passed' | 'failed' | 'blocked' | 'skipped' | 'inconclusive';
      reason?: string;
      report?: CaseReportInput;
    },
    caller: RunCaller,
  ): Promise<{ testCase: TestCase } & Omit<StepEnvelope, 'step'>>;

  /**
   * Yanlış kurulmuş testin başarısızlığını geri çeker (beklenti ajanın kendi hatasıydı).
   * Yalnız bitmiş ve sonucu `failed` olan test için, yalnız koşu canlıyken, koşunun kendi
   * konuşmasından: sonuç `inconclusive`, gerekçe "Geri çekildi: …", sınıf `test_error` olur;
   * hata kaydı silinir, başarısız doğrulamalar ve kanıt yerinde kalır. Bir test en çok bir kez.
   */
  retractCase(
    runId: string,
    caseId: string,
    reason: string,
    caller: RunCaller,
  ): Promise<{ testCase: TestCase; run: TestRun }>;

  finish(
    runId: string,
    input: {
      summary: string;
      /** K-330 (guards off): the agent's own run verdict, notes and evidence references. */
      verdict?: 'passed' | 'failed' | 'partial' | 'inconclusive' | 'blocked';
      notes?: string;
      evidenceRefs?: string[];
    },
    caller: RunCaller,
  ): Promise<{ run: TestRun; cases: TestCase[] }>;

  open(runId: string, url: string, caller: RunCaller): Promise<StepEnvelope & { page: ActResult }>;

  observe(
    runId: string,
    input: { scope?: Target; maxChars?: number },
    caller: RunCaller,
  ): Promise<StepEnvelope & { page: PageObservation }>;

  /** Öğe sorunu teknik hatadır: adım `failed` kaydedilir, `problem` döner, test sonucu etkilenmez. */
  act(
    runId: string,
    action: BrowserAction,
    caller: RunCaller,
  ): Promise<
    StepEnvelope & ({ page: ActResult; problem: null } | { page: null; problem: LocatorProblem })
  >;

  assertUi(
    runId: string,
    input: { description: string; spec: UiAssertionSpec },
    caller: RunCaller,
  ): Promise<AssertionEnvelope>;

  screenshot(
    runId: string,
    input: { title: string; fullPage: boolean },
    caller: RunCaller,
  ): Promise<StepEnvelope & { evidence: Evidence }>;

  closeBrowser(runId: string, caller: RunCaller): Promise<StepEnvelope>;

  request(
    runId: string,
    input: { description: string; spec: HttpRequestSpec; assertions: ApiAssertionSpec[] },
    caller: RunCaller,
  ): Promise<AssertionEnvelope & { exchange: HttpExchange; evidence: Evidence }>;

  loadOpenApi(
    runId: string,
    source: { url: string } | { document: string },
    caller: RunCaller,
  ): Promise<StepEnvelope & { title: string; version: string; operations: ApiOperation[] }>;

  compare(
    runId: string,
    input: {
      description: string;
      ui: { target: Target; read: 'text' | 'value' | 'count' | 'state'; name?: string };
      /** Aynı koşudaki bir `http.request` adımı ve yanıtındaki alan yolu. */
      api: { stepId: string; path: string };
      match?: 'equals' | 'contains';
    },
    caller: RunCaller,
  ): Promise<AssertionEnvelope>;

  /** Başarısız testi kayıtlı adımlarla yeni bir tarayıcı bağlamında yineler. */
  verify(
    runId: string,
    input: { caseId: string; attempts: number; allowSideEffects: boolean },
    caller: RunCaller,
  ): Promise<StepEnvelope & { testCase: TestCase; verification: FailureVerification }>;

  /** Doğrulanmış ürün hatasının kaydı; yalnız `product_defect` sınıfındaki testte kabul edilir. */
  reportDefect(
    runId: string,
    caseId: string,
    defect: Omit<DefectReport, 'reproducibility' | 'evidenceIds' | 'environment'>,
    caller: RunCaller,
  ): Promise<{ testCase: TestCase }>;

  judgement(
    runId: string,
    input: {
      description: string;
      verdict: 'acceptable' | 'concern' | 'unclear';
      reasoning: string;
    },
    caller: RunCaller,
  ): Promise<AssertionEnvelope>;

  /**
   * `user.ask` koşu içinden çağrıldığında: koşu `waiting_for_input` olur. Yanıt geldiğinde
   * (`resumeAfterInput`) koşu sürer; gizli yanıtlar kasaya, ortam onayı ortam kaydına gider.
   */
  /**
   * Bu adres için ortam onayı sorulabilir mi? Hiçbir zaman ortam olamayacak adres
   * (`environment_forbidden`: http(s) değil ya da Studio'nun kendi adresi) için reddeder.
   */
  checkEnvironment(
    baseUrl: string,
    /** K-429: kimin işi için sorulacağı; Test mühendisine veremeyeceği onay sorulmaz. */
    work?: { conversationId: string | null; wantsWrites?: boolean },
  ): Promise<void>;

  waitForInput(runId: string, questionId: string): void;
  resumeAfterInput(
    questionId: string,
    answers: {
      id: string;
      kind: 'text' | 'secret' | 'environment';
      value: string;
      secretName?: string;
      baseUrl?: string;
      /** K-369: also store this secret in that environment's vault (the environment's id). */
      saveTo?: string;
    }[],
    /**
     * `dismissed`: soru yanıtsız kapatıldı; onu bekleyen koşu gerekçesiyle kapatılır.
     * `cancelReason` (D-06): soruyu soran ileti geçersiz kaldı; onu bekleyen koşu bu gerekçeyle
     * `cancelled` kapanır (sürücüsü olsa da olmasa da).
     */
    options?: { dismissed?: boolean; cancelReason?: string },
  ): Promise<InputReceipt> | void;

  /** Ajan çalıştırması bitti (tamamlandı, hata, iptal): koşu hâlâ açıksa uygun biçimde kapatılır. */
  agentRunEnded(
    agentRunId: string,
    outcome: 'completed' | 'failed' | 'cancelled' | 'interrupted',
    reason: string | null,
    /**
     * #653: `failed` için bilinen neden. `usageLimit`: Claude kullanım sınırı doldu; koşunun
     * kayıtlı nedeni genel cümle yerine bunu söyler (`resetsAt` null: sıfırlanma anı bilinmiyor).
     */
    cause?: { usageLimit?: { resetsAt: string | null } },
  ): Promise<void>;

  /**
   * K-330 (skill mode): a tool call the agent made OUTSIDE Studio's tools (Claude's built-in
   * tools, Playwright MCP) is recorded as a finished step of the live run, in its open case if
   * any, with its output and images as evidence. Every text goes through the run's vault mask.
   * Null when the run is not live any more. Optional: fakes need not implement it.
   */
  recordAgentStep?(
    runId: string,
    input: AgentStepInput,
    agentId: string | null,
  ): Promise<RunStep | null>;

  /** K-330: a file the agent wrote (`out/rapor.md`, `out/sonuc.json`) attached to the run. */
  attachAgentFile?(
    runId: string,
    input: { title: string; mediaType: string; extension: string; data: Buffer },
    agentId: string | null,
  ): Promise<Evidence | null>;

  /**
   * K-390: the device a live run drives, one per platform: a later device of the same platform
   * replaces the earlier one. Stored on the run for the report; the name is cut to the contract's
   * lengths and not masked (a device name is not a secret). Nothing when the run is not live.
   */
  noteRunDevice?(
    runId: string,
    device: {
      platform: 'android' | 'ios';
      name: string;
      osVersion: string | null;
      kind: 'phone' | 'emulator' | 'simulator';
      /** K-391: the version of the test app Studio put on it (from the uploaded file). */
      appVersion?: string | undefined;
    },
  ): void;

  /**
   * K-391: a live run that cannot go on (the person's computer did not come back, the test app
   * could not be installed) is closed with the agent verdict `blocked` and the sentence for the
   * person as its note; tests still open are closed as not finished. Nothing when the run is
   * not live.
   */
  blockRun?(runId: string, reason: string): Promise<void>;

  /** K-330: `text` through the live run's vault mask (unchanged when the run is not live). */
  maskFor?(runId: string, text: string): string;
  /**
   * K-341: the text with the live run's vault values in place of its `{{secret:NAME}}`
   * references, for a tool call that is about to leave for an external MCP server. `unknown`:
   * the first name the vault does not hold. Null when the run is not live. Never stored.
   */
  resolveFor?(runId: string, text: string): { text: string } | { unknown: string } | null;

  /**
   * K-330a (#502): the live run's vault as name/value pairs, for the skill-mode Playwright MCP
   * only (handed over through a pipe, never written to disk). Empty when the run is not live.
   */
  skillSecrets?(runId: string): Array<[string, string]>;

  /**
   * K-418: the accounts a skill-mode turn started with join the vault of the run it opened (memory
   * only; a name the run holds stays). The run may stand in another environment than the accounts
   * (an address registered on its own, without a vault): without this the next turn of the same
   * run starts without them.
   */
  skillAdopt?(runId: string, entries: ReadonlyArray<readonly [string, string]>): void;

  /**
   * #508 (K-330b fast path): the vault for a skill-mode executor that starts with no live test
   * run: #514 the environments its request (and the Jira issue it names) targets, by host or by
   * name, else the only registered one (K-428), none when nothing matches; plus the
   * conversation's answered secrets. Names now
   * (prompt), values through the promise (pipe only).
   */
  skillEnvironmentVault?(lookup: { conversationId: string | null; text: string }): {
    environmentIds: string[];
    environments: Array<{ id: string; name: string; baseUrl: string }>;
    names: string[];
    values: Promise<Array<[string, string]>>;
  } | null;

  /**
   * K-361 (vault first): the vault the asking run can use RIGHT NOW, read again. A live run: its
   * environment's vault is read and the entries the run does not hold yet join its in-memory
   * vault (a name it holds stays: an answered secret wins, K-320). No live run: the vault of the
   * environments `text` (the run's own request) targets, as the skill-mode fast path reads it
   * (#514). Null when neither is known. Memory only; the caller hands out names, never a value.
   */
  vaultNow?(
    lookup: RunLookup & { text?: string | undefined },
  ): Promise<Array<[string, string]> | null>;

  /**
   * K-369: the vault an answered secret of this asker would be stored in: the environment of the
   * run (or of the graph task's latest run). Null: no such run, a production environment, or no
   * vault on this machine; the answer then reaches the run only. Names only, never a value.
   */
  vaultTarget?(
    asker: { runId: string } | { graphId: string; graphTaskId: string },
    secretName: string,
  ): Promise<VaultTarget | null>;

  /**
   * K-330b: the skill's own result file (`out/**\/sonuc.json`), at the end of the skill-mode
   * agent run. Its verdict becomes the run's agent verdict (the original label stays in the
   * notes); its scenarios become the run's cases, as the agent's verdicts, when the run has no
   * case. Synchronous; works on a live and on an ended run.
   */
  importSkillResult?(
    runId: string,
    result: {
      file: string;
      verdict: { value: AgentRunVerdictValue; label: string } | null;
      cases: Array<{
        title: string;
        outcome: 'passed' | 'failed' | 'blocked' | 'skipped' | 'inconclusive';
        reason: string | null;
        /** K-348: the acceptance criteria the scenario covers. */
        criteria?: string[] | undefined;
        /** K-349: an invalid-input or boundary scenario. */
        technique?: 'negative' | 'boundary' | undefined;
        /** K-364: the scenario's tags, already normalised. */
        tags?: string[] | undefined;
        /** K-385: the scenario's expected result. */
        expected?: string | undefined;
        /** K-441: where the expectation comes from, by name. */
        requirement?: string | undefined;
        /** K-385: the scenario's report fields. */
        report?: CaseReportInput | undefined;
      }>;
    },
    agentId: string | null,
  ): void;
}

/** K-330: one recorded external tool call (see `RunTools.recordAgentStep`). */
export interface AgentStepInput {
  /** `Bash`, `playwright:browser_evaluate`, … (≤ 60 characters). */
  tool: string;
  kind: 'browser' | 'observation' | 'control';
  title: string;
  status: 'succeeded' | 'failed';
  startedAt: string;
  finishedAt: string;
  /**
   * K-385: what the call was made on: a mobile tool's device and app, the width a browser window
   * was resized to. They tell the test's platform and which app's version to read.
   */
  target?: { device?: string; app?: string; width?: number } | undefined;
  /** The tool's text output (already cut to a reasonable size); stored as `log` evidence. */
  output?: string | null | undefined;
  /** Images the tool returned (Playwright MCP screenshots); stored as `screenshot` evidence. */
  images?: { mediaType: string; data: Buffer }[] | undefined;
}
