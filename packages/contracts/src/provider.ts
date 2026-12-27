import { z } from 'zod';
import { Timestamp } from './common.ts';

export const ProviderKind = z.enum(['claude-local', 'anthropic-api']);
export type ProviderKind = z.infer<typeof ProviderKind>;

/** Bağlantı durumu yalnız gerçek denetimden gelir; kota ya da model listesi uydurulmaz. */
export const ProviderState = z.enum([
  'not_configured',
  'not_installed',
  'authentication_required',
  'connected',
  'disconnected',
  'rate_limited',
  'unsupported',
  'error',
]);
export type ProviderState = z.infer<typeof ProviderState>;

export const ProviderAuthMethod = z.enum(['subscription', 'api_key', 'none', 'unknown']);
export type ProviderAuthMethod = z.infer<typeof ProviderAuthMethod>;

/** Sağlayıcının kendisinin bildirdiği model; sabit liste tutulmaz. */
export const ProviderModel = z.object({
  /** Gönderimde `model` olarak verilecek değer (takma ad ya da tam kimlik). */
  id: z.string().max(200),
  displayName: z.string().max(200),
  /** Takma adın çözüldüğü tam model kimliği; sağlayıcı bildirdiyse. */
  resolvedModel: z.string().max(200).optional(),
  description: z.string().max(500).optional(),
});
export type ProviderModel = z.infer<typeof ProviderModel>;

export const ProviderCapabilities = z.object({
  streaming: z.boolean(),
  /** Sağlayıcı kendi oturumunu sürdürebiliyor mu; değilse bağlam geçmişten yeniden kurulur. */
  nativeResume: z.boolean(),
  cancel: z.boolean(),
  modelSelection: z.boolean(),
  toolUse: z.boolean(),
});
export type ProviderCapabilities = z.infer<typeof ProviderCapabilities>;

export const ProviderRateLimit = z.object({
  status: z.enum(['allowed', 'warning', 'rejected']),
  /** Sınırın türü, sağlayıcının verdiği adla (ör. `five_hour`). */
  type: z.string().max(100).nullable(),
  resetsAt: Timestamp.nullable(),
  observedAt: Timestamp,
});
export type ProviderRateLimit = z.infer<typeof ProviderRateLimit>;

/** Kullanıcının durumu düzeltmek için yapabileceği şey; metni arayüz verir. */
export const ProviderRemedy = z.enum([
  'install',
  'login',
  'update',
  'add_key',
  'replace_key',
  'retry',
]);
export type ProviderRemedy = z.infer<typeof ProviderRemedy>;

export const ProviderStatus = z.object({
  kind: ProviderKind,
  state: ProviderState,
  /** null: henüz denetlenmedi. */
  installed: z.boolean().nullable(),
  /** Giriş yapılmış / anahtar geçerli mi. null: bilinmiyor (denetlenmedi ya da denetlenemedi). */
  authenticated: z.boolean().nullable(),
  /**
   * Çalışma zamanına ulaşılabildi mi (Claude Code süreci yanıt verdi / API'ye bağlanıldı).
   * Model çağrısı yapılmadan ölçülür. null: denenemedi.
   */
  runtimeReachable: z.boolean().nullable(),
  remedy: ProviderRemedy.nullable(),
  version: z.string().max(100).nullable(),
  authMethod: ProviderAuthMethod,
  /** Abonelik türü, sağlayıcı bildirdiyse (ör. `max`). Hesap kimliği ya da e-posta dönmez. */
  subscriptionType: z.string().max(100).nullable(),
  /** API anahtarı sağlayıcısında: anahtar güvenli depoda kayıtlı mı. Anahtarın kendisi dönmez. */
  credentialStored: z.boolean(),
  models: z.array(ProviderModel),
  defaultModel: z.string().max(200).nullable(),
  capabilities: ProviderCapabilities,
  rateLimit: ProviderRateLimit.nullable(),
  /** Durumun insan tarafından okunur gerekçesi; sırlardan arındırılmıştır. */
  detail: z.string().max(2000).nullable(),
  checkedAt: Timestamp.nullable(),
  /** Gerçek bir model çağrısının başarıyla bittiği son an. */
  lastConnectedAt: Timestamp.nullable(),
});
export type ProviderStatus = z.infer<typeof ProviderStatus>;

/** Gerçek model çağrısıyla yapılan bağlantı testinin sonucu. */
export const ProviderTestResult = z.object({
  ok: z.boolean(),
  kind: ProviderKind,
  model: z.string().nullable(),
  firstTokenMs: z.number().nonnegative().nullable(),
  durationMs: z.number().nonnegative(),
  /** Başarısızsa sırlardan arındırılmış neden. */
  detail: z.string().max(2000).nullable(),
  status: ProviderStatus,
});
export type ProviderTestResult = z.infer<typeof ProviderTestResult>;
