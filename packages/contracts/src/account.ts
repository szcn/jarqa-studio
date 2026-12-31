import { z } from 'zod';
import { AppAcquireResult } from './app-build.ts';
import { Id, Timestamp } from './common.ts';

/* ===================== Test sitesi hesap edinme (K-333, sahibi kararı 22.12.2026) ===================== */

/**
 * K-333: ajan bir test hesabına gerek duyduğunda `account.acquire` ile test sitesinin kendi
 * "şifremi unuttum" akışından bir test hesabı edinir ve ortamın kasasına (K-320) koyar.
 *
 * Kurallar: ajan gerektiğinde çağırabilir; izinli e-posta alan
 * adları varsayılan listeden; kullanım başına en fazla 3; yalnız test sitesinde; aynı hesapta iki
 * işlem aynı anda yapılmaz. Kapsam yalnız sitenin kendi üyeleri (Portal/ERP SSO kapsam dışı, #535).
 *
 * Veritabanına HİÇ yazılmaz: aday ve belirteç salt okunur sorgularla okunur. Parola ve belirteç
 * yalnız bellekte durur; hiçbir log, olay, yanıt, araç sonucu, SQLite satırı ya da rapora girmez.
 * Kasaya giden tek şey parola (`<ad>`) ve kullanıcı adıdır (`<ad>_user`, K-327: gizli değil).
 */

/**
 * Edinmenin sonucu: `edinildi` ya da ret nedeni. Kısa makine kodları (JARQA'nınkilerle aynı);
 * hiçbir değer taşımaz. Türkçe metin `ACCOUNT_ACQUIRE_TEXT`'tedir.
 */
export const AccountAcquireRefusal = z.enum([
  /** Ortam, uygulama tanımı ya da istenen rol tanımlı değil. */
  'tanimsiz',
  /** Ortam tanımın test sunucusu değil (canlı sunucu ya da `production` ortam). */
  'test_sitesi_degil',
  /** Test veritabanı okuyucusu kurulamıyor (MCP bağlantısı, `query.sh` ya da nonprod ayarı yok). */
  'mcp_yok',
  /** Bu kullanımda başlatılan sıfırlama sayısı sınıra ulaştı. */
  'sinir_doldu',
  /** Aday ya da belirteç sorgusu çalışmadı. */
  'sorgu_basarisiz',
  /** Süzgeçlerden geçen aday yok. */
  'aday_yok',
  /** Test sitesi sıfırlama isteğini ya da yeni parolayı kabul etmedi. */
  'sifre_yenileme_basarisiz',
  /** Sıfırlama belirteci okunamadı ya da biçimi geçersiz. */
  'belirtec_yok',
  /** Kasa yok, dolu ya da yazılamadı. */
  'kasa_yazilamadi',
  /** Uygun her aday şu an başka bir işlemde (kilitli). */
  'baska_islem_ediniyor',
]);
export type AccountAcquireRefusal = z.infer<typeof AccountAcquireRefusal>;

export const AccountAcquireCode = z.enum(['edinildi', ...AccountAcquireRefusal.options]);
export type AccountAcquireCode = z.infer<typeof AccountAcquireCode>;

/** Kodların Türkçe karşılığı (ajanın araç sonucu, kayıt ve arayüz aynı metni kullanır). */
export const ACCOUNT_ACQUIRE_TEXT: Record<AccountAcquireCode, string> = {
  edinildi: 'Hesap edinildi ve kasaya kondu',
  tanimsiz: 'Bu ortam için hesap edinme ya da istenen rol tanımlı değil',
  test_sitesi_degil: 'Ortam uygulamanın test sitesi değil; canlı sitede hesap edinilmez',
  mcp_yok: 'Test veritabanı okuyucusu kurulamadı (sqlreader bağlantısı ya da nonprod ayarı yok)',
  sinir_doldu: 'Bu kullanımdaki hesap edinme sınırı doldu',
  sorgu_basarisiz: 'Test veritabanı sorgusu çalışmadı',
  aday_yok: 'Koşullara uyan, izinli alan adlı ve kasada olmayan aday yok',
  sifre_yenileme_basarisiz: 'Test sitesi şifre yenilemeyi kabul etmedi',
  belirtec_yok: 'Şifre yenileme belirteci okunamadı',
  kasa_yazilamadi: 'Kasa yok, dolu ya da yazılamadı',
  baska_islem_ediniyor: 'Uygun adaylar şu an başka bir işlemde',
};

/** Rol ve ek koşul adı: tanım dosyasının anahtarı (küçük harf, rakam, `_`). */
export const AccountRoleName = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);
export type AccountRoleName = z.infer<typeof AccountRoleName>;

/** Bir kullanımda başlatılabilecek en çok sıfırlama (sabit sınır). */
export const ACCOUNT_ACQUIRE_MAX_PER_USE = 3;

/** `account.acquire` aracının ve `POST /api/account-acquisitions`'ın girdisi. */
export const AccountAcquireRequest = z.strictObject({
  /** Kayıtlı test ortamının kimliği (adı değil). */
  environmentId: Id,
  /**
   * Gevşek kipte (ortam↔host eşlemesi zorunlu değil, varsayılan) hangi tanımın kullanılacağı.
   * Birden çok tanım varsa ve ortamın host'u hiçbirinin `testHost`'una eşit değilse gerekir;
   * tek tanım varsa ya da ortam host'u bir `testHost`'a eşitse boş bırakılabilir. Sıkı kipte
   * (`STUDIO_ACCOUNT_REQUIRE_ENV_MATCH`) yok sayılır: tanım yalnız host eşlemesinden gelir.
   */
  definitionId: z.string().min(1).max(64).optional(),
  /** Senaryonun istediği hesap rolü (tanımdaki rollerden biri, ör. `bireysel`, `kurumsal_alt`). */
  role: AccountRoleName,
  /** Tanımdaki ek koşullar (ör. `paket_aktif`). */
  conditions: z.array(AccountRoleName).max(5).optional(),
  /** Bu kullanımda uygunsuz bulunan kullanıcı adları; aday sayılmaz. */
  exclude: z.array(z.string().min(1).max(200)).max(20).optional(),
});
export type AccountAcquireRequest = z.infer<typeof AccountAcquireRequest>;

/**
 * `account.acquire` ARACININ girdisi (ajan). Ajan Studio'nun iç ortam kimliğini çoğu zaman
 * bilmez; ortamı adıyla ya da adresiyle de söyleyebilir (`environment`), tek kayıtlı test ortamı
 * varsa hiç söylemeyebilir. Sunucu ortamı çözer ve `AccountAcquireRequest`'e çevirir; HTTP ucu
 * (`POST /api/account-acquisitions`) kimlikle çalışmaya devam eder.
 */
export const AccountAcquireToolRequest = AccountAcquireRequest.omit({ environmentId: true }).extend(
  {
    /** Ortamın iç kimliği (biliniyorsa). */
    environmentId: Id.optional(),
    /** Ortamın adı ("Acme test"), temel adresi (`https://test.example`) ya da iç kimliği. */
    environment: z.string().trim().min(1).max(300).optional(),
  },
);
export type AccountAcquireToolRequest = z.infer<typeof AccountAcquireToolRequest>;

/** Edinmenin sonucu. Parola ve belirteç hiçbir zaman yok. */
export const AccountAcquireResult = z.object({
  code: AccountAcquireCode,
  /** Kayıt kimliği (`account_acquisitions`); tanım ya da ortam bulunamadıysa null. */
  acquisitionId: Id.nullable(),
  /** Edinilen hesabın kullanıcı adı (K-327: gizli değil); yalnız `edinildi`'de. */
  username: z.string().max(200).nullable(),
  /** Parolanın kasa adı (`{{secret:<ad>}}`); yalnız `edinildi`'de. */
  vaultEntry: z.string().max(64).nullable(),
  /** Kullanıcı adının kasa adı (`<ad>_user`); yalnız `edinildi`'de. */
  userEntry: z.string().max(64).nullable(),
  /** Bu kullanımda başlatılmış sıfırlamalar (bu çağrı dahil). */
  resetsUsed: z.number().int().min(0),
  resetsMax: z.number().int().min(1),
  /** Kullanımın anahtarı (`conversation:<id>`, `run:<id>` ya da `manual:<id>`). */
  useKey: z.string().max(200),
});
export type AccountAcquireResult = z.infer<typeof AccountAcquireResult>;

/** Bir edinme kaydı (`GET /api/account-acquisitions`). Değer taşımaz; kullanıcı adı gizli değildir. */
export const AccountAcquisitionRecord = z.object({
  id: Id,
  environmentId: Id,
  definitionId: z.string().max(64).nullable(),
  role: z.string().max(40),
  useKey: z.string().max(200),
  agentRunId: Id.nullable(),
  conversationId: Id.nullable(),
  /** `running`: işlem sürüyor (hesap kilitli); `interrupted`: sunucu işlem bitmeden kapandı. */
  state: z.enum(['running', 'finished', 'interrupted']),
  code: AccountAcquireCode.nullable(),
  /** Sıfırlama isteği gönderildi mi (sınıra sayılır). */
  resetStarted: z.boolean(),
  username: z.string().max(200).nullable(),
  vaultEntry: z.string().max(64).nullable(),
  startedAt: Timestamp,
  finishedAt: Timestamp.nullable(),
});
export type AccountAcquisitionRecord = z.infer<typeof AccountAcquisitionRecord>;

export const AccountAcquisitionListResponse = z.object({
  items: z.array(AccountAcquisitionRecord),
  /** Bu sunucuda yüklü tanımlar (kimlik, başlık, test sunucusu, roller); SQL dönmez. */
  definitions: z.array(
    z.object({
      id: z.string().max(64),
      title: z.string().max(120),
      testHost: z.string().max(255),
      roles: z.array(z.object({ name: AccountRoleName, label: z.string().max(120) })),
      conditions: z.array(z.object({ name: AccountRoleName, label: z.string().max(120) })),
      maxPerUse: z.number().int().min(1),
    }),
  ),
});
export type AccountAcquisitionListResponse = z.infer<typeof AccountAcquisitionListResponse>;

/* ------------------------------------------------------------ tanım dosyası */

/** `/` ile başlayan yol (adres değil); `..` ve `//` yok; `{token}` dışında alan yok. */
const RequestPath = z
  .string()
  .max(300)
  .regex(/^\/[A-Za-z0-9\-._~/{}%]*$/, "istek yolu '/' ile başlayan bir yol olmalı (adres değil)")
  .refine((path) => !path.startsWith('//') && !path.includes('..'), 'yolda // ve .. olamaz')
  .refine(
    (path) => [...path.matchAll(/\{([a-z_]+)\}/g)].every((m) => m[1] === 'token'),
    'yolda yalnız {token} alanı kullanılabilir',
  );

/**
 * Test sitesinin bir şifre yenileme isteği: isteğe bağlı bir sayfa (GET, çerezler), sonra JSON
 * POST. Gövde değerleri yalnız tek bir alandır: `{username}`, `{password}`, `{token}`.
 * `successKey`: yanıt JSON'unda (ya da `Data` altında) doğru olması gereken anahtar.
 */
export const AccountResetRequest = z.strictObject({
  primePath: RequestPath.optional(),
  path: RequestPath,
  json: z
    .record(
      z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/),
      z.enum(['{username}', '{password}', '{token}']),
    )
    .refine((body) => Object.keys(body).length > 0 && Object.keys(body).length <= 10),
  successKey: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/)
    .optional(),
});
export type AccountResetRequest = z.infer<typeof AccountResetRequest>;

/** SQL parçası: tanım dosyasından (yöneticinin), modelden değil. Noktalı virgül ve yorum yok. */
const SqlFragment = z
  .string()
  .min(1)
  .max(2000)
  .refine((sql) => !/;|--|\/\*/.test(sql), 'SQL parçasında ; ya da yorum olamaz');

/** SQL sütun ifadesi (ör. `u.Id`). */
const SqlColumn = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_[\]][A-Za-z0-9_[\]]*)*$/);

/** Alan adı (yalnız harf, rakam, `-`, `.`). */
export const EmailDomain = z
  .string()
  .max(253)
  .regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/, 'alan adı yalnız harf, rakam, - ve . içerir');

/** Sunucu adı (`test.ornek.com`, `127.0.0.1`; port yok). */
const HostName = z
  .string()
  .max(255)
  .regex(/^[a-z0-9.-]+$/, 'sunucu adı küçük harf, rakam, - ve .');

/**
 * Bir uygulamanın hesap edinme tanımı (JARQA'nın uygulama dosyasındaki `db.roles`,
 * `account_acquisition` ve izinli alan adlarının karşılığı). `STUDIO_ACCOUNT_ACQUISITION_FILE`
 * ile yüklenir; sorgular yalnız SELECT'tir (sunucu kurulan her sorguyu yeniden denetler).
 */
export const AccountAcquisitionDefinition = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  title: z.string().min(1).max(120),
  /** Ortamın `baseUrl` hostu tam olarak bu olmalı (uygulamanın TEST sunucusu). */
  testHost: HostName,
  /** Uygulamanın canlı sunucuları; bunlar ve alan adları altındaki her sunucu reddedilir. */
  liveHosts: z.array(HostName).max(10),
  /** Test veritabanı: kayıtlı dış MCP bağlantısı (`sqlreader`) ve veritabanı adı. */
  database: z.strictObject({
    connection: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
    database: z.string().regex(/^[A-Za-z0-9_]{1,64}$/),
  }),
  /** Tanımın kendi izinli alan adları (Studio'nun varsayılan listesine eklenir). */
  emailDomains: z.array(EmailDomain).max(50).default([]),
  roles: z.strictObject({
    source: SqlFragment,
    userId: SqlColumn,
    username: SqlColumn,
    /** E-posta sütunu (yoksa `username`). */
    email: SqlColumn.optional(),
    base: SqlFragment.optional(),
    defined: z
      .record(
        AccountRoleName,
        z.strictObject({ label: z.string().min(1).max(120), where: SqlFragment }),
      )
      .refine((roles) => Object.keys(roles).length > 0 && Object.keys(roles).length <= 20),
    conditions: z
      .record(
        AccountRoleName,
        z.strictObject({ label: z.string().min(1).max(120), where: SqlFragment }),
      )
      .default({}),
  }),
  /** Belirteç sorgusu: `{user_id}` tek alan (yalnız rakam girer); sütun `token`. */
  token: z.strictObject({
    sql: z
      .string()
      .min(1)
      .max(2000)
      .refine((sql) => sql.includes('{user_id}'), 'belirteç sorgusu {user_id} içermeli'),
  }),
  requestReset: AccountResetRequest,
  finishReset: AccountResetRequest,
  /** Kullanım başına en çok sıfırlama; sabit sınırı (3) aşamaz. */
  maxPerUse: z
    .number()
    .int()
    .min(1)
    .max(ACCOUNT_ACQUIRE_MAX_PER_USE)
    .default(ACCOUNT_ACQUIRE_MAX_PER_USE),
});
export type AccountAcquisitionDefinition = z.infer<typeof AccountAcquisitionDefinition>;
export type AccountAcquisitionDefinitionInput = z.input<typeof AccountAcquisitionDefinition>;

export const AccountAcquisitionFile = z.union([
  z.array(AccountAcquisitionDefinition).max(20),
  z.strictObject({ definitions: z.array(AccountAcquisitionDefinition).max(20) }),
]);

/* --------------------------------------------- araç çağrısı kaydındaki sonuç */

/**
 * K-333 (eklemeli): bir Studio aracının kaydına yazdığı yapılandırılmış sonuç. Yalnız sunucunun
 * kendi yazdığı, gizli değer taşımayan alanlar: hesap edinme ve mobil test build'i.
 */
export const ToolCallOutcome = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('account_acquisition'),
    code: AccountAcquireCode,
    acquisitionId: Id.nullable(),
    username: z.string().max(200).nullable(),
    vaultEntry: z.string().max(64).nullable(),
    userEntry: z.string().max(64).nullable(),
    resetsUsed: z.number().int().min(0),
    resetsMax: z.number().int().min(1),
  }),
  z.strictObject({ kind: z.literal('app_build'), ...AppAcquireResult.shape }),
]);
export type ToolCallOutcome = z.infer<typeof ToolCallOutcome>;
