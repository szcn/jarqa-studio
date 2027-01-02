import { z } from 'zod';
import { Id, Timestamp } from './common.ts';

/**
 * K-342 (FAZ 10): Studio'nun çalıştığı kurulum. `local`: tek kişinin makinesi (bugünkü düzen;
 * kimlik yok, Claude Code'un makinedeki girişi kullanılır). `pod`: şirket girişinin (SSO)
 * arkasında ortak sunucu; her istek bir kullanıcı adına gelir ve model çağrıları o kişinin kendi
 * Claude aboneliğiyle (jetonuyla) gider. Veri ortaktır: herkes her konuşmayı ve koşuyu görür.
 */
export const DeploymentMode = z.enum(['local', 'pod']);
export type DeploymentMode = z.infer<typeof DeploymentMode>;

/** K-429: ortak kurulumdaki roller. `admin`: yönetici; `tester`: Test mühendisi. */
export const StudioRole = z.enum(['admin', 'tester']);
export type StudioRole = z.infer<typeof StudioRole>;

/** K-429: rolden gelen 403'ün (`role_forbidden`) metni. */
export const ROLE_FORBIDDEN_MESSAGE = 'Bu işlem yalnız yöneticiye açık.';

/** Giriş yapan kişi (pod). `name` gösterim adıdır; kimliğin kendisi (e-posta vb.) yanıtlarda yer almaz. */
export const StudioUser = z.object({
  id: Id,
  name: z.string().min(1).max(200),
  /**
   * K-374 (ortak kurulum): yönetici. Herkesin sohbetini ve koşusunu GÖRÜR, yalnız kendi işini
   * değiştirir. Eklemeli: yoksa `false`.
   */
  admin: z.boolean().optional(),
  /**
   * K-429 (ortak kurulum): kişinin rolü. Yalnız kurulum rolleri açtığında (`STUDIO_DEFAULT_ROLE`)
   * dolar; yoksa roller kapalıdır ve herkes bugünkü gibi davranır. `tester` (Test mühendisi):
   * kendi sohbetinde test koşar, kurulumun ortak ayarlarını değiştirmez. `admin` alanı kalır.
   */
  role: StudioRole.optional(),
});
export type StudioUser = z.infer<typeof StudioUser>;

/**
 * Kişinin Claude hesabı (abonelik jetonu, `claude setup-token`). Jetonun kendisi hiçbir yanıtta,
 * olayda ya da kayıtta yer almaz; yalnız durumu.
 *
 * - `absent`: tanımlı değil.
 * - `connected`: tanımlı; son kullanımda reddedilmedi.
 * - `rejected`: Claude jetonu kabul etmedi (iptal edilmiş ya da geçersiz); yenisi girilmeli.
 * - `expired`: kayıtlı bitiş tarihi geçti; yenisi girilmeli.
 * - `unreadable`: kayıt var ama gizli değer deposundan okunamıyor (kasa anahtarı değişmiş ya da
 *   depo bozuk); jeton yeniden girilmeli.
 */
export const ClaudeAccountState = z.enum([
  'absent',
  'connected',
  'rejected',
  'expired',
  'unreadable',
]);
export type ClaudeAccountState = z.infer<typeof ClaudeAccountState>;

export const ClaudeAccountStatus = z.object({
  state: ClaudeAccountState,
  savedAt: Timestamp.nullable(),
  /** Kaydedilirken verilen bitiş; verilmediyse kayıttan bir yıl sonrası (jetonun ömrü). */
  expiresAt: Timestamp.nullable(),
  /** Bu jetonla başarıyla biten son model çağrısı. */
  lastUsedAt: Timestamp.nullable(),
  /** Claude'un jetonu reddettiği an (`rejected`). */
  rejectedAt: Timestamp.nullable(),
});
export type ClaudeAccountStatus = z.infer<typeof ClaudeAccountStatus>;

/**
 * K-371: kişinin kendi MCP anahtarı (`GET /api/me/mcp-key`). `available`: bu kurulumda
 * arayüzden anahtar üretilebiliyor (ortak kurulum + anahtar dosyası ayarlı). Anahtarın kendisi
 * hiçbir zaman okunamaz; yalnız üretildiği anda bir kez döner (`McpKeyIssued`).
 */
export const McpKeyStatus = z.object({
  available: z.boolean(),
  present: z.boolean(),
  createdAt: Timestamp.nullable(),
  /** MCP sunucusunun adresi (Claude'a eklenecek); ayarlı değilse null. */
  url: z.string().max(500).nullable(),
});
export type McpKeyStatus = z.infer<typeof McpKeyStatus>;

/** `POST /api/me/mcp-key` (201): yeni anahtar; kişinin önceki web anahtarı geçersiz olur. */
export const McpKeyIssued = McpKeyStatus.extend({ key: z.string().min(20).max(200) });
export type McpKeyIssued = z.infer<typeof McpKeyIssued>;

/**
 * K-375: yönetici anahtarı. `STUDIO_ADMINS`'teki kişi web girişiyle üretir; anahtar yalnız
 * üretildiği anda bir kez döner. Tek kapsam taşır, bitiş tarihi vardır (süresiz anahtar yok).
 * `vault:write`: `/api/admin/vault` altında ortam kasasına ad listeleme, değer yazma ve silme;
 * değer hiçbir yanıtta dönmez; sohbet / koşu verisine ve ortam ayarına erişmez.
 * `runs:read` (K-398): `/api/admin/read` altında test koşularını, raporlarını, kanıtlarını, ajan
 * adımlarını ve koşu olaylarını yalnız OKUR (yöneticinin web'de gördüğü koşular); sohbet, kasa,
 * ayar, bağlantı ve hassas işaretli kanıt kapalıdır.
 * `tests:run` (K-436): bir dış sistem, MCP sunucusu üzerinden, adını verdiği kişinin adına test
 * başlatır; kişi başına en çok Test mühendisinin yapabildiği. Tek başına hiçbir yolu açmaz.
 * `fixes:write` (K-456): geliştirme ajanının anahtarı. `tests:run`'ın yaptığını yapar, ayrıca
 * `/api/external/fixes` altında düzeltme isteklerini okur ve durumlarını yazar.
 */
export const AdminKeyScope = z.enum(['vault:write', 'runs:read', 'tests:run', 'fixes:write']);
export type AdminKeyScope = z.infer<typeof AdminKeyScope>;

/** Bir kişinin adına test başlatabilen dış sistem anahtarları. */
export const EXTERNAL_KEY_SCOPES: readonly AdminKeyScope[] = ['tests:run', 'fixes:write'];

/** Anahtarla yapılan bir kasa işlemi: yalnız ad; değer ya da türevi yer almaz. */
export const AdminKeyVaultAction = z.object({
  at: Timestamp,
  action: z.enum(['created', 'updated', 'deleted']),
  environmentId: Id,
  environmentName: z.string().max(80),
  name: z.string().max(64),
});
export type AdminKeyVaultAction = z.infer<typeof AdminKeyVaultAction>;

/** K-398: anahtarla bakılan bir koşu (koşu başına tek satır, son bakış zamanıyla). */
export const AdminKeyReadAction = z.object({
  at: Timestamp,
  action: z.literal('read'),
  runId: Id,
  /** Koşunun başlığı. */
  name: z.string().max(200),
});
export type AdminKeyReadAction = z.infer<typeof AdminKeyReadAction>;

/** K-436: anahtarla adına iş yapılan kişi (kişi başına tek satır, son zamanıyla). */
export const AdminKeyActAction = z.object({
  at: Timestamp,
  action: z.literal('act'),
  /** Kişinin Studio'daki kimliği. */
  name: z.string().max(254),
});
export type AdminKeyActAction = z.infer<typeof AdminKeyActAction>;

export const AdminKeyAction = z.discriminatedUnion('action', [
  AdminKeyVaultAction,
  AdminKeyReadAction,
  AdminKeyActAction,
]);
export type AdminKeyAction = z.infer<typeof AdminKeyAction>;

export const AdminKey = z.object({
  id: z.string().min(4).max(40),
  scope: AdminKeyScope,
  createdAt: Timestamp,
  expiresAt: Timestamp,
  lastUsedAt: Timestamp.nullable(),
  /** Sahibi iptal ettiyse zamanı. İptal edilen ya da süresi dolan anahtar izleriyle 90 gün listede kalır. */
  revokedAt: Timestamp.nullable(),
  /** Hâlâ çalışıyor (iptal edilmedi, süresi dolmadı). */
  active: z.boolean(),
  /** Son işlemler, en yenisi başta. */
  recent: z.array(AdminKeyAction).max(20),
});
export type AdminKey = z.infer<typeof AdminKey>;

/** `GET /api/me/admin-keys`. `available`: ortak kurulum ve isteyen kişi yönetici. */
export const AdminKeyListResponse = z.object({
  available: z.boolean(),
  items: z.array(AdminKey).max(10),
});
export type AdminKeyListResponse = z.infer<typeof AdminKeyListResponse>;

/** `POST /api/me/admin-keys` (201: `AdminKeyIssued`). */
export const CreateAdminKeyRequest = z.strictObject({
  scope: AdminKeyScope,
  days: z.union([z.literal(7), z.literal(30), z.literal(90)]),
});
export type CreateAdminKeyRequest = z.infer<typeof CreateAdminKeyRequest>;

export const AdminKeyIssued = AdminKey.extend({ key: z.string().min(20).max(200) });
export type AdminKeyIssued = z.infer<typeof AdminKeyIssued>;

/**
 * K-436: `GET /api/external/person`, yalnız Studio'nun kendi MCP sunucusuna açık. Dış sistemin
 * anahtarı (`x-studio-external-key`) ve adını verdiği kişi (`x-studio-person`) geçerliyse kişi.
 */
export const ExternalPerson = z.object({
  identity: z.string().min(1).max(254),
  name: z.string().max(200),
});
export type ExternalPerson = z.infer<typeof ExternalPerson>;

/** `GET /api/admin/vault/environments`: adres ve vekil DÖNMEZ. */
export const AdminVaultEnvironmentsResponse = z.object({
  items: z.array(
    z.object({
      id: Id,
      name: z.string().min(1).max(80),
      kind: z.enum(['local', 'test', 'staging', 'production']),
    }),
  ),
});
export type AdminVaultEnvironmentsResponse = z.infer<typeof AdminVaultEnvironmentsResponse>;

/** `PUT /api/admin/vault/environments/:id/secrets/:name`. */
export const AdminVaultWriteResponse = z.object({ result: z.enum(['created', 'updated']) });
export type AdminVaultWriteResponse = z.infer<typeof AdminVaultWriteResponse>;

/** `PUT /api/me/claude-account`. Yanıt: `ClaudeAccountStatus`. */
export const SaveClaudeAccountRequest = z.object({
  /** `claude setup-token` çıktısı. Boşluklar kırpılır. */
  token: z.string().trim().min(1).max(2000),
  /** Bitiş tarihi; verilmezse kayıttan bir yıl sonrası. */
  expiresAt: Timestamp.optional(),
});
export type SaveClaudeAccountRequest = z.infer<typeof SaveClaudeAccountRequest>;

/**
 * Jeton kaydının reddedilme nedeni: 400 `validation_failed`, `details[0].path = 'body.token'`
 * (ya da `body.expiresAt`), `details[0].message` bu kodlardan biri.
 *
 * - `api_key`: bu bir API anahtarı (`sk-ant-api…`); yalnız abonelik jetonu kabul edilir.
 * - `malformed`: `claude setup-token` jetonu biçiminde değil.
 * - `expired`: verilen bitiş tarihi geçmişte.
 * - `rejected` (K-358): kısa deneme çağrısında Claude jetonu reddetti; jeton saklanmadı.
 */
export const ClaudeAccountRefusal = z.enum(['api_key', 'malformed', 'expired', 'rejected']);
export type ClaudeAccountRefusal = z.infer<typeof ClaudeAccountRefusal>;

/**
 * `GET /api/me`: arayüzün kurulum ve kişi hakkında bildiği her şey. Yerelde
 * `{ mode: 'local', identity: { required: false, present: false, user: null }, … }`.
 */
export const DeploymentFacts = z.object({
  mode: DeploymentMode,
  identity: z.object({
    /** Bu kurulum her istekte kimlik ister (pod). */
    required: z.boolean(),
    /** Bu istek bir kullanıcı adına geldi. `required && !present` olamaz: o istek 401 alır. */
    present: z.boolean(),
    user: StudioUser.nullable(),
  }),
  provider: z.object({
    /** Model çağrısı için kişinin kendi jetonu gerekir (pod). Yerelde `false`. */
    tokenRequired: z.boolean(),
    /** Kullanılabilir bir jeton var (`account.state === 'connected'`). */
    tokenPresent: z.boolean(),
    /** Kişinin Claude hesabı; yerelde `null`. */
    account: ClaudeAccountStatus.nullable(),
  }),
  capabilities: z.object({
    /** Görünür tarayıcı penceresi (`STUDIO_PLAYWRIGHT_HEADED`) bu kurulumda açılabilir. */
    visibleBrowser: z.boolean(),
    /** Sunucunun yanında mobil cihaz / emülatör çalıştırılabilir. */
    localMobile: z.boolean(),
    /** Sunucu makinesindeki dosya yolları kullanıcının kendi yollarıdır (yerel yol alanları anlamlı). */
    localPaths: z.boolean(),
    /**
     * K-427: `false`: bu kişi ortam kasalarına yazamaz (yöneticisi olan ortak kurulumda yönetici
     * olmayan kişi); koşuları kasayı kullanır. Eklemeli: yoksa `true`.
     */
    vaultWrite: z.boolean().optional(),
    /**
     * K-429: `false`: bu kişi kurulumun ortak ayarlarını (ortam, bağlantı, ajan / skill kaydı,
     * bilgi kaynağı, ortak cihaz ...) değiştiremez: Test mühendisi. Ekran bu durumda ortak ayarları
     * salt okunur gösterir. Eklemeli: yoksa `true`.
     */
    sharedWrite: z.boolean().optional(),
  }),
});
export type DeploymentFacts = z.infer<typeof DeploymentFacts>;
