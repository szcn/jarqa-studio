import { z } from 'zod';
import { Id, JiraIssueKey, Timestamp } from './common.ts';

/* ===================== Bitrise'taki mobil test build'i (`app.acquire`) ===================== */

/**
 * Bir Jira işinin test build'ini bulup test cihazına kuran aracın sözleşmesi: bu makinedeki Android
 * emülatörü ya da USB ile bağlı telefon, köprülü koşuda kişinin kendi cihazı. Ajan yalnız iş
 * anahtarını, cihazı ve gerekirse kullanıcının seçtiği build numarasını verir; uygulama, paket ve
 * adres seçemez.
 *
 * Kurulabilecek paketler tanım dosyasındaki izin listesidir (`AppBuildDefinition.packages`) ve tek
 * kesin ölçüttür. Bitrise belirteci, indirme ve kurulum sayfası adresleri, commit mesajı ve kişi
 * adları hiçbir yanıtta, olayda ya da kayıtta yer almaz.
 */

export const AppBuildPlatform = z.enum(['android', 'ios']);
export type AppBuildPlatform = z.infer<typeof AppBuildPlatform>;

/** Bitrise'ın uygulama, build ya da artifact kimliği (onaltılık dizi ya da UUID). */
export const BITRISE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{6,62}[a-z0-9]$/;
export const BitriseId = z.string().regex(BITRISE_ID_PATTERN);
export type BitriseId = z.infer<typeof BitriseId>;

/** Android paket adı ya da iOS paket kimliği (`com.ornek.uygulama`). Kabuk karakteri içeremez. */
export const APP_PACKAGE_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)+$/;
export const AppPackageName = z.string().max(200).regex(APP_PACKAGE_PATTERN);
export type AppPackageName = z.infer<typeof AppPackageName>;

/** Bitrise'ın uygulama içinde artan build numarası (`#1937`). */
export const AppBuildNumber = z.number().int().min(1).max(2_147_483_647);
export type AppBuildNumber = z.infer<typeof AppBuildNumber>;

/* ------------------------------------------------------------ tanım dosyası */

/**
 * Bir Bitrise uygulamasının tanımı (`STUDIO_MOBILE_BUILDS_FILE`). Yöneticinindir, modelden gelmez.
 */
export const AppBuildDefinition = z.strictObject({
  slug: BitriseId,
  title: z.string().trim().min(1).max(120),
  platform: AppBuildPlatform,
  /** İzin listesi: burada olmayan paket kurulmaz. Ayrı bir "üretim" listesi tutulmaz. */
  packages: z.array(AppPackageName).min(1).max(20),
  /**
   * Test iş akışları. Yalnız dalda daha yeni build ararken kullanılır; yorumda linki verilen build
   * iş akışına göre elenmez, paketine bakılır.
   */
  workflows: z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/)).max(20),
  /**
   * İşin kendi dallarının kalıpları; her biri tam bir `{KEY}` içerir. İlki asıl kalıptır
   * (`feature/{KEY}`): başka işlerin dalı yalnız onunla aranır, öbürleri yalnız sorulan iş içindir.
   */
  branchTemplates: z
    .array(
      z
        .string()
        .max(120)
        .regex(
          /^[A-Za-z0-9._/-]*\{KEY\}[A-Za-z0-9._/-]*$/,
          'dal kalıbı tam bir {KEY} içermeli; başka alan ya da boşluk olamaz',
        ),
    )
    .min(1)
    .max(5),
});
export type AppBuildDefinition = z.infer<typeof AppBuildDefinition>;

/** Bitrise'ın dosya sunucusu. Değişirse tanım dosyasından genişletilir. */
export const DEFAULT_APP_DOWNLOAD_HOSTS = ['storage.googleapis.com'];

export const AppBuildDefinitionFile = z
  .strictObject({
    apps: z.array(AppBuildDefinition).min(1).max(10),
    /**
     * Bitrise'ın otomatik yorumunu yazan ortak Jira hesaplarının kimlikleri (kişi değil). Aynı
     * biçimde bir yorumu başka bir hesap yazdıysa o yorum otomatik sayılmaz.
     */
    automaticCommentAuthors: z
      .array(z.string().regex(/^[0-9A-Za-z:_-]{1,128}$/, 'yalnız Jira hesap kimliği olmalı'))
      .min(1)
      .max(5),
    /** APK'nın indirilebileceği sunucular (tam ad, joker yok). */
    downloadHosts: z
      .array(
        z
          .string()
          .max(253)
          .regex(/^([a-z0-9-]+\.)+[a-z]{2,}$/, 'yalnız sunucu adı olmalı (adres ya da IP değil)'),
      )
      .min(1)
      .max(5)
      .default(DEFAULT_APP_DOWNLOAD_HOSTS),
  })
  .superRefine((file, ctx) => {
    const once = (what: string, values: Array<{ value: string; path: Array<string | number> }>) => {
      const seen = new Set<string>();
      for (const { value, path } of values) {
        if (seen.has(value))
          ctx.addIssue({ code: 'custom', path, message: `${what} birden çok kez yazılmış` });
        seen.add(value);
      }
    };
    once(
      'uygulama',
      file.apps.map((app, i) => ({ value: app.slug, path: ['apps', i, 'slug'] })),
    );
    // Build numaraları uygulamalar arasında karşılaştırılamaz; seçim platform başına tek uygulama ister.
    once(
      'platform',
      file.apps.map((app, i) => ({ value: app.platform, path: ['apps', i, 'platform'] })),
    );
    once(
      'paket',
      file.apps.flatMap((app, i) =>
        app.packages.map((name, j) => ({ value: name, path: ['apps', i, 'packages', j] })),
      ),
    );
    once(
      'hesap',
      file.automaticCommentAuthors.map((value, i) => ({
        value,
        path: ['automaticCommentAuthors', i],
      })),
    );
    file.apps.forEach((app, i) => {
      once(
        'dal kalıbı',
        app.branchTemplates.map((value, j) => ({ value, path: ['apps', i, 'branchTemplates', j] })),
      );
      if (app.platform === 'android' && app.workflows.length === 0)
        ctx.addIssue({
          code: 'custom',
          path: ['apps', i, 'workflows'],
          message: 'Android uygulaması en az bir test iş akışı ister',
        });
    });
  });
export type AppBuildDefinitionFile = z.infer<typeof AppBuildDefinitionFile>;

/* -------------------------------------------------------------- araç girdisi */

/** Mobil MCP'nin verdiği cihaz adı ya da adb seri numarası. Seçenek (`-x`) sayılamaz. */
export const AppDeviceName = z
  .string()
  .trim()
  .min(1)
  .max(120)
  // eslint-disable-next-line no-control-regex
  .regex(/^[^\u0000-\u001f\u007f-]/, 'cihaz adı - ile başlayamaz')
  // eslint-disable-next-line no-control-regex
  .regex(/^[^\u0000-\u001f\u007f]*$/, 'cihaz adında denetim karakteri olamaz');

/** `app.acquire` aracının girdisi. */
export const AppAcquireToolRequest = z.strictObject({
  issueKey: JiraIssueKey,
  /**
   * Yoksa build yalnız indirilir. Cihaz köprüsüyle süren koşuda (K-379) okunmaz: build koşunun
   * etkin cihazına kurulur.
   */
  device: AppDeviceName.optional(),
  /** İlk sürümde `ios` `platform_desteklenmiyor` ile reddedilir. */
  platform: AppBuildPlatform.optional(),
  /** Kullanıcının seçtiği build. Uygulama ve paket izinleri yine uygulanır. */
  buildNumber: AppBuildNumber.optional(),
  /**
   * `true`: kurulumdan sonra uygulama verisi temizlenir (yalnız emülatörde; telefonda silinmez,
   * uygulama önceden kuruluysa `veri_temizlenmedi` uyarısı döner). Yoksa veri korunur ve belirtilir.
   */
  clearData: z.boolean().optional(),
});
export type AppAcquireToolRequest = z.infer<typeof AppAcquireToolRequest>;

/* ------------------------------------------------------------ sonuç kodları */

/** Seçimin build vermediği kodlar (soru ya da ret); aracın ve `resolve` ucunun ortağı. */
const SELECTION_REFUSALS = [
  /** Kullanıcıya sorulmalı; neden `questionReason`'da, seçenekler `candidates`'ta. */
  'secim_gerekli',
  /** Linkteki build bulunamadı ya da işin dalında hiç test build'i yok. */
  'build_yok',
  /** Build var ama hiçbiri başarıyla bitmemiş. */
  'basarili_build_yok',
  /** Build başarılı ama APK'sı yok (Bitrise'ın saklama süresi dolmuş olabilir). */
  'artifact_yok',
  /** Linkler tanım dosyasında olmayan bir Bitrise uygulamasına ait. */
  'izinsiz_uygulama',
  /** Kullanıcının verdiği build'in paketi izin listesinde değil. */
  'uretim_paketi',
  'platform_desteklenmiyor',
] as const;

/** Jira ya da Bitrise okunamadı. */
const ACCESS_REFUSALS = ['jira_okunamadi', 'yetki_yok', 'bitrise_ulasilamadi'] as const;

export const AppAcquireCode = z.enum([
  'kuruldu',
  /** Cihaz verilmedi: dosya yalnız indirildi. */
  'indirildi',
  ...SELECTION_REFUSALS,
  ...ACCESS_REFUSALS,
  'indirme_basarisiz',
  'cihaz_yok',
  /**
   * iOS cihazı, ağdan bağlı telefon ya da ne olduğu okunamayan cihaz. Kişinin kendi
   * bilgisayarındaki cihaza cihaz köprüsü kurar.
   */
  'cihaz_desteklenmiyor',
  /** Cihazda başka bir koşunun kurduğu uygulama hâlâ test ediliyor. */
  'cihaz_mesgul',
  /** Kurulum, kullanıcının telefonda yapacağı bir şeyi bekliyor; ne olduğu `phoneReason`'da. */
  'telefonda_islem_gerekli',
  'kurulum_basarisiz',
  /** Cihazdaki dosya indirilenle aynı değil. */
  'dogrulama_tutmadi',
]);
export type AppAcquireCode = z.infer<typeof AppAcquireCode>;

/** Kodların Türkçe karşılığı (ajanın araç sonucu, kayıt ve arayüz aynı metni kullanır). */
export const APP_ACQUIRE_TEXT: Record<AppAcquireCode, string> = {
  kuruldu: 'Test build’i cihaza kuruldu ve doğrulandı',
  indirildi: 'Test build’i indirildi; cihaz verilmediği için kurulmadı',
  secim_gerekli: 'Hangi build’in test edileceğini kullanıcı seçmeli',
  build_yok: 'Bu iş için Bitrise’ta test build’i bulunamadı',
  basarili_build_yok: 'Build var ama başarıyla biten yok',
  artifact_yok: 'Build bulundu ama APK dosyası yok; saklama süresi dolmuş olabilir',
  izinsiz_uygulama: 'İşteki Bitrise linki Studio’da tanımlı olmayan bir uygulamaya ait',
  uretim_paketi:
    'Seçilen build’in paketi izin listesinde değil (üretim build’i olabilir); kurulmadı',
  platform_desteklenmiyor:
    'iOS henüz desteklenmiyor: Bitrise’taki iOS dosyası yalnız gerçek cihaz için derleniyor, simülatörde açılmaz',
  jira_okunamadi: 'Jira işi okunamadı',
  yetki_yok: 'Bitrise belirteci yok ya da bu uygulamayı okumaya yetmiyor',
  bitrise_ulasilamadi: 'Bitrise’a ulaşılamadı',
  indirme_basarisiz: 'APK indirilemedi',
  cihaz_yok: 'Cihaz bağlı değil',
  cihaz_desteklenmiyor:
    'Bu cihaza kurulum yapılmaz: yalnız Android emülatörü ve USB ile bağlı Android telefon desteklenir',
  cihaz_mesgul: 'Cihazda başka bir koşunun kurduğu uygulama test ediliyor',
  telefonda_islem_gerekli:
    'Kurulum tamamlanmadı ya da doğrulanamadı; cihazda kullanıcının yapması gereken bir şey var',
  kurulum_basarisiz: 'Uygulama cihaza kurulamadı',
  dogrulama_tutmadi: 'Cihazdaki dosya indirilen APK ile aynı değil',
};

/**
 * `telefonda_islem_gerekli`'nin nedeni. Studio telefonda uygulama kaldırmaz ve veri silmez (K-365);
 * gerekiyorsa bunu kullanıcı yapar.
 */
export const AppPhoneReason = z.enum([
  /** Telefon bu bilgisayara izin vermemiş (`adb devices`: `unauthorized`). */
  'izin_verilmedi',
  /** Telefondaki test uygulaması kurulacak olandan yeni. */
  'surum_yeni',
  /** Telefondaki test uygulaması başka imzayla kurulmuş. */
  'imza_farkli',
  /** Telefon ya da kullanıcı USB'den kurulumu reddetti. */
  'kurulum_engellendi',
  /** Kurulum süresinde bitmedi; tamamlanıp tamamlanmadığı bilinmiyor. */
  'sure_doldu',
  'yer_yok',
  'android_eski',
]);
export type AppPhoneReason = z.infer<typeof AppPhoneReason>;

/**
 * Kullanıcının telefonda ne yapacağı. Aynı metni ajan araç sonucunda, kullanıcı arayüzde okur: "kaldır"
 * gibi bir emir ajana verilmiş sayılabilir, bu yüzden işi kimin yapacağı yazılır.
 */
export const APP_PHONE_REASON_TEXT: Record<AppPhoneReason, string> = {
  izin_verilmedi:
    'Telefon bu bilgisayara izin vermemiş; telefondaki “USB hata ayıklamaya izin ver” penceresi onaylanmalı',
  surum_yeni:
    'Telefondaki test uygulaması bu build’den yeni; bu build için kullanıcı onu telefondan kaldırmalı (verisi silinir)',
  imza_farkli:
    'Telefondaki test uygulaması başka bir imzayla kurulmuş; kullanıcı onu telefondan kaldırmalı (verisi silinir)',
  kurulum_engellendi:
    'Telefon USB’den kurulumu reddetti; telefonda çıkan soru onaylanmalı. Xiaomi’de geliştirici seçeneklerindeki “USB ile yükle” izni (SIM kart isteyebilir), Samsung’da “Otomatik Engelleyici” kurulumu engelleyebilir',
  sure_doldu:
    'Kurulum süresinde bitmedi, tamamlanıp tamamlanmadığı bilinmiyor; telefonun ekranında bir soru varsa yanıtlanmalı',
  yer_yok: 'Telefonda yeterli boş yer yok; yer açılmalı',
  android_eski: 'Telefonun Android sürümü bu uygulama için eski; başka bir telefon gerekiyor',
};

/** `secim_gerekli`'nin nedeni. */
export const AppAcquireQuestionReason = z.enum([
  /** Bağlı işlerin linkleri farklı dallardan geliyor. */
  'bagli_isler_farkli',
  /**
   * Birinin elle yazdığı link, otomatik yorumdakinden başka bir dosyayı ya da (otomatik yorum
   * olmasa da) izin listesinde olmayan bir paketi gösteriyor.
   */
  'insan_yorumu',
  /** Linklerin hepsi izin listesinde olmayan pakete ait. */
  'yalniz_uretim',
]);
export type AppAcquireQuestionReason = z.infer<typeof AppAcquireQuestionReason>;

export const APP_ACQUIRE_QUESTION_TEXT: Record<AppAcquireQuestionReason, string> = {
  bagli_isler_farkli: 'Bağlı işlerdeki build’ler farklı dallardan geliyor',
  insan_yorumu:
    'İşte, elle yazılmış bir link başka bir build’i ya da üretim olabilecek bir paketi gösteriyor',
  yalniz_uretim: 'İşteki linkler yalnız izin listesinde olmayan paketlere ait (üretim olabilir)',
};

/* ----------------------------------------------------------------- uyarılar */

export const AppBuildWarningCode = z.enum([
  /** Seçilen, yorumda gösterilenden yeni. `buildNumbers`: yorumdaki daha eski build'ler. */
  'yorumdakinden_yeni',
  /** Seçilenden yeni ama kullanılamayan build'ler var. `buildNumbers`: onlar. */
  'guncel_olmayabilir',
  /** İşte iOS linki de vardı; kullanılmadı. */
  'ios_desteklenmiyor',
  /** Tanımlı olmayan bir uygulamanın linki atlandı. */
  'baska_uygulama_atlandi',
  /** İzin listesinde olmayan paketin linki atlandı. `buildNumbers`: o build'ler. */
  'uretim_linki_atlandi',
  /** Linklerden birinin build'i Bitrise'ta bulunamadı. */
  'link_build_bulunamadi',
  /** İşte link yok; build işin dalından bulundu. */
  'link_yok_daldan',
  /** Seçilen build işin kendi dallarından değil ya da birden çok dalda build var. */
  'farkli_dal',
  /** Yorumların ya da bağlı işlerin tamamı okunamadı. */
  'jira_eksik_okundu',
  /** Kurulum: uygulamanın eski verisi duruyor (ilk açılış davranışı görülmeyebilir). */
  'veri_korundu',
  /** Kurulum: imza ya da sürüm nedeniyle uygulama kaldırıldı, verisi silindi (yalnız emülatör). */
  'veri_silindi',
  /** Kurulum: `clearData` istendi ama telefonda ve köprülü koşuda veri silinmez. */
  'veri_temizlenmedi',
]);
export type AppBuildWarningCode = z.infer<typeof AppBuildWarningCode>;

export const AppBuildWarning = z.strictObject({
  code: AppBuildWarningCode,
  /** İlgili build numaraları (yoksa boş). */
  buildNumbers: z.array(AppBuildNumber).max(10),
});
export type AppBuildWarning = z.infer<typeof AppBuildWarning>;

/** Uyarının Türkçe metni (araç sonucu, rapor ve arayüz aynı metni kullanır). */
export function appBuildWarningText({ code, buildNumbers }: AppBuildWarning): string {
  const list = buildNumbers.map((n) => `#${n}`).join(', ');
  const of = (text: string): string => (list === '' ? text : `${text} (${list})`);
  switch (code) {
    case 'yorumdakinden_yeni':
      return list === ''
        ? 'Seçilen build yorumdakinden yeni'
        : `Seçilen build yorumdaki ${list} build’inden yeni`;
    case 'guncel_olmayabilir':
      return of('Build güncel kodu içermeyebilir: daha yeni ama kullanılamayan build’ler var');
    case 'ios_desteklenmiyor':
      return 'İşte iOS build’i de var; iOS desteklenmiyor, yalnız Android ele alındı';
    case 'baska_uygulama_atlandi':
      return 'Studio’da tanımlı olmayan bir uygulamanın linki atlandı';
    case 'uretim_linki_atlandi':
      return of('Paketi izin listesinde olmayan build’in linki atlandı');
    case 'link_build_bulunamadi':
      return 'Linklerden birinin build’i Bitrise’ta bulunamadı';
    case 'link_yok_daldan':
      return 'İşte bu platform için Bitrise linki yok; build işin dalından bulundu';
    case 'farkli_dal':
      return 'Build işin kendi dalından gelmiyor ya da işin birden çok dalda build’i var';
    case 'jira_eksik_okundu':
      return 'Jira’daki yorumların ya da bağlı işlerin tamamı okunamadı; link kaçmış olabilir';
    case 'veri_korundu':
      return 'Uygulamanın eski verisi korundu; ilk açılışa bağlı davranışlar görülmeyebilir';
    case 'veri_silindi':
      return 'Uygulama kaldırılıp yeniden kuruldu; eski verisi silindi';
    case 'veri_temizlenmedi':
      return 'Studio bu cihazda uygulama verisini silmez; ilk açılış sınanacaksa veriyi cihazın ayarlarından kullanıcı temizlemeli';
  }
}

/* ------------------------------------------------------------ build ve aday */

export const AppBuildInfo = z.object({
  appSlug: BitriseId,
  appTitle: z.string().max(120),
  platform: AppBuildPlatform,
  packageName: AppPackageName,
  versionName: z.string().max(100).nullable(),
  versionCode: z.string().max(40).nullable(),
  buildNumber: AppBuildNumber,
  branch: z.string().max(300).nullable(),
  /** Bitrise'ın verdiği uzunlukta (kısa ya da tam); elle başlatılan build'de yoktur. */
  commit: z
    .string()
    .regex(/^[a-f0-9]{7,64}$/)
    .nullable(),
  /** İndirilen dosyanın özeti; indirilmediyse (yalnız seçim) null. */
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  sizeBytes: z.number().int().positive().nullable(),
});
export type AppBuildInfo = z.infer<typeof AppBuildInfo>;

/**
 * Build'in bulunduğu yer: işin kendi linki, bağlı işin linki, işin dalı (link yok) ya da
 * kullanıcının verdiği numara.
 */
export const AppBuildSource = z.enum(['issue', 'related', 'branch', 'user']);
export type AppBuildSource = z.infer<typeof AppBuildSource>;

/** Kullanıcıya sorulurken gösterilen seçenek. */
export const AppBuildCandidate = z.object({
  /** null: linkin build'i bulunamadı. */
  buildNumber: AppBuildNumber.nullable(),
  branch: z.string().max(300).nullable(),
  commit: AppBuildInfo.shape.commit,
  packageName: AppPackageName.nullable(),
  versionName: z.string().max(100).nullable(),
  status: z.enum(['success', 'running', 'failed', 'missing']),
  /** `template`: Bitrise'ın otomatik yorumu, `manual`: elle yazılmış link, `branch`: dal listesi. */
  origin: z.enum(['template', 'manual', 'branch']),
  /** Linkin bulunduğu iş (dal listesinden gelende null). */
  issueKey: JiraIssueKey.nullable(),
  /** `buildNumber` ile seçilirse kurulabilir (izinli paket, başarılı, APK'sı var). */
  installable: z.boolean(),
});
export type AppBuildCandidate = z.infer<typeof AppBuildCandidate>;

export const APP_BUILD_CANDIDATES_MAX = 10;

/** Seçimin ortak alanları. */
const SelectionFields = {
  /** Yalnız build seçildiyse dolu. */
  build: AppBuildInfo.nullable(),
  source: AppBuildSource.nullable(),
  warnings: z.array(AppBuildWarning).max(20),
  candidates: z.array(AppBuildCandidate).max(APP_BUILD_CANDIDATES_MAX),
  /** Yalnız `secim_gerekli`'de dolu. */
  questionReason: AppAcquireQuestionReason.nullable(),
};

/** `app.acquire`'ın sonucu. Dosya yolu, adres, commit mesajı ve belirteç yok. */
export const AppAcquireResult = z.object({
  code: AppAcquireCode,
  /** Kayıt kimliği (`app_builds`); kayıt açılmadıysa null. */
  appBuildId: Id.nullable(),
  ...SelectionFields,
  /** Kurulamadıysa cihaz köprüsünün kişiye söylediği cümle (K-413); yoksa alan yoktur. */
  message: z.string().max(400).optional(),
  /** Yalnız `telefonda_islem_gerekli`'de dolu. Telefon desteğinden önceki sonuçlarda yoktur. */
  phoneReason: AppPhoneReason.nullable().optional(),
});
export type AppAcquireResult = z.infer<typeof AppAcquireResult>;

/** Koşuda kurulan build (`TestRun.appBuilds`, `RunReport.run.appBuilds`). */
export const RunAppBuild = z.object({
  appBuildId: Id,
  issueKey: JiraIssueKey,
  build: AppBuildInfo,
  source: AppBuildSource,
  warnings: z.array(AppBuildWarning).max(20),
  device: z.string().max(120).nullable(),
  installedAt: Timestamp,
});
export type RunAppBuild = z.infer<typeof RunAppBuild>;

/* ---------------------------------------------------------------- HTTP uçları */

export const AppBuildState = z.enum(['running', 'finished', 'interrupted']);
export type AppBuildState = z.infer<typeof AppBuildState>;

/** Bir edinme kaydı. `interrupted`: sunucu işlem bitmeden kapandı. */
export const AppBuildRecord = z.object({
  id: Id,
  issueKey: JiraIssueKey,
  state: AppBuildState,
  code: AppAcquireCode.nullable(),
  build: AppBuildInfo.nullable(),
  source: AppBuildSource.nullable(),
  device: z.string().max(120).nullable(),
  agentRunId: Id.nullable(),
  conversationId: Id.nullable(),
  startedAt: Timestamp,
  finishedAt: Timestamp.nullable(),
});
export type AppBuildRecord = z.infer<typeof AppBuildRecord>;

/** `GET /api/app-builds`. */
export const AppBuildsOverview = z.object({
  /** Tanım dosyası yüklü. `false`: özellik bu sunucuda kapalı, `apps` boş. */
  enabled: z.boolean(),
  /** Belirteç kayıtlı mı; değeri hiçbir yanıtta dönmez. */
  tokenStored: z.boolean(),
  /** Güvenli depo (macOS anahtar zinciri ya da pod kasası) var mı; yoksa belirteç kaydedilemez. */
  secureStoreAvailable: z.boolean(),
  apps: z.array(
    z.object({
      slug: BitriseId,
      title: z.string().max(120),
      platform: AppBuildPlatform,
      packages: z.array(AppPackageName),
    }),
  ),
  /** Son kayıtlar, yeniden eskiye. */
  items: z.array(AppBuildRecord),
});
export type AppBuildsOverview = z.infer<typeof AppBuildsOverview>;

/** `PUT /api/app-builds/token`. */
export const SaveBitriseTokenRequest = z.strictObject({
  token: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .regex(/^[\x21-\x7e]+$/, 'belirteç boşluk ya da özel karakter içeremez'),
});
export type SaveBitriseTokenRequest = z.infer<typeof SaveBitriseTokenRequest>;

/** `PUT` ve `DELETE /api/app-builds/token`'ın yanıtı. */
export const BitriseTokenStatus = z.object({ tokenStored: z.boolean() });
export type BitriseTokenStatus = z.infer<typeof BitriseTokenStatus>;

/**
 * `POST /api/app-builds/test`: her Android uygulaması için tek build okunur. `build_yok`: erişim
 * var ama uygulamada build yok. `denenmedi`: iOS'a sorgu gönderilmez.
 */
export const AppBuildAccessCode = z.enum([
  'tamam',
  'build_yok',
  'yetki_yok',
  'bitrise_ulasilamadi',
  'denenmedi',
]);
export type AppBuildAccessCode = z.infer<typeof AppBuildAccessCode>;

export const AppBuildAccessResponse = z.object({
  items: z.array(
    z.object({
      slug: BitriseId,
      title: z.string().max(120),
      platform: AppBuildPlatform,
      code: AppBuildAccessCode,
    }),
  ),
});
export type AppBuildAccessResponse = z.infer<typeof AppBuildAccessResponse>;

/** `POST /api/app-builds/resolve`: yalnız seçim yapar; indirmez, kurmaz, kayıt açmaz. */
export const AppResolveRequest = AppAcquireToolRequest.pick({
  issueKey: true,
  platform: true,
  buildNumber: true,
});
export type AppResolveRequest = z.infer<typeof AppResolveRequest>;

export const AppResolveCode = z.enum(['secildi', ...SELECTION_REFUSALS, ...ACCESS_REFUSALS]);
export type AppResolveCode = z.infer<typeof AppResolveCode>;

export const AppResolveResponse = z.object({ code: AppResolveCode, ...SelectionFields });
export type AppResolveResponse = z.infer<typeof AppResolveResponse>;
