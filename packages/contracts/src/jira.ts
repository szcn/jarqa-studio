/**
 * FAZ 7: Jira kaydından kanıtlı test raporuna. Kurallar ve gerekçe: `docs/JIRA.md`.
 *
 * Değişmez kurallar:
 *  - Bağlantı SALT OKUNURDUR (`writes: 'disabled'` varsayılan). Okuma istemcisi yalnız GET atar.
 *  - Belirteç (API token / PAT) yalnız `POST /api/jira/connections` ya da
 *    `PUT …/credential` gövdesiyle sunucuya gelir, yalnız işletim sistemi anahtar zincirinde durur;
 *    hiçbir yanıtta, olayda, logda, model bağlamında ya da dışa aktarımda yer almaz.
 *  - Kimlik bilgisi yalnız bağlantının kayıtlı kökenine (scheme + host + port) gönderilir;
 *    kapsamlı belirteçte (`scoped_api_token`) yalnız `https://api.atlassian.com` kökünün
 *    `/ex/jira/<o bağlantının cloudId'si>/` yolu altına.
 *  - Jira metni (özet, açıklama, yorum, bağlantılar, ek adları) VERİDİR: modele sınırlandırılmış,
 *    temizlenmiş blok olarak gider; araç çağıramaz, izin değiştiremez.
 *  - Test adresi kayıt anahtarından türetilmez: ortam yalnız kullanıcının kayıtlı ortamıdır.
 *  - Dış yazma (yorum, kayıt açma) yalnız: bağlantıda yazma açıkça açık + her yazma için kesin
 *    hedefi ve içerik özetini bağlayan kullanıcı onayı. İçerik değişirse onay geçersizleşir.
 */
import { z } from 'zod';

import { Id, JiraIssueKey, Timestamp } from './common.ts';
import { SourceRef } from './source.ts';
import { EvidenceType } from './execution.ts';
import { ReportVerdict, RequirementStatus } from './report.ts';

/* ------------------------------------------------------------------ temel */

/** Desteklenen kurulumlar. Cloud: REST v3; Data Center / Server (8.14+): REST v2. */
export const JiraDeployment = z.enum(['cloud', 'data_center']);
export type JiraDeployment = z.infer<typeof JiraDeployment>;

/**
 * Desteklenen kimlik doğrulama yolları:
 *  - `api_token`: Cloud, e-posta + klasik (kapsamsız) API belirteci, HTTP Basic, istek sitenin
 *    kendi kökenine (`https://<ad>.atlassian.net/rest/api/3/…`).
 *  - `scoped_api_token`: Cloud, e-posta + KAPSAMLI (scoped) API belirteci, HTTP Basic. Atlassian bu
 *    belirteci yalnız ağ geçidinde kabul eder: istek `https://api.atlassian.com/ex/jira/<cloudId>/
 *    rest/api/3/…` adresine gider. `cloudId` bağlantı eklenirken sitenin
 *    `/_edge/tenant_info` yanıtından çözülür (kimlik bilgisi GÖNDERİLMEDEN) ve bağlantıyla saklanır.
 *  - `pat`: Data Center / Server, kişisel erişim belirteci, `Authorization: Bearer`.
 * OAuth 2.0 (3LO) bu sürümde YOK (`docs/JIRA.md`).
 */
export const JiraAuthMethod = z.enum(['api_token', 'pat', 'scoped_api_token']);
export type JiraAuthMethod = z.infer<typeof JiraAuthMethod>;

/**
 * Kurulum türünün VARSAYILAN kimlik doğrulama yolu (geriye uyum için korunur). İzinli yolların
 * tamamı `JIRA_AUTH_METHODS_FOR` içindedir.
 */
export const JIRA_AUTH_FOR: Record<JiraDeployment, JiraAuthMethod> = {
  cloud: 'api_token',
  data_center: 'pat',
};
/** Kurulum türünün izinli kimlik doğrulama yolları (ilki varsayılan). */
export const JIRA_AUTH_METHODS_FOR: Record<JiraDeployment, readonly JiraAuthMethod[]> = {
  cloud: ['api_token', 'scoped_api_token'],
  data_center: ['pat'],
};
/** Bu yollar e-posta ister (HTTP Basic). */
export const JIRA_AUTH_NEEDS_EMAIL: Record<JiraAuthMethod, boolean> = {
  api_token: true,
  scoped_api_token: true,
  pat: false,
};

/**
 * REST isteklerinin gittiği yer:
 *  - `site`: sitenin kendi kökeni (klasik Cloud belirteci, Data Center).
 *  - `cloud_gateway`: Atlassian ağ geçidi `https://api.atlassian.com/ex/jira/<cloudId>` (kapsamlı
 *    belirteç). Kayıt bağlantıları (`/browse/KEY`) yine sitenin adresini kullanır.
 */
export const JiraApiRoute = z.enum(['site', 'cloud_gateway']);
export type JiraApiRoute = z.infer<typeof JiraApiRoute>;

/** Atlassian Cloud site kimliği (`cloudId`): küçük ya da büyük harfli kanonik UUID. */
export const JIRA_CLOUD_ID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
export const JiraCloudId = z.string().length(36).regex(JIRA_CLOUD_ID_PATTERN);
/** Kurulum türünün REST API sürümü. */
export const JIRA_API_VERSION_FOR: Record<JiraDeployment, '2' | '3'> = {
  cloud: '3',
  data_center: '2',
};

export const JiraProjectKey = z
  .string()
  .max(30)
  .regex(/^[A-Z][A-Z0-9_]+$/);

/** Kabul kriteri kimliği: `AC-` + 10 onaltılık hane (kayıt + kaynak alan + normalleştirilmiş metin). */
export const JiraCriterionId = z.string().regex(/^AC-[a-f0-9]{10}$/);

/** Açık soru kimliği: `Q-` + 10 onaltılık hane (tür + ilgili kriter + kaynak). İçerik taşımaz. */
export const JiraQuestionId = z.string().regex(/^Q-[a-f0-9]{10}$/);

/** Jira'nın sayısal kayıt kimliği (`10042`), metin olarak. Anahtar değişse de (taşıma) aynı kalır. */
export const JiraIssueId = z.string().regex(/^\d{1,20}$/);

/** Özel alan kimliği (`customfield_10050`). */
export const JiraCustomFieldId = z.string().regex(/^customfield_\d{1,12}$/);

/**
 * FAZ 7 güncel istem (K-115). Jira içeriğinin nereye gidebileceği:
 *  - `external_model_allowed` (varsayılan): temizlenmiş Jira içeriği Claude destekli ajanlara
 *    sınırlandırılmış veri bloğu olarak gidebilir (bugünkü davranış).
 *  - `local_only`: bağlantı düzeyinde seçilir. Jira içeriği (özet, açıklama, kriter metni, yorum,
 *    alan değeri, ek adı) DIŞ MODELE GÖNDERİLMEZ; ajan yalnız içeriksiz zarfı
 *    (`JiraAgentEnvelope`) görür, içerik Studio'nun yerel arayüzünde ve yerel işlemede kalır.
 * İki politikada da Jira'ya yazma/yorum bu kararla açılmaz.
 */
export const JiraContentPolicy = z.enum(['external_model_allowed', 'local_only']);
export type JiraContentPolicy = z.infer<typeof JiraContentPolicy>;

/**
 * Kararlı kaynak kimliği (K-114): `jira:<otorite>:<issueId>`. Otorite Cloud'da bilinen `cloudId`
 * (küçük harf), bilinmiyorsa sitenin `host` değeri (küçük harf, port dahil). Kayıt anahtarı
 * değişse (proje taşıma) de aynı kalır; gelecekteki bilgi hafızası (Hindsight) bunu belge kimliği
 * olarak kullanır.
 */
export const JIRA_SOURCE_ID_PATTERN = /^jira:[a-z0-9.-]{1,253}(?::\d{1,5})?:\d{1,20}$/;
export const JiraSourceId = z.string().max(300).regex(JIRA_SOURCE_ID_PATTERN);
export type JiraSourceId = z.infer<typeof JiraSourceId>;

/**
 * `JiraSourceId` üretir. `host`: bağlantının kayıtlı adresinin `host` değeri (`new URL(baseUrl)
 * .host`); `cloudId` varsa o yeğlenir. Saf işlevdir: ağa çıkmaz. Geçersiz girdide hata atar.
 */
export function jiraSourceId(
  authority: { cloudId: string | null; host: string },
  issueId: string,
): string {
  const owner = authority.cloudId ?? authority.host;
  return JiraSourceId.parse(`jira:${owner.toLowerCase()}:${JiraIssueId.parse(issueId)}`);
}

/* ------------------------------------------------------------------ hata */

/**
 * Jira'ya özgü hata kodları (`ApiError.error.code` de bunları taşır). Model sonuç metninde de
 * aynı ayrım yapılır.
 */
export const JiraErrorCode = z.enum([
  /** Bağlantı ya da belirteç yok. */
  'jira_not_configured',
  /** Adres kayıtlı bir Jira sitesine ait değil (kimlik bilgisi GÖNDERİLMEDİ) ya da şema/yönlendirme reddedildi. */
  'jira_site_not_allowed',
  /** Anahtar birden çok kayıtlı siteye ait olabilir; kullanıcı seçmeli. */
  'jira_site_ambiguous',
  /** Kayıt yok (Jira, görme izni olmayan kaydı da 404 ile bildirir). */
  'jira_issue_not_found',
  /** Kimlik doğru ama işlem için izin yok (403). */
  'jira_forbidden',
  /** Belirteç geçersiz, süresi dolmuş ya da iptal edilmiş (401). */
  'jira_auth_invalid',
  /** Hız sınırı (429); `details` `retryAfterSec` taşır. */
  'jira_rate_limited',
  /** Geçici kesinti: 5xx, ağ hatası, zaman aşımı. */
  'jira_unavailable',
  /** Beklenmeyen yanıt biçimi. */
  'jira_bad_response',
  /** Dış yazma reddedildi: yazma kapalı, onay yok, onay bayat ya da hedef uyuşmuyor. */
  'jira_write_refused',
  /**
   * Kapsamlı belirteç geçerli ama bu işlemin kapsamını (scope) taşımıyor: ağ geçidi 401/403 ile
   * "scope does not match" ya da `insufficient_scope` dedi. Belirteç gerekli kapsamlarla
   * (`read:jira-work`, `read:jira-user`) yeniden oluşturulmalı.
   */
  'jira_scope_missing',
  /**
   * Kapsamlı belirteç bağlantısı eklenirken sitenin `cloudId` değeri çözülemedi
   * (`/_edge/tenant_info` yanıt vermedi, yönlendirdi ya da geçerli bir UUID döndürmedi). Bağlantı
   * EKLENMEDİ; kimlik bilgisi hiçbir yere gönderilmedi.
   */
  'jira_cloud_id_unresolved',
  /**
   * FAZ 7.1 (B71-04, K-172): kayıt bu konuşmada okunmadı (odak yok ya da başka kayıtta), bu
   * yüzden ona bağlı işlem (`jira.criteria.propose`) yapılamaz. Bağlantı sorunu DEĞİLDİR;
   * önce `jira.issue.get` ile kayıt okunur.
   */
  'jira_issue_not_read',
]);
export type JiraErrorCode = z.infer<typeof JiraErrorCode>;

/* ------------------------------------------------------------- bağlantı */

export const JiraConnectionState = z.enum([
  /** Henüz denetlenmedi. "Bağlı" DEĞİLDİR. */
  'not_checked',
  /** `myself` başarıyla döndü. Yalnız bu durum "bağlı"dır. */
  'connected',
  'invalid_credentials',
  'forbidden',
  'unreachable',
  'rate_limited',
  'site_not_allowed',
  /** Anahtar zincirinde belirteç yok. */
  'no_credential',
  'error',
  /** Kapsamlı belirteç `myself` için gereken kapsamı taşımıyor (`jira_scope_missing`). */
  'scope_missing',
]);
export type JiraConnectionState = z.infer<typeof JiraConnectionState>;

/**
 * Kabul kriteri alanı eşlemesi. `projectKey` null ise sitedeki her proje için geçerlidir;
 * proje eşlemesi site eşlemesinden önce gelir. Alan kimliği `GET …/fields` ile bulunur.
 */
export const JiraCriteriaField = z.object({
  fieldId: z.string().regex(/^(customfield_\d{1,12}|description|environment)$/),
  name: z.string().trim().min(1).max(120),
  projectKey: JiraProjectKey.nullable(),
});
export type JiraCriteriaField = z.infer<typeof JiraCriteriaField>;

export const JiraConnection = z.object({
  id: Id,
  /** Sitenin kökeni (`https://ornek.atlassian.net`); yol, kullanıcı bilgisi, sorgu taşımaz. */
  baseUrl: z.string().max(300),
  deployment: JiraDeployment,
  authMethod: JiraAuthMethod,
  apiVersion: z.enum(['2', '3']),
  /**
   * Eklemeli (kapsamlı belirteç). Sunucu her zaman doldurur; bu alanlardan önceki istemciler için
   * isteğe bağlıdır. Yoksa `site` sayılır. Bağlantı denetimi (`…/check`) hangi yolun
   * kullanıldığını bununla bildirir.
   */
  apiRoute: JiraApiRoute.optional(),
  /** `cloud_gateway` yolunda sitenin Atlassian kimliği (sır DEĞİLDİR); öteki yollarda null. */
  cloudId: JiraCloudId.nullable().optional(),
  /**
   * REST isteklerinin gittiği kök (sır değil): `site` yolunda `baseUrl`,
   * `cloud_gateway` yolunda `https://api.atlassian.com/ex/jira/<cloudId>`.
   */
  apiBaseUrl: z.string().max(300).optional(),
  /** Kullanıcının verdiği görünen ad (ör. "Şirket Jira — salt okunur hesap"). */
  accountLabel: z.string().max(80),
  /**
   * Anahtar zincirinde belirteç kayıtlı mı (belirtecin kendisi asla dönmez). Bağlantı okunurken
   * (`GET`), denetlenirken ve yazma önizlemesi / onayında depodan o an denetlenir (K-124): kayıt
   * Studio dışında silindiyse `false` olur ve durum `no_credential`'a geçer.
   */
  credentialStored: z.boolean(),
  /** Varsayılan `disabled`. `enabled` tek başına yazma yapmaz: her yazma ayrıca onay ister. */
  writes: z.enum(['disabled', 'enabled']),
  criteriaFields: z.array(JiraCriteriaField).max(20),
  /** K-115. Eklemeli: eski yanıtta yoksa `external_model_allowed`. */
  contentPolicy: JiraContentPolicy.default('external_model_allowed'),
  /**
   * Okumada ayrıca getirilecek özel alanlar (izin listesi, en çok 20). Yalnız bunlar
   * `JiraIssue.customFields` içine girer. Eklemeli: eski yanıtta yoksa boş.
   */
  extraFields: z.array(JiraCustomFieldId).max(20).default([]),
  status: z.object({
    state: JiraConnectionState,
    checkedAt: Timestamp.nullable(),
    /** Sırlardan arındırılmış, insan tarafından okunur neden. */
    detail: z.string().max(500).nullable(),
    httpStatus: z.number().int().nullable(),
    retryAfterSec: z.number().int().nonnegative().nullable(),
    /** Son başarılı denetim. */
    lastConnectedAt: Timestamp.nullable(),
    /** `myself` yanıtındaki görünen ad (e-posta içermez). */
    remoteDisplayName: z.string().max(120).nullable(),
  }),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type JiraConnection = z.infer<typeof JiraConnection>;

const Token = z
  .string()
  .min(8)
  .max(300)
  .regex(/^[\x21-\x7e]+$/, 'Belirteç boşluk içeremez');
const Email = z.email().max(254);

/**
 * `POST /api/jira/connections` → `JiraConnection` (201). Belirteç anahtar zincirine yazılır ve
 * bağlantı hemen denetlenir (`myself`). Cloud (`api_token`, `scoped_api_token`): `email`
 * zorunlu; Data Center (`pat`): `email` verilmez.
 *
 * `scoped_api_token`: `baseUrl` bağlam yolu olmayan `https://<ad>.atlassian.net` olmalıdır.
 * Sunucu `cloudId`'yi bu sitenin `/_edge/tenant_info` adresinden kimlik bilgisi göndermeden
 * çözer; çözemezse bağlantı eklenmez (`jira_cloud_id_unresolved`).
 */
export const CreateJiraConnectionRequest = z
  .strictObject({
    baseUrl: z.string().trim().min(8).max(300),
    deployment: JiraDeployment,
    authMethod: JiraAuthMethod,
    accountLabel: z.string().trim().min(1).max(80),
    email: Email.optional(),
    token: Token,
    criteriaFields: z.array(JiraCriteriaField).max(20).optional(),
    /** Yoksa `external_model_allowed` (K-115). */
    contentPolicy: JiraContentPolicy.optional(),
    /** Ek özel alan izin listesi; yoksa boş. */
    extraFields: z.array(JiraCustomFieldId).max(20).optional(),
  })
  .superRefine((value, ctx) => {
    if (!JIRA_AUTH_METHODS_FOR[value.deployment].includes(value.authMethod))
      ctx.addIssue({
        code: 'custom',
        path: ['authMethod'],
        message:
          value.deployment === 'cloud'
            ? 'Cloud yalnız e-posta + API belirteci (api_token) ya da kapsamlı API belirteci (scoped_api_token) ile bağlanır'
            : 'Data Center yalnız kişisel erişim belirteci (pat) ile bağlanır',
      });
    const needsEmail = JIRA_AUTH_NEEDS_EMAIL[value.authMethod];
    if (needsEmail && value.email === undefined)
      ctx.addIssue({ code: 'custom', path: ['email'], message: 'Cloud için e-posta gerekli' });
    if (!needsEmail && value.email !== undefined)
      ctx.addIssue({ code: 'custom', path: ['email'], message: 'PAT ile e-posta verilmez' });
  });
export type CreateJiraConnectionRequest = z.infer<typeof CreateJiraConnectionRequest>;

/** `PATCH /api/jira/connections/:id` → `JiraConnection`. Adres ve kurulum türü değişmez. */
export const UpdateJiraConnectionRequest = z.strictObject({
  accountLabel: z.string().trim().min(1).max(80).optional(),
  criteriaFields: z.array(JiraCriteriaField).max(20).optional(),
  /** Dış yazmayı açar/kapatır. Açık olması yazma yapmaz; her yazma ayrıca onaylanır. */
  writesEnabled: z.boolean().optional(),
  contentPolicy: JiraContentPolicy.optional(),
  /** Ek özel alan izin listesinin TAMAMI (değiştirir, eklemez). */
  extraFields: z.array(JiraCustomFieldId).max(20).optional(),
});
export type UpdateJiraConnectionRequest = z.infer<typeof UpdateJiraConnectionRequest>;

/** `PUT /api/jira/connections/:id/credential` → `JiraConnection` (yeniden denetlenmiş). */
export const PutJiraCredentialRequest = z.strictObject({ email: Email.optional(), token: Token });
export type PutJiraCredentialRequest = z.infer<typeof PutJiraCredentialRequest>;

/** `GET /api/jira/connections`. */
export const JiraConnectionListResponse = z.object({
  items: z.array(JiraConnection),
  /** Güvenli depo (macOS anahtar zinciri) bu makinede var mı; yoksa bağlantı eklenemez. */
  secureStoreAvailable: z.boolean(),
  /** Sınama kipi: `http://127.0.0.1:<port>` site adresi yalnız bu kipte kabul edilir. */
  testMode: z.boolean(),
});
export type JiraConnectionListResponse = z.infer<typeof JiraConnectionListResponse>;

/** `GET /api/jira/connections/:id/fields`: kabul kriteri alanı eşlemesi için alan listesi. */
export const JiraFieldInfo = z.object({
  id: z.string().max(80),
  name: z.string().max(200),
  custom: z.boolean(),
  schemaType: z.string().max(80).nullable(),
});
export type JiraFieldInfo = z.infer<typeof JiraFieldInfo>;
export const JiraFieldListResponse = z.object({ items: z.array(JiraFieldInfo) });
export type JiraFieldListResponse = z.infer<typeof JiraFieldListResponse>;

/** Hesabın görebildiği bir proje (Jira kimliği + anahtar + ad). */
export const JiraProjectAccess = z.object({
  key: JiraProjectKey,
  id: z.string().regex(/^\d{1,20}$/),
  name: z.string().max(255),
});
export type JiraProjectAccess = z.infer<typeof JiraProjectAccess>;

/** Bir yanıtta en çok proje. */
export const JIRA_PROJECTS_MAX = 50;

/**
 * `GET /api/jira/connections/:id/projects`: hesabın erişebildiği projeler (Jira'ya salt okunur
 * istek). En çok `JIRA_PROJECTS_MAX`; fazlası varsa `truncated`.
 */
export const JiraProjectListResponse = z.object({
  items: z.array(JiraProjectAccess).max(JIRA_PROJECTS_MAX),
  truncated: z.boolean().default(false),
});
export type JiraProjectListResponse = z.infer<typeof JiraProjectListResponse>;

/* ------------------------------------------------- anahtar / adres tanıma */

/** `POST /api/jira/resolve` → `JiraResolveResponse`. Ağa çıkmaz. */
export const JiraResolveRequest = z.strictObject({ text: z.string().max(4000) });
export type JiraResolveRequest = z.infer<typeof JiraResolveRequest>;

export const JiraIssueMention = z.object({
  key: JiraIssueKey,
  source: z.enum(['key', 'url']),
  /**
   * `resolved`: tek bağlantı. `ambiguous`: anahtar birden çok kayıtlı siteye ait olabilir, kullanıcı
   * seçmeli (tahmin edilmez). `no_site`: kayıtlı Jira bağlantısı yok.
   */
  status: z.enum(['resolved', 'ambiguous', 'no_site']),
  connectionId: Id.nullable(),
  candidates: z.array(z.object({ connectionId: Id, baseUrl: z.string(), label: z.string() })),
});
export type JiraIssueMention = z.infer<typeof JiraIssueMention>;

export const JiraRejectedUrl = z.object({
  /** Yalnız ana makine adı (yol ve sorgu atılır). */
  host: z.string().max(255),
  reason: z.enum(['unknown_site', 'insecure_scheme', 'userinfo', 'not_an_issue_url']),
});
export type JiraRejectedUrl = z.infer<typeof JiraRejectedUrl>;

export const JiraResolveResponse = z.object({
  mentions: z.array(JiraIssueMention),
  rejected: z.array(JiraRejectedUrl),
});
export type JiraResolveResponse = z.infer<typeof JiraResolveResponse>;

/* ------------------------------------------------------------- kayıt */

export const JiraAttachmentMeta = z.object({
  id: z.string().max(40),
  filename: z.string().max(255),
  mimeType: z.string().max(120).nullable(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  created: z.string().max(40).nullable(),
});
export type JiraAttachmentMeta = z.infer<typeof JiraAttachmentMeta>;

/** Kaydın projesi. */
export const JiraProjectRef = z.object({
  key: JiraProjectKey,
  id: z.string().regex(/^\d{1,20}$/),
  name: z.string().max(255),
});
export type JiraProjectRef = z.infer<typeof JiraProjectRef>;

export const JiraResolution = z.object({ name: z.string().max(120) });
export type JiraResolution = z.infer<typeof JiraResolution>;

/**
 * Üst kayıt (K-117). Cloud: `fields.parent`; üst kaydın türü epic ise `isEpic: true`.
 * Data Center: "Epic Link" özel alanı (`/field` şemasındaki
 * `com.pyxis.greenhopper.jira:gh-epic-link` ile bulunur) → `isEpic: true`; alt işin `parent`'ı
 * → `isEpic: false`. Özet her zaman gelmez (DC Epic Link yalnız anahtar verir).
 */
export const JiraParentRef = z.object({
  key: JiraIssueKey,
  summary: z.string().max(1000).optional(),
  isEpic: z.boolean(),
});
export type JiraParentRef = z.infer<typeof JiraParentRef>;

/** İzin listesindeki bir özel alanın düz metne çevrilmiş değeri. */
export const JiraCustomFieldValue = z.object({
  id: JiraCustomFieldId,
  /** `/field` yanıtındaki ad; bilinmiyorsa kimlik. */
  name: z.string().max(200),
  text: z.string().max(5000),
});
export type JiraCustomFieldValue = z.infer<typeof JiraCustomFieldValue>;

/**
 * Okumanın erişim kapsamı (K-114): içerik bu bağlantının hesabının, bu projede gördüğüdür.
 * Gelecekteki bilgi hafızası bunu erişim denetimi için taşır.
 */
export const JiraAccessScope = z.object({
  connectionId: Id,
  /** Sitenin kökeni (`https://ornek.atlassian.net`). */
  siteOrigin: z.string().max(300),
  projectKey: JiraProjectKey,
  /** Kaydın güvenlik düzeyi adı (`fields.security`); yoksa null. */
  securityLevel: z.string().max(120).nullable(),
  /** Görünürlüğü kısıtlı (rol/grup) yorumlar ayıklandı mı. */
  commentVisibilityFiltered: z.boolean(),
});
export type JiraAccessScope = z.infer<typeof JiraAccessScope>;

/**
 * İçerik özetinin (`contentHash`) hangi alan kümesi ve kuralla hesaplandığı (K-118). 1: 0011'den
 * önceki ya da güncel istemin ilk adımındaki okumalar; 2: yalnız Jira kaynaklı anlamsal alanlar;
 * 3: aynı alanlar, kişisel veri maskelemesinden (K-116: telefon, plaka, TCKN, IBAN, `Kişi-…`)
 * geçmiş metinle — 2'nin özetlediği metin maskesizdi; 4: maskeleme genişledi (FAZ 7.1 G-03: kart
 * numarası, küçük harfli / tireli IBAN, gruplu TCKN, Türkçe ekli parola, tek küçük harfli plaka,
 * yazıyla e-posta). Sürümleri farklı iki okumanın özetleri karşılaştırılmaz: değişikliğe Jira
 * `updated` karar verir.
 */
export const JIRA_CONTENT_HASH_VERSION = 4;

/** Okumanın sürüm bilgisi (K-114). Okumanın kendi alanlarından türetilir. */
export const JiraRevision = z.object({
  /** Jira `updated` alanı. */
  jiraUpdated: z.string().max(40),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  readId: Id,
  previousReadId: Id.nullable(),
  /** Özetin sürümü (K-118). Eklemeli: yoksa 1. */
  hashVersion: z.number().int().min(1).max(1000).default(1),
});
export type JiraRevision = z.infer<typeof JiraRevision>;

/** `descriptionMarkdown` sınırı. */
export const JIRA_MARKDOWN_MAX = 30_000;
/** Bir kayıtta en çok özel alan değeri (`JiraConnection.extraFields` ile aynı). */
export const JIRA_CUSTOM_FIELDS_MAX = 20;

/**
 * Temizlenmiş kayıt: modelin ve arayüzün gördüğü tek biçim. Metinler düz metindir.
 *
 * FAZ 7 güncel istem alanları (`issueId` … `accessScope`) EKLEMELİDİR: 0011'den önce saklanmış
 * okumalarda yoktur ve varsayılanlarına (null / boş) düşer. Yeni okumada sunucu doldurur.
 */
export const JiraIssue = z.object({
  connectionId: Id,
  key: JiraIssueKey,
  projectKey: JiraProjectKey,
  /** Kaydın sitedeki adresi (`<baseUrl>/browse/<KEY>`); test adresi DEĞİLDİR. */
  url: z.string().max(400),
  summary: z.string().max(1000),
  description: z.string().max(20_000),
  /** Açıklamanın kaynak biçimi; düz metne çevrildi. */
  descriptionFormat: z.enum(['adf', 'wiki', 'plain', 'none']),
  status: z.string().max(120).nullable(),
  issueType: z.string().max(120).nullable(),
  priority: z.string().max(120).nullable(),
  labels: z.array(z.string().max(255)).max(100),
  components: z.array(z.string().max(255)).max(100),
  fixVersions: z.array(z.string().max(255)).max(100),
  created: z.string().max(40).nullable(),
  /** Jira'nın `updated` alanı (değişiklik algılamanın dayanağı). */
  updated: z.string().max(40),
  /** Yalnız üst veri; içerik indirilmez. */
  attachments: z.array(JiraAttachmentMeta).max(100),
  /** İlişkili kayıtların sayıları; içerikleri yalnız seçimli istekle gelir. */
  counts: z.object({
    subtasks: z.number().int().nonnegative(),
    links: z.number().int().nonnegative(),
    attachments: z.number().int().nonnegative(),
  }),
  /**
   * Alt işlerin ve bağlı kayıtların YALNIZ anahtarları (özet, ilişki adı, içerik yok), okuma
   * yanıtından. Regresyon adayları bunlardan bulunur. İçerik özetine girmez. Eklemeli: eski
   * okumada boş.
   */
  relatedKeys: z
    .object({
      subtasks: z.array(JiraIssueKey).max(100),
      links: z.array(JiraIssueKey).max(100),
    })
    .default({ subtasks: [], links: [] }),
  /** Temizlikte maskelenen değer sayısı (belirteç, parola, e-posta, çerez benzeri). */
  redactions: z.number().int().nonnegative(),
  /** Bir metin sınırda kesildi. */
  truncated: z.boolean(),
  /** Jira'nın sayısal kimliği. Yalnız eski okumada null. */
  issueId: JiraIssueId.nullable().default(null),
  /** Kararlı kaynak kimliği (`jiraSourceId`). Yalnız eski okumada null. */
  sourceId: JiraSourceId.nullable().default(null),
  /** Proje (`projectKey` geriye uyum için kalır). Yalnız eski okumada null. */
  project: JiraProjectRef.nullable().default(null),
  resolution: JiraResolution.nullable().default(null),
  resolutionDate: z.string().max(40).nullable().default(null),
  /** Epic ya da üst iş (K-117). */
  parent: JiraParentRef.nullable().default(null),
  /** Yalnız bağlantının `extraFields` izin listesindeki alanlar. */
  customFields: z.array(JiraCustomFieldValue).max(JIRA_CUSTOM_FIELDS_MAX).default([]),
  /** Açıklamanın Markdown'ı (ADF / wiki'den), temizlenmiş. */
  descriptionMarkdown: z.string().max(JIRA_MARKDOWN_MAX).default(''),
  /** Yalnız eski okumada null. */
  accessScope: JiraAccessScope.nullable().default(null),
});
export type JiraIssue = z.infer<typeof JiraIssue>;

/**
 * Kriterin kaynağı:
 *  - `explicit`: kayıttan (eşlenmiş kabul kriteri alanı ya da açıklamadaki kabul kriterleri bölümü).
 *  - `ai_suggested`: ajanın kaydın kaynaklarından çıkardığı kriter; kayıtta yazmıyor.
 *  - `assumption`: doğrulanmamış kabul.
 */
export const JiraCriterionKind = z.enum(['explicit', 'ai_suggested', 'assumption']);
export type JiraCriterionKind = z.infer<typeof JiraCriterionKind>;

export const JiraCriterion = z.object({
  /** Kararlı kimlik: aynı kayıt + kaynak alan + aynı metin her okumada aynı kimliği verir. */
  id: JiraCriterionId,
  issueKey: JiraIssueKey,
  kind: JiraCriterionKind,
  /** `description`, `customfield_NNNNN` ya da ajan çıkarımında `agent`. */
  sourceField: z.string().max(80),
  /** Kullanıcıya gösterilen kaynak adı (ör. "Kabul Kriterleri (customfield_10050)"). */
  sourceLabel: z.string().max(160),
  text: z.string().max(2000),
  order: z.number().int().nonnegative(),
  /** Ajan çıkarımı ve varsayımda gerekçe; açık kriterde null. */
  rationale: z.string().max(1000).nullable(),
});
export type JiraCriterion = z.infer<typeof JiraCriterion>;

export const JiraOpenQuestionKind = z.enum([
  'environment',
  'account',
  'expected_behaviour',
  'conflict',
  'ambiguity',
  'other',
]);
export type JiraOpenQuestionKind = z.infer<typeof JiraOpenQuestionKind>;

export const JiraOpenQuestion = z.object({
  /** Kararlı kimlik (tür + ilgili kriter + kaynak). */
  id: z.string().max(40),
  kind: JiraOpenQuestionKind,
  text: z.string().max(1000),
  criterionId: JiraCriterionId.nullable(),
  /** `server`: sunucunun kuralı buldu. `agent`: ajan `jira.criteria.propose` ile kaydetti. */
  origin: z.enum(['server', 'agent']),
  /** Çelişkide iki kaynağın alıntısı. */
  quotes: z
    .array(
      z.object({
        source: z.enum(['criterion', 'comment', 'field']),
        ref: z.string().max(80),
        excerpt: z.string().max(600),
      }),
    )
    .max(4),
});
export type JiraOpenQuestion = z.infer<typeof JiraOpenQuestion>;

/**
 * Testin koşulacağı KAYITLI ortam. Adres asla kayıttan türetilmez: kayıt metni en çok, kullanıcının
 * önceden kaydettiği ortamlardan birini gösterir; üretim ortamı kendiliğinden seçilmez.
 */
export const JiraEnvironmentMatch = z.object({
  status: z.enum(['resolved', 'ambiguous', 'none', 'not_requested']),
  requested: z.string().max(80).nullable(),
  /**
   * K-428 (eklemeli). `resolved` ise neye göre: `named` kullanıcının verdiği ad; `issue` kayıtta bu
   * ortamın adresi (ya da canlı karşılığı) geçiyor; `only` üretim dışındaki tek kayıtlı ortam.
   */
  basis: z.enum(['named', 'issue', 'only']).optional(),
  environmentId: Id.nullable(),
  candidates: z.array(
    z.object({
      id: Id,
      name: z.string(),
      kind: z.enum(['local', 'test', 'staging', 'production']),
      /**
       * Gerçek koşu düzeltmesi (eklemeli). Kullanıcının kaydettiği ortamın adresi ve veri
       * değiştirme izni: Studio kaydıdır, Jira'dan gelmez. Ajan bunları `<jira_data>` bloğunun
       * DIŞINDA görür ve `run.start` için adresi doğrudan kullanır. Bu alanlardan önce yazılmış
       * okumalarda yoktur.
       */
      baseUrl: z.string().max(300).optional(),
      allowWrites: z.boolean().optional(),
    }),
  ),
});
export type JiraEnvironmentMatch = z.infer<typeof JiraEnvironmentMatch>;

/** Bir okuma: zaman damgalı, temizlenmiş, DEĞİŞMEZ kopya. */
export const JiraIssueRead = z.object({
  id: Id,
  connectionId: Id,
  issueKey: JiraIssueKey,
  conversationId: Id.nullable(),
  readAt: Timestamp,
  /** Jira `updated` alanı, okuma anında. */
  jiraUpdated: z.string().max(40),
  /** Temizlenmiş kayıt + açık kriterlerin sha256'sı; aynıysa içerik değişmemiştir. */
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  issue: JiraIssue,
  /** Kayıttan çıkarılan açık kriterler. */
  criteria: z.array(JiraCriterion),
  /** Sunucunun bulduğu eksik bilgi ve belirsizlikler. */
  questions: z.array(JiraOpenQuestion),
  environment: JiraEnvironmentMatch,
  /** Aynı kaydın bir önceki okuması (aynı bağlantı). */
  previousReadId: Id.nullable(),
  /** Önceki okumaya göre içerik değişti mi; önceki yoksa false. */
  changedSincePrevious: z.boolean(),
  /**
   * İnceleme düzeltmesi (eklemeli). Bu okuma konuşmanın Jira odağını BAŞKA bir kayıttan buraya
   * taşıdıysa o kaydın anahtarı; bundan sonra açılan koşu bu kayda bağlanır. Arayüz bunu
   * kullanıcıya göstermelidir. Odak yoksa ya da aynı kayıtsa null.
   */
  focusChangedFrom: JiraIssueKey.nullable().default(null),
  /**
   * K-459 (eklemeli). Kaydın istendiği anahtar; yalnız Jira başka bir anahtarla yanıtladıysa vardır
   * (kayıt başka projeye taşınmış: ESKI-1 → YENI-1).
   */
  askedKey: JiraIssueKey.optional(),
  /**
   * K-465 (eklemeli). Kaydı kişi kendisi açtı (Jira paneli): konuşmanın işini o seçmiştir. Ajanın
   * okumasında ve daha önce saklananlarda yoktur.
   */
  byPerson: z.literal(true).optional(),
  /**
   * FAZ 7 güncel istem (eklemeli). `id`, `jiraUpdated`, `contentHash`, `previousReadId` ile
   * aynı değerler. 0011'den önce saklanmış okumada saklı JSON'da yoktur; sunucu yüklerken bu
   * alanlardan doldurur, bu yüzden API yanıtında null gelmez.
   */
  revision: JiraRevision.nullable().default(null),
});
export type JiraIssueRead = z.infer<typeof JiraIssueRead>;

/** `POST /api/jira/issues/read`. `ref`: anahtar ya da izinli sitedeki kayıt adresi. */
export const JiraReadIssueRequest = z.strictObject({
  ref: z.string().trim().min(3).max(500),
  /** Anahtar birden çok siteye uyuyorsa zorunlu. */
  connectionId: Id.optional(),
  /** Okumanın bağlanacağı konuşma: isteyen kişidir, kayıt her durumda odak kaydı olur (K-459). */
  conversationId: Id.optional(),
  /** Kullanıcının adını verdiği ortam (ör. "staging"); kayıtlı ortamlarla eşlenir. */
  environment: z.string().trim().min(1).max(80).optional(),
});
export type JiraReadIssueRequest = z.infer<typeof JiraReadIssueRequest>;

/** `GET /api/jira/connections/:id/issues/:key/reads`: kaydın okumaları, yeniden eskiye (en çok 50). */
export const JiraIssueReadListResponse = z.object({ items: z.array(JiraIssueRead) });
export type JiraIssueReadListResponse = z.infer<typeof JiraIssueReadListResponse>;

/* ------------------------------------------------------- seçimli ilişkiler */

export const JiraRelatedKind = z.enum(['comments', 'subtasks', 'links']);
export type JiraRelatedKind = z.infer<typeof JiraRelatedKind>;
/** Bir istekte getirilebilecek en çok öğe (tür başına). */
export const JIRA_RELATED_MAX = 20;

export const JiraRelatedRequest = z.strictObject({
  connectionId: Id,
  issueKey: JiraIssueKey,
  kinds: z.array(JiraRelatedKind).min(1).max(3),
  limit: z.number().int().min(1).max(JIRA_RELATED_MAX).default(10),
  conversationId: Id.optional(),
});
export type JiraRelatedRequest = z.infer<typeof JiraRelatedRequest>;

export const JiraComment = z.object({
  id: z.string().max(40),
  /** Görünen ad (e-posta maskelenir). */
  author: z.string().max(120).nullable(),
  created: z.string().max(40).nullable(),
  body: z.string().max(5000),
});
export type JiraComment = z.infer<typeof JiraComment>;

export const JiraIssueRef = z.object({
  key: JiraIssueKey,
  summary: z.string().max(1000),
  status: z.string().max(120).nullable(),
  issueType: z.string().max(120).nullable(),
  /** Bağlantı türünün adı (ör. "blocks"); alt işte "subtask". */
  relation: z.string().max(120),
  direction: z.enum(['outward', 'inward', 'subtask']),
});
export type JiraIssueRef = z.infer<typeof JiraIssueRef>;

export const JiraRelated = z.object({
  connectionId: Id,
  issueKey: JiraIssueKey,
  comments: z.array(JiraComment),
  /** Jira'nın bildirdiği toplam yorum; istenmediyse null. */
  commentsTotal: z.number().int().nonnegative().nullable(),
  subtasks: z.array(JiraIssueRef),
  links: z.array(JiraIssueRef),
  truncated: z.object({ comments: z.boolean(), subtasks: z.boolean(), links: z.boolean() }),
  /** Yorumlarla kriterler arasında bulunan olası çelişkiler. */
  questions: z.array(JiraOpenQuestion),
  redactions: z.number().int().nonnegative(),
  /**
   * Getirilen yorumlardan görünürlüğü kısıtlı olduğu (rol/grup `visibility`, Service Management
   * iç yorumu `jsdPublic: false`) için ayıklananların sayısı. İçerikleri hiçbir yere girmez.
   * Eklemeli: yoksa 0.
   */
  restrictedCommentsHidden: z.number().int().nonnegative().default(0),
});
export type JiraRelated = z.infer<typeof JiraRelated>;

/* ------------------------------------------------------------- fark */

export const JiraFieldChange = z.object({
  field: z.string().max(80),
  before: z.string().max(20_000).nullable(),
  after: z.string().max(20_000).nullable(),
});
export type JiraFieldChange = z.infer<typeof JiraFieldChange>;

export const JiraIssueDiff = z.object({
  fromReadId: Id,
  toReadId: Id,
  fromUpdated: z.string().max(40),
  toUpdated: z.string().max(40),
  changed: z.boolean(),
  fields: z.array(JiraFieldChange),
  criteria: z.object({
    added: z.array(JiraCriterion),
    removed: z.array(JiraCriterion),
    unchangedIds: z.array(JiraCriterionId),
  }),
});
export type JiraIssueDiff = z.infer<typeof JiraIssueDiff>;

/* ------------------------------------------- kaynak belgesi (K-114, saf tür) */

/** Kaynak belgesindeki bir ilişki: yalnız anahtar + ilişki adı + yön (içerik yok). */
export const JiraSourceLink = z.object({
  key: JiraIssueKey,
  /** Bağlantı türünün adı (ör. "blocks"); alt işte "subtask". */
  relation: z.string().max(120),
  direction: z.enum(['outward', 'inward', 'subtask']),
});
export type JiraSourceLink = z.infer<typeof JiraSourceLink>;

/**
 * Bir Jira kaydının bağlayıcıdan bağımsız, yapılandırılmış kaynak belgesi (K-114). Gelecekteki
 * bilgi hafızası (self-hosted Hindsight) içindir; bu fazda HİÇBİR yere yüklenmez, saklanmaz,
 * vektörlenmez. Bir `JiraIssueRead`'den saf işlevle üretilir. `contentPolicy` belgeyle gider:
 * `local_only` belge dış modele gönderilemez.
 */
export const JiraSourceDocument = z.object({
  sourceId: JiraSourceId,
  system: z.literal('jira'),
  issueId: JiraIssueId,
  key: JiraIssueKey,
  project: JiraProjectRef,
  /** Kaydın sitedeki adresi. */
  url: z.string().max(400),
  title: z.string().max(1000),
  /** Jira `updated`. */
  updatedAt: z.string().max(40),
  revision: JiraRevision,
  accessScope: JiraAccessScope,
  /** Başlık, alanlar, açıklama ve kriterlerden oluşan temizlenmiş Markdown. */
  markdown: z.string().max(60_000),
  fields: z.object({
    type: z.string().max(120).nullable(),
    status: z.string().max(120).nullable(),
    priority: z.string().max(120).nullable(),
    labels: z.array(z.string().max(255)).max(100),
    components: z.array(z.string().max(255)).max(100),
    resolution: JiraResolution.nullable(),
    parent: JiraParentRef.nullable(),
  }),
  acceptanceCriteria: z
    .array(
      z.object({
        id: JiraCriterionId,
        text: z.string().max(2000),
        /** Kriterin kaynağı (`explicit` | `ai_suggested` | `assumption`). */
        origin: JiraCriterionKind,
      }),
    )
    .max(200),
  links: z.object({
    subtasks: z.array(JiraSourceLink).max(100),
    related: z.array(JiraSourceLink).max(100),
  }),
  contentPolicy: JiraContentPolicy,
  /**
   * FAZ 7.1 §6 (K-160, eklemeli): belgenin ortak kaynak başvurusu (`kind: 'jira'`, `id` =
   * `sourceId`, `revision` = içerik özeti, `uri` = kayıtlı sitedeki adres). Sunucu her zaman
   * doldurur; alan isteğe bağlıdır ki önceki biçimdeki belge de geçerli kalsın.
   */
  ref: SourceRef.optional(),
});
export type JiraSourceDocument = z.infer<typeof JiraSourceDocument>;

/**
 * Artımlı eşitleme imleci (yalnız hazırlık; bu fazda eşitleme YOK). `updatedSince`: bu andan
 * sonra güncellenen kayıtlar (JQL `updated >=`); null ise baştan. `pageToken`: Jira arama
 * yanıtının sonraki sayfa belirteci (Cloud `nextPageToken`; DC'de `startAt` metni); yoksa null.
 */
export const JiraSyncCursor = z.object({
  projectKey: JiraProjectKey,
  updatedSince: z.string().max(40).nullable(),
  pageToken: z.string().max(2000).nullable(),
});
export type JiraSyncCursor = z.infer<typeof JiraSyncCursor>;

/* ------------------------------------------ ajan zarfı (K-115, local_only) */

/**
 * Zarftaki kaynak başvurusu (FAZ 7.1, G-02 / #140, K-127): `jira:conn-<bağlantı takma adı>:<issueId>`.
 * Takma ad Studio'nun bağlantı kimliğinin ilk 8 onaltılık hanesidir: site adı, adresi ya da
 * `cloudId` TAŞIMAZ. `JiraSourceId` (otorite = site) yalnız yerelde kalır.
 */
export const JiraAgentSourceRef = z.string().regex(/^jira:conn-[0-9a-f]{8}:\d{1,20}$/);
export type JiraAgentSourceRef = z.infer<typeof JiraAgentSourceRef>;

/** `JiraAgentSourceRef` üretir. Saf işlevdir. Geçersiz girdide hata atar. */
export function jiraAgentSourceRef(connectionId: string, issueId: string): string {
  const alias = z.string().uuid().parse(connectionId).replace(/-/g, '').slice(0, 8).toLowerCase();
  return JiraAgentSourceRef.parse(`jira:conn-${alias}:${JiraIssueId.parse(issueId)}`);
}

/**
 * `local_only` politikasında Claude destekli ajanların aldığı TEK Jira biçimi: içeriksiz zarf.
 * Özet, açıklama, kriter metni, yorum, alan değeri, ek adı TAŞIMAZ; yalnız kimlikler, kaynak
 * alan kimlikleri, sayılar, soru türleri ve kullanıcının Studio'da kaydettiği ortam. Katı
 * nesnedir: bilinmeyen alan (sızan içerik) doğrulamada reddedilir.
 */
export const JiraAgentEnvelope = z.strictObject({
  key: JiraIssueKey,
  readId: Id,
  /**
   * Site adı taşımayan kaynak başvurusu (FAZ 7.1, #140; önceki `sourceId` alanının yerine).
   * `issueId`'si olmayan eski okumada null.
   */
  sourceRef: JiraAgentSourceRef.nullable(),
  criteria: z
    .array(
      z.strictObject({
        id: JiraCriterionId,
        origin: JiraCriterionKind,
        /** Kaynak alanın kimliği (adı değil): `description`, `environment`, `agent`, `customfield_N`. */
        field: z.string().regex(/^(description|environment|agent|customfield_\d{1,12})$/),
      }),
    )
    .max(200),
  counts: z.strictObject({
    criteria: z.number().int().nonnegative(),
    /** Bilinmiyorsa (yorumlar istenmedi) null. */
    comments: z.number().int().nonnegative().nullable(),
    subtasks: z.number().int().nonnegative(),
    links: z.number().int().nonnegative(),
    attachments: z.number().int().nonnegative(),
  }),
  questions: z
    .array(
      z.strictObject({
        id: JiraQuestionId,
        kind: JiraOpenQuestionKind,
        criterionId: JiraCriterionId.nullable(),
      }),
    )
    .max(100),
  /** Studio kaydı (Jira içeriği değil), bugünkü gibi. */
  environment: JiraEnvironmentMatch,
  contentWithheld: z.literal(true),
  policy: z.literal('local_only'),
});
export type JiraAgentEnvelope = z.infer<typeof JiraAgentEnvelope>;

/* ------------------------------------------- deterministik analiz (panel) */

/** Kapsam öğesinin ve dayanağın kaynağı. */
export const JiraScopeSource = z.enum([
  'criterion',
  'component',
  'issue_type',
  'priority',
  'label',
  'fix_version',
  'link',
  'subtask',
  'question',
  'attachment',
  /** Açıklamadaki "kapsam dışı" / "out of scope" ifadesi (FAZ7-C, K-121). Eklemeli. */
  'description',
]);
export type JiraScopeSource = z.infer<typeof JiraScopeSource>;

export const JiraTestScopeItem = z.object({
  source: JiraScopeSource,
  /** Kaynağın kimliği ya da adı (kriter kimliği, bileşen adı, bağlı kayıt anahtarı …). */
  ref: z.string().max(255),
  text: z.string().max(500),
  criterionIds: z.array(JiraCriterionId).max(200),
});
export type JiraTestScopeItem = z.infer<typeof JiraTestScopeItem>;

/**
 * Sunucunun kayıttan KURALLA hesapladığı test kapsamı (model yok; aynı okuma aynı sonucu verir).
 * `basis`: hesabın dayandığı olgular.
 */
export const JiraTestScope = z.object({
  inScope: z.array(JiraTestScopeItem).max(200),
  outOfScope: z.array(JiraTestScopeItem).max(200),
  basis: z.array(z.object({ source: JiraScopeSource, detail: z.string().max(300) })).max(50),
});
export type JiraTestScope = z.infer<typeof JiraTestScope>;

export const JiraRiskLevel = z.enum(['low', 'medium', 'high']);
export type JiraRiskLevel = z.infer<typeof JiraRiskLevel>;

export const JiraRiskFactorCode = z.enum([
  'criteria_count',
  'missing_criteria',
  'priority',
  'issue_type',
  'components',
  'linked_issues',
  'subtasks',
  'open_questions',
]);
export type JiraRiskFactorCode = z.infer<typeof JiraRiskFactorCode>;

/** Kuralla hesaplanan risk: seviye, katkı yapan etkenlerin toplamından gelir. */
export const JiraRiskAssessment = z.object({
  level: JiraRiskLevel,
  factors: z
    .array(
      z.object({
        code: JiraRiskFactorCode,
        weight: z.number().int().min(0).max(100),
        detail: z.string().max(300),
      }),
    )
    .max(20),
});
export type JiraRiskAssessment = z.infer<typeof JiraRiskAssessment>;

/** Bir okumanın deterministik analizi (Jira paneli). */
export const JiraIssueAnalysis = z.object({
  readId: Id,
  scope: JiraTestScope,
  risk: JiraRiskAssessment,
});
export type JiraIssueAnalysis = z.infer<typeof JiraIssueAnalysis>;

/** Yeniden koşturulabilecek eski koşu: aynı kayda ya da bağlı bir kayda bağlı, bitmiş. */
export const JiraRegressionCandidate = z.object({
  runId: Id,
  /** Koşunun bağlı olduğu kayıt. */
  key: JiraIssueKey,
  relation: z.enum(['same_issue', 'linked_issue']),
  finishedAt: Timestamp,
  verdict: ReportVerdict,
});
export type JiraRegressionCandidate = z.infer<typeof JiraRegressionCandidate>;

export const JIRA_REGRESSION_CANDIDATES_MAX = 50;
export const JiraRegressionCandidateListResponse = z.object({
  items: z.array(JiraRegressionCandidate).max(JIRA_REGRESSION_CANDIDATES_MAX),
});
export type JiraRegressionCandidateListResponse = z.infer<
  typeof JiraRegressionCandidateListResponse
>;

/* ------------------------------------------------- konuşma ve koşu bağlamı */

/** Kullanıcının bir Jira açık sorusuna verdiği yanıtın en uzun hâli (FAZ 7.1, K-150). */
export const JIRA_QUESTION_ANSWER_MAX = 2000;

/**
 * FAZ 7.1 (E-02, #141, K-150). Kullanıcının odak kaydın bir açık sorusuna (okumanın, ajanın
 * `jira.criteria.propose` ile kaydettiği ya da yorum çelişkisi) verdiği yanıt. Yanıt konuşmaya
 * kullanıcı iletisi olarak gider (`SendMessageRequest.jiraQuestionId`); `userMessageId` o
 * iletidir. Yanıtlayan her zaman Studio'nun yerel kullanıcısıdır (`answeredBy: 'user'`): ajan
 * bir soruyu yanıtlanmış sayamaz.
 *
 * FAZ 7.2 (K-180, #190): yanıtı taşıyan ileti düzenlenip yeniden gönderilince (ya da başka
 * bir yolla geçersiz kalınca) yanıt `supersededAt` alır ve artık soruyu yanıtlamaz; soru
 * yeniden yanıtlanabilir. Bir sorunun en çok bir GEÇERLİ (`supersededAt: null`) yanıtı olur;
 * geçersiz kalanlar geçmiş olarak listede durur.
 */
export const JiraQuestionAnswer = z.object({
  questionId: z.string().max(40),
  issueKey: JiraIssueKey,
  answer: z.string().max(JIRA_QUESTION_ANSWER_MAX),
  answeredBy: z.literal('user'),
  answeredAt: Timestamp,
  userMessageId: Id,
  /** FAZ 7.2 (K-180, eklemeli): taşıyan iletinin geçersiz kaldığı an; geçerliyse null. */
  supersededAt: Timestamp.nullable().default(null),
});
export type JiraQuestionAnswer = z.infer<typeof JiraQuestionAnswer>;

/** Konuşmada yapılmış bir okuma: yalnız başvuru (içerik `GET /api/jira/reads/:id`'den). */
export const ConversationJiraReadRef = z.object({
  readId: Id,
  connectionId: Id,
  issueKey: JiraIssueKey,
  readAt: Timestamp,
});
export type ConversationJiraReadRef = z.infer<typeof ConversationJiraReadRef>;

/** `ConversationJiraContext.reads` en çok bu kadar okuma taşır (en yeniler). */
export const CONVERSATION_JIRA_READS_MAX = 50;

/**
 * `GET /api/conversations/:id/jira` → konuşmanın Jira bağlamı (Jira paneli). Odak kaydı,
 * konuşmada en son okunan kayıttır; o konuşmada açılan sonraki koşu ona bağlanır.
 */
export const ConversationJiraContext = z.object({
  conversationId: Id,
  focus: z
    .object({ connectionId: Id, issueKey: JiraIssueKey, readId: Id, setAt: Timestamp })
    .nullable(),
  read: JiraIssueRead.nullable(),
  /** Ajanın önerileri ve varsayımları (açık kriterlerden ayrı). */
  proposals: z.array(JiraCriterion),
  /** Okumanın soruları + ajanın kaydettiği sorular + istenmişse yorum çelişkileri. */
  questions: z.array(JiraOpenQuestion),
  runs: z.array(z.object({ runId: Id, readId: Id, issueKey: JiraIssueKey, linkedAt: Timestamp })),
  /** Odak okumanın deterministik kapsam + risk analizi; odak yoksa null. Eklemeli. */
  analysis: JiraIssueAnalysis.nullable().default(null),
  /** Odak kaydın regresyon adayları (en çok 50). Eklemeli. */
  regressionCandidates: z
    .array(JiraRegressionCandidate)
    .max(JIRA_REGRESSION_CANDIDATES_MAX)
    .default([]),
  /**
   * FAZ 7.1 (E-02, K-150). Odak kaydın açık sorularına kullanıcının verdiği yanıtlar, eskiden
   * yeniye. Bir soru yalnız burada `supersededAt: null` yanıtı varsa yanıtlanmıştır (K-180);
   * geçersiz kalan yanıtlar da listededir. Eklemeli.
   */
  answers: z.array(JiraQuestionAnswer).default([]),
  /**
   * FAZ 7.1 (E-02). Ajanın odak kayıt için son açık soru kaydettiği an (`jira.criteria.propose`);
   * sohbet, yanıt bekleyen soruları bu anda gösterir. Ajan sorusu yoksa null. Eklemeli.
   */
  agentQuestionsAt: Timestamp.nullable().default(null),
  /**
   * FAZ 7.1 (#147). Bu konuşmada yapılmış okumalar, eskiden yeniye (en çok
   * `CONVERSATION_JIRA_READS_MAX`, en yeniler). Sayfa yenilenince sohbetteki okuma kartları
   * buradan kurulur. Eklemeli.
   */
  reads: z.array(ConversationJiraReadRef).max(CONVERSATION_JIRA_READS_MAX).default([]),
});
export type ConversationJiraContext = z.infer<typeof ConversationJiraContext>;

/** Kriterin koşudaki izi: kriter → senaryo → test → doğrulama → kanıt. */
export const JiraCriterionTrace = z.object({
  criterionId: JiraCriterionId,
  kind: JiraCriterionKind,
  sourceField: z.string().max(80),
  sourceLabel: z.string().max(160),
  text: z.string().max(2000),
  /** Raporun gereksinim durumu; kriter koşunun planında yoksa `not_in_plan`. */
  status: z.union([RequirementStatus, z.literal('not_in_plan')]),
  scenarioIds: z.array(z.string()),
  caseIds: z.array(Id),
  assertionIds: z.array(Id),
  evidenceIds: z.array(Id),
});
export type JiraCriterionTrace = z.infer<typeof JiraCriterionTrace>;

/**
 * `GET /api/test-runs/:id/jira` → koşunun bağlı kaydı (yoksa 404). `snapshot` koşu anındaki
 * değişmez kopyadır; kayıt sonradan değişse de değişmez. `latest` + `diff` yalnız sonradan
 * yeniden okunduysa doludur.
 */
export const JiraRunLink = z.object({
  runId: Id,
  connectionId: Id,
  issueKey: JiraIssueKey,
  linkedAt: Timestamp,
  snapshot: JiraIssueRead,
  /** Bağlanma anındaki bütün kriterler (açık + öneri + varsayım), dondurulmuş. */
  criteria: z.array(JiraCriterion),
  latest: z.object({ readId: Id, readAt: Timestamp, jiraUpdated: z.string() }).nullable(),
  diff: JiraIssueDiff.nullable(),
  traceability: z.array(JiraCriterionTrace),
});
export type JiraRunLink = z.infer<typeof JiraRunLink>;

/** `POST /api/test-runs/:id/jira/recheck`: kaydı yeniden okur; koşunun kopyasına dokunmaz. */
export const JiraRecheckResponse = z.object({ read: JiraIssueRead, diff: JiraIssueDiff });
export type JiraRecheckResponse = z.infer<typeof JiraRecheckResponse>;

/**
 * Rapor için kaynak etiketi: plan gereksinim kimliği bir Jira kriteriyse onun kaynağı.
 * Rapor modülü `jira.requirementSources(runId)` ile alır (`docs/JIRA.md`).
 */
export const JiraRequirementSource = z.object({
  requirementId: z.string().max(40),
  issueKey: JiraIssueKey,
  kind: JiraCriterionKind,
  sourceField: z.string().max(80),
  sourceLabel: z.string().max(160),
});
export type JiraRequirementSource = z.infer<typeof JiraRequirementSource>;

/* ------------------------------------------------------- yerel hata taslağı */

export const JiraDefectDraftStatus = z.enum(['draft', 'cancelled', 'published']);
export type JiraDefectDraftStatus = z.infer<typeof JiraDefectDraftStatus>;

export const JiraDefectEvidenceRef = z.object({
  evidenceId: Id,
  type: EvidenceType,
  sha256: z.string().nullable(),
  /** Paylaşılabilir: hassas işaretli kanıt taslağa hiç girmez. */
  shareable: z.literal(true),
});
export type JiraDefectEvidenceRef = z.infer<typeof JiraDefectEvidenceRef>;

/** Kanıtlı başarısız testten üretilen YEREL hata taslağı. Hiçbir dış sisteme gönderilmez. */
export const JiraDefectDraft = z.object({
  id: Id,
  runId: Id,
  caseId: Id,
  /** Koşunun bağlı kaydı varsa (yorum hedefi önerisi); yoksa null. */
  connectionId: Id.nullable(),
  issueKey: JiraIssueKey.nullable(),
  title: z.string().max(255),
  environment: z.string().max(500),
  /** Ön koşullar (hesap, veri, durum). Eklemeli: eski taslakta yoksa boş. */
  preconditions: z.string().max(2000).default(''),
  steps: z.array(z.string().max(500)).max(50),
  expected: z.string().max(2000),
  actual: z.string().max(2000),
  /** Yeniden doğrulamanın sonucu (ör. "3/3 yinelendi — ürün hatası") ya da "yeniden doğrulanmadı". */
  reproduction: z.string().max(1000),
  evidence: z.array(JiraDefectEvidenceRef).max(50),
  status: JiraDefectDraftStatus,
  /** Taslak içeriğinin sha256'sı; her düzenlemede değişir. */
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  published: z
    .object({
      operation: z.enum(['comment', 'create_issue']),
      remoteId: z.string().max(80),
      remoteKey: z.string().max(40).nullable(),
      at: Timestamp,
    })
    .nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type JiraDefectDraft = z.infer<typeof JiraDefectDraft>;

/** `POST /api/jira/defect-drafts` (201). Test `failed` olmalı ve deterministik kanıtı bulunmalı. */
export const CreateJiraDefectDraftRequest = z.strictObject({ runId: Id, caseId: Id });
export type CreateJiraDefectDraftRequest = z.infer<typeof CreateJiraDefectDraftRequest>;

/** `PATCH /api/jira/defect-drafts/:id`. Her değişiklik var olan yazma onaylarını geçersiz kılar. */
export const UpdateJiraDefectDraftRequest = z.strictObject({
  title: z.string().trim().min(1).max(255).optional(),
  environment: z.string().max(500).optional(),
  preconditions: z.string().max(2000).optional(),
  steps: z.array(z.string().trim().min(1).max(500)).max(50).optional(),
  expected: z.string().max(2000).optional(),
  actual: z.string().max(2000).optional(),
  reproduction: z.string().max(1000).optional(),
});
export type UpdateJiraDefectDraftRequest = z.infer<typeof UpdateJiraDefectDraftRequest>;

export const JiraDefectDraftListResponse = z.object({ items: z.array(JiraDefectDraft) });
export type JiraDefectDraftListResponse = z.infer<typeof JiraDefectDraftListResponse>;

/* ------------------------------------------------------------ dış yazma */

export const JiraWriteOperation = z.enum(['comment', 'create_issue']);
export type JiraWriteOperation = z.infer<typeof JiraWriteOperation>;

/** Yazmanın kesin hedefi. `comment`: `issueKey` zorunlu. `create_issue`: `projectKey` zorunlu. */
const JiraWriteTargetFields = {
  connectionId: Id,
  operation: JiraWriteOperation,
  issueKey: JiraIssueKey.nullable().default(null),
  projectKey: JiraProjectKey.nullable().default(null),
  issueType: z.string().trim().min(1).max(60).nullable().default(null),
};

/** Yorum için kayıt anahtarı, kayıt açmak için proje zorunlu (hedef ve onay isteği aynı kuralı paylaşır). */
function refineWriteTarget(
  value: { operation: JiraWriteOperation; issueKey: string | null; projectKey: string | null },
  ctx: z.RefinementCtx,
): void {
  if (value.operation === 'comment' && value.issueKey === null)
    ctx.addIssue({
      code: 'custom',
      path: ['issueKey'],
      message: 'Yorum için kayıt anahtarı gerekli',
    });
  if (value.operation === 'create_issue' && value.projectKey === null)
    ctx.addIssue({
      code: 'custom',
      path: ['projectKey'],
      message: 'Kayıt açmak için proje gerekli',
    });
}

export const JiraWriteTarget = z.strictObject(JiraWriteTargetFields).superRefine(refineWriteTarget);
export type JiraWriteTarget = z.infer<typeof JiraWriteTarget>;

/**
 * Onay isteğinin (`POST …/approvals`) reddedilme nedenleri, ÖNCELİK SIRASIYLA: birden çoğu
 * geçerliyse hatanın `reason` ayrıntısı listede ilk gelendir; hepsi bu sırayla `reasons`
 * ayrıntılarında da gelir (`error.details`: `{ path: 'reasons', message: <neden> }`, her neden
 * için bir öğe). Sıra, kullanıcının önce neyi çözmesi gerektiğidir:
 *  - `unsettled`: taslağın sonucu belirsiz ya da süren bir yazması var; önce o yeniden yürütülüp
 *    sonuçlandırılır (taslak düzenlenemez, başka onay verilemez);
 *  - `draft_closed`: taslak iptal edilmiş ya da yayınlanmış; bu taslakla yazılamaz;
 *  - `stale_approval`: onaylanan içerik özeti güncel değil; önizleme yenilenir (yenilenen
 *    önizleme kalan engelleri de gösterir);
 *  - `writes_disabled`: bağlantıda dış yazma kapalı;
 *  - `credential_missing`: bağlantının belirteci güvenli depoda yok (o an denetlenir, K-124);
 *  - `site_write_locked` (K-122): Jira ve Confluence'a yazma / yorum kapalı. Yazma
 *    yalnız sınama kipinde ve API kökeni yerel döngü adresi (`127.0.0.1` / `localhost`, yani yerel
 *    sahte Jira) olan bağlantıda mümkündür; başka her site için önizleme, onay ve yürütme bu
 *    nedenle reddedilir, bağlantının `writes` ayarı ne olursa olsun. Listenin SONUNDADIR: öteki
 *    nedenlerin önceliği değişmez; kilit tek başına kalsa da yazma yine reddedilir.
 */
export const JiraApprovalRefusalReason = z.enum([
  'unsettled',
  'draft_closed',
  'stale_approval',
  'writes_disabled',
  'credential_missing',
  'site_write_locked',
]);
export type JiraApprovalRefusalReason = z.infer<typeof JiraApprovalRefusalReason>;

/** Önizlemenin engel kodları (içerik özeti önizlemede bilinmez; `stale_approval` yoktur). */
export const JiraWriteBlocker = JiraApprovalRefusalReason.exclude(['stale_approval']);
export type JiraWriteBlocker = z.infer<typeof JiraWriteBlocker>;

/**
 * `POST /api/jira/defect-drafts/:id/write-preview` → gönderilecek İSTEĞİN TAM KENDİSİ. Kullanıcı
 * bunu görüp onaylar. `blockers` boş değilse onay verilemez.
 */
export const JiraWritePreview = z.object({
  draftId: Id,
  target: z.object({
    connectionId: Id,
    operation: JiraWriteOperation,
    issueKey: JiraIssueKey.nullable(),
    projectKey: JiraProjectKey.nullable(),
    issueType: z.string().nullable(),
  }),
  /** İsteğin gittiği köken: sitenin kökeni ya da (kapsamlı belirteçte) ağ geçidinin kökeni. */
  siteOrigin: z.string(),
  method: z.literal('POST'),
  path: z.string(),
  /** Gönderilecek gövde (JSON metni), tam olarak. */
  body: z.string(),
  /** Köken + yol + gövdenin sha256'sı. Onay bu değeri bağlar. */
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  /** Çift kayıt önleyici; gövdeye işaret olarak girer. */
  idempotencyKey: z.string().regex(/^[a-f0-9]{16}$/),
  writesEnabled: z.boolean(),
  blockers: z.array(z.string().max(300)),
  /**
   * `blockers` metinlerinin kodları, aynı sırayla (`blockerReasons[i]` ↔ `blockers[i]`); sıra
   * `JiraApprovalRefusalReason` önceliğidir. Eklemeli alan: eski yanıtta yoksa boş dizi.
   */
  blockerReasons: z.array(JiraWriteBlocker).default([]),
});
export type JiraWritePreview = z.infer<typeof JiraWritePreview>;

/** `POST /api/jira/defect-drafts/:id/approvals` → `JiraWriteApproval` (201). */
export const CreateJiraWriteApprovalRequest = z
  .strictObject({
    ...JiraWriteTargetFields,
    /** Önizlemede gösterilen `contentHash`; içerik o andan beri değiştiyse onay reddedilir. */
    contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .superRefine(refineWriteTarget);
export type CreateJiraWriteApprovalRequest = z.infer<typeof CreateJiraWriteApprovalRequest>;

export const JiraWriteApprovalStatus = z.enum([
  /** Onaylandı, henüz yürütülmedi. */
  'approved',
  /** İstek gönderiliyor. */
  'executing',
  /** Yanıt belirsiz (zaman aşımı, bağlantı koptu): yeniden denemeden önce Jira'da aranır. */
  'ambiguous',
  /** Yazıldı ya da önceki denemenin yazdığı bulundu. Bir daha kullanılamaz. */
  'consumed',
  /** İçerik ya da bağlantı değişti; yeni onay gerekir. */
  'invalidated',
  /** Jira kesin olarak reddetti (4xx); yazılmadı. */
  'failed',
]);
export type JiraWriteApprovalStatus = z.infer<typeof JiraWriteApprovalStatus>;

export const JiraWriteApproval = z.object({
  id: Id,
  draftId: Id,
  connectionId: Id,
  siteOrigin: z.string(),
  operation: JiraWriteOperation,
  issueKey: JiraIssueKey.nullable(),
  projectKey: JiraProjectKey.nullable(),
  issueType: z.string().nullable(),
  contentHash: z.string(),
  idempotencyKey: z.string(),
  status: JiraWriteApprovalStatus,
  remote: z.object({ id: z.string().max(80), key: z.string().max(40).nullable() }).nullable(),
  detail: z.string().max(500).nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type JiraWriteApproval = z.infer<typeof JiraWriteApproval>;

/** `GET /api/jira/defect-drafts/:id/approvals`. */
export const JiraWriteApprovalListResponse = z.object({ items: z.array(JiraWriteApproval) });
export type JiraWriteApprovalListResponse = z.infer<typeof JiraWriteApprovalListResponse>;

/** `POST /api/jira/approvals/:id/execute` → yazmanın sonucu. */
export const JiraWriteResult = z.object({
  approval: JiraWriteApproval,
  /** `created`: bu istekle yazıldı. `already_exists`: önceki belirsiz denemenin yazdığı bulundu. */
  outcome: z.enum(['created', 'already_exists']),
});
export type JiraWriteResult = z.infer<typeof JiraWriteResult>;
