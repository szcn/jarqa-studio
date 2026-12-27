/**
 * Şirket bilgisinin yaprak kimlikleri ve plan atıfları (FAZ 7.3 / 7.4). Ayrı dosyadır: test planı
 * (`orchestration.ts`) bunlara başvurur ve `knowledge.ts` → `jira.ts` → `report.ts` →
 * `orchestration.ts` döngüsüne girmemelidir. Yalnız `zod`a dayanır.
 */
import { z } from 'zod';

/** İçe alınabilen kaynak türleri. `git`: yetkili depo, salt okunur (koddan türetilen bilgi). */
export const KnowledgeSourceKind = z.enum(['jira', 'confluence', 'markdown', 'git']);
export type KnowledgeSourceKind = z.infer<typeof KnowledgeSourceKind>;

/**
 * Mantıksal bilgi alanları (7.3 §9). Bankanın içinde `area:<değer>` etiketi ve `area` metadata'sı
 * olarak taşınır; erişim ayrımı DEĞİLDİR (ayrım bankadır).
 */
export const KnowledgeLogicalArea = z.enum([
  'company_general',
  'business_rules',
  'architecture',
  'qa_standards',
  'historical_defects',
  'domain_knowledge',
  'verified_findings',
]);
export type KnowledgeLogicalArea = z.infer<typeof KnowledgeLogicalArea>;

/** Fiziksel banka kimliği (`<önek>-<kapsam>` ya da `<önek>-<kapsam>-local`). */
export const KnowledgeBankId = z.string().regex(/^[a-z0-9][a-z0-9-]{1,79}$/);
export type KnowledgeBankId = z.infer<typeof KnowledgeBankId>;

/**
 * K-181. Kararlı belge kimliği (7.3 §7):
 *  - `jira/<site>/<kayıt-kimliği>` (sayısal Jira kimliği; anahtar taşınsa da aynı kalır),
 *  - `confluence/<site>/<sayfa-kimliği>`,
 *  - `git/<depo>/<yol>`,
 *  - `markdown/<koleksiyon>/<dosya>` (koleksiyon köküne göre göreli, `/` ayraçlı).
 * `<site>` makine adı DEĞİLDİR (K-127): `s` + kök adresin (scheme + host + port, küçük harf)
 * sha256 özetinin ilk 8 onaltılık hanesi (`knowledgeSiteId`, sunucuda).
 */
export const KNOWLEDGE_DOCUMENT_ID_PATTERN =
  // eslint-disable-next-line no-control-regex -- control characters are what it refuses
  /^(?:jira|confluence)\/s[0-9a-f]{8}\/[A-Za-z0-9._-]{1,64}$|^(?:git|markdown)\/[a-z0-9](?:[a-z0-9._-]{0,58}[a-z0-9])?\/[^\u0000-\u001f]{1,500}$/;
export const KnowledgeDocumentId = z.string().max(600).regex(KNOWLEDGE_DOCUMENT_ID_PATTERN);
export type KnowledgeDocumentId = z.infer<typeof KnowledgeDocumentId>;

/**
 * Bir bilginin dayanağı:
 *  - `source`: kaynak belgeden (Jira, Confluence, Markdown, git'teki doğrudan belge ya da
 *    değişiklik belgesi) çıkarılmış olgu;
 *  - `derived`: Hindsight'ın birden çok olgudan birleştirdiği gözlem ya da yansıtma (reflect)
 *    yanıtı; kaynakları listelenir ama metin kaynakta birebir yoktur;
 *  - `unverified`: yerel modelin koddan yazdığı belge, ya da belgesi Studio'da çözülemeyen bilgi.
 * Doğrulanmamış bilgi doğrudan doğrulama (assertion) olamaz (K-226).
 */
export const KnowledgeVerification = z.enum(['source', 'derived', 'unverified']);
export type KnowledgeVerification = z.infer<typeof KnowledgeVerification>;

/**
 * Belgenin türü (koddan bilgi ayrımı, K-222): `document` (Jira, Confluence, Markdown),
 * `code_direct` (git'teki README, Markdown, OpenAPI özeti, test tanımı), `code_change` (Jira ↔ kod
 * değişiklik belgesi, K-215), `code_generated` (yerel modelin koddan yazdığı belge, K-202).
 */
export const KnowledgeDocKind = z.enum([
  'document',
  'code_direct',
  'code_change',
  'code_generated',
]);
export type KnowledgeDocKind = z.infer<typeof KnowledgeDocKind>;

/** Konuşma içinde kararlı kaynak etiketi: `K1`, `K2`, … (en çok `K999`). */
export const KnowledgeRefLabel = z.string().regex(/^K[1-9]\d{0,2}$/);
export type KnowledgeRefLabel = z.infer<typeof KnowledgeRefLabel>;

/**
 * Senaryonun bilgi dayanağı (sunucu `plan.submit`'te yazar, K-226): `none` atıf yok, `source` en az
 * bir kaynak belge (kod dışı, `source`), `code_only` yalnız kod bilgisi (kodun bugünkü davranışı iş
 * kuralı DEĞİLDİR), `unverified_only` yalnız doğrulanmamış / türetilmiş bilgi. `source` dışındaki
 * atıflı senaryo `designed` olamaz: `pending` + doğrulama gerekçesi.
 */
export const KnowledgeBasis = z.enum(['none', 'source', 'code_only', 'unverified_only']);
export type KnowledgeBasis = z.infer<typeof KnowledgeBasis>;

/**
 * FAZ 8 §9 (K-247): bilginin görevdeki ROLÜ. Doğrulama düzeyinden (`KnowledgeVerification`) ve
 * mantıksal alandan (`KnowledgeLogicalArea`) ayrıdır: aynı alandaki iki belge farklı rol taşıyabilir.
 * Rolü bilgi geçidi (paket D) belge türü, alan ve metadata'dan kural tabanlı yazar; model yazmaz.
 *  - `acceptance_criteria`: güncel kabul kriteri (Jira kaydının kriterleri, onaylı kriter belgesi);
 *  - `business_rule`: onaylı şirket iş kuralı;
 *  - `technical_contract`: güncel teknik sözleşme (OpenAPI, şema);
 *  - `technical_doc`: doğrulanmış teknik doküman;
 *  - `historical_defect`: GEÇMİŞ bug kaydı. Açık hata DEĞİLDİR: regresyon adayıdır, beklenen
 *    davranış değildir;
 *  - `qa_learning`: doğrulanmış QA öğrenimi (`verified_findings`);
 *  - `ai_suggestion`: model önerisi ya da doğrulanmamış / türetilmiş bilgi.
 * Kodun bugünkü davranışı (`code_*` belge türleri) hiçbir zaman `business_rule` ya da
 * `acceptance_criteria` olmaz (K-226): en çok `technical_doc` / `technical_contract`.
 */
export const KnowledgeSourceRole = z.enum([
  'acceptance_criteria',
  'business_rule',
  'technical_contract',
  'technical_doc',
  'historical_defect',
  'qa_learning',
  'ai_suggestion',
]);
export type KnowledgeSourceRole = z.infer<typeof KnowledgeSourceRole>;

/**
 * Öncelik sırası (§9), en güçlüden en zayıfa. Bağlam bloğu bu sırayla dizilir; skill bileşiminde
 * iki kural çelişirse "kaynak önceliğine göre" önerilen çözüm bu sıradır (kullanıcı yine görür).
 */
export const KNOWLEDGE_SOURCE_ROLE_PRIORITY = [
  'acceptance_criteria',
  'business_rule',
  'technical_contract',
  'technical_doc',
  'historical_defect',
  'qa_learning',
  'ai_suggestion',
] as const satisfies readonly KnowledgeSourceRole[];

/** Küçük sayı daha güçlü kaynak; bilinmeyen rol en zayıf sayılır. */
export function knowledgeRolePriority(role: KnowledgeSourceRole): number {
  const index = (KNOWLEDGE_SOURCE_ROLE_PRIORITY as readonly string[]).indexOf(role);
  return index < 0 ? KNOWLEDGE_SOURCE_ROLE_PRIORITY.length : index;
}

/**
 * FAZ 8 §9 (eklemeli, paket D, K-255): kaydın kaynaktaki yaşam durumu, yalnız kaynak metadata'sından
 * (Jira `status_category` / `status` / `resolution`, Confluence `page_status`); bilinmiyorsa null.
 *  - `open`: kayıt kaynağında açık (bir hata kaydı için bile bugünkü davranış hakkında hüküm DEĞİL);
 *  - `resolved`: kapalı / çözülmüş;
 *  - `obsolete`: vazgeçilmiş, yinelenen, geçersiz ya da arşivlenmiş: güncel kural sayılmaz (`stale`).
 */
export const KnowledgeRecordStatus = z.enum(['open', 'resolved', 'obsolete']);
export type KnowledgeRecordStatus = z.infer<typeof KnowledgeRecordStatus>;

/**
 * FAZ 8 §9: kaynaklar arasında gösterilmesi gereken belirsizlik. Yalnız etiket ve kod taşır;
 * `note` kısa açıklamadır (kaynak metni alıntılanmaz). `TestPlan.knowledgeUncertainties`'te
 * (K-255) `conflict` ajanın bildirimidir (iki metnin çeliştiğini yalnız model okuyarak görebilir;
 * sunucu etiketleri konuşmanın kaynak defteriyle doğrular, en az iki ayrı kaynak ister); diğer
 * türleri sunucu rol, dayanak ve kayıt durumundan türetir, ajanın verdiği yok sayılır.
 *  - `conflict`: iki kaynak birbirini tutmuyor;
 *  - `stale`: kaynak güncel olmayabilir (eski sürüm, kapalı kaynak);
 *  - `unverified_only`: dayanak yalnız doğrulanmamış / türetilmiş bilgi;
 *  - `historical_only`: dayanak yalnız geçmiş bug kaydı (bugünkü davranış hakkında hüküm değil);
 *  - `code_only`: dayanak yalnız kodun bugünkü davranışı (iş kuralı değil, K-226).
 */
export const KnowledgeUncertainty = z.object({
  kind: z.enum(['conflict', 'stale', 'unverified_only', 'historical_only', 'code_only']),
  labels: z.array(KnowledgeRefLabel).min(1).max(20),
  note: z.string().max(300).nullable(),
});
export type KnowledgeUncertainty = z.infer<typeof KnowledgeUncertainty>;

/** Planın dayandığı bilgi kaynağı (sunucu çözer; ajanın verdiği değer yok sayılır). */
export const KnowledgePlanSource = z.object({
  label: KnowledgeRefLabel,
  documentId: KnowledgeDocumentId,
  bank: KnowledgeBankId,
  title: z.string().max(300).nullable(),
  sourceType: KnowledgeSourceKind.nullable(),
  docKind: KnowledgeDocKind,
  verification: KnowledgeVerification,
  codeDerived: z.boolean(),
  /** FAZ 8 (eklemeli, paket D yazar): kaynağın rolü. FAZ 8 öncesi kayıtlarda yok. */
  role: KnowledgeSourceRole.optional(),
  /** FAZ 8 (eklemeli, paket D yazar, K-255): kaydın kaynaktaki durumu; bilinmiyorsa null. */
  recordStatus: KnowledgeRecordStatus.nullable().optional(),
});
export type KnowledgePlanSource = z.infer<typeof KnowledgePlanSource>;
