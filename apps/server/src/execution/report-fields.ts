/**
 * K-385: what an agent wrote for a test's report fields, made into the stored form: the team's own
 * words for a platform or a type are understood, long text is cut, what does not fit is left out.
 * Never an error: these fields only make the report easier to read, they are not a reason to
 * refuse a test's result.
 */
import {
  APP_VERSION_MAX,
  TEST_ACTUAL_MAX,
  TEST_QUESTION_MAX,
  TEST_STEPS_MAX,
  TEST_STEP_MAX,
  TEST_SUMMARY_MAX,
  TestType,
} from '@studio/contracts';
import type { TestCase, TestPlatform } from '@studio/contracts';

export type CaseReportFields = Pick<
  TestCase,
  'platform' | 'testType' | 'summary' | 'actual' | 'steps' | 'productQuestion'
>;

const FOLD: Record<string, string> = { ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u' };

export const foldWord = (text: string): string =>
  text
    .trim()
    .toLocaleLowerCase('tr')
    .replace(/[çğıöşü]/g, (letter) => FOLD[letter] ?? letter);

const PLATFORM_WORDS: readonly (readonly [TestPlatform, RegExp])[] = [
  ['ios', /\b(?:ios|ipados|iphone|ipad)/],
  ['android', /\bandroid/],
  ['api', /\b(?:api|http|rest|servis)\b/],
  ['web', /\b(?:web|desktop|masaustu|tarayici|browser)\b/],
];

/** "mWeb", "Mobil web", "iOS 18.2", "API" → a platform. Undefined: none, or more than one. */
export function parsePlatform(raw: unknown): TestPlatform | undefined {
  if (typeof raw !== 'string') return undefined;
  const text = foldWord(raw).replace(/_/g, ' ');
  // Before the others: a mobile browser is often named with its device ("mobil web, Android").
  const rest = text.replace(/\bm(?:obile?)?[\s-]*web\b/g, '');
  if (rest !== text) return /\b(?:web|desktop|masaustu)\b/.test(rest) ? undefined : 'mobile_web';
  const found = PLATFORM_WORDS.filter(([, word]) => word.test(text)).map(([platform]) => platform);
  return found.length === 1 ? found[0] : undefined;
}

const TYPE_ALIAS: Record<string, string> = {
  fonksiyonel: 'functional',
  islevsel: 'functional',
  events: 'event',
  olay: 'event',
  analitik: 'event',
  analytics: 'event',
  tasarim: 'design',
  gorsel: 'design',
  visual: 'design',
};

export function parseTestType(raw: unknown): TestType | undefined {
  if (typeof raw !== 'string') return undefined;
  const word = foldWord(raw).replace(/\s+/g, '-');
  const type = TestType.safeParse(TYPE_ALIAS[word] ?? word);
  return type.success ? type.data : undefined;
}

const clip = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;

const sentence = (raw: unknown, max: number): string | undefined => {
  const text = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  return text === '' ? undefined : clip(text, max);
};

/** A list, or one text with a step per line. The report numbers them itself. */
function parseSteps(raw: unknown): string[] | undefined {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/\n+/) : [];
  const steps = list
    .filter((item): item is string => typeof item === 'string')
    .map((item) =>
      item
        .replace(/\s+/g, ' ')
        .replace(/^\s*(?:\d{1,2}[.)]|[-*•])\s+/, '')
        .trim(),
    )
    .filter((item) => item !== '');
  if (steps.length === 0) return undefined;
  // What a too long list ends with is usually where the result shows: joined, not dropped.
  const kept =
    steps.length > TEST_STEPS_MAX
      ? [...steps.slice(0, TEST_STEPS_MAX - 1), steps.slice(TEST_STEPS_MAX - 1).join(' → ')]
      : steps;
  return kept.map((item) => clip(item, TEST_STEP_MAX));
}

/** Only the fields that hold something. `mask` hides the run's secrets, before the text is cut. */
export function normalizeReportFields(
  raw: Partial<Record<keyof CaseReportFields, unknown>>,
  mask: (text: string) => string = (text) => text,
): CaseReportFields {
  const masked = (value: unknown): unknown =>
    typeof value === 'string' ? mask(value) : Array.isArray(value) ? value.map(masked) : value;
  const platform = parsePlatform(raw.platform);
  const testType = parseTestType(raw.testType);
  const summary = sentence(masked(raw.summary), TEST_SUMMARY_MAX);
  const steps = parseSteps(masked(raw.steps));
  const productQuestion = sentence(masked(raw.productQuestion), TEST_QUESTION_MAX);
  const actualRaw = masked(raw.actual);
  const actual = typeof actualRaw === 'string' ? clip(actualRaw.trim(), TEST_ACTUAL_MAX) : '';
  return {
    ...(platform !== undefined ? { platform } : {}),
    ...(testType !== undefined ? { testType } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(actual !== '' ? { actual } : {}),
    ...(steps !== undefined ? { steps } : {}),
    ...(productQuestion !== undefined ? { productQuestion } : {}),
  };
}

/* -------------------------------------------------------- K-396: the expectation */

/** Where an expectation is said to be, instead of what it is: a task, a plan, an issue, "above". */
const POINTER =
  /\b(?:gorev|istek|talep|jira|plan|senaryo|dokuman|tanim|aciklama|metn|metin|yukari|kayit|kayd|brief|is)[a-z']{0,12}(?:daki|deki|taki|teki)\b/;
/** What such a sentence ends with: the expectation itself is the thing it names. */
const POINTS_AT =
  /\b(?:beklentisi|beklentileri|beklenti|beklenen sonucu?|beklenen davranisi?|kriteri|kriterleri|maddesi)\W*$/;
/** With "bkz." and the like a tail of two words is still a place ("bkz. görev metni, madde 3"). */
const BARE =
  /^(?:tbd|todo|n\/?a|yok|ayni|same|(?:bkz|bakiniz|see (?:the )?(?:task|above|plan|issue|ticket)|as (?:described|stated|written) (?:in|above))\b[^:;,]*(?:[:;,]\s*\S+(?:\s+\S+)?)?|[-–—.?…\s]*)$/;
const POINTER_EN =
  /^(?:the )?(?:expectation|expected result|expected behaviou?r|criterion)s? (?:in|from|of) (?:the )?(?:task|request|issue|ticket|plan|brief|description)\b/;

/**
 * K-396: is this "expected result" only a pointer to where the expectation stands ("Görev
 * metnindeki T111 beklentisi.") or an empty word ("TBD")? The person who opens the report does not
 * see the task's text, so such a field tells them nothing. A narrow rule on purpose: a short
 * sentence that names a source and ends with "beklentisi / kriteri / …", or one of a few bare
 * words. Anything that states a result is left alone.
 */
export function isExpectationPlaceholder(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const text = foldWord(raw).replace(/\s+/g, ' ');
  if (text.length > 160) return false;
  if (BARE.test(text) || POINTER_EN.test(text)) return true;
  return POINTER.test(text) && POINTS_AT.test(text);
}

/** What the agent is told, once, when it wrote such a pointer (K-396). */
export const EXPECTATION_PLACEHOLDER_TEXT =
  'Beklenen sonucu görev metninden, gereksinimden ya da kullanıcının yanıtından AYNEN al ve cümle olarak yaz (test koşulamayacak olsa da). Raporu açan kişi görev metnini görmez; "görev metnindeki T12 beklentisi" gibi bir gönderme ona bir şey söylemez. Beklenti gerçekten hiçbir kaynakta yoksa bunu yaz; kapanışta sonuç `inconclusive` ve `productQuestion` olur.';

export const parseAppVersion = (
  raw: unknown,
  mask: (text: string) => string = (text) => text,
): string | undefined => sentence(typeof raw === 'string' ? mask(raw) : raw, APP_VERSION_MAX);
