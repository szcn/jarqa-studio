/**
 * K-396: when one environment cause kept several scenarios from running, the report says it ONCE
 * at its top instead of once per scenario. The only cause known here is the test browser that
 * could not be started (`browser_unavailable`).
 *
 * The rule looks only at tests whose result is `blocked`, and only at their own recorded words:
 * `actual`, `resultReason` and `summary`. A passed, failed or otherwise ended test never counts,
 * whatever its text says. One such test is no issue of the run (it says so for itself); from two
 * on there is one.
 *
 * This is a TEXT rule and deliberately narrow: it knows the wordings below and misses others (an
 * agent that writes "ortam hazır değildi" is not understood). A miss only means the report looks
 * as it did before: every blocked test with its own reason. Nothing is counted or decided here;
 * the verdict and the counts are `outcome.ts`'s.
 */
import type { ReportCase, ReportEnvironmentIssue } from '@studio/contracts';
import { foldWord } from '../execution/report-fields.ts';
import { T } from './strings.ts';

export type EnvironmentIssueCase = Pick<
  ReportCase,
  'id' | 'result' | 'actual' | 'resultReason' | 'summary'
>;

/**
 * The browser as the thing that did not start: its bare name, or its object form ("tarayıcıyı
 * başlatamadı"). "Tarayıcıda", "Chrome'da", "Chrome ile" say WHERE something else failed.
 */
const BROWSER =
  String.raw`\b(?:tarayici(?:si(?:ni)?|yi)?|` +
  String.raw`(?:browser|chromium|chrome|webkit|firefox|playwright)(?:'[iu])?)\b(?!'|\s+ile\b)`;
/**
 * What may stand between the browser and "could not start": when, where, how often. Any other
 * word brings its own subject ("tarayıcı açıldı ama giriş ekranı açılamadı"): the browser opened
 * and the site did not answer, which is another cause.
 */
const BETWEEN = String.raw`(?:\s+(?:\([^)\n]{0,60}\)|${[
  'hic|yine|tekrar|hala|bile|de|da|bu|her|iki|uc|ilk|ikinci|ucuncu|son|bir|kez|kere|defa',
  String.raw`\d+|surec\w*|oturum\w*|(?!(?:site|liste)\b|surec|oturum)[a-z']+[dt][ae]`,
  'process|instance|itself|still|also|in|on|the|this|container|pod|environment|machine|server',
].join('|')}))*`;
const NOT_STARTED = [
  'baslatilamadi',
  'baslatamadi',
  'baslamadi',
  'acilamadi',
  'acilmadi',
  'calistirilamadi',
  String.raw`launch(?:ing)? failed`,
  String.raw`failed to (?:launch|start)`,
  String.raw`(?:could not|couldn't|cannot|can't|did not|didn't) (?:be )?(?:launch|start)`,
].join('|');

const BROWSER_NOT_STARTED = new RegExp(
  [
    String.raw`${BROWSER}${BETWEEN}[\s:]+(?:${NOT_STARTED})`,
    // "Failed to launch chromium": the same, the other way round.
    String.raw`(?:failed to|could not|couldn't|cannot|can't|unable to) (?:launch|start)` +
      String.raw`(?: (?:the|a|test|headless|bundled|playwright|google))*` +
      String.raw` (?:browser|chromium|chrome|webkit|firefox)\b(?!')`,
    // Chromium's and Playwright's own words.
    'no usable sandbox',
    String.raw`browsertype\.launch`,
    "executable doesn't exist",
  ].join('|'),
);

/** Whether one text says that the test browser could not be started. */
export function saysBrowserUnavailable(text: string | null | undefined): boolean {
  if (typeof text !== 'string' || text.trim() === '') return false;
  return BROWSER_NOT_STARTED.test(foldWord(text).replace(/[’‘`]/g, "'"));
}

/** Null: fewer than two blocked tests say it. */
export function environmentIssueOf(
  cases: readonly EnvironmentIssueCase[],
): ReportEnvironmentIssue | null {
  const caseIds = cases
    .filter(
      (item) =>
        item.result === 'blocked' &&
        [item.actual, item.resultReason, item.summary].some(saysBrowserUnavailable),
    )
    .map((item) => item.id);
  return caseIds.length < 2
    ? null
    : { code: 'browser_unavailable', caseIds, text: T.browserUnavailable(caseIds.length) };
}
