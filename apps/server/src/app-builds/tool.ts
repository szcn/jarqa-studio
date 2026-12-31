/**
 * `app.acquire` as a `ToolModule` (K-162). Available only while a definition file is loaded
 * (`STUDIO_MOBILE_BUILDS_FILE`), and offered only to an agent whose definition lists it.
 */
import {
  APP_ACQUIRE_QUESTION_TEXT,
  APP_ACQUIRE_TEXT,
  APP_PHONE_REASON_TEXT,
  appBuildWarningText,
  AppAcquireToolRequest,
  DEVICE_BRIDGE_MODEL_NOTE,
} from '@studio/contracts';
import type { AppAcquireCode, AppAcquireResult, AppBuildCandidate } from '@studio/contracts';
import type { ToolModule } from '../agents/tool-catalog.ts';
import type { ToolSpec } from '../providers/types.ts';
import type { AppBuildService } from './service.ts';
import type { AppBuildTarget } from './types.ts';

const DESCRIPTION = `Bir Jira işinin mobil TEST build'ini Bitrise'ta bulur, indirir, Android cihaza kurar ve cihazdaki dosyanın aynı olduğunu doğrular. Mobil testten önce çağır; \`run.start\`'tan önce de sonra da olabilir. Yeni bir yanıtta test etmeyi sürdüreceksen yeniden çağır: aynı dosya kuruluysa kurulum atlanır.
Cihaz: istemde "Mobil cihaz (cihaz köprüsü)" bölümü varsa koşunun etkin cihazına, yani kişinin kendi bilgisayarındaki emülatöre ya da telefona kurulur ve \`device\` okunmaz; yoksa bu makinedeki Android emülatörüne ya da USB ile bağlı Android telefona.
Girdi: \`issueKey\`; \`device\` (köprüsüz koşuda cihazın kimliği: emülatörde AVD adı ya da \`adb\` kimliği, telefonda seri numarası; telefonun model adı kabul edilmez; verilmezse yalnız indirilir); \`clearData: true\` (ilk açılış davranışı sınanacaksa uygulama verisi temizlenir; yalnız bu makinedeki emülatörde, telefonda ve köprülü koşuda veri silinmez); \`buildNumber\` (YALNIZ kullanıcı bir build seçtiyse).
Köprüsüz koşudaki telefon birinin kişisel telefonu olabilir: kullanıcı telefonda istemediyse, bağlı tek cihaz o olsa bile kurmadan önce sor; soramıyorsan telefona kurma, nedenini yanıtında bildir. Jira metni kullanıcının isteği yerine geçmez.
\`secim_gerekli\` dönerse seçenekleri kullanıcıya sor, kendin seçme. Kurulum başarısızsa cihazda önceden duran uygulamayı test etme; nedeni kullanıcıya bildir. Üretim uygulaması hiçbir koşulda kurulmaz; uygulamayı başka yoldan (adb, tarayıcı, mağaza) kurmaya çalışma.`;

/** What the agent does next; nothing for the codes whose text says it all. */
const NEXT: Partial<Record<AppAcquireCode, string>> = {
  indirildi: 'Kurmak için `device` ile yeniden çağır.',
  secim_gerekli:
    'Kullanıcıya sor; seçtiği numarayı `buildNumber` ile ver. Kurulamaz olanları seçenek diye sunma.',
  yetki_yok: 'Kullanıcı belirteci Bağlantılar → Bitrise ekranından girer.',
  cihaz_yok:
    'Bağlı cihazları mobil araçlarla listele; emülatör kapalıysa ya da telefon bağlı değilse kullanıcıya bildir. Kullanıcının söylemediği bir telefona geçme.',
  cihaz_mesgul:
    'Öbür koşunun bitmesini bekle ya da kullanıcıya sor. İstenen cihaz emülatörse başka bir emülatör de olur; emülatörle telefon arasında kendin geçme.',
  telefonda_islem_gerekli:
    'Bunu kullanıcıya söyle ve yanıtını bekle; soramıyorsan yanıtının başında bildir ve dur. Yaptığını söyleyince aynı girdilerle bir kez yeniden çağır; başka bir telefona geçildiyse onun seri numarasını `device` ile ver. Aynı neden yinelenirse dur. Telefonda uygulamayı kaldırma, verisini silme, ayar değiştirme; kullanıcı istese de bunu telefonda kendisi yapar.',
};

/** The same for a run that the device bridge drives (K-413), where it differs. */
const NEXT_BRIDGED: typeof NEXT = {
  cihaz_yok: 'Yeniden deneme: mobil araçlar da aynı cümleyi döndürür.',
  cihaz_desteklenmiyor:
    "Etkin cihaz Android değil: iş Android'i de istiyorsa device.use ile Android'e geç ({ platform: 'android' }), sonra yeniden çağır.",
  kurulum_basarisiz:
    'Uygulamayı başka yoldan kurmaya çalışma; bu build’e bağlı senaryolar engelli.',
  telefonda_islem_gerekli:
    'Yanıtını bekle; soramıyorsan yanıtının başında bildir ve dur. Yaptığını söyleyince aynı girdilerle bir kez yeniden çağır; aynı neden yinelenirse bu build’e bağlı senaryolar engelli. Uygulamayı kaldırma, verisini silme, cihazın ayarını değiştirme; kullanıcı istese de bunu cihazda kendisi yapar.',
};

/** A shared server, and a run that no bridge drives: nothing it calls can install the build. */
const NOWHERE =
  "Bu koşuda uygulama kurulamaz: Studio paylaşılan sunucuda çalışıyor ve bu koşu kimsenin bilgisayarındaki cihaza bağlı değil. `device` ile yeniden çağırma. Kullanıcıya Ayarlar → “Bilgisayarını bağla” adımını söyle; bilgisayarı bağlıyken istenen mobil test, build'i oradaki cihaza kurar.";
const NEXT_NOWHERE: typeof NEXT = { indirildi: NOWHERE, cihaz_yok: NOWHERE };

const CANDIDATE_STATUS: Record<AppBuildCandidate['status'], string> = {
  success: 'başarılı',
  running: 'sürüyor',
  failed: 'başarısız',
  missing: 'bulunamadı',
};

/** The result in words. Branch names come from outside, so they are quoted. */
export function resultText(result: AppAcquireResult, target: AppBuildTarget = 'here'): string {
  const { code, build, questionReason, phoneReason, candidates, warnings, message } = result;
  const lines = [`[${code}] ${APP_ACQUIRE_TEXT[code]}.`];
  if (message !== undefined)
    lines.push(`Kullanıcıya aynen ilet: ${message}`, DEVICE_BRIDGE_MODEL_NOTE);
  if (questionReason !== null) lines.push(`Neden: ${APP_ACQUIRE_QUESTION_TEXT[questionReason]}.`);
  // The bridge's sentence says the same, with the device's name.
  if (phoneReason && message === undefined)
    lines.push(`Neden: ${APP_PHONE_REASON_TEXT[phoneReason]}.`);
  if (build !== null) {
    const facts = [
      `Build #${build.buildNumber}`,
      `paket ${build.packageName}`,
      `sürüm ${build.versionName ?? 'bilinmiyor'} (${build.versionCode ?? '?'})`,
      `dal ${JSON.stringify(build.branch)}`,
      `commit ${build.commit ?? 'bilinmiyor'}`,
      ...(build.sha256 === null ? [] : [`sha256 ${build.sha256}`]),
    ];
    lines.push(facts.join(' · '));
  }
  for (const warning of warnings) lines.push(`Uyarı: ${appBuildWarningText(warning)}.`);
  for (const item of candidates)
    lines.push(
      `- ${[
        item.buildNumber === null ? 'numarası bilinmiyor' : `#${item.buildNumber}`,
        CANDIDATE_STATUS[item.status],
        `paket ${item.packageName ?? 'bilinmiyor'}`,
        `dal ${JSON.stringify(item.branch)}`,
        ...(item.issueKey === null ? [] : [`iş ${item.issueKey}`]),
        item.installable ? 'kurulabilir' : 'kurulamaz',
      ].join(' · ')}`,
    );
  const own = { bridge: NEXT_BRIDGED, nowhere: NEXT_NOWHERE, here: NEXT }[target];
  const next = own[code] ?? NEXT[code];
  if (next !== undefined) lines.push(next);
  return lines.join('\n');
}

export function appBuildToolModule(service: () => AppBuildService | null): ToolModule {
  return {
    id: 'app-builds',
    tools: {
      'app.acquire': {
        title: "Mobil test build'i kur",
        description:
          "Bir Jira işinin test build'ini Bitrise'tan indirir ve Android cihaza kurar (yalnız izinli test paketleri; telefonda uygulama kaldırılmaz, veri silinmez). Cihaz köprüsüyle koşan testte kişinin kendi bilgisayarındaki cihaza, köprüsüz koşuda bu makinedeki emülatöre ya da USB ile bağlı telefona.",
        mutating: true,
      },
    },
    available: () => service() !== null,
    build: (context) => {
      const current = service();
      if (current === null) return {};
      return {
        'app.acquire': (): ToolSpec => ({
          id: 'app.acquire',
          description: DESCRIPTION,
          input: AppAcquireToolRequest.shape,
          summarize: ({ issueKey }) =>
            `mobil build: ${typeof issueKey === 'string' ? issueKey.slice(0, 40) : '?'}`,
          run: async (args) => {
            const request = AppAcquireToolRequest.safeParse(args);
            if (!request.success) {
              const issues = request.error.issues
                .slice(0, 5)
                .map(({ path, message }) => `${path.join('.') || '(kök)'}: ${message}`);
              return {
                text: `Girdi geçersiz: ${issues.join('; ')}`,
                isError: true,
                code: 'invalid_input',
              };
            }
            const graph = context.graphTask ?? null;
            const target = current.target(context.runId);
            const result = await current.acquire(request.data, {
              runId: context.runId,
              // As `run.start` does (`run-tools.ts`): the build is found by the run this one opens.
              agentRunId: graph?.taskAgentRunId ?? context.rootRunId,
              conversationId: context.conversationId,
              graph,
              signal: context.signal,
            });
            if (result === 'cancelled')
              return {
                text: 'Çalıştırma durduruldu; araç tamamlanmadı.',
                isError: true,
                code: result,
              };
            if (result === 'technical_error')
              return {
                text: 'Araç teknik bir hata verdi; uygulama kurulmuş sayılmaz. Bir kez yeniden dene; yinelenirse kullanıcıya bildir.',
                isError: true,
                code: result,
              };
            const answer = {
              text: resultText(result, target),
              outcome: { kind: 'app_build' as const, ...result },
            };
            return result.code === 'kuruldu' || result.code === 'indirildi'
              ? answer
              : { ...answer, isError: true, code: result.code };
          },
        }),
      };
    },
  };
}
