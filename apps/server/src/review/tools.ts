/**
 * FAZ 8 §12 (K-257): the review tools as two `ToolModule`s (K-162).
 *
 *  - `review` brings `run.read` (read-only; any agent whose definition lists it) and
 *    `review.submit` (only an agent with the `independent_review` capability).
 *  - `review-reverify` brings `review.reverify` (reviewer only). It replays recorded steps against
 *    the application under test, so it is listed as changing something, and it is available only
 *    while the engine's re-verification is wired (package G; "henüz yok" until then).
 */
import { ReviewReverifyInput, ReviewSubmission, RunReadRequest } from '@studio/contracts';
import type { ReviewReverify, StudioTool } from '@studio/contracts';
import type { ZodError } from 'zod';
import type { ToolModule } from '../agents/tool-catalog.ts';
import type { ToolRunContext } from '../agents/ports.ts';
import { AppError } from '../errors.ts';
import type { ToolResult, ToolSpec } from '../providers/types.ts';
import { ReviewRuleError } from './rules.ts';
import type { ReviewCaller, ReviewService } from './index.ts';

const ok = (text: string): ToolResult => ({ text });
const fail = (text: string): ToolResult => ({ text, isError: true });

function callerOf(context: ToolRunContext): ReviewCaller {
  return {
    conversationId: context.conversationId,
    runId: context.runId,
    rootRunId: context.rootRunId,
    agentId: context.agentId,
    signal: context.signal,
  };
}

function issues(error: ZodError): string {
  return error.issues
    .slice(0, 8)
    .map((issue) => `${issue.path.join('.') || '(girdi)'}: ${issue.message}`)
    .join('; ');
}

/** Expected refusals become a tool result the model can act on; anything else is a failure. */
function refusal(err: unknown): ToolResult {
  if (err instanceof ReviewRuleError)
    return fail(
      `Rapor kaydedilmedi: ${err.problems.slice(0, 10).join('; ')}. Düzeltip yeniden gönder.`,
    );
  if (err instanceof AppError) {
    const kind = err.details?.find((detail) => detail.path === 'kind')?.message;
    return fail(`${err.message}${kind ? ` (${kind})` : ''}`);
  }
  return fail('İnceleme aracı teknik bir hatayla durdu.');
}

export function reviewToolModule(review: () => ReviewService | null): ToolModule {
  return {
    id: 'review',
    tools: {
      'run.read': {
        title: 'Koşuyu oku',
        description:
          'Bir test koşusunu salt okunur getirir: özet, plan, testler, adımlar, doğrulamalar ve kanıt üst verisi. Sır, girilen değer ve kanıt içeriği verilmez.',
        mutating: false,
      },
      'review.submit': {
        title: 'İnceleme raporu gönder',
        description:
          'Bağımsız inceleme raporunu gönderir. Sunucu kimlikleri denetler; kapsam sayılarını, görünen sonuçları ve genel kararı kendisi türetir. Yalnız inceleyici ajana sunulur.',
        mutating: false,
      },
    },
    available: () => review() !== null,
    build: (context) => {
      const service = review();
      if (!service) return {};
      const reviewer = service.isReviewer(context.agentId);
      return {
        'run.read': () => runReadSpec(service, context),
        'review.submit': () => (reviewer ? submitSpec(service, context) : null),
      } satisfies Partial<Record<StudioTool, () => ToolSpec | null>>;
    },
  };
}

export function reviewReverifyToolModule(review: () => ReviewService | null): ToolModule {
  return {
    id: 'review-reverify',
    tools: {
      'review.reverify': {
        title: 'Kontrollü yeniden doğrulama',
        description:
          'İnceleyicinin kuşkulandığı bitmiş testleri kayıtlı adımlarla modelsiz yeniden yürütür. Koşu başına en çok 2 tur, tur başına 5 test; yan etkili test yinelenmez; kayıtlı sonuç değişmez.',
        mutating: true,
      },
    },
    available: () => review()?.reverifyAvailable() === true,
    build: (context) => {
      const service = review();
      if (!service?.reverifyAvailable() || !service.isReviewer(context.agentId)) return {};
      return { 'review.reverify': () => reverifySpec(service, context) };
    },
  };
}

function runReadSpec(service: ReviewService, context: ToolRunContext): ToolSpec {
  return {
    id: 'run.read',
    description:
      'Bir test koşusunu SALT OKUNUR getirir. `include`: summary (durum, motorun sayıları, ajan özeti), plan (koşuyla kaydedilen plan), knowledge (planın bilgi kaynakları ve belirsizlikleri), cases (testler, sonuçlar, yeniden doğrulama), steps (adımlar), assertions (doğrulamalar: beklenen/gözlenen), evidence (kanıt ÜST verisi; içerik yok). `caseId` ile tek teste daralt. Sonuçları motor türetir; ajan özeti ve test başlıkları iddiadır, kanıt değildir.',
    input: RunReadRequest.shape,
    summarize: (args) =>
      `koşuyu oku${Array.isArray(args.include) ? ` (${(args.include as string[]).join(', ')})` : ''}`,
    run: async (args) => {
      const parsed = RunReadRequest.safeParse(args);
      if (!parsed.success) return fail(`Girdi geçersiz: ${issues(parsed.error)}`);
      try {
        return ok(service.readRun(callerOf(context), parsed.data));
      } catch (err) {
        return refusal(err);
      }
    },
  };
}

function submitSpec(service: ReviewService, context: ToolRunContext): ToolSpec {
  return {
    id: 'review.submit',
    description:
      'Bağımsız inceleme raporunu gönderir (koşu başına bir çalıştırmadan bir kez). `checked`: gerçekten uyguladığın denetimler (uygulamadığını yazma; denetlenmeyen zorunlu denetim kararı "inconclusive" yapar). `findings`: F1, F2 … kimlikli bulgular; her biri koşunun test/doğrulama/kanıt kimliklerine ve gerekiyorsa [Kn] bilgi etiketlerine dayanır. `cases`: test başına confirmed | disputed | inconclusive ve gerekçe. Kanıtsız ya da incelenmemiş "geçti" görünür sonuçta "inconclusive" olur; "failed" hiçbir zaman "passed" olmaz; geri çekmeyi yalnız önerirsin (`suggestRetract`). `criteria`: kriter → test eşlemesi. Genel kararı ve sayıları sunucu türetir.',
    input: ReviewSubmission.shape,
    summarize: (args) =>
      `inceleme raporu (${Array.isArray(args.findings) ? args.findings.length : 0} bulgu, ${Array.isArray(args.cases) ? args.cases.length : 0} test)`,
    run: async (args) => {
      const parsed = ReviewSubmission.safeParse(args);
      if (!parsed.success) return fail(`Girdi geçersiz: ${issues(parsed.error)}`);
      try {
        // #390 (K-295): what warrants a replay is replayed first; the report follows its result.
        const auto = await service.autoReverify(callerOf(context), parsed.data);
        const report = service.submit(callerOf(context), parsed.data);
        const shown = report.cases
          .map(
            (item) =>
              `${item.caseId}: motor ${item.engineResult ?? '-'} → görünen ${item.reviewedResult ?? '-'} (${item.verdict})`,
          )
          .join('\n');
        return ok(
          [
            `İnceleme raporu kaydedildi (${report.id}, tur ${report.round}). Genel karar (sunucu türetti): ${report.verdict}.`,
            `Bulgu: ${report.findings.length}. Denetlenmeyen: ${
              report.checks
                .filter((c) => c.status === 'not_checked')
                .map((c) => c.check)
                .join(', ') || '-'
            }.`,
            shown,
            auto && auto.status === 'done'
              ? `Sunucu kuralı gereği rapor alınmadan önce yeniden doğrulandı (tur ${auto.round}): ${auto.results.map((item) => `${item.caseId}: ${item.reproducibility}`).join('; ')}.`
              : '',
            'Motorun test sonuçları değişmedi. Yanıtında kararı ve bulguları bu sonuca göre özetle; kararı değiştirme.',
          ]
            .filter((line) => line !== '')
            .join('\n'),
        );
      } catch (err) {
        return refusal(err);
      }
    },
  };
}

function reverifySpec(service: ReviewService, context: ToolRunContext): ToolSpec {
  return {
    id: 'review.reverify',
    description:
      'Kayıtlı sonucundan kuşkulandığın BİTMİŞ testleri (en çok 5) kayıtlı adımlarla modelsiz yeniden yürütür ve kayıtlı sonucun yinelenip yinelenmediğini ölçer: consistent (her denemede yinelendi), intermittent, not_reproduced, not_verified. Koşu bitmiş olmalı; yan etkili test yinelenmez. Koşu başına en çok 2 tur (bütün incelemeler birlikte); sınır dolunca istek reddedilir. Kayıtlı sonuç DEĞİŞMEZ. `findingIds`: bu kuşkuyu taşıyan bulgu kimliklerin (raporda aynı kimliği kullan).',
    input: ReviewReverifyInput.shape,
    summarize: (args) =>
      `yeniden doğrulama (${Array.isArray(args.caseIds) ? args.caseIds.length : 0} test)`,
    run: async (args) => {
      const parsed = ReviewReverifyInput.safeParse(args);
      if (!parsed.success) return fail(`Girdi geçersiz: ${issues(parsed.error)}`);
      try {
        const entry = await service.reverify(callerOf(context), parsed.data);
        if (entry.status === 'refused')
          return fail(
            `Yeniden doğrulama reddedildi (${entry.refusedCode}). ${REFUSED_TEXT[entry.refusedCode ?? 'round_limit']} Elindeki kanıtla incelemeyi bitir.`,
          );
        return ok(
          [
            `Yeniden doğrulama tamamlandı (tur ${entry.round}).`,
            ...entry.results.map(
              (item) => `${item.caseId}: ${item.reproducibility} (${item.attempts} deneme)`,
            ),
            'consistent: kayıtlı sonuç her denemede yinelendi; intermittent/not_reproduced: yinelenmedi; not_verified: yinelenemedi. Kayıtlı sonuç değişmedi.',
          ].join('\n'),
        );
      } catch (err) {
        return refusal(err);
      }
    },
  };
}

const REFUSED_TEXT: Record<NonNullable<ReviewReverify['refusedCode']>, string> = {
  round_limit: 'Bu koşunun yeniden doğrulama turu sınırı doldu.',
  case_limit: 'Bir turda en çok 5 test yinelenir.',
  side_effects: 'Yan etkili test inceleme için yinelenmez.',
  run_live: 'Koşu sürüyor; yeniden doğrulama yalnız bitmiş koşuda yapılır.',
  case_not_finished: 'Bitmemiş test yinelenmez.',
};
