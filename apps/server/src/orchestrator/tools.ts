/**
 * FAZ 8 (K-162 module, K-245, K-246, K-250): the task graph tools.
 *
 * - `graph.submit`: the orchestrator writes the task graph ONCE (`TaskGraphSpec`). The server
 *   checks it; with `start` (the default) the scheduler runs it at once and the tool answers
 *   when the graph has ended or waits for the user, with every task's state and output summary.
 *   Offered only to a top-level run in a conversation (never to a delegated run).
 * - `task.needs_input`: offered ONLY to a graph task's run (the runtime adds it in place of
 *   `user.ask` for an agent whose definition may ask). The question goes to the user through the
 *   parent; the run ends and only this task restarts with the answer.
 */
import { z } from 'zod';
import { TaskGraphSpec } from '@studio/contracts';
import type { StudioTool, TaskGraph } from '@studio/contracts';
import type { ToolRunContext } from '../agents/ports.ts';
import { defuse } from '../agents/target-text.ts';
import type { ToolModule } from '../agents/tool-catalog.ts';
import type { ToolResult, ToolSpec } from '../providers/types.ts';
import type { GraphScheduler } from './scheduler.ts';

/** Graphs one orchestrator run may submit (invalid submissions included). */
export const GRAPH_MAX_PER_RUN = 3;
/** Most characters the `graph.submit` result carries (as much as `agent.run` gives). */
const RESULT_MAX = 100_000;
/** Most characters of one task's output in the result. */
const TASK_OUTPUT_MAX = 40_000;

const ok = (text: string): ToolResult => ({ text });
const fail = (text: string): ToolResult => ({ text, isError: true });

const GRAPH_SCHEMA_TEXT = JSON.stringify(z.toJSONSchema(TaskGraphSpec, { io: 'input' }));

const STATUS_TEXT: Record<string, string> = {
  pending: 'bekliyor',
  ready: 'sırada',
  running: 'yürüyor',
  waiting_for_input: 'kullanıcı yanıtı bekliyor',
  completed: 'tamamlandı',
  failed: 'başarısız',
  cancelled: 'iptal edildi',
  skipped: 'atlandı',
  blocked: 'engelli',
};

/** What the orchestrator reads back: every task's state, reason and output (as data). */
export function graphResultText(
  graph: TaskGraph,
  outputOf: (task: TaskGraph['tasks'][number]) => string | null = (task) => task.outputSummary,
): string {
  const lines = [
    `Grafik ${graph.id} · durum: ${graph.status}${graph.reasonCode ? ` (${graph.reasonCode})` : ''} · revizyon ${graph.revision}`,
    `Sayılar: ${graph.counts.completed} tamamlandı, ${graph.counts.failed} başarısız, ${graph.counts.skipped} atlandı, ${graph.counts.blocked} engelli, ${graph.counts.cancelled} iptal, ${graph.counts.waitingForInput} yanıt bekliyor, ${graph.counts.running + graph.counts.ready + graph.counts.pending} sürüyor/bekliyor (toplam ${graph.counts.total}).`,
  ];
  for (const task of graph.tasks) {
    lines.push(
      '',
      `## ${task.id} · ${task.agentId} · ${STATUS_TEXT[task.status] ?? task.status}${task.reasonCode ? ` (${task.reasonCode})` : ''}${task.agentRunIds.length > 0 ? ` · çalıştırma ${task.agentRunIds.at(-1)}` : ''}${task.attempts > 1 ? ` · ${task.attempts} deneme` : ''}`,
    );
    const output = outputOf(task);
    // #400: task outputs are model text (data): they cannot close or open a block.
    if (output) lines.push(`<task_output task="${task.id}">`, defuse(output), '</task_output>');
  }
  const issues = graph.issues.filter((issue) => issue.severity === 'error');
  if (issues.length > 0)
    lines.push(
      '',
      'Doğrulama bulguları:',
      ...issues.map((issue) => `- ${issue.taskId ?? 'grafik'}: ${issue.code} ${issue.detail}`),
    );
  const text = lines.join('\n');
  return text.length <= RESULT_MAX ? text : `${text.slice(0, RESULT_MAX)}\n[… kesildi]`;
}

/** K-348: the criteria coverage, after the task outputs (empty without criteria). */
const coverageNote = (text: string): string => (text === '' ? '' : `\n${text}`);

function closingNote(graph: TaskGraph): string {
  if (graph.status === 'waiting_for_input')
    return 'GRAFİK KULLANICI YANITI BEKLİYOR: yukarıda "kullanıcı yanıtı bekliyor" yazan görevin sorusu kullanıcıya soru kartıyla gösterildi. Soruyu sen yineleme ve yanıtı tahmin etme. Yanıt kartta verilince YALNIZ o görev yeniden başlar, kalan görevler kendiliğinden sürer; sonuçlar grafik görünümünde görünür. Şimdi tamamlanan görevlerin çıktısını özetle, bekleyen işi ve kullanıcıdan beklediğini tek tümceyle yaz, yanıtını bitir.';
  if (graph.status === 'completed')
    return 'Grafik bitti. Görev çıktılarını kaynak görevleriyle birleştir; başarısız, atlanan ve engelli görevleri nedenleriyle açıkça yaz; yürütülmeyen işi yapılmış gibi anlatma.';
  return `Grafik ${graph.status} durumunda kapandı; bitmeyen görevleri ve nedenlerini kullanıcıya açıkça yaz.`;
}

/** #408 (K-294): how many orchestrator runs' submission counts are remembered (oldest dropped). */
export const SUBMISSION_MEMORY = 500;

/**
 * Takes one of the run's `GRAPH_MAX_PER_RUN` submissions; false when none is left. The counts are
 * bounded: past `SUBMISSION_MEMORY` runs the oldest run's count is dropped (a run that old is not
 * submitting any more: a run submits in its own turn, and far fewer runs live at once).
 */
export function takeSubmission(submissions: Map<string, number>, runId: string): boolean {
  const used = submissions.get(runId) ?? 0;
  if (used >= GRAPH_MAX_PER_RUN) return false;
  submissions.delete(runId);
  submissions.set(runId, used + 1);
  while (submissions.size > SUBMISSION_MEMORY) submissions.delete(submissions.keys().next().value!);
  return true;
}

export function graphToolModule(scheduler: GraphScheduler): ToolModule {
  /** Submissions per orchestrator run (invalid ones count too). */
  const submissions = new Map<string, number>();
  return {
    id: 'task-graph',
    tools: {
      'graph.submit': {
        title: 'Görev grafiği gönder',
        description:
          'Çok parçalı görevi uzman görevlerine böler: görev kimliği, ajan, skill, bağımlılık, araç, bağlam, bütçe, beklenen çıktı, kanıt ve tamamlanma ölçütü. Sunucu döngüyü ve çalıştırılamayan görevi önceden bulur; bağımsız görevler paralel yürür.',
        mutating: false,
      },
      'task.needs_input': {
        title: 'Kullanıcıdan bilgi iste (alt görev)',
        description:
          'Görev grafiğindeki bir alt ajan, işi için zorunlu bilgiyi üst ajan üzerinden kullanıcıdan ister; çalıştırması biter ve yanıt gelince yalnız o görev yeniden başlar.',
        mutating: false,
      },
    },
    available: () => true,
    build: (context) =>
      ({
        'graph.submit': () =>
          context.depth > 0 || context.conversationId === null
            ? null
            : submitSpec(scheduler, context, submissions),
        'task.needs_input': () =>
          context.graph !== undefined && context.depth > 0 && context.conversationId !== null
            ? needsInputSpec(scheduler, context)
            : null,
      }) satisfies Partial<Record<StudioTool, () => ToolSpec | null>>,
  };
}

function submitSpec(
  scheduler: GraphScheduler,
  context: ToolRunContext,
  submissions: Map<string, number>,
): ToolSpec {
  return {
    id: 'graph.submit',
    description: `Görev grafiğini gönderir (çalıştırma başına en çok ${GRAPH_MAX_PER_RUN} kez). YALNIZ birden çok uzmanın ayrı işlerine bölünen (çok parçalı) görevde kullan; tek uzmanın yapabileceği iş için \`agent.run\` yeterlidir. Her görev: \`id\` (küçük harf, ör. \`req-analysis\`), \`title\`, \`kind\`, \`taskType\`, \`agentId\` (katalogdaki ajan), \`dependsOn\` (önce bitmesi gereken görev kimlikleri), \`requiredTools\` (boşsa ajanın tanımındaki araçlar; tanımda olmayan araç VERİLMEZ; \`user.ask\`, \`agent.run\` alt göreve hiç verilmez; tanımında \`user.ask\` olan ajana bilgi istemek için \`task.needs_input\` kendiliğinden verilir, \`requiredTools\`'a yazmak da serbesttir; yürütücü görev KENDİ test koşusunu \`run.start\` ile açar, \`run.finish\` ile kapatır), \`requiredSkills\`, \`allowedContext\` (\`knowledgeAreas\`: görevin bilgi sorabileceği alanlar; \`jiraIssue: true\` olmadan görev Jira aracı almaz; \`testPlanDraftId\`: bu konuşmanın plan taslağı göreve veri olarak verilir), \`budget\`, \`expectedOutput\`, \`evidenceRequirements\`, \`completionCriteria\` (en az bir), \`dataScope\` (test verisine dokunan görevde ortam kimliği + hesap + read/write; dokunmayanda null). Sunucu önce şekli (yinelenen kimlik, bilinmeyen bağımlılık, döngü), sonra katalogu (ajan, skill, araç, ortam) denetler; çalıştırılamayan görev ve ona bağlı olanlar \`blocked\` olur. \`start\` true (varsayılan): grafik hemen başlar; bağımlılıkları biten görevler paralel yürür, aynı veri kapsamına yazanlar sırayla; araç grafik bitince ya da kullanıcı yanıtı beklenince her görevin durumunu ve çıktısını döndürür. \`start\` false: grafik planlı kalır; kullanıcı görevlerin ajanını değiştirip başlatabilir. Alt görevler konuşma geçmişini görmez: \`goal\` ve görev başlıkları kendi başına anlaşılır olmalı. \`graph\` şu JSON şemasına uymalı: ${GRAPH_SCHEMA_TEXT} KABUL KRİTERLERİ (K-348): işin kabul kriterleri belliyse (kullanıcının iletisinde ya da Jira kaydında) onları \`goal\`a SIĞDIRMAYA ÇALIŞMA ve kısaltma: grafiğin \`criteria\` alanına kimlik + TAM metin olarak yaz ([{ id: "C1", text: "…" }]; her biri 2000 karaktere kadar), her kriteri onu sınayacak görevin \`criteria\` listesine kimliğiyle ekle (bir kriter birden çok görevde olabilir), sınanamayacak olanı \`untestableCriteria\` içinde nedeniyle yaz ([{ id, reason }]). Hiçbir göreve eşlenmemiş kriter varsa grafik kabul edilmez. Sunucu kriter metnini uzmana aynen iletir; uzmanın koşusu her kriter bir teste eşlenmeden kapanmaz ve grafiğin sonunda sana "KRİTER KAPSAMI" dökümü gelir: "EŞLENMEDİ" yazan kriter varken işi tamamlandı diye sunma.`,
    input: {
      graph: z.record(z.string(), z.unknown()).describe('TaskGraphSpec nesnesi'),
      start: z
        .boolean()
        .optional()
        .describe('true (varsayılan): hemen başlat ve bitmesini bekle; false: planlı bırak'),
    },
    summarize: (args) => {
      const graph = args.graph as { tasks?: unknown } | undefined;
      const count = Array.isArray(graph?.tasks) ? graph.tasks.length : 0;
      return `görev grafiği: ${count} görev`;
    },
    run: async (args) => {
      if (context.conversationId === null)
        return fail('Bu araç yalnız bir sohbet içinde kullanılabilir.');
      if (!takeSubmission(submissions, context.runId))
        return fail(
          `Bu çalıştırmada ${GRAPH_MAX_PER_RUN} grafik gönderildi; başka grafik kabul edilmiyor. Kullanıcıya grafiği kuramadığını açıkça söyle.`,
        );
      let spec: unknown = args.graph;
      if (typeof spec === 'string') {
        try {
          spec = JSON.parse(spec);
        } catch {
          spec = null;
        }
      }
      const left = GRAPH_MAX_PER_RUN - (submissions.get(context.runId) ?? GRAPH_MAX_PER_RUN);
      const retry = left > 0 ? `Düzeltip yeniden gönder (kalan: ${left}).` : 'Başka deneme yok.';
      let submitted;
      try {
        submitted = scheduler.submit({ spec, context });
      } catch (err) {
        return fail(
          `Grafik kaydedilemedi${err instanceof Error ? `: ${err.message.slice(0, 200)}` : ''}. ${retry}`,
        );
      }
      if (!submitted.ok)
        return fail(
          `${submitted.message}; kaydedilmedi. ${retry}\n${submitted.lines.map((line) => `- ${line}`).join('\n')}`,
        );
      const graph = submitted.graph;
      if (graph.status === 'invalid')
        return fail(
          `Grafik kaydedildi ama hiçbir görev çalıştırılamıyor (geçersiz); başlatılmadı. ${retry}\n${graphResultText(graph)}`,
        );
      const blocked = graph.counts.blocked;
      const blockedNote =
        blocked > 0
          ? `\nDİKKAT: ${blocked} görev çalıştırılamaz bulundu (engelli) ve başlamayacak; nedenleri aşağıda. Gerekirse kullanıcıya söyle.`
          : '';
      if (args.start === false)
        return ok(
          `Grafik planlandı (kimlik ${graph.id}); başlatılmadı. Kullanıcı görevlerin ajanını değiştirip grafiği başlatabilir.${blockedNote}\n${graphResultText(graph)}`,
        );
      try {
        scheduler.start(graph.id);
      } catch (err) {
        return fail(
          `Grafik başlatılamadı${err instanceof Error ? `: ${err.message.slice(0, 200)}` : ''}.`,
        );
      }
      const final = await scheduler.follow(graph.id, context.signal, context.sink);
      return ok(
        `${graphResultText(final, (task) => scheduler.outputOf(task, TASK_OUTPUT_MAX))}${blockedNote}${coverageNote(scheduler.criteriaCoverageText(final))}\n\n${closingNote(final)}`,
      );
    },
  };
}

function needsInputSpec(scheduler: GraphScheduler, context: ToolRunContext): ToolSpec {
  return {
    id: 'task.needs_input',
    description:
      "Görevi yapmak için ZORUNLU bir bilgi eksikse kullanıcıdan üst ajan üzerinden ister (1–6 soru; `kind: 'text'` seçenekli ya da serbest, `kind: 'environment'` + `environment: { baseUrl, wantsWrites }` test ortamı onayı; `kind: 'secret'` + `secretName` (BÜYÜK_HARF, ör. PAROLA): test hesabının parolası gibi gizli girdi, değer sana ASLA gösterilmez, grafiğin kasasına girer ve grafiğin bütün görev koşularında araç girdilerinde `{{secret:AD}}` olarak kullanılır; parola, belirteç, API anahtarı gibi bir değeri düz metin soruyla isteme: sunucu reddeder; görev metninde kasadaki gizli girdiler listeleniyorsa onları yeniden isteme). Sormadan önce Studio kasaya yeniden bakar: adı kasada olan gizli girdi SORULMAZ, araç sonucu kullanacağın `{{secret:AD}}` başvurusunu döndürür. Yanıtlanan gizli girdi görevin ortam kasasına da kaydedilir; `oneTime: true` (tek kullanımlık kod) her seferinde sorulur ve kaydedilmez; `rejected: true` yalnız kasadaki değerle giriş gerçekten reddedildiyse ve kasada aynı role uyan başka hesap kalmadıysa (varsa sormadan onu dene): aynı ad yeniden sorulur, yeni değer kasadakinin üzerine yazılır. `reason` neden gerektiğini, `partialOutput` o ana dek yaptığının kısa özetini taşır. Çağırdıktan sonra başka araç çağırma ve yanıtını bitir: çalıştırma biter, yanıt gelince bu görev yanıtla yeniden başlar. Tahminle ilerleyebileceğin ya da çıktında 'eksik bilgi' diye yazabileceğin şey için kullanma." +
      (scheduler.askWaitMs > 0
        ? ` Skill kipi: araç yanıtı ${Math.round(scheduler.askWaitMs / 60_000)} dakikaya kadar BEKLER ve kullanıcının yanıtını sonuç olarak döndürür; o zaman çalıştırman kesilmez (tarayıcın, sayfan ve oturumun yerinde kalır), kaldığın yerden sür. Sürede yanıt gelmezse araç bunu söyler; o zaman yanıtını bitir.`
        : ''),
    input: {
      reason: z.string().min(1).max(400),
      questions: z.array(z.record(z.string(), z.unknown())).min(1).max(6),
      partialOutput: z.string().max(4000).nullable().optional(),
    },
    summarize: (args) =>
      `kullanıcıdan bilgi: ${Array.isArray(args.questions) ? args.questions.length : 0} soru`,
    run: async (args) => {
      const graph = context.graph;
      if (!graph) return fail('Bu araç yalnız görev grafiğindeki bir görevde kullanılabilir.');
      const input: Record<string, unknown> = { ...args };
      if (Array.isArray(input.questions))
        input.questions = (input.questions as Array<Record<string, unknown>>).map(
          (item, index) => ({
            id: `q${index + 1}`,
            ...item,
          }),
        );
      return scheduler.requestInput(graph, context.runId, input, context.signal);
    },
  };
}
