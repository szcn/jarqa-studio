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

/** Giriş yapan kişi (pod). `name` gösterim adıdır; kimliğin kendisi (e-posta vb.) yanıtlarda yer almaz. */
export const StudioUser = z.object({
  id: Id,
  name: z.string().min(1).max(200),
  /**
   * K-374 (ortak kurulum): yönetici. Herkesin sohbetini ve koşusunu GÖRÜR, yalnız kendi işini
   * değiştirir. Eklemeli: yoksa `false`.
   */
  admin: z.boolean().optional(),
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
  }),
});
export type DeploymentFacts = z.infer<typeof DeploymentFacts>;
