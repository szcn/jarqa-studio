import { z } from 'zod';
import { Id, Timestamp } from './common.ts';
import { DefinitionName } from './definition.ts';

/* ============================ FAZ 9 B: dış MCP bağlantıları (K-332) ============================ */

/**
 * K-332: Studio'ya eklenen dış MCP sunucusu (ör. şirketin `sqlreader`'si). Korumalar kapalıyken
 * (`STUDIO_GUARDS=off`) kapsamdaki her ajan çalıştırmasına Agent SDK `mcpServers` ile verilir;
 * araçları `mcp__<name>__<araç>` adıyla, izin sorusu ve sınır olmadan kullanılır. Korumalar
 * açıkken yalnız `STUDIO_MCP_WITH_GUARDS=1` ile.
 *
 * Gizli değerler (parola, belirteç, bağlantı dizesi) bu kayıtta DURMAZ: `secretEnv` yalnız
 * adlardır; değerler işletim sisteminin anahtar zincirindedir (K-320 düzeni, parçalı #496) ve
 * yalnız `PUT /api/mcp-connections/:id/secrets/:name` ile yazılır, hiçbir yanıtta dönmez.
 */

/** Studio'nun kendi MCP sunucuları; dış bağlantı bu adları alamaz. */
export const MCP_RESERVED_NAMES = ['studio', 'playwright', 'playwright-mobil'] as const;

/**
 * Sunucu anahtarı ve araç önekinin parçası (`mcp__<name>__<araç>`): küçük harf, rakam, tire;
 * harfle başlar, en çok 40. `playwright` ile başlayan ve `studio` adları ayrılmıştır.
 */
export const McpConnectionName = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,39}$/, 'küçük harf, rakam ve tire; harfle başlar')
  .refine(
    (name) =>
      !(MCP_RESERVED_NAMES as readonly string[]).includes(name) && !name.startsWith('playwright'),
    "bu ad Studio'nun kendi sunucularına ayrılmış",
  );
export type McpConnectionName = z.infer<typeof McpConnectionName>;

/** Gizli girdinin adı: stdio'da ortam değişkeni, http/sse'de başlık adı (`Authorization` da olur). */
export const McpSecretName = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/);
export type McpSecretName = z.infer<typeof McpSecretName>;

/** Gizli olmayan ortam değişkeni ya da başlık adı. */
export const McpVariableName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/);

/** Sunucunun bildirdiği araç adı (öneksiz, `query`); sonda tek `*` önek eşlemesidir (`list_*`). */
export const McpToolPattern = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}\*?$/);

/**
 * Bir değerde gizli girdiye başvuru: `{{secret:AD}}`. `env`, `headers`, `args` ve `url` içinde
 * geçebilir; başlatılırken anahtar zincirindeki değerle değiştirilir (ör.
 * `Authorization: Bearer {{secret:SQ_TOKEN}}`). Ad `secretEnv` içinde olmalıdır.
 */
export const MCP_SECRET_REF = /\{\{secret:([A-Za-z][A-Za-z0-9_-]{0,63})\}\}/g;

/**
 * Adı sır taşıdığını söyleyen gizli olmayan alan (`env`, `headers`): değeri `{{secret:AD}}`
 * başvurusu değilse kayıt reddedilir; değer `secretEnv` ile anahtar zincirine konmalıdır.
 * Aynı kalıp `args` bayraklarına (`--password x`) ve değer içindeki `ad=değer` çiftlerine de
 * uygulanır (`mcpPlainCredential`, #528).
 */
export const MCP_SECRETISH_KEY =
  /token|secret|passw|parola|pwd|api[_-]?key|authorization|cookie|credential|private[_-]?key/i;

/**
 * Değerin İÇİNDE açık yazılmış kimlik bilgisi (#528): alanın adı sır demese de (`DATABASE_URL`,
 * `args`, `url`) kayıt reddedilir. Ret iletisi bu önekle başlar; arayüz öneke bakıp kullanıcıyı
 * `{{secret:AD}}` başvurusuna yönlendirir. İletide değer YAZMAZ, yalnız nerede olduğu.
 */
export const MCP_PLAIN_CREDENTIAL = 'düz metin kimlik bilgisi';

const SECRET_REF_ANYWHERE = /\{\{secret:[A-Za-z][A-Za-z0-9_-]{0,63}\}\}/;
/** `şema://kullanıcı:PAROLA@ana-makine` (1: parola). */
const URL_USERINFO = /[a-z][a-z0-9+.-]*:\/\/[^\s/?#@:]*:([^\s/?#@]+)@/gi;
/** Bir metnin içindeki `ad=değer` çiftleri: bağlantı dizesi, sorgu dizesi, `--bayrak=değer`. */
const ASSIGNMENT = /([A-Za-z][A-Za-z0-9_.-]*)\s*=\s*("[^"]*"|'[^']*'|[^;&\s"']+)/g;
/** `Authorization` dışındaki bir başlıkta ya da argümanda `Bearer …` / `Basic …`. */
const AUTH_SCHEME = /\b(?:Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{8,})/i;
/** `--password`, `-token`, `--api-key` gibi, değeri sonraki argümanda duran bayrak. */
const FLAG = /^--?[A-Za-z][A-Za-z0-9_-]*$/;

/**
 * Metinde açık yazılmış kimlik bilgisi var mı; varsa neresi (iletiye girecek kısa anlatım, değer
 * yok). `{{secret:AD}}` başvurusu taşıyan değer açık sayılmaz. Arayüz de aynı işlevi kullanabilir.
 */
export function mcpPlainCredential(text: string): string | null {
  for (const match of text.matchAll(URL_USERINFO))
    if (!SECRET_REF_ANYWHERE.test(match[1]!)) return 'adreste kullanıcı:parola';
  for (const match of text.matchAll(ASSIGNMENT)) {
    const value = match[2]!.replace(/^["']|["']$/g, '');
    if (MCP_SECRETISH_KEY.test(match[1]!) && value !== '' && !SECRET_REF_ANYWHERE.test(value))
      return `"${match[1]!.slice(0, 40)}=" değeri`;
  }
  const scheme = AUTH_SCHEME.exec(text);
  if (scheme !== null && !SECRET_REF_ANYWHERE.test(scheme[1]!)) return 'Bearer / Basic değeri';
  return null;
}

/**
 * Hangi ajan çalıştırmaları alır. `agents: 'executors'` (varsayılan): test yürüten her ajan
 * (skill kipindeki yürütücü); dizi: yalnız bu ajanlar (yürütücü olsun olmasın). `orchestrator`:
 * işi dağıtan ajan (tanımında `agent.run` olan) da alır.
 */
export const McpConnectionScope = z.strictObject({
  agents: z
    .union([z.literal('executors'), z.array(DefinitionName).min(1).max(50)])
    .default('executors'),
  orchestrator: z.boolean().default(false),
});
export type McpConnectionScope = z.infer<typeof McpConnectionScope>;

const common = {
  name: McpConnectionName,
  title: z.string().trim().min(1).max(80),
  /** Tek satır; yürütücünün istemine girer ("ne işe yarar"). */
  description: z.string().trim().max(300).default(''),
  enabled: z.boolean().default(true),
  /** Değeri anahtar zincirinde duran gizli girdilerin ADLARI (değer asla). */
  secretEnv: z.array(McpSecretName).max(20).default([]),
  scope: McpConnectionScope.default({ agents: 'executors', orchestrator: false }),
  /** Araç süzgeci; null (varsayılan) = sunucunun bütün araçları. */
  toolsAllow: z.array(McpToolPattern).min(1).max(200).nullable().default(null),
  /**
   * K-341: kasadaki gizli değeri alabilen araçlar (ör. telefona yazan `mobile_type_keys`). Skill
   * kipinde ajan bu araçların girdisine `{{secret:AD}}` yazar; Studio çağrı sunucuya gitmeden
   * önce değeri yerine koyar, kayıtta ve modele dönen çıktıda değer olmaz. Listede olmayan araca
   * yazılan başvuru reddedilir. Verilmezse (eski kayıtlar ve bu alanı göndermeyen istemciler)
   * güncellemede var olan liste korunur; hiç yoksa boş sayılır.
   */
  vaultInputTools: z.array(McpToolPattern).max(50).optional(),
};

const stdioFields = {
  transport: z.literal('stdio'),
  ...common,
  command: z.string().min(1).max(500),
  args: z.array(z.string().max(2000)).max(100).default([]),
  /** Çalışma dizini (mutlak yol); null = Studio'nun seçtiği (ajanın çalışma dizini). */
  cwd: z.string().min(1).max(500).nullable().default(null),
  /** Gizli OLMAYAN ortam değişkenleri. */
  env: z.record(McpVariableName, z.string().max(4000)).default({}),
};

const remoteFields = {
  ...common,
  url: z.url().max(2000),
  /** Gizli OLMAYAN başlıklar. */
  headers: z.record(McpVariableName, z.string().max(4000)).default({}),
};

/** Kayıt kuralları (ad çakışması, sırrımsı alan, başvurulan gizli girdi). */
function checkConnection(
  value: {
    secretEnv: string[];
    env?: Record<string, string>;
    headers?: Record<string, string>;
    args?: string[];
    url?: string;
  },
  ctx: z.RefinementCtx,
): void {
  const secrets = new Set(value.secretEnv);
  if (secrets.size !== value.secretEnv.length)
    ctx.addIssue({ code: 'custom', path: ['secretEnv'], message: 'aynı ad iki kez' });
  const plain = { env: value.env ?? {}, headers: value.headers ?? {} };
  for (const [field, record] of Object.entries(plain))
    for (const [key, text] of Object.entries(record)) {
      if (secrets.has(key))
        ctx.addIssue({
          code: 'custom',
          path: [field, key],
          message: 'bu ad secretEnv içinde; değeri anahtar zincirinden gelir',
        });
      const refs = [...text.matchAll(MCP_SECRET_REF)];
      if (MCP_SECRETISH_KEY.test(key) && refs.length === 0)
        ctx.addIssue({
          code: 'custom',
          path: [field, key],
          message:
            "sır gibi görünen değer: adı secretEnv'e ekleyin, değeri anahtar zincirine yazın",
        });
    }
  // #528: kimlik bilgisi değerin içinde açık yazılmışsa (alan adı ne olursa olsun) kayıt reddedilir.
  const how = "gizli girdi yapın: adını secretEnv'e ekleyin, burada {{secret:AD}} yazın";
  const refuse = (path: (string | number)[], where: string): void =>
    ctx.addIssue({ code: 'custom', path, message: `${MCP_PLAIN_CREDENTIAL}: ${where}; ${how}` });
  for (const [field, record] of Object.entries(plain))
    for (const [key, text] of Object.entries(record)) {
      // Adı sır diyen alan yukarıda zaten reddedildi (ya da değeri bir başvuru).
      if (MCP_SECRETISH_KEY.test(key) || secrets.has(key)) continue;
      const where = mcpPlainCredential(text);
      if (where !== null) refuse([field, key], where);
    }
  const args = value.args ?? [];
  for (const [index, arg] of args.entries()) {
    const where = mcpPlainCredential(arg);
    if (where !== null) {
      refuse(['args', index], where);
      continue;
    }
    const next = args[index + 1];
    if (
      FLAG.test(arg) &&
      MCP_SECRETISH_KEY.test(arg) &&
      next !== undefined &&
      next !== '' &&
      !next.startsWith('-') &&
      !SECRET_REF_ANYWHERE.test(next)
    )
      refuse(['args', index + 1], `"${arg.slice(0, 40)}" bayrağının değeri`);
  }
  if (value.url !== undefined) {
    const where = mcpPlainCredential(value.url);
    if (where !== null) refuse(['url'], where);
  }
  const texts = [
    ...Object.values(plain.env),
    ...Object.values(plain.headers),
    ...(value.args ?? []),
    ...(value.url !== undefined ? [value.url] : []),
  ];
  for (const text of texts)
    for (const match of text.matchAll(MCP_SECRET_REF))
      if (!secrets.has(match[1]!))
        ctx.addIssue({
          code: 'custom',
          path: ['secretEnv'],
          message: `{{secret:${match[1]}}} başvurusu secretEnv içinde yok`,
        });
}

/**
 * `POST /api/mcp-connections` (201) · `PUT /api/mcp-connections/:id` (kayıt bütündür).
 * `STUDIO_MCP_CONNECTIONS_FILE` dosyasındaki her öğe de bu biçimdedir (adla eklenir/güncellenir).
 */
export const SaveMcpConnectionRequest = z
  .discriminatedUnion('transport', [
    z.strictObject(stdioFields),
    z.strictObject({ transport: z.literal('http'), ...remoteFields }),
    z.strictObject({ transport: z.literal('sse'), ...remoteFields }),
  ])
  .superRefine(checkConnection);

/**
 * Kaydın yalnız YAPISI, kayıt kuralları (`checkConnection`) olmadan. Sunucu saklanan satırı
 * bununla okur: kayıt kuralları sıkılaştığında daha önce kabul edilmiş bir bağlantı listeden
 * kaybolmaz; kural bir sonraki kayıtta (`PUT`) uygulanır. İstek gövdesi için KULLANILMAZ.
 */
export const McpConnectionDefinition = z.discriminatedUnion('transport', [
  z.strictObject(stdioFields),
  z.strictObject({ transport: z.literal('http'), ...remoteFields }),
  z.strictObject({ transport: z.literal('sse'), ...remoteFields }),
]);
export type SaveMcpConnectionRequest = z.infer<typeof SaveMcpConnectionRequest>;
export type SaveMcpConnectionInput = z.input<typeof SaveMcpConnectionRequest>;

const stored = {
  id: Id,
  /** `api`: arayüz ya da API ile; `file`: `STUDIO_MCP_CONNECTIONS_FILE` (her açılışta yeniden yazılır). */
  origin: z.enum(['api', 'file']),
  /** `secretEnv` adlarından değeri anahtar zincirinde OLANLAR (değer asla). */
  secretsSet: z.array(McpSecretName).max(20),
  createdAt: Timestamp,
  updatedAt: Timestamp,
};

export const McpConnection = z.discriminatedUnion('transport', [
  z.strictObject({ ...stdioFields, ...stored }),
  z.strictObject({ transport: z.literal('http'), ...remoteFields, ...stored }),
  z.strictObject({ transport: z.literal('sse'), ...remoteFields, ...stored }),
]);
export type McpConnection = z.infer<typeof McpConnection>;
export type McpTransport = McpConnection['transport'];

/**
 * `GET /api/mcp-connections`. `attached`: şu anki politikada bağlantılar ajanlara veriliyor mu
 * (korumalar kapalı ya da `STUDIO_MCP_WITH_GUARDS=1`).
 */
export const McpConnectionListResponse = z.object({
  items: z.array(McpConnection),
  policy: z.object({
    attached: z.boolean(),
    guards: z.enum(['off', 'on']),
    withGuards: z.boolean(),
  }),
});
export type McpConnectionListResponse = z.infer<typeof McpConnectionListResponse>;

/**
 * `PUT /api/mcp-connections/:id/secrets/:name` (204, gövde yok). Ad bağlantının `secretEnv`
 * listesinde olmalı. Değer yalnız anahtar zincirine yazılır. `DELETE …` (204; yoksa 404).
 */
export const SetMcpSecretRequest = z.strictObject({
  value: z.string().min(1).max(4000),
});
export type SetMcpSecretRequest = z.infer<typeof SetMcpSecretRequest>;

/**
 * `POST /api/mcp-connections/:id/test`: sunucu başlatılır, araçları listelenir, durdurulur.
 * Kayıt kapalı (`enabled: false`) olsa da sınanır. Hata metninde gizli değerler maskelidir.
 */
export const McpConnectionTestResponse = z.object({
  ok: z.boolean(),
  durationMs: z.number().int().nonnegative(),
  serverName: z.string().max(200).nullable(),
  serverVersion: z.string().max(100).nullable(),
  toolCount: z.number().int().nonnegative(),
  /** `allowed`: `toolsAllow` süzgecinden geçiyor mu. */
  tools: z
    .array(
      z.object({
        name: z.string().max(200),
        description: z.string().max(500),
        allowed: z.boolean(),
      }),
    )
    .max(500),
  /** `secretEnv`'de olup değeri anahtar zincirinde olmayan adlar (sunucu yine de denenir). */
  missingSecrets: z.array(McpSecretName).max(20),
  /** `spawn` | `timeout` | `protocol` | `http` …; başarılıysa null. */
  errorCode: z.string().max(40).nullable(),
  error: z.string().max(2000).nullable(),
});
export type McpConnectionTestResponse = z.infer<typeof McpConnectionTestResponse>;
