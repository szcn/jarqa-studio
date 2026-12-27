import type {
  ReportCaseCategory,
  ReportVerdict,
  ReportWarning,
  RequirementStatus,
} from '@studio/contracts';
import type { Tone } from '../ds';
import type { MessageKey } from '../i18n';

/**
 * How the report's enumerations are worded and toned. One table per enumeration, every value
 * listed: a value the server adds later fails the type check here instead of showing nothing.
 */
export interface Label {
  tone: Tone;
  labelKey: MessageKey;
}

/** The overall verdict. Only `passed` is ever green; only `failed` is the failure tone. */
export const VERDICT: Record<ReportVerdict, Label> = {
  in_progress: { tone: 'running', labelKey: 'report.verdict.overall.in_progress' },
  passed: { tone: 'success', labelKey: 'report.verdict.overall.passed' },
  failed: { tone: 'failure', labelKey: 'report.verdict.overall.failed' },
  blocked: { tone: 'warning', labelKey: 'report.verdict.overall.blocked' },
  inconclusive: { tone: 'warning', labelKey: 'report.verdict.overall.inconclusive' },
  technical_error: { tone: 'warning', labelKey: 'report.verdict.overall.technical_error' },
  cancelled: { tone: 'neutral', labelKey: 'report.verdict.overall.cancelled' },
  no_tests: { tone: 'warning', labelKey: 'report.verdict.overall.no_tests' },
};

/**
 * The class of a test in the report. Only `product_defect` is called a product defect and
 * carries the failure tone; a technical failure and a withdrawn test never do.
 */
export const CASE_CATEGORY: Record<ReportCaseCategory, Label> = {
  passed: { tone: 'success', labelKey: 'report.category.passed' },
  product_defect: { tone: 'failure', labelKey: 'report.category.product_defect' },
  unverified_failure: { tone: 'warning', labelKey: 'report.category.unverified_failure' },
  flaky: { tone: 'warning', labelKey: 'report.category.flaky' },
  test_error: { tone: 'neutral', labelKey: 'report.category.test_error' },
  technical: { tone: 'warning', labelKey: 'report.category.technical' },
  blocked: { tone: 'warning', labelKey: 'report.category.blocked' },
  skipped: { tone: 'neutral', labelKey: 'report.category.skipped' },
  inconclusive: { tone: 'neutral', labelKey: 'report.category.inconclusive' },
  cancelled: { tone: 'neutral', labelKey: 'report.category.cancelled' },
  open: { tone: 'neutral', labelKey: 'report.category.open' },
};

export const REQUIREMENT_STATUS: Record<RequirementStatus, Label> = {
  verified: { tone: 'success', labelKey: 'report.trace.status.verified' },
  failed: { tone: 'failure', labelKey: 'report.trace.status.failed' },
  executed_unverified: { tone: 'warning', labelKey: 'report.trace.status.executed_unverified' },
  planned_not_run: { tone: 'warning', labelKey: 'report.trace.status.planned_not_run' },
  not_covered: { tone: 'neutral', labelKey: 'report.trace.status.not_covered' },
};

/** The order the requirement groups are shown in: what was measured first, the gaps after. */
export const REQUIREMENT_ORDER: readonly RequirementStatus[] = [
  'verified',
  'failed',
  'executed_unverified',
  'planned_not_run',
  'not_covered',
];

/** The title of each warning the server can raise; its own message is shown below the title. */
export const WARNING_TITLE: Record<ReportWarning['code'], MessageKey> = {
  no_tests: 'report.warning.no_tests',
  unfinished_tests: 'report.warning.unfinished_tests',
  snapshot_absent: 'report.warning.snapshot_absent',
  definition_not_recorded: 'report.warning.definition_not_recorded',
  definition_unavailable: 'report.warning.definition_unavailable',
  definition_changed: 'report.warning.definition_changed',
  plan_absent: 'report.warning.plan_absent',
  evidence_missing: 'report.warning.evidence_missing',
  evidence_sensitive: 'report.warning.evidence_sensitive',
  evidence_oversized: 'report.warning.evidence_oversized',
  missing_required_check: 'report.warning.missing_required_check',
  insufficient_evidence: 'report.warning.insufficient_evidence',
  unlinked_cases: 'report.warning.unlinked_cases',
  unknown_plan_reference: 'report.warning.unknown_plan_reference',
  run_not_final: 'report.warning.run_not_final',
};

/**
 * Warnings that say the numbers must not be read as "everything passed" are announced; the
 * rest (what the record does not hold, what an export leaves out) are plain notes.
 */
export const WARNING_TONE: Record<ReportWarning['code'], 'warning' | 'info'> = {
  no_tests: 'warning',
  unfinished_tests: 'warning',
  missing_required_check: 'warning',
  insufficient_evidence: 'warning',
  evidence_missing: 'warning',
  run_not_final: 'warning',
  definition_unavailable: 'warning',
  definition_changed: 'info',
  definition_not_recorded: 'info',
  snapshot_absent: 'info',
  plan_absent: 'info',
  evidence_sensitive: 'info',
  evidence_oversized: 'info',
  unlinked_cases: 'info',
  unknown_plan_reference: 'info',
};
