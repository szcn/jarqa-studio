import { z } from 'zod';
import { Id, JiraIssueKey } from './common.ts';

/* ============ Bir testin kaynakları: Jira ekleri, Figma, Zeplin (K-441 – K-445) ============ */

/**
 * Bir Jira işi test edilirken Studio'nun kendi bulduğu belgeler ve tasarımlar: işin ekleri ile
 * açıklamasındaki, yorumlarındaki ve uzak bağlantılarındaki tasarım adresleri. Koşunun kaydı ve
 * rapor yalnız şunu söyler: hangi kaynak, türü, nereden geldiği, okundu mu, okunamadıysa neden.
 *
 * İçerik, belirteç, imzalı indirme adresi, Figma dosya anahtarı ve Zeplin kimlikleri burada yer
 * ALMAZ. Ad, ekin Jira'daki (maskelenmiş) dosya adı ya da tasarımın okunan başlığıdır.
 */

/** Kaynağın türü. Eklerde uzantıya değil içeriğin ilk baytlarına göre belirlenir. */
export const RunSourceKind = z.enum([
  'pdf',
  'image',
  'sheet',
  'document',
  'html',
  'text',
  'figma',
  'zeplin',
  'google',
  'confluence',
  'other',
]);
export type RunSourceKind = z.infer<typeof RunSourceKind>;

/** Kaynağın işte bulunduğu yer. */
export const RunSourceOrigin = z.enum(['attachment', 'description', 'comment', 'remote_link']);
export type RunSourceOrigin = z.infer<typeof RunSourceOrigin>;

export const RunSourceState = z.enum(['read', 'unreadable']);
export type RunSourceState = z.infer<typeof RunSourceState>;

/** Kaynağın neden okunamadığı. Metni `runSourceReasonText` verir. */
export const RunSourceReason = z.enum([
  /** Figma ya da Zeplin belirteci girilmemiş. */
  'not_connected',
  /** Belirteç reddedildi (geçersiz, süresi dolmuş). */
  'token_invalid',
  /** Servis erişimi reddetti (403): belirteç geçersiz olabilir ya da bu kaynağı görmüyor. */
  'no_access',
  'not_found',
  'rate_limited',
  /** Ağ hatası, zaman aşımı ya da karşı sunucunun hatası. */
  'unavailable',
  /** Dosya tek başına sınırdan büyük. */
  'too_large',
  /** İş başına toplam boyut ya da dosya sayısı sınırı doldu. */
  'issue_limit',
  /** Okunmayan tür: eski .xls / .doc, video, zip, apk, bilinmeyen. */
  'unsupported_type',
  /** Parolayla korunan dosya. */
  'encrypted',
  /** Dosya bozuk ya da türünün biçimine uymuyor. */
  'damaged',
  /** Sıkıştırılmış içerik açılınca sınırı aşıyor (zip bombası koruması). */
  'expands_too_much',
  /** Studio'nun giriş yapamadığı yer (Google, Confluence). */
  'login_required',
  /** İndirme izinli olmayan bir adrese yönlendirildi. */
  'redirect_refused',
  /** Jira bağlantısının içerik politikası içeriğin modele gitmesine izin vermiyor. */
  'content_policy',
  /** Tasarımın görseli çizilemedi. */
  'render_failed',
  /** Bağlantıdan hangi dosya ya da ekran olduğu anlaşılamadı. */
  'link_unrecognized',
  /** Zeplin projesi arşivlenmiş: servis ekranlarını vermiyor (422). */
  'archived',
  /** Bilerek okunmadı: önceki bir test raporu. Testin kararı ondan etkilenmez (K-442). */
  'test_report',
  /** Studio'nun kendi okuma süresi doldu (bir işin bütün kaynakları için tek sınır). */
  'time_limit',
]);
export type RunSourceReason = z.infer<typeof RunSourceReason>;

/** Bir koşuda tutulan kaynak sayısının tavanı. */
export const RUN_SOURCES_MAX = 100;

export const RunSource = z
  .strictObject({
    /** Kaynağın koşu içindeki değişmez kimliği (ekin ya da bağlantının özeti); içerik taşımaz. */
    id: z.string().regex(/^[a-z0-9-]{1,40}$/),
    issueKey: JiraIssueKey,
    kind: RunSourceKind,
    origin: RunSourceOrigin,
    /** Dosya adı ya da tasarımın başlığı: tek satır. */
    name: z
      .string()
      .min(1)
      .max(255)
      .regex(/^\P{Cc}+$/u),
    state: RunSourceState,
    /** `unreadable` iken dolu; `read` iken null. */
    reason: RunSourceReason.nullable(),
    /** Belirlenen biçim (`xlsx`, `png`, `mp4` …); bilinmiyorsa yok. */
    format: z
      .string()
      .regex(/^[a-z0-9]{1,12}$/)
      .optional(),
    /** Okunan baytlar (ek: dosyanın boyutu; tasarım: indirilen görsellerin toplamı). */
    sizeBytes: z.number().int().nonnegative().nullable(),
    /** İçerik sınıra sığmadığı için kısaltılarak okundu (satır, sütun, çerçeve). */
    truncated: z.boolean().optional(),
    /**
     * Eklemeli: okundu, ama bir parçası alınamadı; neden (tasarımın ölçüleri okundu, görseli
     * çizilemedi: `render_failed`). Yalnız `truncated` ile birlikte anlamlıdır.
     */
    truncatedReason: RunSourceReason.optional(),
  })
  // Okunan kaynağın nedeni olmaz; okunamayanın nedeni söylenir.
  .refine((source) => (source.state === 'read') === (source.reason === null), {
    path: ['reason'],
    message: 'durum ile neden birbirini tutmuyor',
  });
export type RunSource = z.infer<typeof RunSource>;

export const RunSources = z.array(RunSource).max(RUN_SOURCES_MAX);
export type RunSources = z.infer<typeof RunSources>;

/** `more`, `known`'a eklenir; aynı işin aynı kaynağı yeniden okunduysa yenisi kalır. */
export function mergeRunSources(
  known: readonly RunSource[],
  more: readonly RunSource[],
): RunSource[] {
  const key = (source: RunSource): string => `${source.issueKey}\n${source.id}`;
  const fresh = new Set(more.map(key));
  return [...known.filter((source) => !fresh.has(key(source))), ...more].slice(-RUN_SOURCES_MAX);
}

/** Türün Türkçe adı (dizin, rapor ve arayüz aynı sözü kullanır). */
export function runSourceKindText(kind: RunSourceKind): string {
  switch (kind) {
    case 'pdf':
      return 'PDF';
    case 'image':
      return 'Görsel';
    case 'sheet':
      return 'Tablo';
    case 'document':
      return 'Belge';
    case 'html':
      return 'HTML';
    case 'text':
      return 'Metin';
    case 'figma':
      return 'Figma';
    case 'zeplin':
      return 'Zeplin';
    case 'google':
      return 'Google';
    case 'confluence':
      return 'Confluence';
    case 'other':
      return 'Diğer';
  }
}

/** Kökenin Türkçe adı. */
export function runSourceOriginText(origin: RunSourceOrigin): string {
  switch (origin) {
    case 'attachment':
      return 'Ek';
    case 'description':
      return 'Açıklamadaki bağlantı';
    case 'comment':
      return 'Yorumdaki bağlantı';
    case 'remote_link':
      return 'İşin web bağlantısı';
  }
}

/** Raporun "Kaynaklar" bölümünde bir satır: ekran, indirilen HTML ve dizin aynı sözü kullanır. */
export interface RunSourceLine {
  id: string;
  name: string;
  /** Tür ve köken: `Tablo · Ek`; koşu birden çok işe baktıysa iş anahtarı da. */
  detail: string;
  read: boolean;
  /** Okunabilirdi, bilerek okunmadı (`test_report`): uyarı değildir. */
  leftOut: boolean;
  /** `Okundu`, `Okundu (kısaltılarak)`, `Okunamadı: <neden>` ya da `Bilerek okunmadı: <neden>`. */
  status: string;
}

/** Kaynak okunabilirdi, ama bilerek okunmadı. */
export function runSourceLeftOut(source: Pick<RunSource, 'reason'>): boolean {
  return source.reason === 'test_report';
}

export function runSourceLines(sources: readonly RunSource[]): RunSourceLine[] {
  const many = new Set(sources.map((source) => source.issueKey)).size > 1;
  return sources.map((source) => ({
    id: `${source.issueKey}-${source.id}`,
    name: source.name,
    detail: [
      ...(many ? [source.issueKey] : []),
      runSourceKindText(source.kind),
      runSourceOriginText(source.origin),
    ].join(' · '),
    read: source.state === 'read',
    leftOut: runSourceLeftOut(source),
    status:
      source.state === 'read'
        ? source.truncated === true
          ? source.truncatedReason !== undefined
            ? `Okundu (kısaltılarak): ${runSourceReasonText({ ...source, reason: source.truncatedReason })}`
            : 'Okundu (kısaltılarak)'
          : 'Okundu'
        : `${runSourceLeftOut(source) ? 'Bilerek okunmadı' : 'Okunamadı'}: ${runSourceReasonText(source)}`,
  }));
}

/** `9 kaynak: 6 okundu, 2 okunamadı, 1 bilerek okunmadı`; sonuncusu yalnız varsa. */
export function runSourceSummary(sources: readonly RunSource[]): string {
  const read = sources.filter((source) => source.state === 'read').length;
  const leftOut = sources.filter(runSourceLeftOut).length;
  return [
    `${sources.length} kaynak: ${read} okundu`,
    `${sources.length - read - leftOut} okunamadı`,
    ...(leftOut > 0 ? [`${leftOut} bilerek okunmadı`] : []),
  ].join(', ');
}

/** Okunamama nedeninin Türkçe metni (dizin, rapor ve arayüz aynı metni kullanır). */
export function runSourceReasonText(source: Pick<RunSource, 'kind' | 'reason' | 'format'>): string {
  const service = source.kind === 'figma' ? 'Figma' : source.kind === 'zeplin' ? 'Zeplin' : 'Jira';
  switch (source.reason) {
    case null:
      return '';
    case 'not_connected':
      return `${service} bağlı değil`;
    case 'token_invalid':
      return `${service} belirteci geçersiz ya da süresi dolmuş`;
    case 'no_access':
      return `${service} erişim vermedi: belirteç geçersiz olabilir ya da bu kaynağı görmüyor`;
    case 'not_found':
      // Servisler erişim yokken de "bulunamadı" der (Zeplin'in belgesi 403 saymaz).
      return service === 'Jira'
        ? 'Kaynak bulunamadı'
        : `${service}’${service === 'Figma' ? 'da' : 'de'} bulunamadı: silinmiş olabilir ya da belirtecin sahibi görmüyor`;
    case 'rate_limited':
      return `${service} hız sınırına ulaşıldı`;
    case 'unavailable':
      return `${service} yanıt vermedi`;
    case 'too_large':
      return 'Dosya 20 MB sınırından büyük';
    case 'issue_limit':
      return 'İş başına okuma sınırı doldu (60 MB, 30 dosya)';
    case 'unsupported_type':
      return source.format ? `Bu tür okunmuyor (${source.format})` : 'Bu tür okunmuyor';
    case 'encrypted':
      return 'Dosya parolayla korunuyor';
    case 'damaged':
      return 'Dosya bozuk';
    case 'expands_too_much':
      return 'Sıkıştırılmış içerik açılınca sınırı aşıyor';
    case 'login_required':
      return source.kind === 'google'
        ? 'Google girişi gerekiyor'
        : source.kind === 'confluence'
          ? 'Confluence girişi gerekiyor'
          : 'Giriş gerekiyor';
    case 'redirect_refused':
      return 'İndirme izinli olmayan bir adrese yönlendirildi';
    case 'content_policy':
      return 'Jira bağlantısının içerik politikası izin vermiyor';
    case 'render_failed':
      return 'Tasarımın görseli çizilemedi';
    case 'link_unrecognized':
      return 'Bağlantıdan hangi tasarım olduğu anlaşılamadı';
    case 'archived':
      return `${service} projesi arşivlenmiş`;
    case 'test_report':
      return 'önceki bir test raporu; karar ondan etkilenmesin';
    case 'time_limit':
      return 'Okuma süresi doldu';
  }
}

/* ------------------------------------------------ iş düzeyinde okuma notu (K-441) */

/**
 * Bir işin kaynakları için, tek tek kaynakların üstünde söylenen söz. `failed`: okuma denendi,
 * iş düzeyinde olmadı (Jira yanıt vermedi, bağlı değil, içerik politikası, süre). `not_read`:
 * işin eki olduğu biliniyor, ama bu koşuda kaynak okuma hiç çağrılmadı. `incomplete`: okundu,
 * ama işteki eklerin, yorumların ya da bağlantıların tamamına bakılamadı (bir tavan, okunamayan
 * bir parça). Not yoksa söylenecek bir şey yoktur: uydurulmaz.
 */
export const RunSourceNoteState = z.enum(['failed', 'not_read', 'incomplete']);
export type RunSourceNoteState = z.infer<typeof RunSourceNoteState>;

export const RunSourceNote = z
  .strictObject({
    issueKey: JiraIssueKey,
    state: RunSourceNoteState,
    /** `failed` iken dolu; ötekilerde null. */
    reason: RunSourceReason.nullable(),
  })
  .refine((note) => (note.state === 'failed') === (note.reason !== null), {
    path: ['reason'],
    message: 'durum ile neden birbirini tutmuyor',
  });
export type RunSourceNote = z.infer<typeof RunSourceNote>;

/** Bir koşuda tutulan not sayısının tavanı (iş başına bir not). */
export const RUN_SOURCE_NOTES_MAX = 20;
export const RunSourceNotes = z.array(RunSourceNote).max(RUN_SOURCE_NOTES_MAX);
export type RunSourceNotes = z.infer<typeof RunSourceNotes>;

/**
 * `issueKey` işinin yeni okuması `known`'a işlenir: işin eski notu gider, `note` doluysa eklenir
 * (eksiksiz biten bir okuma eski "okunamadı" notunu siler).
 */
export function mergeRunSourceNotes(
  known: readonly RunSourceNote[],
  issueKey: string,
  note: RunSourceNote | null,
): RunSourceNote[] {
  return [
    ...known.filter((entry) => entry.issueKey !== issueKey),
    ...(note !== null ? [note] : []),
  ].slice(-RUN_SOURCE_NOTES_MAX);
}

/** Notun Türkçe satırı (dizin, rapor ve arayüz aynı sözü kullanır). `many`: iş anahtarı da yazılır. */
export function runSourceNoteText(note: RunSourceNote, many = false): string {
  const key = many ? ` (${note.issueKey})` : '';
  switch (note.state) {
    case 'failed':
      return `Kaynaklar okunamadı${key}: ${runSourceReasonText({ kind: 'other', reason: note.reason })}`;
    case 'not_read':
      return `Kaynaklar okunmadı${key}: işin Jira’da eki var, ama bu koşuda kaynak okuma çağrılmadı`;
    case 'incomplete':
      return `Kaynakların tamamı okunamadı${key}: Jira’daki eklerin, yorumların ya da bağlantıların bir kısmına bakılamadı; kaynak kaçmış olabilir`;
  }
}

/** Rapordaki not satırları; birden çok iş varsa iş anahtarıyla. */
export function runSourceNoteLines(
  notes: readonly RunSourceNote[],
  sources: readonly RunSource[] = [],
): { id: string; state: RunSourceNoteState; text: string }[] {
  const keys = new Set([...notes, ...sources].map((entry) => entry.issueKey));
  return notes.map((note) => ({
    id: `${note.issueKey}-${note.state}`,
    state: note.state,
    text: runSourceNoteText(note, keys.size > 1),
  }));
}

/* ------------------------------------------------ tasarım belirteçleri (Figma, Zeplin) */

export const DesignProvider = z.enum(['figma', 'zeplin']);
export type DesignProvider = z.infer<typeof DesignProvider>;

/** `PUT /api/sources/:provider/token`. */
export const SaveDesignTokenRequest = z.strictObject({
  token: z
    .string()
    .trim()
    .min(1)
    .max(4000)
    .regex(/^[\x21-\x7e]+$/, 'belirteç boşluk ya da özel karakter içeremez'),
});
export type SaveDesignTokenRequest = z.infer<typeof SaveDesignTokenRequest>;

/** `PUT` ve `DELETE /api/sources/:provider/token`'ın yanıtı. */
export const DesignTokenStatus = z.object({ provider: DesignProvider, tokenStored: z.boolean() });
export type DesignTokenStatus = z.infer<typeof DesignTokenStatus>;

/** `GET /api/sources`: iki sağlayıcının durumu. Belirtecin kendisi hiçbir yanıtta yoktur. */
export const SourcesOverview = z.object({
  secureStoreAvailable: z.boolean(),
  providers: z.array(DesignTokenStatus).length(DesignProvider.options.length),
});
export type SourcesOverview = z.infer<typeof SourcesOverview>;

/**
 * `POST /api/sources/:provider/test`: belirtecin sahibini soran tek GET. `belirtec_gecersiz`:
 * servis belirteci reddetti (geçersiz, süresi dolmuş; Figma'da hesap okuma kapsamı olmayan
 * belirteç de böyle görünür).
 */
export const DesignAccessCode = z.enum([
  'tamam',
  'belirtec_yok',
  'belirtec_gecersiz',
  'hiz_siniri',
  'ulasilamadi',
]);
export type DesignAccessCode = z.infer<typeof DesignAccessCode>;

export const DesignAccessResponse = z.object({
  provider: DesignProvider,
  code: DesignAccessCode,
});
export type DesignAccessResponse = z.infer<typeof DesignAccessResponse>;

/** Olay yükü: bir kaynak okundu ya da okunamadı. Ad ve adres taşımaz. */
export const RunSourceReadPayload = z.strictObject({
  issueKey: JiraIssueKey,
  agentRunId: Id.nullable(),
  conversationId: Id.nullable(),
  kind: RunSourceKind,
  state: RunSourceState,
  reason: RunSourceReason.nullable(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  durationMs: z.number().int().nonnegative(),
});
export type RunSourceReadPayload = z.infer<typeof RunSourceReadPayload>;
