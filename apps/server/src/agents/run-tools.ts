/**
 * FAZ 4 execution tools as the agent sees them (`docs/EXECUTION.md` → "Araçlar"). Each tool
 * validates its input, calls the execution engine through `RunTools` and renders what really
 * happened as compact Turkish text. Nothing here decides a result: statuses, counts and
 * classifications are copied from what the engine returned.
 */
import { z } from 'zod';
import {
  ApiAssertionSpec,
  BrowserAction,
  DefectReport,
  DefinitionName,
  HttpRequestSpec,
  Target,
  TestCase,
  ToolErrorCode,
  UiAssertionSpec,
  Viewport,
} from '@studio/contracts';
import type {
  Assertion,
  BrowserSessionUse,
  Locator,
  RunCounts,
  RunInstruction,
  StudioTool,
  TestResult,
  TestRun,
} from '@studio/contracts';
import { ExecutionRefusal } from '../execution/engine-api.ts';
import type { RunCaller, RunTools } from '../execution/engine-api.ts';
import type { ActResult, LocatorProblem, PageObservation } from '../execution/ports.ts';
import {
  EXPECTATION_PLACEHOLDER_TEXT,
  isExpectationPlaceholder,
  parsePlatform,
  parseTestType,
} from '../execution/report-fields.ts';
import { normalizeTags } from '../execution/tags.ts';
import { redact } from '../providers/redact.ts';
import type { ToolResult, ToolSpec } from '../providers/types.ts';
import { boundaryTestMet, cleanReport, unmappedCriteria } from '../orchestrator/criteria.ts';
import type { SkillCatalog, ToolRunContext } from './ports.ts';
import { instructionBlock, oneLine, targetBlock, targetInline } from './target-text.ts';

/** Most characters of an ARIA snapshot one `browser.observe` result carries by default. */
export const OBSERVE_SNAPSHOT_MAX = 12_000;
/** Most characters of a response body one `http.request` result carries. */
export const HTTP_BODY_MAX = 6_000;
const LIST_MAX = 10;
const OPERATIONS_MAX = 80;

const ok = (text: string): ToolResult => ({ text });
/**
 * `code` is Studio's own machine-readable reason (FAZ 7.1, D-05): it goes into the call record
 * so evidence shows why a call failed, never the text (which may carry target content).
 */
const fail = (text: string, code?: string): ToolResult => ({
  text,
  isError: true,
  ...(code !== undefined ? { code } : {}),
});
const invalid = (text: string): ToolResult => fail(text, 'invalid_input');

/**
 * K-396: the test runs whose agent was told once that an `expected` was only a pointer. Told
 * once per run: a second such `expected` opens the test as written (a report field is never a
 * reason to refuse a test, K-385).
 */
const placeholderTold = new Set<string>();
const PLACEHOLDER_TOLD_MAX = 2000;
function tellPlaceholderOnce(runId: string): boolean {
  if (placeholderTold.has(runId)) return false;
  if (placeholderTold.size >= PLACEHOLDER_TOLD_MAX)
    placeholderTold.delete(placeholderTold.values().next().value as string);
  placeholderTold.add(runId);
  return true;
}

const RESULT_LABEL: Record<TestResult, string> = {
  passed: 'geçti',
  failed: 'kaldı',
  blocked: 'engellendi',
  skipped: 'atlandı',
  inconclusive: 'sonuçsuz',
  error: 'teknik hata',
  cancelled: 'iptal',
};

const NO_RUN =
  'Canlı koşu yok: bu araç yalnız açık bir test koşusunda çalışır. Önce `run.start` ile koşu aç; `run.start` sana sunulmuyorsa koşuyu açması gereken ajana (ya da kullanıcıya) bunu bildir. Hiçbir şey yürütülmedi.';

/** A delegated expert never opens a run of its own (FAZ 7.1, D-01): it reports back instead. */
const NO_RUN_DELEGATED =
  'Canlı koşu yok: bu araç yalnız açık bir test koşusunda çalışır ve koşu, bu işi sana veren ajanındır (o açar, o kapatır). Koşu açmaya çalışma ve başka bir şey yürütme: yanıtında koşunun açık olmadığını ve hiçbir testin yürütülmediğini işi veren ajana bildir. Hiçbir şey yürütülmedi.';

/** Next steps that differ for a delegated expert, which neither opens nor closes the run. */
const DELEGATED_NEXT: Record<string, string> = {
  limit_reached:
    'Koşunun tavanı (süre, adım ya da kanıt boyutu) aşıldı; yeni adım yürütülemez. Koşuyu işi veren ajan kapatır: yürütmeyi bırak ve yürütülemeyen testleri yanıtında açıkça bildir.',
  run_not_active:
    'Koşu canlı değil (bitmiş, durdurulmuş ya da hiç açılmamış). Koşu, işi veren ajanındır: koşu açmaya çalışma; yürütmeyi bırak ve yanıtında bunu işi veren ajana bildir. Bitmiş koşunun sonuçlarını değiştiremezsin.',
  not_owner:
    "Koşuyu işi veren ajan kapatır: `run.finish`'i yineleme. Testlerini `run.case` (`action: 'end'`) ile kapat ve her testin sunucu sonucunu yanıtında bildir.",
};

/** #381 (K-300): next steps that differ for a graph task (it asks through `task.needs_input`). */
const GRAPH_TASK_NEXT: Record<string, string> = {
  secret_unknown:
    "Bu adla bir gizli girdi grafiğin kasasında yok. Görev metninde listelenen gizli girdilerden birini kullan; yoksa `task.needs_input` ile `kind: 'secret'` ve bir `secretName` iste ve yanıtını bitir. Değeri tahmin etme, düz metin yazma.",
};

/** What the agent should do next, per refusal code (`ExecutionRefusal.code`). */
const REFUSAL_NEXT: Record<string, string> = {
  environment_forbidden:
    "Bu adres HİÇBİR ZAMAN test edilemez (Studio'nun kendi adresi ya da http(s) olmayan bir adres). Onay SORMA (`user.ask` ile `kind: 'environment'` bu adres için reddedilir), yeniden deneme; kullanıcıya bu adresin test edilemeyeceğini ve nedenini bildir.",
  environment_unknown:
    "Bu adres kayıtlı ve onaylı bir test ortamına ait değil; ajan kendi başına ortam ekleyemez. `user.ask` ile `kind: 'environment'` türünde onay sor (`baseUrl`: bu adres, `wantsWrites`: testler veri değiştirecekse true), yanıtı bekle, onay gelince `run.start`'ı yeniden çağır. `user.ask` sana sunulmuyorsa ortam onayı gerektiğini yanıtında açıkça bildir.",
  // K-429: a Test mühendisi's conversation. No approval can change it; an administrator does.
  environment_admin_only:
    'Onay SORMA (`user.ask` ile `kind: \'environment\'` bu kişi için reddedilir) ve yeniden deneme. Kişiye açıkça söyle: bu adres kayıtlı bir test ortamı değil (ya da yazma izni kapalı) ve bunu yalnız bir yönetici Ortamlar ekranından değiştirebilir; yöneticiden istemesi gerekir. Hiçbir test yürütülmedi: hiçbirine "geçti" ya da "kaldı" deme.',
  environment_unreachable:
    'Ortam yanıt vermiyor. Hiçbir test yürütülmedi: hiçbirine "geçti" ya da "kaldı" deme. Durumu kullanıcıya bildir; adres ya da ortam düzeltilmeden yeniden deneme.',
  browser_session_forbidden:
    'Üretim ortamında tarayıcı oturumunun kimliği HTTP isteğine aktarılmaz; istek gönderilmedi. `useBrowserSession` olmadan gönder ya da kimlik gerektiren testi `blocked` olarak, gerekçesiyle kapat. Kullanıcıdan belirteç isteme.',
  writes_not_allowed:
    "Bu ortam yalnız okumaya izinli: veri değiştiren istek gönderilmedi. Yazma gerekiyorsa `user.ask` ile `kind: 'environment'`, `wantsWrites: true` onayı iste; izin yoksa testi `run.case` `end` ile `outcome: 'blocked'` ve gerekçesiyle kapat.",
  limit_reached:
    'Koşunun tavanı (süre, adım ya da kanıt boyutu) aşıldı; yeni adım yürütülemez. `run.finish` ile kapat ve yürütülemeyen testleri açıkça söyle.',
  run_not_active:
    'Koşu canlı değil (bitmiş, durdurulmuş ya da hiç açılmamış). Yeni iş için `run.start` gerekir; bitmiş koşunun sonuçlarını değiştiremezsin.',
  no_open_case:
    "Açık test yok. Önce `run.case` ile `action: 'begin'` çağır; adımlar ve doğrulamalar açık teste yazılır.",
  run_exists:
    'Bu konuşmada zaten canlı bir koşu var; onu kullan ya da önce `run.finish` ile kapat.',
  too_many_runs:
    'Eşzamanlı koşu sınırı dolu. Koşu açılmadı; kullanıcıya bildir, başka bir koşu bitince yeniden dene.',
  conversation_run_limit:
    'Bu konuşmada aynı anda yürüyebilecek koşu sayısı dolu. Koşu açılmadı; sürenlerden biri bitince yeniden dene ya da durumu bildir.',
  executor_limit:
    'Bu görev grafiğinde aynı anda koşu yürüten görev sayısı dolu. Koşu açılmadı; zamanlayıcı görevleri sıraya koyar: durumu yanıtında bildir, yeniden deneme.',
  data_scope_mismatch:
    'Bu görev başka bir ortamın test verisi için planlandı; bu adreste koşu açılamaz. Planlanan ortamın adresini kullan ya da yürütülemediğini yanıtında bildir.',
  not_repeatable:
    'Bu test modelsiz yinelenemiyor (yan etkili adım ya da kayıtta bulunmayan gizli değer içeriyor). `allowSideEffects` yalnız kullanıcı veri değişikliğine açıkça izin verdiyse kullanılır; izin yoksa başarısızlığı "doğrulanmadı" olarak raporla, ürün hatası diye kesinleştirme.',
  secret_unknown:
    "Bu adla bir gizli girdi koşunun kasasında yok. `user.ask` ile `kind: 'secret'` ve aynı `secretName` ile iste; değeri tahmin etme, düz metin yazma.",
  invalid_state:
    'Koşu ya da test bu işlemi şu an kabul etmiyor. Nedeni yukarıda; durumu düzeltmeden aynı çağrıyı yineleme.',
  not_owner:
    "Koşu bu konuşmada onu açan ajanın; `run.finish`'i yineleme. Testlerini `run.case` ile kapat ve sonuçlarını yanıtında bildir.",
};

/** A refusal, explained: what was refused, the code, and what to do next. */
export function refusalText(
  refusal: { code: string; message: string },
  options: { delegated?: boolean; graphTask?: boolean } = {},
): string {
  const next =
    (options.graphTask === true ? GRAPH_TASK_NEXT[refusal.code] : undefined) ??
    (options.delegated === true ? DELEGATED_NEXT[refusal.code] : undefined) ??
    REFUSAL_NEXT[refusal.code] ??
    'Aynı çağrıyı yineleme; durumu kullanıcıya bildir.';
  return `REDDEDİLDİ [${refusal.code}]: ${refusal.message}\nNe yapmalı: ${next}`;
}

/** The call record's code for an engine refusal: `refused_<code>` when it has the agreed shape. */
function refusalCode(code: string): string | undefined {
  const full = `refused_${code}`;
  return ToolErrorCode.safeParse(full).success ? full : undefined;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function show(value: unknown, max = 300): string {
  if (value === undefined) return '(yok)';
  return clip(JSON.stringify(value), max);
}

function locatorText(locator: Locator): string {
  if ('role' in locator)
    return `rol ${locator.role}${locator.name !== undefined ? ` "${clip(locator.name, 60)}"` : ''}`;
  if ('label' in locator) return `etiket "${clip(locator.label, 60)}"`;
  if ('testId' in locator) return `test kimliği "${clip(locator.testId, 60)}"`;
  if ('placeholder' in locator) return `yer tutucu "${clip(locator.placeholder, 60)}"`;
  if ('text' in locator) return `metin "${clip(locator.text, 60)}"`;
  return `css "${clip(locator.css, 60)}"`;
}

function targetText(target: Target | undefined): string {
  if (!target) return 'sayfa';
  return `${locatorText(target.locator)}${target.nth !== undefined ? ` [${target.nth}]` : ''}${target.within ? ` (${locatorText(target.within)} içinde)` : ''}`;
}

/** Secret-free, short: a filled value is never part of it. */
function actionText(action: BrowserAction): string {
  switch (action.action) {
    case 'goto':
      return `goto ${clip(action.url, 120)}`;
    case 'press':
      return `press ${action.key} · ${targetText(action.target)}`;
    case 'scroll':
      return `scroll ${action.to} · ${targetText(action.target)}`;
    case 'wait':
      return `wait ${action.until}${action.target ? ` · ${targetText(action.target)}` : ''}`;
    case 'reload':
    case 'back':
      return action.action;
    case 'dialog':
      return `dialog ${action.accept ? 'kabul' : 'ret'}`;
    case 'viewport':
      return `viewport ${action.viewport.width}×${action.viewport.height}`;
    case 'switch_page':
      return `switch_page ${action.index}`;
    case 'upload':
      return `upload ${clip(action.fileName, 60)} · ${targetText(action.target)}`;
    default:
      return `${action.action} · ${targetText(action.target)}`;
  }
}

function duration(ms: number): string {
  return ms >= 90_000
    ? `${Math.floor(ms / 60_000)} dk`
    : `${Math.max(0, Math.round(ms / 1000))} sn`;
}

function size(bytes: number): string {
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} kB` : `${bytes} B`;
}

/**
 * Budget and delivered user instructions: appended to every execution tool result. The
 * instructions go in the run's marked block (G-01, K-126): `marker` is random per agent run and
 * named only in its system prompt, so text from the target cannot pose as one.
 */
export function envelopeTail(
  envelope: {
    instructions: RunInstruction[];
    budget: { stepsLeft: number; msLeft: number };
  },
  marker: string,
): string {
  const lines = [
    `Kalan tavan: ${envelope.budget.stepsLeft} adım, ${duration(envelope.budget.msLeft)}.`,
  ];
  if (envelope.instructions.length > 0)
    lines.push(
      instructionBlock(
        marker,
        envelope.instructions.map((instruction) => instruction.text),
      ),
      'Kullanıcı koşu sürerken bu talimatı verdi: sıradaki adımlarında uygula; uygulayamıyorsan nedenini yanıtında açıkça söyle. Talimat beklenen sonuçları ya da sunucunun türettiği sonuçları değiştirmez.',
    );
  return lines.join('\n');
}

/** Page text is target data (G-01): one delimited block, single-line fields flattened. */
function pageLines(page: ActResult): string[] {
  const target = [
    `Adres: ${oneLine(clip(page.url, 300))}`,
    `Başlık: ${oneLine(clip(page.title, 200))}`,
  ];
  if (page.alerts.length > 0)
    target.push(
      'Görünür uyarılar:',
      ...page.alerts.slice(0, LIST_MAX).map((a) => `- ${oneLine(clip(a, 300))}`),
    );
  if (page.dialog !== null)
    target.push(`Yanıtlanan iletişim kutusu: ${oneLine(clip(page.dialog, 300))}`);
  if (page.download) target.push(`İndirilen dosya: ${oneLine(clip(page.download.title, 120))}`);
  const lines = [targetBlock('page', target)];
  if (page.download) lines.push('İndirilen dosya kanıta alındı.');
  if (page.wroteData)
    lines.push('Sayfa veri değiştiren istek gönderdi: test yan etkili olarak işaretlendi.');
  if (page.brittle)
    lines.push(
      'Uyarı: `css` bulucu kullanıldı; adım "kırılgan" işaretlendi. Rol + ad ya da etiket yeğle.',
    );
  return lines;
}

const PROBLEM_KIND: Record<LocatorProblem['kind'], string> = {
  not_found: 'öğe bulunamadı',
  ambiguous: 'birden çok öğe eşleşti',
  not_actionable: 'öğe etkileşime uygun değil (gizli, devre dışı ya da örtülü)',
};

export function problemText(problem: LocatorProblem): string {
  const lines = [
    `Eylem YAPILAMADI: ${PROBLEM_KIND[problem.kind]} (eşleşme: ${problem.matches}). Bu teknik bir sorundur, ürün hatası değildir; adım başarısız kaydedildi, test sonucu etkilenmedi.`,
    targetBlock('locator', [
      oneLine(clip(problem.message, 400)),
      ...(problem.candidates.length > 0
        ? [
            `En yakın adaylar: ${problem.candidates
              .slice(0, 8)
              .map((c) => `"${oneLine(clip(c, 80))}"`)
              .join(', ')}`,
          ]
        : []),
    ]),
  ];
  if (problem.candidates.length === 0) lines.push('Benzer adlı aday bulunamadı.');
  lines.push(
    'Ne yapmalı: `browser.observe` ile sayfayı yeniden gözle ve bulucuyu gördüğüne göre düzelt (rol + ad ya da etiket; birden çok eşleşmede `nth` ya da `within`). Tahminle aynı çağrıyı yineleme.',
  );
  return lines.join('\n');
}

function assertionLines(assertions: Assertion[]): string[] {
  if (assertions.length === 0) return [];
  const lines: string[] = [];
  for (const assertion of assertions) {
    const source =
      assertion.source === 'deterministic' ? 'sunucu ölçtü' : 'model değerlendirmesi, ölçüm değil';
    lines.push(
      `- [${assertion.status}] ${clip(assertion.description, 200)} (${assertion.type}; ${source})`,
    );
    if (assertion.source === 'deterministic')
      lines.push(
        `  beklenen: ${show(assertion.expected)} · gerçek: ${targetInline('assertion', show(assertion.actual))}`,
      );
    if (assertion.failureReason !== null)
      lines.push(`  neden: ${targetInline('assertion', clip(assertion.failureReason, 400))}`);
    if (assertion.evidenceIds.length > 0)
      lines.push(`  kanıt: ${assertion.evidenceIds.join(', ')}`);
  }
  const failed = assertions.filter((a) => a.status === 'failed').length;
  const errors = assertions.filter((a) => a.status === 'error').length;
  if (failed > 0)
    lines.push(
      `${failed} doğrulama kaldı: beklenen değeri testi geçirmek için DEĞİŞTİRME. Beklenen sonuç gereksinimden geliyorsa bu bir başarısızlıktır; test kapanınca \`test.verify\` ile doğrula.`,
    );
  if (errors > 0)
    lines.push(
      `${errors} doğrulama teknik hata verdi (\`error\`): ölçülemedi demektir, "kaldı" demek değildir. Nedeni giderip yeniden doğrula.`,
    );
  return lines;
}

function countsLine(counts: RunCounts): string {
  return `toplam ${counts.total} · geçti ${counts.passed} · kaldı ${counts.failed} · engellendi ${counts.blocked} · atlandı ${counts.skipped} · sonuçsuz ${counts.inconclusive} · teknik hata ${counts.error} · iptal ${counts.cancelled}${counts.open > 0 ? ` · açık ${counts.open}` : ''}`;
}

function resultText(result: TestResult | null): string {
  return result === null ? 'yok (bitmedi)' : `${result} (${RESULT_LABEL[result]})`;
}

function caseLine(testCase: TestCase): string {
  const verification = testCase.verification
    ? ` · yineleme: ${testCase.verification.classification}/${testCase.verification.reproducibility}`
    : testCase.result === 'failed'
      ? ' · doğrulanmadı (test.verify çalıştırılmadı)'
      : '';
  return `- #${testCase.index + 1} "${clip(testCase.title, 120)}" [${testCase.id}] → ${resultText(testCase.result)}${testCase.resultReason ? ` — ${clip(testCase.resultReason, 200)}` : ''}${verification}`;
}

/** Most tests, and the longest sentence per field, of a run record handed to the manager. */
const RECORD_CASES_MAX = 30;
const RECORD_FIELD_MAX = 700;

/**
 * K-435: what Studio recorded while a delegated agent worked, for the agent that gave the job: it
 * writes the summary, and until now it saw the expert's sentence only. A test that did not pass
 * carries what was seen, why, and the question to the product; a passed one its title.
 */
export function delegatedRecord(records: { run: TestRun; cases: TestCase[] }[]): string {
  if (records.length === 0) return '';
  const lines = [
    '',
    '[Studio kaydı] Özetini bununla yaz; yukarıdaki yanıt bir testte bununla çelişiyorsa kayıt geçerlidir.',
  ];
  for (const { run, cases } of records) {
    lines.push(`Koşu "${clip(run.title, 120)}" [${run.id}]: ${countsLine(run.counts)}`);
    for (const c of cases.slice(0, RECORD_CASES_MAX)) {
      lines.push(`- "${clip(c.title, 160)}" → ${resultText(c.result)}`);
      if (c.result === 'passed') continue;
      for (const [label, text] of [
        ['Görülen', c.actual],
        ['Neden', c.resultReason],
        ['Ürüne sorulacak', c.productQuestion],
      ] as const)
        if (text) lines.push(`  ${label}: ${clip(text, RECORD_FIELD_MAX)}`);
    }
    if (cases.length > RECORD_CASES_MAX)
      lines.push(`- … ${cases.length - RECORD_CASES_MAX} test daha (raporda)`);
  }
  return lines.join('\n');
}

function runHeader(run: TestRun): string[] {
  return [
    `Ortam: ${run.environment.name} (${run.environment.baseUrl}) · tür ${run.environment.kind} · yazma izni ${run.environment.allowWrites ? 'VAR' : 'YOK (yalnız okuma)'}`,
    `Tarayıcı: ${run.browser.viewport.width}×${run.browser.viewport.height}${run.browser.mobile ? ' · mobil' : ''}`,
    `Tavanlar: ${run.limits.maxSteps} adım, ${duration(run.limits.maxDurationMs)}`,
  ];
}

/* ------------------------------------------------------------------ input shapes */

/**
 * The provider turns each shape into JSON Schema; `Json` (a custom check) cannot be converted,
 * so free JSON fields are declared `unknown` here and checked with the contract schema inside
 * the tool.
 */
const HttpRequestInput = HttpRequestSpec.extend({
  json: z.unknown().optional().describe('JSON gövde (herhangi bir JSON değeri)'),
});

const ApiAssertionInput = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('status'), expected: z.number().int().min(100).max(599) }),
  z.strictObject({
    type: z.literal('status_in'),
    expected: z.array(z.number().int().min(100).max(599)).min(1).max(10),
  }),
  z.strictObject({ type: z.literal('field_exists'), path: z.string().max(200) }),
  z.strictObject({ type: z.literal('field_absent'), path: z.string().max(200) }),
  z.strictObject({
    type: z.literal('field_equals'),
    path: z.string().max(200),
    expected: z.unknown().describe('Beklenen JSON değeri'),
  }),
  z.strictObject({
    type: z.literal('field_type'),
    path: z.string().max(200),
    expected: z.enum(['string', 'number', 'integer', 'boolean', 'array', 'object', 'null']),
  }),
  z.strictObject({
    type: z.literal('array_length'),
    path: z.string().max(200),
    expected: z.number().int().min(0),
    compare: z.enum(['eq', 'gte', 'lte']).optional(),
  }),
  z.strictObject({
    type: z.literal('header'),
    name: z.string().max(100),
    expected: z.string().max(1000),
    match: z.enum(['equals', 'contains']).optional(),
  }),
  z.strictObject({ type: z.literal('response_time'), maxMs: z.number().int().min(1).max(60_000) }),
  z.strictObject({
    type: z.literal('schema'),
    schema: z.record(z.string(), z.unknown()).describe('Satır içi JSON Schema (2020-12)'),
  }),
  z.strictObject({ type: z.literal('openapi') }),
]);

const DefectInput = DefectReport.omit({
  reproducibility: true,
  evidenceIds: true,
  environment: true,
});

/** Most run-scoped skills one `run.start` takes (each one's full text goes into every expert's prompt). */
export const RUN_SKILLS_MAX = 5;

/**
 * K-385: what the agent adds for the reader of the report, the same in both modes. All optional
 * and wider than what is stored: the engine cuts them, a long sentence never refuses a test.
 */
const REPORT_FIELDS = {
  platform: z
    .string()
    .max(100)
    .optional()
    .describe(
      'begin / end: testin yürüdüğü yüzey: web | mobile_web | ios | android | api. Studio sürdüğün tarayıcıyı ya da cihazı kendisi bilir; çelişirse onunki yazılır.',
    ),
  testType: z
    .string()
    .max(60)
    .optional()
    .describe(
      'begin / end: testin raporda süzülen türü: functional | event (ölçüm / analitik olayı) | design (tasarım uygunluğu)',
    ),
  summary: z
    .string()
    .max(2000)
    .optional()
    .describe(
      'end: ne çıktığını söyleyen TEK kısa cümle (en çok 200 karakter), ör. "Fiyat boş gönderilince form uyarı vermeden kayboluyor.". Raporu açan ilk bunu okur; "geçti" / "kaldı" diye yineleme.',
    ),
  actual: z
    .string()
    .max(10_000)
    .optional()
    .describe('end: gerçekleşen: ekranda ya da yanıtta ne görüldü (en çok 2000 karakter)'),
  steps: z
    .union([z.array(z.string().max(4000)).max(100), z.string().max(20_000)])
    .optional()
    .describe(
      'end: ne yaptığın, en çok 12 kısa cümle, sırayla. Testi elle yineleyecek geliştirici okur: ekranda gördüğü adlarla yaz, araç / seçici / kod yazma.',
    ),
  productQuestion: z
    .string()
    .max(4000)
    .optional()
    .describe(
      'end: beklenti hiçbir kaynakta yoksa ürüne sorulacak TEK soru (en çok 500 karakter). `outcome: \'inconclusive\'` ile verilir; test raporda "Ürüne sorulacak" diye görünür.',
    ),
  appVersion: z
    .string()
    .max(200)
    .optional()
    .describe('end: denenen uygulamanın sürümü, biliyorsan (ör. "5.2.0 (812)")'),
};

/** K-385: the given report fields only, as `endCase` takes them. */
function reportInput(input: Record<string, unknown>): { report?: Record<string, unknown> } {
  const given = Object.keys(REPORT_FIELDS).filter((key) => input[key] !== undefined);
  return given.length > 0
    ? { report: Object.fromEntries(given.map((key) => [key, input[key]])) }
    : {};
}

/** Said once a test closed without the two fields every reader looks for; nothing is refused. */
function reportHint(testCase: TestCase): string[] {
  const missing = [
    testCase.summary === undefined ? '`summary`' : null,
    testCase.steps === undefined ? '`steps`' : null,
  ].filter((name) => name !== null);
  return missing.length > 0
    ? [
        `Rapor: bu testte ${missing.join(' ve ')} yok; kayıt geçerli. Sonraki testleri kapatırken ver: raporu okuyan kişi sonucu ve adımları oradan okur.`,
      ]
    : [];
}

const SHAPES = {
  'run.start': {
    title: z.string().trim().min(1).max(200).describe('Koşunun kısa adı'),
    baseUrl: z.url().max(300).describe('Test ortamının adresi: http(s)://host[:port]'),
    viewport: Viewport.optional(),
    mobile: z.boolean().optional().describe('Dokunmatik + mobil kullanıcı ajanı'),
    skills: z
      .array(DefinitionName)
      .max(RUN_SKILLS_MAX)
      .optional()
      .describe(
        `Yalnız bu koşu için kullanılacak KAYITLI skill adları (liste, en çok ${RUN_SKILLS_MAX}), ör. ["form-validation"]. Ajana kalıcı atama yapılmaz; bu koşuda \`agent.run\` ile iş verilen yürütücü uzmanlara skill'in tam metni verilir. Uzmana zaten atanmış skill'i yazma.`,
      ),
  },
  'run.case': {
    action: z.enum(['begin', 'end', 'retract']),
    caseId: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .describe('retract: geri çekilecek, kapanmış ve sonucu failed olan testin kimliği'),
    title: z.string().trim().min(1).max(300).optional().describe('begin: testin adı'),
    kind: TestCase.shape.kind.optional().describe('begin: testin türü'),
    technique: TestCase.shape.technique.optional().describe('begin: test tekniği'),
    tags: z
      .array(z.string().max(40))
      .max(10)
      .optional()
      .describe(
        "begin: testin etiketleri (küçük harf, en çok 5). Güvenlik denetimi için ['security']: raporda ve test matrisinde Güvenlik olarak görünür ve süzülür. Türden ve teknikten bağımsızdır.",
      ),
    requirement: z
      .string()
      .max(1000)
      .optional()
      .describe('begin: beklenen sonucun dayanağı (gereksinim, sözleşme, kullanıcı yanıtı)'),
    expected: z
      .string()
      .trim()
      .min(1)
      .max(2000)
      .optional()
      .describe(
        'begin: beklenen sonucun kendisi, cümle olarak (görev metnine gönderme değil; test koşulamasa da yazılır)',
      ),
    scenarioId: z
      .string()
      .trim()
      .min(1)
      .max(40)
      .optional()
      .describe(
        'begin: konuşmada gönderilmiş bir test planı varsa bu testin yürüttüğü plan senaryosunun kimliği (ör. "S3"). Plan yoksa verme.',
      ),
    requirementIds: z
      .array(z.string().trim().min(1).max(40))
      .max(20)
      .optional()
      .describe(
        'begin: bu testin doğruladığı plan gereksinimlerinin kimlikleri (ör. ["R1"]). Yalnız planda geçen kimlikler; uydurma.',
      ),
    outcome: z
      .enum(['blocked', 'skipped', 'inconclusive'])
      .optional()
      .describe('end: yalnız test yürütülemediyse; aksi hâlde verme'),
    reason: z
      .string()
      .trim()
      .min(1)
      .max(2000)
      .optional()
      .describe(
        'end: outcome gerekçesi · retract: testte neyin yanlış olduğu (20–1000 karakter, zorunlu)',
      ),
    ...REPORT_FIELDS,
  },
  'run.finish': {
    summary: z
      .string()
      .trim()
      .min(1)
      .max(8000)
      .describe('Kısa sonuç özeti; sayı ve sonuç yazma, onları sunucu ekler'),
    criteria: z
      .array(
        z.object({
          id: z.string().trim().min(1).max(30),
          tests: z.array(z.string().trim().min(1).max(300)).min(1).max(20),
        }),
      )
      .max(60)
      .optional()
      .describe(
        'Göreve kabul kriteri verildiyse: kriter → onu sınayan testler (ör. { id: "C2", tests: ["F3", "F4"] }). Testi açarken requirementIds verdiysen gerekmez.',
      ),
    untestable: z
      .array(
        z.object({
          id: z.string().trim().min(1).max(30),
          reason: z.string().trim().min(10).max(600),
        }),
      )
      .max(60)
      .optional()
      .describe('Sınayamadığın kabul kriterleri ve nedeni (en az 10 karakter)'),
    boundaryTests: z
      .array(z.string().trim().min(1).max(300))
      .max(20)
      .optional()
      .describe(
        'Yaptığın geçersiz girdi / sınır değeri testlerinin adları (testi run.case ile technique: negative ya da boundary açtıysan gerekmez)',
      ),
    noBoundaryTest: z
      .string()
      .trim()
      .min(10)
      .max(600)
      .optional()
      .describe('Hiç geçersiz girdi / sınır testi yapılamadıysa nedeni (en az 10 karakter)'),
  },
  'browser.open': {
    url: z.string().min(1).max(2000).describe('Mutlak adres ya da ortam adresine göre yol'),
  },
  'browser.observe': {
    scope: Target.optional().describe('Yalnız bu öğenin altını gözle (büyük sayfalarda)'),
    include: z
      .array(z.enum(['console', 'network', 'forms']))
      .max(3)
      .optional()
      .describe('Verilmezse üçü de'),
    maxChars: z.number().int().min(1000).max(30_000).optional(),
  },
  'browser.act': { action: BrowserAction },
  'browser.assert': {
    description: z.string().trim().min(1).max(500).describe('Neyin doğrulandığı'),
    assertion: UiAssertionSpec,
  },
  'browser.screenshot': {
    title: z.string().trim().min(1).max(200),
    fullPage: z.boolean().optional(),
  },
  'browser.close': {},
  'http.request': {
    description: z.string().trim().min(1).max(500).describe('İsteğin amacı'),
    request: HttpRequestInput,
    assertions: z.array(ApiAssertionInput).max(20).optional(),
  },
  'http.openapi': {
    url: z.string().min(1).max(2000).optional().describe('Belgenin adresi (ortam içinde)'),
    document: z.string().min(1).max(2_000_000).optional().describe('Belgenin JSON/YAML metni'),
  },
  'test.compare': {
    description: z.string().trim().min(1).max(500),
    ui: z.strictObject({
      target: Target,
      read: z.enum(['text', 'value', 'count', 'state']),
      name: z.string().max(60).optional().describe('read: state için durum/öznitelik adı'),
    }),
    api: z.strictObject({
      stepId: z.string().min(1).max(64).describe('http.request sonucundaki HTTP adım kimliği'),
      path: z
        .string()
        .max(200)
        .describe('Yanıt gövdesinde alan yolu: a.b[0].c; dizinin öğe sayısı için items.length'),
    }),
    match: z.enum(['equals', 'contains']).optional(),
  },
  'test.verify': {
    caseId: z.string().min(1).max(64).describe('Kapanmış, başarısız testin kimliği'),
    attempts: z.number().int().min(1).max(5).optional().describe('Yineleme sayısı (varsayılan 3)'),
    allowSideEffects: z
      .boolean()
      .optional()
      .describe('Yalnız kullanıcı veri değişikliğine açıkça izin verdiyse true'),
    defect: DefectInput.optional().describe(
      'İKİNCİ çağrı: sınıf product_defect çıktıktan sonra hata kaydı. Verilirse yineleme yapılmaz.',
    ),
  },
  'test.judgement': {
    description: z.string().trim().min(1).max(500).describe('Neyin değerlendirildiği'),
    verdict: z.enum(['acceptable', 'concern', 'unclear']),
    reasoning: z.string().trim().min(1).max(2000),
  },
} satisfies Partial<Record<StudioTool, Record<string, z.ZodType>>>;

/**
 * K-330 (`STUDIO_GUARDS=off`, skill mode): the run tools take the agent's own verdict. Only
 * `run.case` and `run.finish` change; every other tool keeps its shape.
 */
const SKILL_MODE_SHAPES = {
  'run.case': {
    ...SHAPES['run.case'],
    action: z.enum(['begin', 'end', 'retract', 'check']),
    check: z
      .object({
        description: z
          .string()
          .trim()
          .min(1)
          .max(500)
          .describe('Neyin doğrulandığı (ör. "giriş sonrası kullanıcı menüsü görünür")'),
        source: z
          .enum(['evaluate', 'network', 'screen'])
          .optional()
          .describe(
            'Hangi ölçüm: evaluate = son browser_evaluate, network = son browser_network_requests, screen = mobil testte son mobile_list_elements_on_screen (yalnız contains / notContains). Verilmezse bu testteki en son ölçüm.',
          ),
        browser: z
          .enum(['desktop', 'mobile'])
          .optional()
          .describe(
            'Ölçümü alan tarayıcı: desktop = `playwright`, mobile = `playwright-mobil`. Bu testte iki tarayıcıyla da ölçtüysen ver.',
          ),
        equals: z
          .union([z.boolean(), z.number(), z.string(), z.null()])
          .optional()
          .describe('evaluate: ölçümün döndürdüğü tek değer buna eşit olmalı (ör. true)'),
        contains: z
          .string()
          .min(1)
          .max(500)
          .optional()
          .describe('Ölçümün çıktısında bu metin olmalı (ör. ağ satırı "/api/login => [200]")'),
        notContains: z
          .string()
          .min(1)
          .max(500)
          .optional()
          .describe('Ölçümün çıktısında bu metin olmamalı'),
      })
      .optional()
      .describe(
        'check: az önce Playwright MCP ile aldığın ölçümü sayılan doğrulamaya çevirir. `equals`, `contains`, `notContains` içinden TAM BİRİ verilir.',
      ),
    outcome: z
      .enum(['passed', 'failed', 'blocked', 'skipped', 'inconclusive'])
      .optional()
      .describe(
        'end: testin SENİN kararın (passed | failed | blocked | skipped | inconclusive). Gerekçeni ve kanıtını `reason`a yaz.',
      ),
    reason: z
      .string()
      .trim()
      .min(1)
      .max(2000)
      .optional()
      .describe(
        'end: kararının gerekçesi ve kanıtı (ne gözlendi, hangi değer, hangi adım) · retract: testte neyin yanlış olduğu (20–1000 karakter)',
      ),
  },
  'run.finish': {
    summary: z
      .string()
      .trim()
      .min(1)
      .max(8000)
      .describe('Kısa sonuç özeti: ne test edildi, ne bulundu'),
    criteria: z
      .array(
        z.object({
          id: z.string().trim().min(1).max(30),
          tests: z.array(z.string().trim().min(1).max(300)).min(1).max(20),
        }),
      )
      .max(60)
      .optional()
      .describe(
        'Göreve kabul kriteri verildiyse: kriter → onu sınayan testler (ör. { id: "C2", tests: ["F3", "F4"] }). Testi açarken requirementIds verdiysen gerekmez.',
      ),
    untestable: z
      .array(
        z.object({
          id: z.string().trim().min(1).max(30),
          reason: z.string().trim().min(10).max(600),
        }),
      )
      .max(60)
      .optional()
      .describe('Sınayamadığın kabul kriterleri ve nedeni (en az 10 karakter)'),
    boundaryTests: z
      .array(z.string().trim().min(1).max(300))
      .max(20)
      .optional()
      .describe(
        'Yaptığın geçersiz girdi / sınır değeri testlerinin adları (testi run.case ile technique: negative ya da boundary açtıysan gerekmez)',
      ),
    noBoundaryTest: z
      .string()
      .trim()
      .min(10)
      .max(600)
      .optional()
      .describe('Hiç geçersiz girdi / sınır testi yapılamadıysa nedeni (en az 10 karakter)'),
    verdict: z
      .enum(['passed', 'failed', 'partial', 'inconclusive', 'blocked'])
      .optional()
      .describe(
        'Koşu için SENİN kararın: passed (hepsi geçti), failed (en az biri kaldı), partial (bir kısmı geçti, bir kısmı yürütülemedi ya da belirsiz), inconclusive, blocked. Verilmezse testlerin kararlarından türetilir (geri çekilen testler sayılmaz).',
      ),
    notes: z
      .string()
      .trim()
      .min(1)
      .max(8000)
      .optional()
      .describe('Kararın notları: bulgular, varsayımlar, yürütülemeyenler'),
    evidenceRefs: z
      .array(z.string().trim().min(1).max(300))
      .max(50)
      .optional()
      .describe('Kararın dayandığı kanıtlar: kanıt kimliği, out/ dosyası, adres'),
  },
} satisfies Partial<Record<StudioTool, Record<string, z.ZodType>>>;

type ExecutionToolId = keyof typeof SHAPES;
type InputOf<K extends ExecutionToolId> = z.infer<z.ZodObject<(typeof SHAPES)[K]>>;
type SkillModeInput<K extends keyof typeof SKILL_MODE_SHAPES> = z.infer<
  z.ZodObject<(typeof SKILL_MODE_SHAPES)[K]>
>;

const DESCRIPTIONS: Record<ExecutionToolId, string> = {
  'run.start':
    'Test koşusu açar: ortamı doğrular (adres kayıtlı ve onaylı bir ortama ait olmalı), tarayıcı ayarını ve tavanları sabitler. Konuşmada aynı anda tek canlı koşu olur; zaten varsa o koşu döner. Ortam onaylı değilse reddedilir ve ne yapılacağı söylenir. `skills` (kayıtlı skill adları listesi) verilirse o skill\'ler YALNIZ BU KOŞU için geçerli olur: ajana kalıcı atama yapılmadan, bu koşuda `agent.run` ile iş verdiğin ve yürütme aracı taşıyan her uzmana tam metniyle verilir ve koşu kaydına yazılır. Bu konuşmada yeni kaydedilmiş bir skill\'i "şu testte kullan" isteği böyle karşılanır. Skill kayıtlı, geçerli ve arşiv dışı olmalıdır (taslak kullanılamaz); zaten açık bir koşuya sonradan skill eklenemez.',
  'run.case':
    'Koşuda bir testi açar (`action: \'begin\'` + `title`, `kind`, `technique`, `expected`, varsa `requirement`; konuşmada gönderilmiş bir test planı varsa testin yürüttüğü senaryonun `scenarioId` değeri ve doğruladığı gereksinimlerin `requirementIds` listesi: rapordaki gereksinim → senaryo → doğrulama → kanıt izi bunlardan kurulur, planda olmayan kimlik yazma) ya da açık testi kapatır (`action: \'end\'`). Kapanışta sonucu SUNUCU deterministik doğrulamalardan türetir: "geçti" ya da "kaldı" bildiremezsin. Test yürütülemediyse `outcome` (`blocked` | `skipped` | `inconclusive`) ve `reason` ver. Her kapanışta raporun okuru için `summary` (tek cümle) ve `steps` (ne yaptın), geçmeyen testte ayrıca `actual` ver; beklenti hiçbir kaynakta yoksa `inconclusive` + `productQuestion`. Bunlar yalnız okunur, sonucu değiştirmez. `expected` gereksinimden, sözleşmeden ya da kullanıcıdan gelir; testi geçirmek için değiştirilmez. Beklentinin KENDİSİNİ yaz ("görev metnindeki T12 beklentisi" gibi gönderme yazma: raporu açan kişi görev metnini görmez); test koşulamayacak olsa da yazılır. `action: \'retract\'` (+ `caseId`, `reason`): kapanmış ve `failed` çıkmış bir testi, başarısızlığın nedeni ürün değil SENİN yanlış kurduğun beklentiyse geri çeker; sonuç `inconclusive` (sınıf `test_error`) olur, doğrulamalar ve kanıt kayıtta kalır. Gerekçe testte neyin yanlış olduğunu söylemelidir; işine gelmeyen bir başarısızlık geri çekilmez, "geçti" yapılamaz ve bir test en çok bir kez geri çekilir.',
  'run.finish':
    'Koşuyu kapatır: açık testleri ve tarayıcıyı kapatır, özeti kaydeder. Sunucunun türettiği koşu sonucunu ve sayıları döndürür; yanıtında yalnız bunları bildirirsin.',

  'browser.open':
    'Koşunun yalıtık tarayıcısında bir sayfa açar ve adres, başlık, görünür uyarıları döndürür. Yalnız ortamın izinli adreslerine gidilir.',
  'browser.observe':
    'Sayfanın o anki durumunu okur: ARIA anlık görüntüsü (YAML), adres, başlık, görünür uyarılar, form alanları (etiket, tür, zorunluluk, kısıtlar), konsol hataları, başarısız ağ istekleri. Her eylemden ÖNCE gözle: bulucuları gördüğün rol ve adlara göre yaz.',
  'browser.act':
    'Sayfada tek bir eylem yapar (`action` nesnesi: goto, click, fill, select, check, uncheck, press, hover, scroll, wait, reload, back, dialog, upload, viewport, switch_page). Bulucu önceliği: rol + ad, etiket, test kimliği, metin; `css` son çaredir. Gizli değer `{{secret:AD}}` olarak yazılır. Öğe bulunamazsa adaylarla birlikte hata döner; bu teknik sorundur, ürün hatası değildir.',
  'browser.assert':
    'Sayfa durumunu deterministik doğrular (`assertion`: visible, hidden, enabled, disabled, text, value, url, title, count, state). Sonucu sunucu ölçer ve ekran görüntüsü kanıtı alır. Test sonucunu yalnız bu tür doğrulamalar belirler.',
  'browser.screenshot': 'Sayfanın ekran görüntüsünü kanıt olarak kaydeder; kanıt kimliği döner.',
  'browser.close':
    'Tarayıcı bağlamını kapatır ve iz kaydını saklar. Koşu açık kalır (HTTP testleri sürebilir).',
  'http.request':
    'Ortamın izinli adreslerine gerçek HTTP isteği gönderir; `assertions` verilirse yanıtı deterministik doğrular (status, status_in, field_exists, field_absent, field_equals, field_type, array_length, header, response_time, schema, openapi). Durum, süre, maskeli başlıklar, kesilmiş gövde ve `test.compare` için HTTP adım kimliği döner. Gizli değer `{{secret:AD}}`, önceki yanıttan çıkarılan değer `{{var:ad}}` olarak yazılır. GET/HEAD/OPTIONS dışı istek veri değiştirir. `useBrowserSession: true`: istek tarayıcıda giriş yapmış kullanıcının kimliğiyle gider (o kökenin çerezleri ve uygulamanın o kökene son gönderdiği `Authorization: Bearer` başlığı); değer sana gösterilmez, sonuç yalnız "oturum kimliği kullanıldı (köken)" der. 401 gelirse tarayıcıdaki daha yeni belirteçle bir kez yeniden denenir. Üretim ortamında kullanılamaz.',
  'http.openapi':
    'OpenAPI belgesini yükler (`url` ya da `document`, yalnız biri) ve işlemleri listeler. Sonraki `openapi` türündeki doğrulamalar bu belgeyi kullanır.',
  'test.compare':
    "Sayfadaki bir değeri (`ui`) aynı koşudaki bir `http.request` yanıtının alanıyla (`api.stepId`, `api.path`) karşılaştırır. İki değeri de sunucu okur; deterministik doğrulama olarak kaydedilir. Sayfadaki öğe sayısını (`read: 'count'`) bir listenin uzunluğuyla karşılaştırmak için yol `items.length` biçiminde verilir.",
  'test.verify':
    'Başarısız (failed) bir testi kayıtlı adımlarıyla yeni bir tarayıcı bağlamında, modelsiz yineler ve tekrarlanabilirliği ölçer. İki aşamalıdır: (1) `caseId` (+ `attempts`, `allowSideEffects`) ile çağır; sınıf döner: `product_defect`, `flaky`, `technical` ya da `inconclusive`. (2) Sınıf `product_defect` ise aynı `caseId` ve `defect` (başlık, açıklama, ön koşullar, adımlar, beklenen, gerçekleşen) ile YENİDEN çağır: hata kaydı oluşur; tekrarlanabilirliği, kanıtı ve ortamı sunucu ekler. Başka sınıfta `defect` reddedilir. Doğrulanmamış başarısızlığa "ürün hatası" deme.',
  'test.judgement':
    'Deterministik ölçülemeyen bir gözlemi (ör. metnin anlaşılırlığı, görsel düzen) model değerlendirmesi olarak kaydeder. Testi "geçti" yapmaz; raporda ölçümden ayrı gösterilir.',
};

/** K-330 (skill mode): the descriptions of the tools whose shape changes. */
const SKILL_MODE_DESCRIPTIONS: Record<keyof typeof SKILL_MODE_SHAPES, string> = {
  'run.case':
    "Studio'nun koşu kaydında bir testi açar (`action: 'begin'` + `title`, `kind`, `technique`, `expected`; plan varsa `scenarioId`, `requirementIds`) ya da açık testi kapatır (`action: 'end'`). Skill kipinde testin sonucu SENİN KARARINDIR: kapanışta `outcome` (`passed` | `failed` | `blocked` | `skipped` | `inconclusive`) ve `reason` (gerekçe ve kanıt) ver. Kayıtta \"ajan kararı\" olarak gösterilir; doğrulaması olmayan `passed` için raporda 'ölçülmüş doğrulama yok' uyarısı çıkar; bu yüzden ölç. ÖLÇÜLEN DOĞRULAMA (`action: 'check'` + `check`): beklenen sonucu Playwright MCP ile ölç (`browser_evaluate` tek bir boolean ya da değer döndürsün; ağ için `browser_network_requests`), sonucu gör, SONRAKİ çağrıda `check` ile bağla (`equals` | `contains` | `notContains`). Sunucu, kaydettiği araç çıktısını beklenenle karşılaştırır ve sayılan doğrulama olarak yazar; senin beyanın değil, ölçümün sayılır. MOBİL TESTTE ölçüm `mobile_list_elements_on_screen` çıktısıdır (`source: 'screen'`, yalnız `contains` | `notContains`): ekranı listele, sonucu gör, sonraki çağrıda `check` ile bağla. Ölçümle doğrulamayı aynı anda (paralel) çağırma. `outcome` vermezsen sonuç doğrulamalardan türetilir (sunucu kararı). RAPOR ALANLARI: her kapanışta `summary` (tek cümle) ve `steps` (ne yaptın, en çok 12 kısa cümle), geçmeyen testte ayrıca `actual` ver; beklenti hiçbir kaynakta yoksa `inconclusive` + `productQuestion`. Raporu açan kişi ve geliştirici bunları okur. `expected` beklentinin KENDİSİDİR, görev metninden aynen ('görev metnindeki T12 beklentisi' gibi gönderme yazma; test koşulamasa da yazılır). `action: 'retract'` (+ `caseId`, `reason`): yanlış kurduğun testi geri çeker; geri çekilen test koşu kararına sayılmaz.",
  'run.finish':
    'Koşuyu kapatır: açık testleri ve tarayıcıyı kapatır, özeti kaydeder. Skill kipinde koşunun kararı SENİNDİR: `verdict` (`passed` | `failed` | `partial` | `inconclusive` | `blocked`), `notes` ve `evidenceRefs` ver. Verilmezse testlerin kararlarından türetilir (geri çekilenler sayılmaz). Kayıtta "ajan kararı" olarak gösterilir.',
};

/**
 * K-325: what a `useBrowserSession` request took from the browser session, in facts only. The
 * value is never in the result: the agent learns that the session's identity was used, where.
 */
function browserSessionLines(use: BrowserSessionUse): string[] {
  const origin = oneLine(clip(use.origin, 200));
  const lines: string[] = [];
  if (use.authorization || use.cookies) {
    const what =
      use.authorization && use.cookies
        ? 'belirteç + çerez'
        : use.authorization
          ? 'belirteç'
          : 'çerez';
    lines.push(
      `Oturum kimliği kullanıldı (${origin}; ${what}). Değer sunucuda kalır, sana gösterilmez: isteme, yazma.`,
    );
  } else
    lines.push(
      `Tarayıcı oturumunda ${origin} için kimlik yok (ne çerez ne uygulamanın gönderdiği belirteç). Önce tarayıcıyla giriş yap ve uygulamanın bu API'yi çağırdığı bir sayfayı aç; sonra yeniden gönder. Kullanıcıdan belirteç isteme.`,
    );
  if (use.refresh === 'refreshed')
    lines.push(
      'İlk deneme 401 aldı; tarayıcıdaki daha yeni belirteçle bir kez yeniden gönderildi.',
    );
  if (use.refresh === 'no_newer')
    lines.push(
      '401: tarayıcı oturumunun belirteci reddedildi ve tarayıcıda daha yeni belirteç yok; istek yeniden gönderilmedi. Bu tek başına ürün hatası kanıtı değildir (oturumun süresi dolmuş olabilir): tarayıcıda sayfayı yenileyip ya da yeniden giriş yapıp bir kez daha dene; yine olmazsa testi `blocked` olarak kapat.',
    );
  return lines;
}

/* ------------------------------------------------------------------ builder */

export const EXECUTION_TOOL_IDS = Object.keys(SHAPES) as ExecutionToolId[];

function issuesText(error: z.ZodError): string {
  return error.issues
    .slice(0, 12)
    .map((issue) => `- ${issue.path.join('.') || '(girdi)'}: ${issue.message}`)
    .join('\n');
}

/** Models sometimes send a nested object as JSON text: read it as the object it is. */
function unwrapJsonText(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...args };
  for (const [key, value] of Object.entries(out)) {
    if (typeof value !== 'string' || !/^\s*[[{]/.test(value)) continue;
    if (key === 'document') continue;
    try {
      out[key] = JSON.parse(value);
    } catch {
      /* stays text; validation reports it */
    }
  }
  return out;
}

/**
 * The execution tools of one agent run. Only called when an execution engine is wired; the
 * caller offers each tool only if the agent's definition lists it.
 */
export function buildRunTools(
  context: ToolRunContext,
  execution: RunTools,
  skills: Pick<SkillCatalog, 'get'>,
): Record<ExecutionToolId, () => ToolSpec> {
  const { conversationId, sink, origin } = context;
  /** FAZ 8 (K-258): a graph task's agent works in the task's own run, not the conversation's. */
  const graph = context.graphTask ?? null;
  const caller: RunCaller = {
    graph,
    conversationId,
    agentId: context.agentId,
    agent: origin.agent,
    // Read when a tool is called: the skills are settled once the prompt was built.
    get skills() {
      return origin.skills();
    },
    // The run belongs to the top-level agent run: it ends when that one ends, not when a
    // delegated expert has finished its part. FAZ 8 (K-265): inside a graph task the task's own
    // agent run is that top (not the orchestrator whose graph it is).
    agentRunId: graph?.taskAgentRunId ?? context.rootRunId,
    // This agent run itself: the engine lets only the run's owner close it (D-01).
    runId: context.runId,
    messageId: context.messageId,
    signal: context.signal,
  };
  const delegated = context.depth > 0;
  /** K-330: guards off = skill mode (the agent's own verdict). */
  const skillMode = context.guards === 'off';
  const tail = (envelope: Parameters<typeof envelopeTail>[0]): string =>
    envelopeTail(envelope, context.instructionMarker);
  /** A run started outside a conversation has no `active()` lookup: remembered here. */
  let ownRunId: string | null = null;

  const liveRunId = (): string | null =>
    conversationId !== null || graph !== null
      ? (execution.activeFor({ conversationId, graph })?.id ?? null)
      : ownRunId;
  /** The caller's existing live run (the task's own one inside a graph task). */
  const existingRun = (): TestRun | null =>
    conversationId !== null || graph !== null
      ? execution.activeFor({ conversationId, graph })
      : null;

  const explain = (err: unknown): ToolResult => {
    if (err instanceof ExecutionRefusal)
      return fail(
        refusalText(err, { delegated, graphTask: graph !== null }),
        refusalCode(err.code),
      );
    if (context.signal.aborted)
      return fail('Çalıştırma durduruldu; araç tamamlanmadı.', 'cancelled');
    return fail(
      `Araç teknik bir hata verdi: ${redact(err instanceof Error ? err.message : String(err), 400)}\nBu bir ürün hatası değildir ve hiçbir test sonucu sayılmaz. Bir kez yeniden dene; yinelenirse yürütülemediğini açıkça bildir.`,
      'technical_error',
    );
  };

  function define<K extends ExecutionToolId>(
    id: K,
    summarize: (args: Record<string, unknown>) => string,
    run: (input: InputOf<K>) => Promise<ToolResult>,
    options: {
      /** Reshapes the raw input before validation. */
      prepare?: (args: Record<string, unknown>) => Record<string, unknown>;
      /** A refusal that deserves a clearer text than a schema error. */
      refuse?: (args: Record<string, unknown>) => string | null;
    } = {},
  ): () => ToolSpec {
    // K-330: skill mode changes `run.case` and `run.finish` only.
    const skillShape = skillMode && Object.hasOwn(SKILL_MODE_SHAPES, id);
    const shape: Record<string, z.ZodType> = skillShape
      ? SKILL_MODE_SHAPES[id as keyof typeof SKILL_MODE_SHAPES]
      : SHAPES[id];
    const schema = z.object(shape);
    return () => ({
      id,
      description: skillShape
        ? SKILL_MODE_DESCRIPTIONS[id as keyof typeof SKILL_MODE_DESCRIPTIONS]
        : DESCRIPTIONS[id],
      input: shape,
      summarize: (args) => clip(summarize(args), 280),
      run: async (args) => {
        const raw = unwrapJsonText(args);
        const refused = options.refuse?.(raw) ?? null;
        if (refused !== null) return invalid(refused);
        const parsed = schema.safeParse(options.prepare ? options.prepare(raw) : raw);
        if (!parsed.success)
          return invalid(
            `Girdi geçersiz; araç çalıştırılmadı.\n${issuesText(parsed.error)}\nGirdiyi düzeltip yeniden çağır.`,
          );
        try {
          return await run(parsed.data as unknown as InputOf<K>);
        } catch (err) {
          return explain(err);
        }
      },
    });
  }

  /** Runs `body` against the live run, or says that there is none. */
  const inRun = async (body: (runId: string) => Promise<ToolResult>): Promise<ToolResult> => {
    const runId = liveRunId();
    return runId === null
      ? fail(delegated ? NO_RUN_DELEGATED : NO_RUN, 'no_live_run')
      : body(runId);
  };

  const text = (value: unknown, max = 80): string =>
    typeof value === 'string' ? clip(value, max) : '';

  return {
    'run.start': define(
      'run.start',
      (args) => `koşu: ${text(args.title)} · ${text(args.baseUrl, 120)}`,
      async (input) => {
        const joinedText = (run: TestRun): string =>
          (
            [
              `${graph !== null ? 'Bu görevin zaten canlı bir koşusu var' : 'Bu konuşmada zaten canlı bir koşu var'}; yenisi AÇILMADI, bu koşu kullanılacak: ${run.id} · "${clip(run.title, 120)}" · durum ${run.state}`,
              ...runHeader(run),
              `Şu ana kadar: ${countsLine(run.counts)}`,
              run.environment.baseUrl.replace(/\/+$/, '') !== input.baseUrl.replace(/\/+$/, '')
                ? `DİKKAT: istediğin adres (${input.baseUrl}) bu koşunun ortamından farklı. Koşu kendi ortamında kalır; başka ortam için önce bu koşu \`run.finish\` ile kapatılmalı.`
                : '',
              "Testlerini `run.case` (`action: 'begin'`) ile bu koşuya ekle.",
            ] as string[]
          )
            .filter(Boolean)
            .join('\n');
        const wanted = [...new Set(input.skills ?? [])];
        const joined = (run: TestRun): ToolResult => {
          const base = joinedText(run);
          return ok(
            wanted.length > 0
              ? `${base}\nDİKKAT: \`skills\` (${wanted.join(', ')}) bu koşuya EKLENMEDİ: koşuya özel skill yalnız koşu açılırken verilir. Bu skill'lerin bu koşuda kullanıldığını söyleme; gerekiyorsa koşuyu \`run.finish\` ile kapatıp \`skills\` ile yeniden aç.`
              : base,
          );
        };
        const existing = existingRun();
        if (existing) return joined(existing);
        const scoped: { name: string; version: string | null; revision: number }[] = [];
        if (wanted.length > 0) {
          if (context.depth > 0 || conversationId === null)
            return invalid(
              'Koşu AÇILMADI: `skills` yalnız konuşmayı yürüten ajanın açtığı koşuda verilebilir (koşuya özel skill, o koşuda iş verilen uzmanlara dağıtılır). `skills` olmadan yeniden çağır ya da koşuyu konuşmadaki ajan açsın.',
            );
          const problems: string[] = [];
          for (const name of wanted) {
            const skill = skills.get(name);
            if (!skill)
              problems.push(
                `"${name}": bu adla KAYITLI bir skill yok (taslak kaydedilmeden kullanılamaz; \`skill.list\` ile bak)`,
              );
            else if (!skill.valid)
              problems.push(`"${name}": skill geçersiz (doğrulama hatası var)`);
            else if (skill.archived) problems.push(`"${name}": skill arşivde`);
            else
              scoped.push({
                name,
                version: skill.summary.version ?? null,
                revision: skill.revision,
              });
          }
          if (problems.length > 0)
            return invalid(
              `Koşu AÇILMADI: \`skills\` içindeki her ad kayıtlı, geçerli ve arşiv dışı bir skill olmalı.\n${problems.map((line) => `- ${line}`).join('\n')}\nDüzeltip yeniden çağır; skill kullanılmış gibi davranma.`,
            );
        }
        const own = origin.skills();
        let run: TestRun;
        try {
          ({ run } = await execution.start(
            {
              title: input.title,
              task: origin.task.slice(0, 20_000),
              baseUrl: input.baseUrl,
              ...(input.viewport !== undefined ? { viewport: input.viewport } : {}),
              ...(input.mobile !== undefined ? { mobile: input.mobile } : {}),
              skills: [
                ...own,
                // Run-scoped: carried by no single agent (`agentId: null` in the run record).
                ...scoped
                  .filter((skill) => !own.some((mine) => mine.name === skill.name))
                  .map((skill) => ({ ...skill, agentId: null })),
              ],
              agent: origin.agent,
            },
            caller,
          ));
        } catch (err) {
          const raced =
            err instanceof ExecutionRefusal && err.code === 'run_exists' ? existingRun() : null;
          if (raced) return joined(raced);
          // The run exists (recorded as failed in `preparing`): the conversation shows its card.
          if (
            err instanceof ExecutionRefusal &&
            err.code === 'environment_unreachable' &&
            typeof err.details.runId === 'string'
          )
            sink.addPart({ type: 'test_run', testRunId: err.details.runId });
          throw err;
        }
        ownRunId = run.id;
        context.runSkills.set(
          run.id,
          scoped.map((skill) => skill.name),
        );
        sink.addPart({ type: 'test_run', testRunId: run.id });
        return ok(
          [
            `Koşu açıldı: ${run.id} · "${clip(run.title, 120)}" · durum ${run.state}`,
            ...runHeader(run),
            ...(scoped.length > 0
              ? [
                  `Koşuya özel skill'ler: ${scoped.map((skill) => `${skill.name} (revizyon ${skill.revision})`).join(', ')}. Kalıcı atama YAPILMADI. Bu koşuda \`agent.run\` ile iş verdiğin, yürütme aracı taşıyan her uzmana tam metinleri verilir; her \`agent.run\` sonucu skill'in o ajana verilip verilmediğini söyler. Senin isteminde bu metin yok: içeriğe göre görev yazacaksan \`skill.read\` ile oku. Testleri kendin yürütürsen skill uygulanmış sayılmaz.`,
                ]
              : []),
            "Sıradaki: her test için `run.case` (`action: 'begin'`), sonra gözle → eylem → deterministik doğrulama → `run.case` (`action: 'end'`). Tüm testler bitince `run.finish`.",
          ].join('\n'),
        );
      },
    ),

    'run.case': define(
      'run.case',
      (args) =>
        args.action === 'begin'
          ? `test başlat: ${text(args.title, 120)}`
          : args.action === 'retract'
            ? `testi geri çek: ${text(args.caseId, 64)}`
            : `test bitir${args.outcome ? ` (${text(args.outcome, 20)})` : ''}`,
      (input) =>
        inRun(async (runId) => {
          if (input.action === 'retract') {
            const reason = input.reason ?? '';
            if (input.caseId === undefined || reason.length < 20 || reason.length > 1000)
              return invalid(
                'Girdi geçersiz; test geri çekilmedi. `action: \'retract\'` için `caseId` ve 20–1000 karakterlik `reason` zorunlu. Gerekçe testte NEYİN yanlış olduğunu söylemeli (ör. beklenen değerin hangi yanlış varsayıma dayandığı); "uygun değil" gibi bir gerekçe kabul edilmez.',
              );
            const { testCase, run } = await execution.retractCase(
              runId,
              input.caseId,
              reason,
              caller,
            );
            return ok(
              [
                `Test geri çekildi: ${testCase.id} · #${testCase.index + 1} "${clip(testCase.title, 120)}"`,
                `SUNUCUNUN YAZDIĞI SONUÇ: ${resultText(testCase.result)} · sınıf ${testCase.verification?.classification ?? 'yok'}`,
                `Gerekçe: ${clip(testCase.resultReason ?? '', 500)}`,
                'Başarısız doğrulamalar ve kanıt kayıtta duruyor; varsa hata kaydı silindi. Bu test "geçti" DEĞİLDİR ve ürün hakkında hüküm vermez.',
                `Koşu sayıları şimdi: ${countsLine(run.counts)}`,
                'Sıradaki: aynı davranış hâlâ sınanmalıysa beklentiyi dayanağıyla düzeltip YENİ bir test olarak çalıştır. Yanıtında bu testi "geri çekildi (test hatası)" diye bildir.',
              ].join('\n'),
            );
          }
          if (input.action === 'begin') {
            const missing = (['title', 'kind', 'technique', 'expected'] as const).filter(
              (key) => input[key] === undefined,
            );
            if (missing.length > 0)
              return invalid(
                `Girdi geçersiz; test açılmadı. \`action: 'begin'\` için zorunlu alan eksik: ${missing.join(', ')}. \`expected\` beklenen sonuçtur ve gereksinimden, sözleşmeden ya da kullanıcıdan gelmelidir.`,
              );
            if (isExpectationPlaceholder(input.expected) && tellPlaceholderOnce(runId))
              return invalid(
                `Test açılmadı: \`expected\` alanında beklentinin kendisi değil, yerini gösteren bir ifade var ("${clip(input.expected!, 120)}"). ${EXPECTATION_PLACEHOLDER_TEXT} Sonra \`run.case\` (\`action: 'begin'\`) çağrısını yinele. Bu uyarı koşuda bir kez yapılır; aynı türden bir ifadeyle yinelersen test açılır ama beklenen sonuç alanı raporda boş kalır.`,
              );
            const result = await execution.beginCase(
              runId,
              {
                title: input.title!,
                kind: input.kind!,
                technique: input.technique!,
                requirement: input.requirement?.trim() ? input.requirement.trim() : null,
                // Told once already: the test is not refused, the pointer is not kept.
                expected: isExpectationPlaceholder(input.expected) ? '' : input.expected!,
                ...(normalizeTags(input.tags).length > 0
                  ? { tags: normalizeTags(input.tags) }
                  : {}),
                ...(input.scenarioId !== undefined ? { scenarioId: input.scenarioId } : {}),
                ...(input.requirementIds !== undefined
                  ? { requirementIds: [...new Set(input.requirementIds)] }
                  : {}),
                platform: parsePlatform(input.platform),
                testType: parseTestType(input.testType),
              },
              caller,
            );
            const testCase = result.testCase;
            return ok(
              [
                `Test açıldı: ${testCase.id} · #${testCase.index + 1} "${clip(testCase.title, 120)}" (${testCase.kind}, ${testCase.technique})`,
                `Beklenen: ${clip(testCase.expected, 400)}`,
                ...((testCase.tags ?? []).length > 0
                  ? [`Etiket: ${(testCase.tags ?? []).join(', ')}`]
                  : []),
                testCase.requirement
                  ? `Dayanak: ${clip(testCase.requirement, 300)}`
                  : 'Dayanak verilmedi: beklenen sonuç bir gereksinime, sözleşmeye ya da kullanıcı yanıtına dayanmıyorsa bunu raporda "varsayım" olarak belirt.',
                ...(testCase.scenarioId || (testCase.requirementIds ?? []).length > 0
                  ? [
                      `Plan bağlantısı: ${[
                        testCase.scenarioId ? `senaryo ${testCase.scenarioId}` : null,
                        (testCase.requirementIds ?? []).length > 0
                          ? `gereksinim ${(testCase.requirementIds ?? []).join(', ')}`
                          : null,
                      ]
                        .filter((part) => part !== null)
                        .join(' · ')}`,
                    ]
                  : []),
                "Şimdi adımları yürüt ve beklenen sonucu deterministik doğrula; bitince `run.case` (`action: 'end'`).",
                tail(result),
              ].join('\n'),
            );
          }
          const skillInput = input as SkillModeInput<'run.case'>;
          if (skillInput.action === 'check') {
            // K-340: the last Playwright MCP measurement of the open case, judged by the server.
            const check = skillInput.check;
            if (check === undefined)
              return invalid(
                "Girdi geçersiz; doğrulama kaydedilmedi. `action: 'check'` için `check` zorunlu (`description` + `equals` | `contains` | `notContains`).",
              );
            const given = (['equals', 'contains', 'notContains'] as const).filter(
              (key) => check[key] !== undefined,
            );
            if (given.length !== 1)
              return invalid(
                'Girdi geçersiz; doğrulama kaydedilmedi. `equals`, `contains`, `notContains` içinden tam biri verilir.',
              );
            if (!execution.checkMeasured) return invalid('Bu sunucuda ölçülen doğrulama yok.');
            const expect =
              check.equals !== undefined
                ? { equals: check.equals }
                : check.contains !== undefined
                  ? { contains: check.contains }
                  : { notContains: check.notContains! };
            const { assertion, measured } = await execution.checkMeasured(
              runId,
              {
                description: check.description,
                ...(check.source !== undefined ? { source: check.source } : {}),
                ...(check.browser !== undefined ? { browser: check.browser } : {}),
                expect,
              },
              caller,
            );
            const verdictLine =
              assertion.status === 'passed'
                ? 'GEÇTİ'
                : assertion.status === 'failed'
                  ? 'KALDI'
                  : 'ÖLÇÜLEMEDİ';
            return ok(
              [
                `Ölçülen doğrulama kaydedildi: ${verdictLine} · "${clip(assertion.description, 200)}"`,
                `Bağlanan ölçüm (${measured.tool}${measured.browser === null ? '' : measured.browser === 'mobile' ? ', mobil tarayıcı' : ', masaüstü tarayıcısı'}): ${clip(measured.title, 300)}`,
                `Beklenen: ${clip(JSON.stringify(assertion.expected), 300)} · Ölçülen: ${clip(JSON.stringify(assertion.actual), 300)}`,
                ...(assertion.failureReason
                  ? [`Neden: ${clip(assertion.failureReason, 400)}`]
                  : []),
                'Bağlanan ölçüm doğrulamak istediğin ölçüm DEĞİLSE: ölçümü yeniden al, sonucunu gör, ayrı bir çağrıda yeniden doğrula.',
                "Sunucu bu doğrulamayı sayar: testi `outcome` vermeden kapatırsan (`action: 'end'`) sonuç bu doğrulamalardan türetilir.",
              ].join('\n'),
            );
          }
          // K-330: in skill mode `outcome` may be the agent's own passed / failed.
          const outcome = skillInput.outcome;
          if (outcome !== undefined && input.reason === undefined)
            return invalid(
              `Girdi geçersiz; test kapatılmadı. \`outcome: '${outcome}'\` gerekçesiz verilemez: \`reason\` ekle.`,
            );
          const result = await execution.endCase(
            runId,
            {
              ...(outcome !== undefined ? { outcome } : {}),
              ...(input.reason !== undefined ? { reason: input.reason } : {}),
              ...reportInput(input),
            },
            caller,
          );
          const testCase = result.testCase;
          if (skillMode && testCase.verdictSource === 'agent') {
            const agentLines = [
              `Test kapandı: ${testCase.id} · #${testCase.index + 1} "${clip(testCase.title, 120)}"`,
              `KARAR (ajan kararı): ${resultText(testCase.result)}`,
            ];
            if (testCase.resultReason)
              agentLines.push(`Gerekçe: ${clip(testCase.resultReason, 500)}`);
            agentLines.push(
              `Kayıt: ${testCase.counts.steps} adım · ${testCase.counts.assertions} doğrulama (geçen ${testCase.counts.passed}, kalan ${testCase.counts.failed})`,
              ...reportHint(testCase),
              tail(result),
            );
            return ok(agentLines.join('\n'));
          }
          const lines = [
            `Test kapandı: ${testCase.id} · #${testCase.index + 1} "${clip(testCase.title, 120)}"`,
            `SUNUCUNUN TÜRETTİĞİ SONUÇ: ${resultText(testCase.result)}`,
          ];
          if (testCase.resultReason) lines.push(`Gerekçe: ${clip(testCase.resultReason, 500)}`);
          lines.push(
            `Sayılar: ${testCase.counts.steps} adım · ${testCase.counts.assertions} doğrulama (geçen ${testCase.counts.passed}, kalan ${testCase.counts.failed})${testCase.hasSideEffects ? ' · yan etkili' : ''}`,
          );
          if (input.outcome !== undefined && testCase.result !== input.outcome)
            lines.push(
              `Bildirdiğin \`${input.outcome}\` uygulanmadı: sunucunun ölçtüğü doğrulamalar baskındır.`,
            );
          lines.push(
            'Bu test için yanıtında TAM OLARAK bu sonucu bildir; farklı bir sonuç yazamazsın.',
          );
          if (testCase.result === 'failed')
            lines.push(
              `Sıradaki: buna "ürün hatası" demeden önce \`test.verify\` (\`caseId\`: ${testCase.id}) ile başarısızlığı doğrula.`,
            );
          else if (testCase.result === 'inconclusive')
            lines.push(
              'Sonuçsuz: geçerli bir deterministik doğrulama yok ya da karar verilemedi. Bu test "geçti" sayılmaz.',
            );
          else if (testCase.result === 'error')
            lines.push(
              'Teknik hata: ürün hakkında hüküm yoktur. Nedeni raporda açıkça yaz; "kaldı" deme.',
            );
          lines.push(...reportHint(testCase), tail(result));
          return ok(lines.join('\n'));
        }),
      {
        // `passed` / `failed` are not an input: say so instead of a bare enum error. K-330: in
        // skill mode they are (the agent's own verdict); `error` / `cancelled` never are.
        refuse: (args) =>
          (skillMode
            ? ['error', 'cancelled'].includes(String(args.outcome))
            : ['passed', 'failed', 'error', 'cancelled'].includes(String(args.outcome))) ||
          'result' in args ||
          'status' in args
            ? 'Girdi reddedildi; test kapatılmadı. Test sonucunu ajan yazamaz: "geçti", "kaldı" ve "teknik hata" yalnız sunucunun ölçtüğü doğrulamalardan türetilir. `outcome` yalnız test yürütülemediyse verilir (`blocked` | `skipped` | `inconclusive`, gerekçesiyle); aksi hâlde `outcome` olmadan çağır.'
            : null,
      },
    ),

    'run.finish': define(
      'run.finish',
      () => 'koşuyu bitir',
      (input) =>
        inRun(async (runId) => {
          const verdictInput = input as SkillModeInput<'run.finish'>;
          // K-348: the task's criteria must be accounted for before its run closes: a test linked
          // to the criterion, a declared criterion → tests mapping, or "untestable" with a reason.
          const required = graph?.criteria?.required ?? [];
          const declared = cleanReport(required, input.criteria ?? [], input.untestable ?? []);
          if (required.length > 0) {
            const missing = unmappedCriteria(required, {
              covered: execution.coveredRequirements?.(runId) ?? [],
              mapped: declared.mapped,
              untestable: declared.untestable,
            });
            if (missing.length > 0)
              return fail(
                [
                  `Koşu KAPATILMADI: ${missing.length} kabul kriteri hiçbir teste eşlenmedi ve sınanamaz diye de bildirilmedi:`,
                  ...missing.map((c) => `- [${c.id}] ${clip(c.text, 200)}`),
                  'Her biri için: (a) bir test aç ve `run.case` `requirementIds` ile kritere bağla, ya da (b) `run.finish` `criteria` alanında kriteri sınayan testleri yaz ({ id, tests }), ya da (c) `run.finish` `untestable` alanında neden sınanamadığını yaz ({ id, reason }). Sonra `run.finish` çağrısını yinele.',
                ].join('\n'),
                'criteria_unmapped',
              );
            graph?.criteria?.report(declared);
          }
          // K-349: a UI / API test task owes at least one invalid-input or boundary test.
          if (
            graph?.boundaryTestRequired === true &&
            !boundaryTestMet({
              techniques: execution.caseTechniques?.(runId) ?? [],
              named: input.boundaryTests ?? [],
              reason: input.noBoundaryTest,
            })
          )
            return fail(
              "Koşu KAPATILMADI: bu koşuda hiç geçersiz girdi ya da sınır değeri testi yok. En az birini yap (boş / fazla uzun / biçimsiz değer, sınırın altı ve üstü, yetkisiz rol, yinelenen kayıt) ve `run.case` ile `technique: 'negative'` ya da `'boundary'` olarak aç; `run.case` kullanmıyorsan `run.finish` `boundaryTests` alanında adlarını yaz. Gerçekten yapılamıyorsa `run.finish` `noBoundaryTest` alanında nedenini yaz. Sonra `run.finish` çağrısını yinele.",
              'boundary_test_missing',
            );
          const boundaryNote =
            input.noBoundaryTest !== undefined && graph?.boundaryTestRequired === true
              ? `\nGeçersiz girdi / sınır testi yapılamadı: ${input.noBoundaryTest}`
              : '';
          const untestableNote =
            declared.untestable.length > 0
              ? `\nSınanamayan kriterler: ${declared.untestable.map((u) => `${u.id}: ${u.reason}`).join(' | ')}`
              : '';
          const { run, cases } = await execution.finish(
            runId,
            {
              summary: clip(`${input.summary}${untestableNote}${boundaryNote}`, 8000),
              ...(skillMode && verdictInput.verdict !== undefined
                ? { verdict: verdictInput.verdict }
                : {}),
              ...(skillMode && verdictInput.notes !== undefined
                ? { notes: verdictInput.notes }
                : {}),
              ...(skillMode && verdictInput.evidenceRefs !== undefined
                ? { evidenceRefs: verdictInput.evidenceRefs }
                : {}),
            },
            caller,
          );
          ownRunId = null;
          const agentDecided = run.verdictSource === 'agent';
          const lines = [
            `Koşu kapandı: ${run.id} · durum ${run.state}${run.stateReason ? ` (${clip(run.stateReason, 300)})` : ''}`,
            agentDecided
              ? `KOŞU KARARI (ajan kararı): ${run.agentVerdict ? run.agentVerdict.verdict : resultText(run.result)}`
              : `SUNUCUNUN TÜRETTİĞİ KOŞU SONUCU: ${resultText(run.result)}`,
            `Sayılar: ${countsLine(run.counts)}`,
          ];
          if (cases.length > 0) lines.push('Testler:', ...cases.slice(0, 100).map(caseLine));
          else lines.push('Bu koşuda hiç test yok: hiçbir şey doğrulanmadı.');
          if (run.durationMs !== null) lines.push(`Süre: ${duration(run.durationMs)}`);
          lines.push(
            agentDecided
              ? 'Yanıtında bu kararı ve sayıları bildir; kararın "ajan kararı" olduğunu (sunucu doğrulaması değil) belirt. Yürütülmeyen bir şeyi yürütülmüş gösterme.'
              : 'Yanıtında TAM OLARAK bu sonuçları ve sayıları bildir: sayı ekleme, sonuç değiştirme, yürütülmeyen bir şeyi yürütülmüş gösterme. Engellenen, atlanan, sonuçsuz ve teknik hatalı testleri nedenleriyle ayrı yaz; doğrulanmamış başarısızlığı "ürün hatası" diye sunma.',
          );
          return ok(lines.join('\n'));
        }),
    ),

    'browser.open': define(
      'browser.open',
      (args) => `sayfa aç: ${text(args.url, 160)}`,
      (input) =>
        inRun(async (runId) => {
          const result = await execution.open(runId, input.url, caller);
          return ok(
            [
              'Sayfa açıldı.',
              ...pageLines(result.page),
              'Eylemden önce `browser.observe` ile sayfayı gözle.',
              tail(result),
            ].join('\n'),
          );
        }),
    ),

    'browser.observe': define(
      'browser.observe',
      (args) => `gözlem${args.scope && typeof args.scope === 'object' ? ' (kapsamlı)' : ''}`,
      (input) =>
        inRun(async (runId) => {
          const maxChars = input.maxChars ?? OBSERVE_SNAPSHOT_MAX;
          const result = await execution.observe(
            runId,
            { ...(input.scope !== undefined ? { scope: input.scope } : {}), maxChars },
            caller,
          );
          return ok(`${observationText(result.page, input.include, maxChars)}\n${tail(result)}`);
        }),
    ),

    'browser.act': define(
      'browser.act',
      (args) => {
        const parsed = BrowserAction.safeParse(args.action);
        return parsed.success ? `eylem: ${actionText(parsed.data)}` : 'eylem';
      },
      (input) =>
        inRun(async (runId) => {
          const result = await execution.act(runId, input.action, caller);
          if (result.problem !== null)
            return fail(`${problemText(result.problem)}\n${tail(result)}`, 'locator_problem');
          return ok(
            [
              `Eylem yapıldı: ${actionText(input.action)}`,
              ...pageLines(result.page),
              tail(result),
            ].join('\n'),
          );
        }),
      // The flat form `{ action: 'click', target }` is what the union looks like on its own.
      { prepare: (args) => (typeof args.action === 'string' ? { action: args } : args) },
    ),

    'browser.assert': define(
      'browser.assert',
      (args) => `doğrulama: ${text(args.description, 200)}`,
      (input) =>
        inRun(async (runId) => {
          const result = await execution.assertUi(
            runId,
            { description: input.description, spec: input.assertion },
            caller,
          );
          return ok(
            ['Arayüz doğrulaması:', ...assertionLines(result.assertions), tail(result)].join('\n'),
          );
        }),
    ),

    'browser.screenshot': define(
      'browser.screenshot',
      (args) => `ekran görüntüsü: ${text(args.title, 120)}`,
      (input) =>
        inRun(async (runId) => {
          const result = await execution.screenshot(
            runId,
            { title: input.title, fullPage: input.fullPage ?? false },
            caller,
          );
          return ok(
            `Ekran görüntüsü kanıta kaydedildi: ${result.evidence.id} · "${clip(result.evidence.title, 120)}" · ${size(result.evidence.sizeBytes)}\nEkran görüntüsü bir doğrulama değildir; sonucu yalnız doğrulamalar belirler.\n${tail(result)}`,
          );
        }),
    ),

    'browser.close': define(
      'browser.close',
      () => 'tarayıcıyı kapat',
      () =>
        inRun(async (runId) => {
          const result = await execution.closeBrowser(runId, caller);
          return ok(
            `Tarayıcı bağlamı kapatıldı; iz kaydı saklandı. Koşu açık: bitirmek için \`run.finish\`.\n${tail(result)}`,
          );
        }),
    ),

    'http.request': define(
      'http.request',
      (args) => {
        const request = (args.request ?? {}) as Record<string, unknown>;
        return `HTTP ${text(request.method, 8)} ${text(request.url, 160)}`;
      },
      (input) =>
        inRun(async (runId) => {
          const spec = HttpRequestSpec.safeParse(input.request);
          const assertions = z.array(ApiAssertionSpec).safeParse(input.assertions ?? []);
          if (!spec.success || !assertions.success)
            return invalid(
              `Girdi geçersiz; istek gönderilmedi.\n${[spec, assertions].flatMap((r) => (r.success ? [] : [issuesText(r.error)])).join('\n')}`,
            );
          if (spec.data.json !== undefined && spec.data.form !== undefined)
            return invalid(
              'Girdi geçersiz; istek gönderilmedi. `json` ve `form` birlikte verilemez.',
            );
          const result = await execution.request(
            runId,
            { description: input.description, spec: spec.data, assertions: assertions.data },
            caller,
          );
          const { exchange } = result;
          const lines: string[] = [];
          if (exchange.response) {
            const response = exchange.response;
            lines.push(
              `${exchange.request.method} ${oneLine(clip(exchange.request.url, 300))} → ${response.status} ${targetInline('http.status', clip(response.statusText, 120))} · ${exchange.durationMs} ms · ${size(response.sizeBytes)}`,
            );
            const headers = Object.entries(response.headers).slice(0, 20);
            if (headers.length > 0)
              lines.push(
                'Yanıt başlıkları (maskeli):',
                targetBlock(
                  'http.headers',
                  headers.map(([name, value]) => `${oneLine(name)}: ${oneLine(clip(value, 200))}`),
                ),
              );
            if (response.body === null) lines.push('Gövde: metin değil (ikili ya da boş).');
            else {
              const cut = response.body.length > HTTP_BODY_MAX || response.truncated;
              lines.push(
                `Gövde (maskeli${cut ? `; ilk ${Math.min(response.body.length, HTTP_BODY_MAX)} karakter, tamamı ${result.evidence.id} kanıtında` : ''}):`,
                targetBlock('http.body', [response.body.slice(0, HTTP_BODY_MAX)]),
              );
              if (cut)
                lines.push(
                  '[gövde kesildi: görmediğin kısım hakkında çıkarım yapma; alanları doğrulamalarla sına]',
                );
            }
          } else
            lines.push(
              `${exchange.request.method} ${oneLine(clip(exchange.request.url, 300))} → YANIT GELMEDİ (${exchange.failure?.kind ?? 'bilinmiyor'}): ${targetInline('http.failure', clip(exchange.failure?.message ?? '', 300))} · ${exchange.durationMs} ms`,
              'Yanıt olmadığı için doğrulamalar `error` (teknik) olur; bu "kaldı" demek değildir.',
            );
          const session = exchange.browserSession;
          if (session) lines.push(...browserSessionLines(session));
          lines.push(`HTTP adım kimliği: ${result.step.id} (\`test.compare\` için \`api.stepId\`)`);
          const variables = Object.keys(exchange.extracted);
          if (variables.length > 0)
            lines.push(
              `Çıkarılan değişkenler: ${variables.map((name) => `{{var:${name}}}`).join(', ')}`,
            );
          if (exchange.wroteData)
            lines.push('Bu istek veri değiştirdi: test yan etkili olarak işaretlendi.');
          if (result.assertions.length > 0)
            lines.push('Doğrulamalar:', ...assertionLines(result.assertions));
          else
            lines.push(
              'Doğrulama verilmedi: bu istek tek başına hiçbir şeyi kanıtlamaz; test sonucu için `assertions` gerekir.',
            );
          lines.push(`Kanıt: ${result.evidence.id}`, tail(result));
          return ok(lines.join('\n'));
        }),
    ),

    'http.openapi': define(
      'http.openapi',
      (args) => (args.url ? `OpenAPI: ${text(args.url, 160)}` : 'OpenAPI belgesi'),
      (input) =>
        inRun(async (runId) => {
          if ((input.url === undefined) === (input.document === undefined))
            return invalid(
              'Girdi geçersiz; belge yüklenmedi. `url` ya da `document` alanlarından yalnız birini ver.',
            );
          const result = await execution.loadOpenApi(
            runId,
            input.url !== undefined ? { url: input.url } : { document: input.document! },
            caller,
          );
          const shown = result.operations.slice(0, OPERATIONS_MAX);
          return ok(
            [
              `OpenAPI yüklendi: ${result.operations.length} işlem`,
              targetBlock('openapi', [
                `Başlık: "${oneLine(clip(result.title, 120))}" sürüm ${oneLine(clip(result.version, 40))}`,
                ...shown.map(
                  (op) =>
                    `- ${op.method} ${oneLine(clip(op.path, 160))}${op.requiresAuth ? ' [kimlik gerekir]' : ''} → ${op.responses.map((code) => oneLine(code)).join(', ') || '?'}${op.summary ? ` — ${oneLine(clip(op.summary, 100))}` : ''}`,
                ),
              ]),
              result.operations.length > shown.length
                ? `[… ${result.operations.length - shown.length} işlem daha gösterilmedi]`
                : '',
              "Bu belgeye göre yanıt şeması doğrulamak için `http.request` içinde `{ type: 'openapi' }` doğrulamasını kullan.",
              tail(result),
            ]
              .filter(Boolean)
              .join('\n'),
          );
        }),
    ),

    'test.compare': define(
      'test.compare',
      (args) => `arayüz–API karşılaştırması: ${text(args.description, 200)}`,
      (input) =>
        inRun(async (runId) => {
          const result = await execution.compare(
            runId,
            {
              description: input.description,
              ui: {
                target: input.ui.target,
                read: input.ui.read,
                ...(input.ui.name !== undefined ? { name: input.ui.name } : {}),
              },
              api: input.api,
              ...(input.match !== undefined ? { match: input.match } : {}),
            },
            caller,
          );
          return ok(
            [
              'Arayüz–API karşılaştırması (iki değeri de sunucu okudu):',
              ...assertionLines(result.assertions),
              tail(result),
            ].join('\n'),
          );
        }),
    ),

    'test.verify': define(
      'test.verify',
      (args) =>
        `${args.defect ? 'hata kaydı' : 'başarısızlık doğrulaması'}: test ${text(args.caseId, 40)}`,
      (input) =>
        inRun(async (runId) => {
          if (input.defect !== undefined) {
            const { testCase } = await execution.reportDefect(
              runId,
              input.caseId,
              input.defect,
              caller,
            );
            const defect = testCase.defect;
            return ok(
              [
                `Hata kaydı oluşturuldu: test ${testCase.id} "${clip(testCase.title, 120)}"`,
                defect
                  ? `Başlık: ${clip(defect.title, 200)} · tekrarlanabilirlik (sunucu): ${defect.reproducibility} · kanıt: ${defect.evidenceIds.length} adet · ortam: ${clip(defect.environment, 200)}`
                  : '',
                `Testin sonucu: ${resultText(testCase.result)}`,
              ]
                .filter(Boolean)
                .join('\n'),
            );
          }
          const result = await execution.verify(
            runId,
            {
              caseId: input.caseId,
              attempts: input.attempts ?? 3,
              allowSideEffects: input.allowSideEffects ?? false,
            },
            caller,
          );
          const { verification, testCase } = result;
          const lines = [
            `Başarısızlık doğrulaması: test ${testCase.id} "${clip(testCase.title, 120)}"`,
            `Yineleme: ${verification.attempts} deneme, ${verification.failures} başarısız · tekrarlanabilirlik ${verification.reproducibility}`,
            `SUNUCUNUN SINIFI: ${verification.classification}`,
          ];
          if (verification.note) lines.push(`Not: ${clip(verification.note, 500)}`);
          lines.push(`Testin sonucu şimdi: ${resultText(testCase.result)}`);
          if (testCase.resultReason) lines.push(`Gerekçe: ${clip(testCase.resultReason, 400)}`);
          if (verification.classification === 'product_defect')
            lines.push(
              '`product_defect` yalnız "başarısızlık tutarlı yinelendi" demektir; beklentinin doğru olduğunu sunucu bilemez. Hata kaydı yazmadan ÖNCE beklentinin dayanağını yeniden doğrula (gereksinim, sözleşme, kullanıcı yanıtı; test verisi hakkındaki kendi tahminin dayanak değildir).',
              `Beklenti senin hatansa ürün hatası RAPORLAMA: \`run.case\` (\`action: 'retract'\`, \`caseId\`: ${testCase.id}, \`reason\`: testte neyin yanlış olduğu) ile testi geri çek; gerekiyorsa düzeltilmiş beklentiyle yeni bir test aç.`,
              `Beklenti sağlamsa: \`test.verify\` aracını aynı \`caseId\` (${testCase.id}) ve \`defect\` alanıyla yeniden çağır: \`title\`, \`description\`, \`preconditions\`, \`steps\`, \`expected\`, \`actual\`. Yalnız gözlediğini yaz; tekrarlanabilirliği, kanıtı ve ortamı sunucu ekler.`,
            );
          else if (verification.classification === 'flaky')
            lines.push(
              'Aralıklı başarısızlık: ürün hatası olarak RAPORLAMA. Sonuç "sonuçsuz"dur; aralıklı olduğunu ve koşulları yaz.',
            );
          else if (verification.classification === 'technical')
            lines.push(
              'Araç ya da ortam arızası: ürün hatası DEĞİL. Sonuç "teknik hata"dır; nedeni yaz.',
            );
          else
            lines.push(
              'Karar verilemedi: test "kaldı" durumunda kalır ama DOĞRULANMADI olarak işaretlidir. Raporda "doğrulanmamış başarısızlık" de; ürün hatası diye kesinleştirme.',
            );
          lines.push(tail(result));
          return ok(lines.join('\n'));
        }),
    ),

    'test.judgement': define(
      'test.judgement',
      (args) => `değerlendirme: ${text(args.description, 200)}`,
      (input) =>
        inRun(async (runId) => {
          const result = await execution.judgement(runId, input, caller);
          return ok(
            [
              `Değerlendirme kaydedildi (kaynak: model değerlendirmesi): ${input.verdict} — ${clip(input.description, 200)}`,
              'Bu kayıt bir ölçüm değildir: testi "geçti" yapmaz ve raporda deterministik doğrulamalardan ayrı gösterilir.',
              tail(result),
            ].join('\n'),
          );
        }),
    ),
  };
}

function observationText(
  page: PageObservation,
  include: readonly ('console' | 'network' | 'forms')[] | undefined,
  maxChars: number,
): string {
  const wants = (part: 'console' | 'network' | 'forms'): boolean =>
    include === undefined || include.includes(part);
  const snapshot = page.snapshot.slice(0, maxChars);
  const cut = page.truncated || page.snapshot.length > maxChars;
  // Everything below comes from the page (G-01): it goes into one target data block.
  const lines = [
    `Adres: ${oneLine(clip(page.url, 300))}`,
    `Başlık: ${oneLine(clip(page.title, 200))}${page.pageCount > 1 ? ` · açık sayfa: ${page.pageCount}` : ''}`,
  ];
  if (page.alerts.length > 0)
    lines.push(
      'Görünür uyarılar:',
      ...page.alerts.slice(0, LIST_MAX).map((a) => `- ${oneLine(clip(a, 300))}`),
    );
  else lines.push('Görünür uyarı yok.');
  lines.push('ARIA anlık görüntüsü (YAML):', snapshot === '' ? '(boş)' : snapshot);
  if (wants('forms') && page.forms.length > 0) {
    lines.push('Form alanları:');
    for (const field of page.forms.slice(0, 40)) {
      const constraints = Object.entries(field.constraints)
        .map(([key, value]) => `${key}=${clip(value, 60)}`)
        .join(', ');
      lines.push(
        oneLine(
          `- ${field.label !== null ? `"${clip(field.label, 80)}"` : '(etiketsiz)'}${field.name ? ` name=${clip(field.name, 40)}` : ''} · ${field.type}${field.required ? ' · zorunlu' : ''}${field.disabled ? ' · devre dışı' : ''}${constraints ? ` · ${constraints}` : ''}${field.value !== null && field.value !== '' ? ` · değer ${show(field.value, 80)}` : ''}`,
        ),
      );
    }
  }
  if (wants('console')) {
    const problems = page.console.filter((entry) => entry.level !== 'info');
    if (problems.length > 0)
      lines.push(
        `Konsol (son gözlemden beri ${problems.length} hata/uyarı):`,
        ...problems.slice(0, LIST_MAX).map((e) => `- [${e.level}] ${oneLine(clip(e.text, 300))}`),
      );
  }
  if (wants('network')) {
    const problems = page.network.filter((entry) => entry.outcome !== 'ok');
    if (problems.length > 0)
      lines.push(
        `Sorunlu ağ istekleri (son gözlemden beri ${problems.length}):`,
        ...problems
          .slice(0, LIST_MAX)
          .map(
            (e) =>
              `- ${e.method} ${oneLine(clip(e.url, 200))} → ${e.status ?? 'yanıt yok'} (${e.outcome === 'blocked' ? 'ortam politikası engelledi' : e.outcome === 'failed' ? 'ağ hatası' : 'HTTP hatası'})`,
          ),
      );
  }
  const out = [targetBlock('browser.observe', lines)];
  if (cut)
    out.push(
      `[anlık görüntü ${snapshot.length} karakterde kesildi: görmediğin kısım hakkında varsayım yapma; \`scope\` ile daraltıp yeniden gözle. Tamamı kanıtta.]`,
    );
  return out.join('\n');
}
