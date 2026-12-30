/**
 * K-387: the plain text a person pastes into a ticket or a chat: what failed, what was expected,
 * how to repeat it, and what the product owner has to answer. Written here only; the report
 * screen's copy button, the exported HTML and MCP `get_report` show this same text.
 */
import {
  countReportStatuses,
  FAILURE_SUMMARY_MAX,
  inFailureSummary,
  reportCaseStatus,
  TEST_STEPS_MAX,
  reportPlatformFacts,
} from '@studio/contracts';
import type { ReportCase, RunReport } from '@studio/contracts';
import { sanitizeDeep } from './sanitize.ts';
import { formatWhen, PLATFORM_LABEL, STATUS_LABEL, T } from './strings.ts';

/** Characters of one expected / actual text; the whole text is in the report. */
const FIELD_MAX = 600;
/** What the failed tests may take, so that the questions after them always have room. */
const FAILED_BUDGET = Math.floor(FAILURE_SUMMARY_MAX * 0.75);
/** Kept free for the lines after the tests (what was left out, the report's address). */
const FOOTER_RESERVE = 1200;

const line = (text: string, max = FIELD_MAX): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
};

const field = (label: string, text: string | null | undefined): string[] =>
  text && text.trim() !== '' ? [`${label}: ${line(text)}`] : [];

function entry(item: ReportCase, ordinal: number): string {
  const platform = item.platform === undefined ? '' : `[${PLATFORM_LABEL[item.platform]}] `;
  const steps = item.steps ?? [];
  const actual = item.actual ?? item.resultReason;
  return [
    `${ordinal}. ${platform}${line(item.title, 300)}`,
    ...(reportCaseStatus(item) === 'question' ? field(T.question, item.productQuestion) : []),
    ...field(T.expected, item.expected),
    ...field(T.actual, actual),
    ...(steps.length > 0
      ? [
          `${T.steps}:`,
          ...steps.slice(0, TEST_STEPS_MAX).map((step, at) => `  ${at + 1}. ${line(step, 300)}`),
          ...(steps.length > TEST_STEPS_MAX
            ? [`  ${T.summaryMoreSteps(steps.length - TEST_STEPS_MAX)}`]
            : []),
        ]
      : []),
  ].join('\n');
}

function group(title: string, cases: readonly ReportCase[], budget: number): string[] {
  if (cases.length === 0) return [];
  const parts = [`${title} (${cases.length})`];
  let used = 0;
  for (const [index, item] of cases.entries()) {
    const text = entry(item, index + 1);
    if (used + text.length > budget) {
      parts.push(T.summaryMoreTests(cases.length - index));
      break;
    }
    used += text.length + 2;
    parts.push(text);
  }
  return parts;
}

/** `url`: the report's address for the person who gets the text; null: not known, no line. */
export function failureSummaryText(
  report: Pick<RunReport, 'run' | 'snapshot' | 'cases' | 'verdict'>,
  url: string | null,
): string {
  // Cleaned like every export, before the texts are joined: a mask never spans two of them.
  const { run, environment, cases } = sanitizeDeep({
    run: {
      title: report.run.title,
      appVersions: report.run.appVersions ?? [],
      devices: report.run.devices ?? [],
    },
    environment: report.snapshot.environment,
    cases: report.cases.filter(inFailureSummary),
  });
  const failed = cases.filter((item) => reportCaseStatus(item) === 'failed');
  const asked = cases.filter((item) => reportCaseStatus(item) === 'question');
  const when = report.run.startedAt ?? report.run.createdAt;
  const head = [
    line(run.title, 300),
    `${T.environmentShort}: ${line(environment.name, 200)} (${line(environment.baseUrl, 300)})`,
    // One line per platform, as in the report's top box: the version and the device it ran on.
    ...reportPlatformFacts(run, (platform) => PLATFORM_LABEL[platform]).map(
      (fact) => `${fact.label}: ${line(fact.text, 300)}`,
    ),
    `${T.date}: ${formatWhen(when)}`,
    `${T.result}: ${[
      `${report.cases.length} test`,
      ...countReportStatuses(report.cases).map(
        (item) => `${item.count} ${STATUS_LABEL[item.status].toLocaleLowerCase('tr-TR')}`,
      ),
    ].join(' · ')}`,
    ...(report.verdict.overall === 'in_progress' ? [T.summaryRunning] : []),
  ].join('\n');
  const failedParts = group(T.summaryFailed, failed, FAILED_BUDGET);
  const used = head.length + failedParts.join('\n\n').length;
  return [
    head,
    ...failedParts,
    ...group(T.summaryQuestions, asked, FAILURE_SUMMARY_MAX - FOOTER_RESERVE - used),
    ...(cases.length === 0 ? [T.summaryNothing] : []),
    ...(url !== null ? [`${T.summaryLink}: ${url}`] : []),
  ].join('\n\n');
}
