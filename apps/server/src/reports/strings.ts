/**
 * Turkish text of the report model and of the exported HTML. The server writes these (the
 * exported file opens without the web application, so its i18n table is not involved).
 */
import type {
  AppBuildSource,
  ComparisonClass,
  EvidenceExportMode,
  EvidenceType,
  MessageStatus,
  ReportCaseCategory,
  ReportCaseStatus,
  ReportReasonCode,
  ReportVerdict,
  RequirementStatus,
  RunCounts,
  RunState,
  TestPlatform,
  TestResult,
} from '@studio/contracts';

export const VERDICT_LABEL: Record<ReportVerdict, string> = {
  in_progress: 'Koşu sürüyor',
  passed: 'Geçti',
  failed: 'Başarısız',
  blocked: 'Engelli',
  inconclusive: 'Belirsiz',
  technical_error: 'Teknik hata',
  cancelled: 'İptal edildi',
  no_tests: 'Test yok',
};

/**
 * K-390 (item 12): the one name of a run the agent closed as `partial` with no failed test and
 * at least one passed (`isPartialPass` in the contracts). A name only: `overall` stays.
 */
export const PARTIAL_PASS_LABEL = 'Kısmen geçti';

/** K-390 (item 12): "2 testten 1 tanesi geçti, 1 tanesi engellendi." from the run's own counts. */
export function partialPassReason(counts: RunCounts): string {
  const others = (
    [
      [counts.blocked, 'engellendi'],
      [counts.skipped, 'atlandı'],
      [counts.inconclusive, 'belirsiz'],
    ] as const
  )
    .filter(([n]) => n > 0)
    .map(([n, word]) => `${n} tanesi ${word}`);
  return `${[`${counts.total} testten ${counts.passed} tanesi geçti`, ...others].join(', ')}.`;
}

/** K-453: why a request is not "passed" although the tests that ran passed. */
export const ranWithoutTests = (title: string): string =>
  `"${title}" koşusu hiç test yürütmeden bitti.`;

const MAY_BE_LEFT = 'yürütülmemiş test kalmış olabilir';

/** K-453: the answer that opened the runs ended before it was finished. */
export function answerCut(
  status: Exclude<MessageStatus, 'completed' | 'streaming'>,
  error: string | null,
): string {
  if (status === 'cancelled') return `Ajanın yanıtı durduruldu; ${MAY_BE_LEFT}.`;
  if (status === 'interrupted')
    return `Studio kapandığı için ajanın yanıtı yarıda kaldı; ${MAY_BE_LEFT}.`;
  const why = (error ?? '').trim();
  return `Ajanın yanıtı yarıda kesildi, ${MAY_BE_LEFT}${why === '' ? '.' : `: ${why}`}`;
}

/** K-453: a specialist's tests broke off, or a task of the graph gave none, and that was that. */
export const partNotDone = (agent: string): string => `${agent} işini bitiremedi; ${MAY_BE_LEFT}.`;
export const partUntested = (task: string): string =>
  `"${task}" görevinden test sonucu çıkmadı; ${MAY_BE_LEFT}.`;

/**
 * K-465: an earlier request broke off or was stopped, and what this run of it had found, or had
 * not come to the end of, was not made again.
 */
export const failedEarlier = (title: string): string =>
  `"${title}" koşusu yarım kalan önceki istekte başarısızdı, aynı adla bir daha koşulmadı.`;
/**
 * K-469: a run of the same name was opened since, but the test that had failed was not in it. A
 * run's name is the model's; what became of the test is only known if the test ran again.
 */
export const failedNotAgain = (title: string, test: string): string =>
  `"${title}" koşusunda kalan "${test}" testi yarım kalan önceki istekte başarısızdı, aynı adlı sonraki koşuda yeniden koşulmadı.`;
export const openEarlier = (title: string): string =>
  `"${title}" koşusu yarım kalan önceki istekte sonuçlanmamıştı, aynı adla bir daha koşulmadı.`;
/**
 * K-469: as `failedNotAgain`, of a test that had not come to a result (begun and never run in a
 * run that was stopped, blocked, or closed without one).
 */
export const openNotAgain = (title: string, test: string): string =>
  `"${title}" koşusundaki "${test}" testi yarım kalan önceki istekte sonuçlanmamıştı, aynı adlı sonraki koşuda yeniden koşulmadı.`;

/** K-456: the retest of a fix was closed without showing that it works, and nothing says why. */
export const fixNotShown = 'Yeniden test, kalan testlerin geçtiğini göstermedi.';

export const RESULT_LABEL: Record<TestResult, string> = {
  passed: 'Geçti',
  failed: 'Başarısız',
  blocked: 'Engelli',
  skipped: 'Atlandı',
  inconclusive: 'Belirsiz',
  error: 'Teknik hata',
  cancelled: 'İptal',
};

/** K-386: a test's status as the report shows it. */
export const STATUS_LABEL: Record<ReportCaseStatus, string> = {
  ...RESULT_LABEL,
  question: 'Ürüne sorulacak',
  open: 'Kapanmadı',
};

export const PLATFORM_LABEL: Record<TestPlatform, string> = {
  web: 'Web',
  mobile_web: 'Mobil web',
  ios: 'iOS',
  android: 'Android',
  api: 'API',
};

const TYPE_LABEL: Record<string, string> = {
  functional: 'Fonksiyonel',
  event: 'Event',
  design: 'Tasarım',
};

/** A type Studio does not know is shown as it was written. */
export const testTypeLabel = (type: string): string => TYPE_LABEL[type] ?? type;

export const STATE_LABEL: Record<RunState, string> = {
  created: 'Oluşturuldu',
  planning: 'Planlanıyor',
  preparing: 'Hazırlanıyor',
  running: 'Yürütülüyor',
  waiting_for_input: 'Yanıt bekliyor',
  paused: 'Duraklatıldı',
  verifying: 'Doğrulanıyor',
  completed: 'Tamamlandı (koşu işini bitirdi)',
  cancelled: 'Durduruldu',
  failed: 'Koşu işini bitiremedi',
  error: 'Altyapı arızası',
};

export const REASON_TEXT: Record<
  ReportReasonCode,
  (n: number, total: number, counts: RunCounts) => string
> = {
  run_in_progress: () => 'Koşu henüz bitmedi; karar verilmedi.',
  failed_tests: (n, total) => `${total} testten ${n} tanesi başarısız oldu.`,
  run_cancelled: () => 'Koşu durduruldu; bitmemiş testler sonuç üretmedi.',
  run_technical_end: () =>
    'Koşu teknik nedenle bitti (sağlayıcı, tavan ya da altyapı); sonuçlar eksik olabilir.',
  no_tests: () => 'Koşuda hiç test yok. Test olmadan "geçti" denmez.',
  technical_error_tests: (n, total) =>
    `${total} testten ${n} tanesi teknik hatayla bitti; ürün hakkında karar vermez.`,
  all_passed: (n) => `${n} testin tamamı geçti; her birinin ölçülmüş doğrulaması ve kanıtı var.`,
  missing_required_check: (n) =>
    `${n} test "geçti" görünüyor ama ölçülmüş doğrulaması yok (zorunlu kontrol eksik).`,
  insufficient_evidence: (n) =>
    `${n} test "geçti" görünüyor ama geçen doğrulamasının kayıtlı kanıtı yok.`,
  agent_pass_unmeasured: (n) => `${n} testte ölçülmüş doğrulama yok; sonucu ajan verdi.`,
  blocked_majority: (n, total) => `${total} testin ${n} tanesi engellendi.`,
  not_all_passed: (n, total) =>
    `${total} testten ${n} tanesi geçti; kalanı engelli, atlanmış ya da belirsiz.`,
  agent_partial_pass: (_n, _total, counts) => partialPassReason(counts),
  open_tests: (n) => `${n} test kapanmadı.`,
};

export const CATEGORY_LABEL: Record<ReportCaseCategory, string> = {
  passed: 'Geçti',
  product_defect: 'Ürün hatası (yinelemelerde tutarlı)',
  unverified_failure: 'Başarısız (yinelemeyle doğrulanmadı)',
  flaky: 'Aralıklı başarısızlık',
  test_error: 'Geri çekildi (test tanımı hatalıydı)',
  technical: 'Teknik arıza (ürün hatası değil)',
  blocked: 'Engelli',
  skipped: 'Atlandı',
  inconclusive: 'Belirsiz',
  cancelled: 'İptal',
  open: 'Kapanmadı',
};

export const REQUIREMENT_LABEL: Record<RequirementStatus, string> = {
  verified: 'Doğrulandı',
  failed: 'Başarısız',
  executed_unverified: 'Koşuldu, doğrulanmadı',
  planned_not_run: 'Planlandı, koşulmadı',
  not_covered: 'Kapsanmıyor',
};

export const COMPARISON_LABEL: Record<ComparisonClass, string> = {
  new_failure: 'Yeni hata',
  fixed: 'Düzeldi',
  unchanged_pass: 'Değişmedi (geçti)',
  unchanged_fail: 'Değişmedi (başarısız)',
  not_comparable: 'Karşılaştırılamaz',
};

export const EVIDENCE_TYPE_LABEL: Record<EvidenceType, string> = {
  screenshot: 'Ekran görüntüsü',
  page_snapshot: 'Sayfa anlık görüntüsü',
  http_exchange: 'HTTP alışverişi',
  console: 'Konsol kaydı',
  network: 'Ağ kaydı',
  trace: 'İz kaydı',
  download: 'İndirilen dosya',
  test_definition: 'Test tanımı',
  log: 'Kayıt',
  summary: 'Özet',
};

export const EXPORT_LABEL: Record<EvidenceExportMode, string> = {
  embedded: 'rapora gömüldü',
  referenced: 'yalnız üst verisi',
  omitted_sensitive: 'hassas kanıt dışa aktarılmadı',
  omitted_large: 'büyük kanıt dışa aktarılmadı',
  omitted_missing: 'kanıt dosyası artık yok (saklama süresi doldu ya da silindi)',
};

/** Where the build came from (`AppBuildSource`), in the words the screens use. */
export const APP_SOURCE_LABEL: Record<AppBuildSource, string> = {
  issue: 'İşin kendi linki',
  related: 'Bağlı işin linki',
  branch: 'İşin dalı',
  user: 'Kullanıcının seçtiği numara',
};

export const T = {
  reportTitle: 'Test koşusu raporu',
  // K-386: the reader's part of the exported file.
  reportShort: 'Test raporu',
  /** The organisation logo's text for screen readers when no name is configured. */
  organisationLogo: 'Kurum logosu',
  rerunChip: 'Yeniden koşu',
  failureSummary: 'Hata özeti',
  failureSummaryHint:
    'Metnin içine bir kez tıklayınca tamamı seçilir; kopyalayıp kayda ya da yazışmaya yapıştırabilirsin.',
  all: 'Tümü',
  openAll: 'Hepsini aç',
  closeAll: 'Hepsini kapat',
  platform: 'Platform',
  platformUnknown: 'Platformu belirtilmemiş',
  testType: 'Tür',
  typeOther: 'Öteki',
  typeUnknown: 'Türü belirtilmemiş',
  testCount: (n: number): string => `${n} test`,
  allTests: 'Bütün testler',
  noTests: 'Bu koşuda test yok.',
  noTestsLive: 'Henüz kaydedilen test yok; ajan çalışıyor.',
  openLive: 'Henüz bitmedi',
  noMatch: 'Bu seçime uyan test yok.',
  /** K-396: the one line at the top when the test browser kept several scenarios from running. */
  browserUnavailable: (n: number): string =>
    `Test tarayıcısı açılmadı. Ortam sorunu; ${n} senaryo koşulmadı.`,
  /**
   * K-399: the one line at the top when Studio's server could not reach the test site. `notRun`
   * of `total` tests did not run; with none that ran (or no test at all) it says so plainly.
   */
  environmentUnreachable: (
    site: { address: string; cause: string | null },
    notRun: number,
    total: number,
  ): string =>
    `Studio sunucusu test sitesine ulaşamadı: ${site.address}${
      site.cause === null ? '' : `, ${site.cause}`
    }. Ortam sorunu (ağ izni, VPN ya da adres); ${
      notRun >= total
        ? 'hiçbir senaryo koşulmadı'
        : `${total} senaryodan ${notRun} tanesi koşulmadı`
    }.`,
  /**
   * #653: the one line at the top when the run ended because the Claude usage limit was reached.
   * `resets`: the reset time as the engine recorded it (null: not known). `open` of `total`
   * tests were closed without a result; with no test at all nothing is said about tests.
   */
  usageLimitReached: (resets: string | null, open: number, total: number): string =>
    `Koşu, Claude kullanım sınırına ulaşıldığı için bitti.${
      resets === null ? '' : ` Sınırın sıfırlanma zamanı: ${resets}.`
    }${
      total === 0 || open === 0
        ? ''
        : open >= total
          ? ' Hiçbir senaryo tamamlanmadı.'
          : ` ${total} senaryodan ${open} tanesi tamamlanmadı.`
    }`,
  /** K-399: a run that ended for a recorded technical reason says that reason. */
  technicalEndBecause: (reason: string): string => `Koşu teknik nedenle bitti: ${reason}`,
  whatWasDone: 'Ne yapıldı',
  whyNotRun: 'Neden koşulmadı',
  questionTitle: 'Ürüne sorulacak',
  screenshotN: (n: number): string => `Ekran ${n}`,
  enlarge: (caption: string): string => `Görüntüyü büyüt: ${caption}`,
  looseShots: 'Öteki ekran görüntüleri',
  looseShotsNote: 'Bir teste bağlanmamış görüntüler',
  record: 'Ayrıntılı kayıt',
  recordNote: 'Sürümler, ölçümler, izlenebilirlik, adım ve kanıt dökümü',
  imageAbove: 'görüntü yukarıda',
  question: 'Soru',
  steps: 'Adımlar',
  date: 'Tarih',
  environmentShort: 'Ortam',
  appVersions: 'Uygulama sürümü',
  summaryFailed: 'BAŞARISIZ TESTLER',
  summaryQuestions: 'ÜRÜNE SORULACAK',
  summaryNothing: 'Başarısız ya da ürüne sorulacak test yok.',
  summaryRunning: 'Koşu henüz bitmedi; sonuçlar eksik.',
  summaryLink: 'Rapor',
  summaryMoreTests: (n: number): string => `… ve ${n} test daha (raporda)`,
  summaryMoreSteps: (n: number): string => `… ve ${n} adım daha (raporda)`,
  generatedAt: 'Rapor üretildi',
  offlineNote: 'Bu dosya tek başına açılır: dış bağlantı, betik ve izleme içermez.',
  resultsByServer:
    'Sonuçlar, sayılar ve karar sunucunun kayıtlı doğrulamalarından hesaplanır; sonucu model yazmaz.',
  resultsByAgent:
    'Koşunun sonucunu testi koşan ajan verdi; sayılar ve karar kayıtlardan hesaplanır.',
  agentResult: 'Ajan kararı',
  sanitizedNote:
    'Dışa aktarımda gizli alanlar, kimlik bilgileri, çerezler, erişim belirteçleri, iz kayıtları ve hassas ekran görüntüleri çıkarılmıştır.',
  verdict: 'Test kararı',
  technicalState: 'Teknik bitiş durumu',
  technicalNote: 'Teknik durum koşunun nasıl bittiğini söyler; test kararı değildir.',
  storedResult: 'Koşu kaydındaki sonuç',
  verdictSourceAgent: 'Ajan kararı (skill): sonucu ajan kendisi verdi, sunucu doğrulamadı',
  verdictSourceEngine: 'Doğrulanmış (sunucu): sonucu sunucu doğrulamalardan türetti',
  agentNotes: 'Ajanın notu',
  reasons: 'Kararın gerekçesi',
  header: 'Koşu',
  runId: 'Koşu kimliği',
  title: 'Ad',
  task: 'Başlangıçtaki görev',
  mode: 'Kip',
  modeAgent: 'Ajan yürütmesi',
  modeReplay: 'Modelsiz yeniden koşu',
  rerunOf: 'Kaynak koşu',
  reruns: 'Yeniden koşular',
  created: 'Oluşturuldu',
  started: 'Başladı',
  finished: 'Bitti',
  duration: 'Süre',
  sources: 'Kaynaklar',
  sourcesNote: 'Testin baktığı ekler ve tasarımlar',
  appBuilds: 'Test edilen uygulama',
  appIssue: 'Jira işi',
  appBuild: 'Bitrise build',
  appPackage: 'Paket',
  appVersion: 'Sürüm',
  appBranch: 'Dal',
  appCommit: 'Commit',
  appHash: 'Dosya özeti (sha256)',
  appSource: 'Seçimin kaynağı',
  appDevice: 'Cihaz',
  appInstalledAt: 'Doğrulandı',
  environment: 'Ortam (koşu anında)',
  envName: 'Ad',
  envUrl: 'Adres',
  envKind: 'Tür',
  envWrites: 'Yazma izni',
  yes: 'var',
  no: 'yok',
  provider: 'Model',
  noModel: 'model kullanılmadı',
  snapshot: 'Sürümler (koşu anındaki kayıt)',
  snapshotRecorded: 'Koşu başında kaydedildi',
  agents: 'Ajanlar',
  skills: "Skill'ler",
  defName: 'Ad',
  defVersion: 'Sürüm',
  defRevision: 'Revizyon',
  defHash: 'İçerik özeti (sha256)',
  defSource: 'Kaynak',
  defDrift: 'Güncel tanım',
  sourceRecorded: 'koşu anında saklandı',
  sourceUnavailable: 'kayıt anında saklanmamıştı ve tanım artık yok',
  driftSame: 'aynı',
  driftChanged: 'sonradan değişti',
  driftDeleted: 'silinmiş',
  driftUnknown: 'karşılaştırılamaz',
  runScoped: 'koşuya özel',
  plan: 'Test planı',
  planAbsent: 'Bu koşu için gönderilmiş test planı yok.',
  planCaptured: 'Plan kaydı',
  scope: 'Kapsam',
  inScope: 'Kapsamda',
  outOfScope: 'Kapsam dışı',
  counts: 'Sayılar',
  total: 'Toplam test',
  open: 'Kapanmadı',
  metrics: 'Ölçütler (pay / payda)',
  metric: 'Ölçüt',
  value: 'Değer',
  whatIsCounted: 'Ne sayılıyor',
  noRatio: 'oran yok',
  traceability: 'Gereksinim → senaryo → doğrulama → kanıt',
  requirement: 'Gereksinim',
  scenario: 'Senaryo',
  scenarios: 'Senaryolar',
  linkedTests: 'Bağlı testler',
  status: 'Durum',
  coverage: 'Kapsam',
  coverageNone: 'Kapsam yüzdesi hesaplanmadı',
  notTestable: 'sınanamaz',
  unlinked: 'Plana bağlanmamış testler',
  unknownRefs: 'Planda bulunmayan başvurular',
  scenarioExecuted: 'koşuldu',
  scenarioNotRun: 'koşulmadı',
  tests: 'Testler',
  test: 'Test',
  kind: 'Tür',
  technique: 'Teknik',
  tags: 'Etiket',
  tagSecurity: 'Güvenlik',
  result: 'Sonuç',
  reason: 'Gerekçe',
  expected: 'Beklenen',
  actual: 'Gerçekleşen',
  basis: 'Dayanak',
  checks: 'Kontroller',
  requiredCheckMissing: 'zorunlu kontrol (deterministik doğrulama) yok',
  evidenceNotLinked: 'geçen doğrulamanın kayıtlı kanıtı yok',
  evidenceNotAvailable: 'kanıt dosyası artık yok',
  sideEffects: 'veri değiştiren adım içerir',
  retracted: 'Geri çekildi',
  history: 'Sonuç geçmişi',
  firstFailure: 'İlk başarısızlık',
  attempts: 'Yeniden doğrulama yinelemeleri',
  attemptsNote: 'Yinelemeler ayrı test sayılmaz.',
  noAttempts: 'Yinelenmedi',
  step: 'Adım',
  tool: 'Araç',
  brittle: 'kırılgan bulucu',
  stepError: 'Teknik hata',
  assertions: 'Doğrulamalar',
  assertion: 'Doğrulama',
  aiJudgement: 'model değerlendirmesi (sonucu belirlemez)',
  evidence: 'Kanıtlar',
  size: 'Boyut',
  failures: 'Hata ayrıntıları',
  noFailures: 'Başarısız ya da teknik hatalı test yok.',
  classification: 'Sınıf',
  reproduction: 'Yeniden üretim adımları',
  reproductionFromDefect: 'ajanın hata kaydından',
  reproductionFromSteps: 'kayıtlı adımlardan',
  evidenceLinks: 'Kanıt başvuruları',
  notProductDefect: 'Bu kayıt ürün hatası DEĞİLDİR.',
  uiSection: 'Arayüz testleri',
  apiSection: 'API testleri',
  mixedSection: 'Arayüz–API tutarlılığı',
  screenshots: 'Ekran görüntüleri',
  exchanges: 'HTTP alışverişleri (maskeli)',
  request: 'İstek',
  response: 'Yanıt',
  headers: 'Başlıklar',
  body: 'Gövde',
  bodyTruncated: 'gövde rapor sınırında kesildi',
  noResponse: 'Yanıt gelmedi',
  contract: 'Sözleşme (OpenAPI / şema) farkları',
  contractNotChecked: 'Bu koşuda sözleşme doğrulaması yapılmadı.',
  contractNoDiff: 'Sözleşme doğrulamalarında fark bulunmadı.',
  comparisons: 'Karşılaştırmalar',
  uiValue: 'Arayüzdeki değer',
  apiValue: 'API değeri',
  warnings: 'Uyarılar',
  agentSummary: 'Ajanın özeti (sayı ve karar kaynağı değildir)',
  narrativeAbsent: 'Claude anlatımı bu dosyaya dahil değildir; temel rapor ondan bağımsızdır.',
  truncated: 'Rapor sınırı aşıldı; liste kesildi.',
  none: 'yok',
  unknown: 'bilinmiyor',
  exchangeUnavailable: {
    missing: 'kanıt dosyası artık yok',
    sensitive: 'hassas kanıt dışa aktarılmadı',
    oversized: 'büyük kanıt dışa aktarılmadı',
    unreadable: 'kanıt okunamadı',
  },
  historyCause: {
    closed: 'Test kapandı',
    verified: 'Yeniden doğrulandı',
    retracted: 'Geri çekildi',
    defect_reported: 'Hata kaydı yazıldı',
    updated: 'Güncellendi',
  },
} as const;

const WHEN = new Intl.DateTimeFormat('tr-TR', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  timeZoneName: 'short',
});

/** `30 Aralık 2026 14:05 GMT+3`: the server's time zone, named (a file cannot ask the reader's). */
export const formatWhen = (iso: string): string => WHEN.format(new Date(iso));

/** `2 dk 5 sn`, `850 ms`. */
export function formatDuration(ms: number | null): string {
  if (ms === null) return '—';
  if (ms < 1000) return `${ms} ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} sn`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes} dk ${seconds % 60} sn`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} kB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
