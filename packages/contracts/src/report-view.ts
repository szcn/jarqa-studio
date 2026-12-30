/**
 * K-386: rapor ekranının ve indirilen HTML dosyasının ortak görünüm kuralları: bir testin durumu,
 * platform grupları, süzgeçlerin seçenekleri ve açılan testin kutuları. Saf işlevlerdir; sayı ve
 * karar üretmez, kayıtlı alanları sıralar. Metinler çağıranındır (web `tr.ts`, sunucu `strings.ts`).
 */
import { KNOWN_TEST_TYPES, TestPlatform } from './execution.ts';
import type { RunDevice, TestCase, TestResult } from './execution.ts';
import type { ReportCase, ReportEvidence, RunReport } from './report.ts';

/** Testin rapordaki durumu: sonucu, `question` (ürüne sorulacak) ya da `open` (kapanmadı). */
export type ReportCaseStatus = TestResult | 'question' | 'open';

/** Çubuk, sayılar ve süzgeç bu sırayla gösterilir. */
export const REPORT_CASE_STATUSES: readonly ReportCaseStatus[] = [
  'passed',
  'failed',
  'question',
  'inconclusive',
  'blocked',
  'error',
  'skipped',
  'cancelled',
  'open',
];

/**
 * `question` yeni bir sonuç değildir: sonucu `inconclusive` olan ve ürüne sorulacak sorusu bulunan
 * testin rapordaki adıdır. Soru yoksa sonuç kendi adıyla kalır.
 */
export function reportCaseStatus(
  item: Pick<TestCase, 'result' | 'productQuestion'>,
): ReportCaseStatus {
  if (item.result === null) return 'open';
  return item.result === 'inconclusive' && (item.productQuestion ?? '').trim() !== ''
    ? 'question'
    : item.result;
}

export interface ReportStatusCount {
  status: ReportCaseStatus;
  count: number;
}

/** Hata özetine giren test: başarısız ya da ürüne sorulacak. */
export const inFailureSummary = (item: Pick<TestCase, 'result' | 'productQuestion'>): boolean =>
  ['failed', 'question'].includes(reportCaseStatus(item));

/** Yalnız testi olan durumlar. */
export function countReportStatuses(
  cases: readonly Pick<TestCase, 'result' | 'productQuestion'>[],
): ReportStatusCount[] {
  const statuses = cases.map(reportCaseStatus);
  return REPORT_CASE_STATUSES.map((status) => ({
    status,
    count: statuses.filter((item) => item === status).length,
  })).filter((item) => item.count > 0);
}

/**
 * Karar satırında ayrıca yazılacak ajan sonucu; null: sonucu sunucu türetti ya da ikisi aynı. Skill
 * kipinde ölçülmemiş "geçti" raporda belirsiz kalır (K-340); okur ajanın ne dediğini de görür.
 */
export const agentResultBeside = ({
  source,
  result,
  overall,
}: Pick<RunReport['verdict'], 'source' | 'result' | 'overall'>): TestResult | null =>
  source === 'agent' && result !== overall ? result : null;

export interface ReportPlatformGroup<T> {
  /** null: platformu bilinmeyen testler (eski koşu, platformu olmayan test); her zaman sonda. */
  platform: TestPlatform | null;
  cases: T[];
  counts: ReportStatusCount[];
}

/** Testler platforma göre; platform içinde koşu sırası korunur. */
export function groupByPlatform<
  T extends Pick<TestCase, 'platform' | 'result' | 'productQuestion'>,
>(cases: readonly T[]): ReportPlatformGroup<T>[] {
  return [...TestPlatform.options, null].flatMap((platform) => {
    const own = cases.filter((item) => (item.platform ?? null) === platform);
    return own.length > 0 ? [{ platform, cases: own, counts: countReportStatuses(own) }] : [];
  });
}

/** K-390: cihazın rapordaki yazılışı: `Pixel 8, Android 15`; sistem sürümü bilinmiyorsa yalnız adı. */
export function reportDeviceText(
  device: Pick<RunDevice, 'name' | 'osVersion'>,
  platformLabel: string,
): string {
  return device.osVersion === null
    ? device.name
    : `${device.name}, ${platformLabel} ${device.osVersion}`;
}

export interface ReportPlatformFact {
  platform: TestPlatform;
  /** Platformun adı, çağıranın metniyle. */
  label: string;
  /** Uygulama sürümü, ardından cihaz: `4.2.1 (902) · Pixel 8, Android 15`; bilinen neyse o. */
  text: string;
}

/**
 * K-390: üst kutunun platform satırları: platform başına uygulama sürümü ve cihaz, tek girişte.
 * Cihaz yoksa giriş yalnız sürümdür (K-385'teki satırın aynısı); ikisi de yoksa giriş üretilmez.
 */
export function reportPlatformFacts(
  run: Pick<RunReport['run'], 'appVersions' | 'devices'>,
  platformLabel: (platform: TestPlatform) => string,
): ReportPlatformFact[] {
  return TestPlatform.options.flatMap((platform) => {
    const version = (run.appVersions ?? []).find((item) => item.platform === platform);
    const device = (run.devices ?? []).findLast((item) => item.platform === platform);
    if (version === undefined && device === undefined) return [];
    const label = platformLabel(platform);
    const parts = [
      ...(version === undefined ? [] : [version.version]),
      ...(device === undefined ? [] : [reportDeviceText(device, label)]),
    ];
    return [{ platform, label, text: parts.join(' · ') }];
  });
}

/** Rapordaki test türleri: önce bilinenler, sonra ötekiler (ilk görüldükleri sırayla). */
export function reportTestTypes(
  cases: readonly Pick<TestCase, 'testType'>[],
): { type: string; count: number }[] {
  const seen = [...new Set(cases.flatMap((item) => item.testType ?? []))];
  const known: readonly string[] = KNOWN_TEST_TYPES;
  return [
    ...known.filter((type) => seen.includes(type)),
    ...seen.filter((t) => !known.includes(t)),
  ].map((type) => ({ type, count: cases.filter((item) => item.testType === type).length }));
}

/** Uzun metin maddelere bölünür: satır sonu ya da cümle sonu + büyük harf. Tırnak içi bölünmez. */
export function textPoints(text: string): string[] {
  const points: string[] = [];
  let open = false;
  for (const raw of text.split(/\n+|(?<=\D[.!?…]["”)]?)\s+(?=["“(]?\p{Lu})/u)) {
    const piece = raw.replace(/\s+/g, ' ').trim();
    if (piece === '') continue;
    const quotes = (piece.match(/"/g) ?? []).length;
    if (open) points[points.length - 1] += ` ${piece}`;
    else points.push(piece);
    if (quotes % 2 === 1) open = !open;
  }
  return points;
}

export interface ReportCaseBox {
  kind: 'question' | 'actual' | 'reason' | 'expected';
  /** Kutunun ilk satırı (kalın): testin kısa özeti. */
  lead: string | null;
  /** Kalan metin, maddelere bölünmüş. `lead` yinelenmez; ikisi birden boş olan kutu üretilmez. */
  points: string[];
}

/**
 * Açılan testin kutuları, okunma sırasıyla. Geçmeyen testte önce ne çıktığı, sonra ne beklendiği;
 * geçen testte tersi. Yürütülmeyen testte önce nedeni. Boş alan kutu üretmez; aynı metin iki
 * kutuda yinelenmez.
 */
export function reportCaseBoxes(
  item: Pick<
    ReportCase,
    'result' | 'productQuestion' | 'summary' | 'actual' | 'resultReason' | 'expected'
  >,
): ReportCaseBox[] {
  const status = reportCaseStatus(item);
  const clean = (value: string | null | undefined): string => (value ?? '').trim();
  const summary = clean(item.summary);
  const question = clean(item.productQuestion);
  const actual = clean(item.actual);
  const reason = clean(item.resultReason);
  const expected = clean(item.expected);
  const box = (kind: ReportCaseBox['kind'], text: string, short = ''): ReportCaseBox[] => {
    const all = textPoints(text);
    // A sentence cut to the length of a summary is not repeated: the whole of it follows.
    const cut = short.endsWith('…') && all[0]?.startsWith(short.slice(0, -1).trimEnd());
    const lead = cut ? '' : short;
    const points = all.filter((point) => point !== lead);
    return lead === '' && points.length === 0
      ? []
      : [{ kind, lead: lead === '' ? null : lead, points }];
  };
  const ask = question === '' ? [] : box('question', question);
  // The short sentence opens the box that says what happened: the actual result, else the reason.
  const own = reason !== '' && reason !== question && !actual.includes(reason);
  const result =
    actual !== '' || !own
      ? [
          ...box('actual', actual, summary),
          ...(own && reason !== summary ? box('reason', reason) : []),
        ]
      : box('reason', reason, summary);
  const wanted = box('expected', expected);
  if (status === 'passed') return [...wanted, ...result];
  return [...(status === 'question' ? ask : []), ...result, ...wanted];
}

/** Rapor satırında testin altındaki tek satır: kısa özet; geçen testte yoksa beklenen sonuç. */
export function reportCaseLine(
  item: Pick<ReportCase, 'result' | 'productQuestion' | 'summary' | 'expected'>,
  max = 140,
): string {
  const status = reportCaseStatus(item);
  const text = (
    (item.summary ?? '').trim() !== ''
      ? item.summary!
      : status === 'question'
        ? (item.productQuestion ?? '')
        : status === 'passed'
          ? item.expected
          : ''
  )
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1).replace(/\s+\S*$/, '')}…` : text;
}

/** Testin ekran görüntüleri, alınış sırasıyla (gösterilemeyenler dahil: nedeni yazılır). */
export function reportScreenshots(
  evidence: readonly ReportEvidence[],
  caseId: string | null,
): ReportEvidence[] {
  return evidence.filter((item) => item.type === 'screenshot' && item.caseId === caseId);
}

/**
 * Görüntünün alt yazısı; null: başlığı araç adından ibarettir (`playwright:… ekran görüntüsü`),
 * çağıran sıra numarasıyla adlandırır.
 */
export function screenshotCaption(title: string): string | null {
  return /^[\w-]+(:[\w-]+)? ekran görüntüsü( \d+)?$/u.test(title.trim())
    ? null
    : title.replace(/^Ajan ekran görüntüsü: (?:out\/)?/u, '').trim() || null;
}
