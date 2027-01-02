/**
 * K-446 – K-448: kalan testlerin bulgularını kod değiştirebilen bir geliştirme ajanına verme ve
 * düzeltmeyi yeniden test etme (`docs/EXTERNAL-APPS.md` §5). Ajan Studio'ya bağlanır, Studio ajana
 * bağlanmaz; Jira'ya burada hiçbir şey yazılmaz.
 */
import { z } from 'zod';

import { Id, Timestamp } from './common.ts';
import { ReportVerdict } from './report.ts';

/**
 * Düzeltme isteğinin durumu. Yazan: `waiting`, `retesting`, `passed`, `failed`, `unverified` ve
 * `cancelled` Studio; `taken`, `ready`, `deployed` ve `declined` ajan.
 *
 * - `waiting`: kişi gönderdi, ajan henüz almadı.
 * - `taken`: sırada ya da kod yazılıyor. `ready`: PR hazır, test ortamına alınması bekleniyor.
 * - `deployed`: düzeltme test ortamında; yeniden testi Studio başlatacak. `retesting`: sürüyor.
 * - Son durumlar: `passed` (yeniden test geçti), `failed` (kalan test var), `unverified` (yeniden
 *   test sonuç vermedi), `declined` (ajan almadı ya da düzeltemedi), `cancelled` (kişi vazgeçti).
 */
export const FixState = z.enum([
  'waiting',
  'taken',
  'ready',
  'deployed',
  'retesting',
  'passed',
  'failed',
  'unverified',
  'declined',
  'cancelled',
]);
export type FixState = z.infer<typeof FixState>;

const FINAL: ReadonlySet<FixState> = new Set([
  'passed',
  'failed',
  'unverified',
  'declined',
  'cancelled',
]);
export const isFixFinal = (state: FixState): boolean => FINAL.has(state);

/** Ajanın bildirebildiği durumlar. */
export const FixAgentState = FixState.extract(['taken', 'ready', 'deployed', 'declined']);
export type FixAgentState = z.infer<typeof FixAgentState>;

export const FIX_NOTE_MAX = 2000;
export const FIX_MESSAGE_MAX = 1000;
export const FIX_PULL_REQUESTS_MAX = 20;
/** İstekte adıyla sayılan kalan test; hepsi bulgu dosyasındadır. */
export const FIX_FAILED_MAX = 50;
/** Bulgu dosyasıyla verilen ekran görüntüsü. */
export const FIX_EVIDENCE_MAX = 12;
/** Ajan bu kadar süredir istek okumadıysa "şu an bağlı değil" denir; istek yine bekler. */
export const FIX_AGENT_SILENT_MS = 10 * 60_000;

/** Yeniden testin kararı: raporun kararı (`ReportVerdict`); koşu sürerken yoktur. */
export const FixRetestVerdict = ReportVerdict.exclude(['in_progress']);
export type FixRetestVerdict = z.infer<typeof FixRetestVerdict>;

/** Kişinin gördüğü istek (`GET /api/test-runs/:id/fix`). */
export const RunFix = z.object({
  id: Id,
  state: FixState,
  jiraKey: z.string().max(40),
  /** İsteğin gönderildiği koşu. */
  runId: Id,
  /**
   * Bulguları giden koşular; ilki `runId`. Bir test isteği birden çok koşu açabilir (arayüz ile
   * API, web ile mobil); hepsinin kalan testleri birlikte gider (K-456).
   */
  runIds: z.array(Id).min(1),
  /** `person`: kişi rapordan gönderdi; `agent`: ajan, kendi başlattığı koşu için kendisi açtı. */
  openedBy: z.enum(['person', 'agent']),
  note: z.string().max(FIX_NOTE_MAX).nullable(),
  /** Kalan testlerin adları (en çok `FIX_FAILED_MAX`); web dışında koştuğu yerle: "[Android] …". */
  failed: z.array(z.string().max(300)).max(FIX_FAILED_MAX),
  /** Son durumu açıklayan cümle: ajanınki ya da yeniden test beklerken Studio'nunki. */
  message: z.string().max(FIX_MESSAGE_MAX).nullable(),
  pullRequests: z.array(z.string().max(500)).max(FIX_PULL_REQUESTS_MAX),
  /** Yeniden test başlayınca dolar; `runId` koşu açılınca, `verdict` koşu bitince. */
  retest: z.object({ runId: Id.nullable(), verdict: FixRetestVerdict.nullable() }).nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type RunFix = z.infer<typeof RunFix>;

/** Ajanın gördüğü istek: kişinin kimliği (e-posta) ve adreslerle. */
export const Fix = RunFix.extend({
  conversationId: Id,
  person: z.object({ identity: z.string().max(254), name: z.string().max(200) }),
  /** Raporun Studio'daki adresi (giriş ister); kurulumun adresi bilinmiyorsa null. */
  studioUrl: z.string().max(1000).nullable(),
});
export type Fix = z.infer<typeof Fix>;

/* ---------------------------------------------------------------- kişinin yolu */

/** Bu koşu neden gönderilemez. */
export const FixBlocker = z.enum([
  /** Hiçbir ajan istekleri okumadı: kurulumda bağlı bir geliştirme ajanı yok. */
  'no_agent',
  'run_not_finished',
  /** Aynı test isteğinin başka bir koşusu sürüyor ya da açılmak üzere (K-456). */
  'request_not_finished',
  'no_jira_key',
  'no_failed_tests',
  /** Koşunun sohbeti silinmiş: yeniden test orada koşacaktı. */
  'no_conversation',
  /** Bu Jira işinin bitmemiş bir isteği var (bu koşunun ya da başka bir koşunun). */
  'already_open',
  /** Başkasının koşusuna bakan yönetici: gönderme ve geri alma koşunun sahibinindir. */
  'not_owner',
]);
export type FixBlocker = z.infer<typeof FixBlocker>;

/** Sunucunun 409 iletisi; arayüz düğmeyi göstermez, MCP ve ajan bu cümleyi görür. */
export const FIX_BLOCKER_TEXT: Record<FixBlocker, string> = {
  no_agent: 'Bu kurulumda bağlı bir geliştirme ajanı yok.',
  run_not_finished: 'Koşu henüz bitmedi; bulgular koşu bitince gönderilir.',
  request_not_finished:
    'Bu testin işi sürüyor; bulgular bütün koşuları bitince birlikte gönderilir.',
  no_jira_key: 'Koşu bir Jira işine bağlı değil; geliştirme ajanı Jira işi üzerinden çalışır.',
  no_failed_tests: 'Koşuda kalan test yok; gönderilecek bulgu yok.',
  no_conversation: 'Koşunun sohbeti silinmiş; düzeltme yeniden test edilemez.',
  already_open: 'Bu Jira işinin bulguları zaten geliştirme ajanında.',
  not_owner: 'Bulguları yalnız koşuyu başlatan kişi gönderir.',
};

/** `GET /api/test-runs/:id/fix`. */
export const RunFixStatus = z.object({
  agent: z.object({
    /** `absent`: hiç istek okumadı; `connected`; `silent`: 10 dakikadır okumadı. */
    state: z.enum(['absent', 'connected', 'silent']),
    seenAt: Timestamp.nullable(),
  }),
  /** Null: gönderilebilir. */
  blocker: FixBlocker.nullable(),
  /** Gönderilirse gidecek kalan testlerin adları; gönderilemiyorsa boş. */
  failed: z.array(z.string().max(300)).max(FIX_FAILED_MAX),
  /** Bulguları gidecek koşular, bu koşu başta; gönderilemiyorsa boş. */
  runIds: z.array(Id),
  /** Bu koşunun bulgularını taşıyan en yeni istek. */
  fix: RunFix.nullable(),
  /** Bu koşu bir düzeltmenin yeniden testiyse o istek: neyin yeniden sınandığı ve nasıl bittiği. */
  retestOf: RunFix.nullable(),
});
export type RunFixStatus = z.infer<typeof RunFixStatus>;

/**
 * `POST /api/test-runs/:id/fix` → 201 `RunFix`. Gönderilemiyorsa 409 (`FIX_BLOCKER_TEXT`).
 * `POST /api/test-runs/:id/fix/cancel` → `RunFix`; yalnız `waiting` iken, sonra 409.
 */
export const SendFixRequest = z.strictObject({
  note: z.string().trim().max(FIX_NOTE_MAX).optional(),
});
export type SendFixRequest = z.infer<typeof SendFixRequest>;

/* ----------------------------------------------------------------- ajanın yolu */

/**
 * `GET /api/external/fixes?state=a,b`: verilmezse bitmemiş olanlar; eskiden yeniye. Yanıt en çok
 * 200 istek taşır: anahtarın görebildiklerinin en yenileri (K-469).
 */
export const ListFixesQuery = z.object({
  state: z
    .string()
    .max(200)
    .transform((value) => value.split(',').map((item) => item.trim()))
    .pipe(z.array(FixState).min(1))
    .optional(),
});
export const FixListResponse = z.object({ items: z.array(Fix) });
export type FixListResponse = z.infer<typeof FixListResponse>;

/** `POST /api/external/fixes` (+ `X-Studio-Person`): kişinin bir koşusu için; `taken` başlar. */
export const OpenFixRequest = z.strictObject({
  runId: Id,
  note: z.string().trim().max(FIX_NOTE_MAX).optional(),
});
export type OpenFixRequest = z.infer<typeof OpenFixRequest>;

/** `POST /api/external/fixes/:id`: ajanın bildirdiği durum. Verilmeyen alan değişmez. */
export const ReportFixRequest = z.strictObject({
  state: FixAgentState,
  message: z.string().trim().max(FIX_MESSAGE_MAX).nullable().optional(),
  pullRequests: z
    .array(z.url({ protocol: /^https$/, error: 'Bir https adresi olmalı' }).max(500))
    .max(FIX_PULL_REQUESTS_MAX)
    .optional(),
});
export type ReportFixRequest = z.infer<typeof ReportFixRequest>;

/** `GET /api/external/fixes/:id/brief`: bulgu dosyası ve verilebilen ekran görüntüleri. */
export const FixBrief = z.object({
  markdown: z.string(),
  evidence: z
    .array(
      z.object({
        id: Id,
        /** Metnin andığı ad; dosya bu adla kaydedilir. */
        fileName: z.string().regex(/^[a-z0-9-]+\.(png|jpg|webp)$/),
        mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
        sizeBytes: z.number().int().nonnegative(),
      }),
    )
    .max(FIX_EVIDENCE_MAX),
});
export type FixBrief = z.infer<typeof FixBrief>;
