/**
 * Bilgi ayarları (FAZ 7.4 §5) ve gizlilik kipi. Yaprak modül: koşu kaydı (`execution.ts`) da
 * buradan okur; `knowledge-gateway.ts` aynı adları yeniden dışa verir.
 */
import { z } from 'zod';
import { Id } from './common.ts';
import { KnowledgeBankId, KnowledgeLogicalArea } from './knowledge-refs.ts';

/* ------------------------------------------------------------- gizlilik */

/**
 * K-221 / K-222 (sahip kararları 2026-12-19 ve 2026-12-20, K-184): ajanlar Claude'da (şirket
 * hesabı) çalışır, Hindsight şirket içinde kurulur.
 *  - `full_local`: şirket bilgisi dış modele hiç gitmez. Ajanlar bilgi metni almaz (yalnız
 *    "bilgi bu kipte modele verilmez" notu); Bilgi ekranı (yerel kullanıcı) yine görür.
 *  - `company_allowed`: `external_model_allowed` bankaların bilgisi ajan bağlamına girebilir;
 *    `local_only` içerik (kod bankaları) girmez.
 *  - `company_and_code_derived` (VARSAYILAN, K-222): ek olarak yerel git bankasının belgeleri
 *    (Jira ↔ kod değişiklik belgeleri, yerel modelin koddan yazdığı açıklayıcı belgeler). Tek
 *    koruma (#320, sahip yanıtı bekleniyor): `-local` metindeki çitli ve girintili kod blokları
 *    Claude'a gitmeden çıkarılır; satır içi kod kalır. Koruma tek bir ayarla
 *    (`STUDIO_KNOWLEDGE_STRIP_LOCAL_CODE_BLOCKS`) kapatılabilir.
 * Hangi belge, banka ve kipin kullanıldığı konuşma, çalıştırma ve ajan başına kaydedilir (yalnız
 * kimlik ve sayı, içerik değil).
 */
export const KnowledgePrivacyMode = z.enum([
  'full_local',
  'company_allowed',
  'company_and_code_derived',
]);
export type KnowledgePrivacyMode = z.infer<typeof KnowledgePrivacyMode>;
export const DEFAULT_KNOWLEDGE_PRIVACY_MODE: KnowledgePrivacyMode = 'company_and_code_derived';

/** Belge metadata'sındaki serbest alan adı (`domain`, ör. `favorites`). */
export const KnowledgeDomainName = z.string().trim().min(1).max(120);

/* --------------------------------------------------------------- ayarlar */

/**
 * Skill Mode bilgi ayarları (7.4 §5). Genel varsayılan (`/api/knowledge/settings`) ve konuşma
 * başına (`/api/knowledge/conversations/:id`). Boş liste "hepsi" demektir (izin verilenlerin
 * hepsi); liste yetki VERMEZ, yalnız daraltır.
 */
export const KnowledgeSettings = z.object({
  /** Company Knowledge açık mı. Kapalıyken hiçbir sorgu yapılmaz. */
  enabled: z.boolean(),
  privacyMode: KnowledgePrivacyMode,
  /** Mantıksal alanlar (domain seçimi); boş = hepsi. Hindsight'a `area:<alan>` etiketiyle gider. */
  areas: z.array(KnowledgeLogicalArea).max(7),
  /** Belge `domain` adları (ör. `favorites`); sorguyu yönlendirir, süzmez. */
  domains: z.array(KnowledgeDomainName).max(20),
  /** Seçili Studio kaynakları; boş = izinli hepsi. */
  sourceIds: z.array(Id).max(50),
  /** Seçili bankalar; boş = izinli hepsi. */
  banks: z.array(KnowledgeBankId).max(30),
});
export type KnowledgeSettings = z.infer<typeof KnowledgeSettings>;

export const DEFAULT_KNOWLEDGE_SETTINGS: KnowledgeSettings = {
  enabled: true,
  privacyMode: DEFAULT_KNOWLEDGE_PRIVACY_MODE,
  areas: [],
  domains: [],
  sourceIds: [],
  banks: [],
};

/**
 * K-359: koşunun başladığı andaki bilgi ayarı (koşu kaydına yazılır; rapordan hangi ayarla
 * koşulduğu okunur). `inherited`: konuşmanın kendi ayarı yoktu, genel varsayılan geçerliydi.
 */
export const RunKnowledge = z.object({ settings: KnowledgeSettings, inherited: z.boolean() });
export type RunKnowledge = z.infer<typeof RunKnowledge>;
