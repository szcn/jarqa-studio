import { z } from 'zod';

/**
 * K-438: Slack bağlantısı (`docs/SLACK.md`). Studio Slack'e Socket Mode ile bağlanır: dışarıya açık
 * adres yoktur. İki belirteç de yalnız yazılır; hiçbir yanıtta, olayda ve logda dönmez. Slack'in
 * kendi olayları (ileti metni, üye kimliği) bu sözleşmede yoktur: sunucunun `slack/` klasöründen
 * dışarı çıkmaz.
 */

/** Belirteç: yazdırılabilir, boşluksuz. Uzunluk sınırı Slack'in verdiklerinin çok üstündedir. */
const tokenOf = (prefix: 'xoxb-' | 'xapp-', message: string) =>
  z
    .string()
    .trim()
    .max(500)
    .regex(new RegExp(`^${prefix}[\\x21-\\x7e]{10,}$`), message);

/** Bot belirteci (`xoxb-…`): iletileri gönderir, üyenin e-postasını okur. */
export const SlackBotToken = tokenOf('xoxb-', 'Bot belirteci xoxb- ile başlar');
/** Uygulama belirteci (`xapp-…`, `connections:write`): yalnız Socket Mode bağlantısını açar. */
export const SlackAppToken = tokenOf('xapp-', 'Uygulama belirteci xapp- ile başlar');

/** `PUT /api/slack/tokens`: iki belirteç birlikte yazılır; biri eksik bağlantı çalışmaz. */
export const SaveSlackTokensRequest = z.strictObject({
  botToken: SlackBotToken,
  appToken: SlackAppToken,
});
export type SaveSlackTokensRequest = z.infer<typeof SaveSlackTokensRequest>;

/** Yerel kurulumda Slack'ten iş başlatabilecek en çok bu kadar kişi yazılır. */
export const SLACK_ALLOWED_MAX = 100;

const email = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Geçerli bir e-posta adresi değil');

/**
 * `PUT /api/slack/allowed`: yerel kurulumda "Kimler kullanabilir" listesi (Slack'teki e-posta
 * adresleri). Ortak kurulumda (pod) liste yoktur: kişi Studio'ya giriş yapmış olmalıdır; orada bu
 * uç 409 döner.
 */
export const SaveSlackAllowedRequest = z.strictObject({
  emails: z.array(email).max(SLACK_ALLOWED_MAX),
});
export type SaveSlackAllowedRequest = z.infer<typeof SaveSlackAllowedRequest>;

/**
 * Bağlantının durumu. `off`: belirteç yok. `connecting`: bağlanıyor ya da yeniden bağlanıyor.
 * `connected`: Slack "hello" dedi. `problem`: bağlanamıyor; nedeni `problem` söyler, Studio aralıklı
 * olarak yeniden dener.
 */
export const SlackConnectionState = z.enum(['off', 'connecting', 'connected', 'problem']);
export type SlackConnectionState = z.infer<typeof SlackConnectionState>;

export const SlackProblem = z.enum([
  /** Bot belirtecini Slack kabul etmedi (yanlış, iptal edilmiş ya da uygulama kaldırılmış). */
  'bot_token_rejected',
  /** Uygulama belirtecini Slack kabul etmedi ya da `connections:write` izni yok. */
  'app_token_rejected',
  /** Uygulamada Socket Mode kapalı. */
  'socket_mode_off',
  /** Bot belirtecinde gerekli izinlerden biri yok. */
  'scope_missing',
  /** Slack'e ulaşılamadı (ağ, zaman aşımı, Slack'in hatası). */
  'unreachable',
  /** Slack hız sınırı koydu; Studio bekleyip yeniden dener. */
  'rate_limited',
  /** Yerel kurulumda "Kimler kullanabilir" listesi boş. */
  'allow_list_empty',
]);
export type SlackProblem = z.infer<typeof SlackProblem>;

/** `GET /api/slack`: kartın gösterdiği her şey. Belirteçlerin yalnız var olup olmadığı döner. */
export const SlackOverview = z.object({
  secureStoreAvailable: z.boolean(),
  botTokenStored: z.boolean(),
  appTokenStored: z.boolean(),
  state: SlackConnectionState,
  /** Bağlanılan çalışma alanının adı; bilinmiyorsa null. */
  workspace: z.string().max(200).nullable(),
  problem: SlackProblem.nullable(),
  /**
   * Yerel kurulumda "Kimler kullanabilir" listesi. Ortak kurulumda null: orada kişi, Slack'teki
   * e-postasıyla Studio'ya daha önce giriş yapmış olan kişidir.
   */
  allowedEmails: z.array(z.string().max(254)).max(SLACK_ALLOWED_MAX).nullable(),
});
export type SlackOverview = z.infer<typeof SlackOverview>;

/**
 * `POST /api/slack/test`: kayıtlı iki belirteç Slack'e sorulur (`auth.test`,
 * `apps.connections.open`); bağlantının kendisi değişmez. `ok` ise çalışma alanı ve botun adı döner.
 */
export const SlackTestResponse = z.object({
  ok: z.boolean(),
  workspace: z.string().max(200).nullable(),
  botName: z.string().max(200).nullable(),
  problem: SlackProblem.nullable(),
  /**
   * Bildirimin istediği izinlerden bot belirtecinde olmayanlar (Slack'in yanıtındaki
   * `x-oauth-scopes` başlığından). Boş: hepsi var. Null: bilinmiyor (Slack başlığı göndermedi ya da
   * belirteç sorulamadı); arayüz bunu "eksik yok" diye göstermez. Boş değilse `ok` false ve
   * `problem` `scope_missing` olur.
   */
  missingScopes: z.array(z.string().max(80)).max(50).nullable(),
});
export type SlackTestResponse = z.infer<typeof SlackTestResponse>;

/**
 * `GET /api/slack/manifest`: Slack'in "From a manifest" kutusuna yapıştırılan uygulama bildirimi
 * (JSON metni). İçinde sır ve bu kuruluma özgü bir şey yoktur.
 */
export const SlackManifestResponse = z.object({ manifest: z.string().max(10_000) });
export type SlackManifestResponse = z.infer<typeof SlackManifestResponse>;

/**
 * Bildirimin istediği izinler ve olaylar; belge ve kart aynı listeyi gösterir. `channels:read` ve
 * `groups:read` yalnız kanalın kimlerle paylaşıldığını okur (`conversations.info`): başka şirketle
 * paylaşılan kanala iş ve içerik yazılmaz. İleti okumazlar.
 */
export const SLACK_BOT_SCOPES = [
  'app_mentions:read',
  'channels:read',
  'chat:write',
  'groups:read',
  'im:history',
  'reactions:write',
  'users:read',
  'users:read.email',
] as const;
export const SLACK_BOT_EVENTS = ['app_mention', 'message.im'] as const;
