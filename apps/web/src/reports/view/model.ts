import {
  KNOWN_TEST_TYPES,
  reportCaseStatus,
  type ReportCase,
  type ReportCaseStatus,
  type TestPlatform,
} from '@studio/contracts';
import { t, type MessageKey } from '../../i18n';

/** A test's status in the report: its words, the fill of its part in a bar, its text colour. */
export const CASE_STATUS: Record<
  ReportCaseStatus,
  { labelKey: MessageKey; fill: string; text: string }
> = {
  passed: { labelKey: 'report.view.status.passed', fill: 'bg-success', text: 'text-success' },
  failed: { labelKey: 'report.view.status.failed', fill: 'bg-failure', text: 'text-failure' },
  question: { labelKey: 'report.view.status.question', fill: 'bg-warning', text: 'text-warning' },
  inconclusive: {
    labelKey: 'report.view.status.inconclusive',
    fill: 'bg-warning/60',
    text: 'text-warning',
  },
  blocked: {
    labelKey: 'report.view.status.blocked',
    fill: 'bg-fg-muted',
    text: 'text-fg-secondary',
  },
  error: { labelKey: 'report.view.status.error', fill: 'bg-warning/30', text: 'text-warning' },
  skipped: {
    labelKey: 'report.view.status.skipped',
    fill: 'bg-line-strong',
    text: 'text-fg-secondary',
  },
  cancelled: {
    labelKey: 'report.view.status.cancelled',
    fill: 'bg-line-strong',
    text: 'text-fg-secondary',
  },
  open: { labelKey: 'report.view.status.open', fill: 'bg-line-strong', text: 'text-fg-secondary' },
};

/** K-430: while the run is still going, a test without a result is unfinished, not left open. */
export const statusLabel = (status: ReportCaseStatus, final: boolean): string =>
  t(status === 'open' && !final ? 'report.view.status.openLive' : CASE_STATUS[status].labelKey);

export const platformLabel = (platform: TestPlatform | null): string =>
  t(platform === null ? 'report.view.platform.unknown' : `report.view.platform.${platform}`);

/** A type this interface does not know is shown as it was written. */
export function typeLabel(type: string | null): string {
  if (type === null) return t('report.view.type.unknown');
  const known = KNOWN_TEST_TYPES.find((item) => item === type);
  return known === undefined ? type : t(`report.view.type.${known}`);
}

/** `undefined`: no choice was made. `null`: the tests that carry no platform / no type. */
export interface CaseFilter {
  status: ReportCaseStatus | undefined;
  platform: TestPlatform | null | undefined;
  type: string | null | undefined;
  text: string;
}

export const EVERY_CASE: CaseFilter = {
  status: undefined,
  platform: undefined,
  type: undefined,
  text: '',
};

const fold = (text: string): string => text.toLocaleLowerCase('tr-TR');

export const isNarrowed = (filter: CaseFilter): boolean =>
  filter.status !== undefined ||
  filter.platform !== undefined ||
  filter.type !== undefined ||
  filter.text.trim() !== '';

export function matchesFilter(item: ReportCase, filter: CaseFilter): boolean {
  const text = fold(filter.text.trim());
  return (
    (filter.status === undefined || reportCaseStatus(item) === filter.status) &&
    (filter.platform === undefined || (item.platform ?? null) === filter.platform) &&
    (filter.type === undefined || (item.testType ?? null) === filter.type) &&
    (text === '' ||
      [
        item.title,
        item.summary,
        item.expected,
        item.actual,
        item.productQuestion,
        item.resultReason,
      ].some((part) => typeof part === 'string' && fold(part).includes(text)))
  );
}
