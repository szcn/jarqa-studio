import {
  KnowledgeErrorCode,
  KnowledgeLogicalArea,
  KnowledgePrivacyMode,
  TaskType,
  type KnowledgeActivity,
  type KnowledgeBasis,
  type KnowledgeDocKind,
  type KnowledgePrivacyState,
  type KnowledgeSourceKind,
  type KnowledgeStage,
  type KnowledgeStageStatus,
  type KnowledgeVerification,
} from '@studio/contracts';
import type { Tone } from '../../../ds';
import { t, type MessageKey } from '../../../i18n';
import { formatNumber } from '../../../lib/format';

/*
 * FAZ 7.4: the words of company knowledge outside the Bilgi screen (Skill Mode, the skill page,
 * the `knowledge_sources` panel, the test plan). Every value is the server's; this only names it.
 */

/** Strictest first, as the settings offer them. */
export const PRIVACY_MODES: readonly KnowledgePrivacyMode[] = [
  'full_local',
  'company_allowed',
  'company_and_code_derived',
];

export const AREAS: readonly KnowledgeLogicalArea[] = [
  'company_general',
  'business_rules',
  'architecture',
  'qa_standards',
  'historical_defects',
  'domain_knowledge',
  'verified_findings',
];

export const privacyModeLabel = (mode: KnowledgePrivacyMode) =>
  t(`knowledgeContext.privacy.mode.${mode}`);
export const privacyModeBody = (mode: KnowledgePrivacyMode) =>
  t(`knowledgeContext.privacy.modeBody.${mode}`);
export const areaLabel = (area: KnowledgeLogicalArea) => t(`knowledgeContext.area.${area}`);
export const stageLabel = (stage: KnowledgeStage) => t(`knowledgeContext.stage.${stage}`);
/**
 * Stage codes (#394): the server writes a code for a stage (`KnowledgeActivity.code`, an open
 * string). Every code the server writes has words here; a code this build does not know is
 * shown as the server sent it, marked as a code. What each stage's code can be:
 * - task_understanding: the task type (`TaskType`)
 * - domain_identification: the area (`KnowledgeLogicalArea`) or `general`
 * - knowledge_requirement: `disabled`, `not_needed`, a task type, `graph_briefing`,
 *   `graph_not_requested`
 * - permission_filtering: the privacy mode (`KnowledgePrivacyMode`), `privacy_full_local`,
 *   `cancelled`, or a knowledge error code (`KnowledgeErrorCode`, e.g. Hindsight down)
 * - source_verification: `found`, `none_found`
 */
export const STAGE_CODES = [
  'general',
  'disabled',
  'not_needed',
  'graph_briefing',
  'graph_not_requested',
  'privacy_full_local',
  'found',
  'none_found',
] as const;
type StageCode = (typeof STAGE_CODES)[number];
const isStageCode = (code: string): code is StageCode =>
  (STAGE_CODES as readonly string[]).includes(code);

export function stageCodeLabel(code: string): string {
  if (isStageCode(code)) return t(`knowledgeContext.stageCode.${code}`);
  if (KnowledgeErrorCode.safeParse(code).success)
    return t(`knowledge.errorCode.${code as KnowledgeErrorCode}`);
  if (TaskType.safeParse(code).success) return t(`agents.taskType.${code as TaskType}`);
  if (KnowledgeLogicalArea.safeParse(code).success) return areaLabel(code as KnowledgeLogicalArea);
  if (KnowledgePrivacyMode.safeParse(code).success)
    return privacyModeLabel(code as KnowledgePrivacyMode);
  return t('knowledgeContext.stageCode.unknown', { code });
}

export const docKindLabel = (kind: KnowledgeDocKind) => t(`knowledgeContext.docKind.${kind}`);
export const sourceKindLabel = (kind: KnowledgeSourceKind) =>
  t(`knowledgeContext.sourceKind.${kind}`);

/** Where the mode in force came from, in words (the skills that chose it named). */
export function privacySourceText(privacy: KnowledgePrivacyState): string {
  if (privacy.source === 'skill')
    return t('knowledgeContext.privacy.source.skill', { skills: privacy.skills.join(', ') });
  return t(`knowledgeContext.privacy.source.${privacy.source}`);
}

export const STAGE_STATUS: Record<KnowledgeStageStatus, { labelKey: MessageKey; tone: Tone }> = {
  started: { labelKey: 'knowledgeContext.stageStatus.started', tone: 'running' },
  completed: { labelKey: 'knowledgeContext.stageStatus.completed', tone: 'success' },
  skipped: { labelKey: 'knowledgeContext.stageStatus.skipped', tone: 'neutral' },
  failed: { labelKey: 'knowledgeContext.stageStatus.failed', tone: 'failure' },
};

/**
 * A stage's status in words: a stage skipped because the asker went away (`cancelled`, K-240) is
 * said to be cancelled, not merely skipped (and never "unavailable").
 */
export function stageStatusLabel(activity: Pick<KnowledgeActivity, 'status' | 'code'>): string {
  if (activity.status === 'skipped' && activity.code === 'cancelled')
    return t('knowledgeContext.stageStatus.cancelled');
  return t(STAGE_STATUS[activity.status].labelKey);
}

/**
 * A stage's numbers. `terms` (#344) is the one count of `domain_identification` (its `documents`
 * is 0 there): "terim N"; any other stage says facts, documents and filtered.
 */
export function stageCountsText(counts: NonNullable<KnowledgeActivity['counts']>): string {
  if (counts.terms !== undefined)
    return t('knowledgeContext.panel.terms', { terms: formatNumber(counts.terms) });
  // K-394: a bank stage still on its way says how far it is.
  if (counts.banksDone !== undefined && counts.banksTotal !== undefined)
    return t('knowledgeContext.panel.banksProgress', {
      done: formatNumber(counts.banksDone),
      total: formatNumber(counts.banksTotal),
    });
  return t('knowledgeContext.panel.counts', {
    facts: formatNumber(counts.facts),
    documents: formatNumber(counts.documents),
    filtered: formatNumber(counts.filtered),
  });
}

/**
 * K-226: only `source` is a basis a scenario may be designed on; code alone is not a business
 * rule and unverified knowledge is not an assertion.
 */
export const BASIS: Record<KnowledgeBasis, { labelKey: MessageKey; tone: Tone }> = {
  none: { labelKey: 'knowledgeContext.basis.none', tone: 'neutral' },
  source: { labelKey: 'knowledgeContext.basis.source', tone: 'success' },
  code_only: { labelKey: 'knowledgeContext.basis.code_only', tone: 'warning' },
  unverified_only: { labelKey: 'knowledgeContext.basis.unverified_only', tone: 'warning' },
};

export const VERIFICATION: Record<KnowledgeVerification, { labelKey: MessageKey; tone: Tone }> = {
  source: { labelKey: 'knowledgeContext.verification.source', tone: 'success' },
  derived: { labelKey: 'knowledgeContext.verification.derived', tone: 'warning' },
  unverified: { labelKey: 'knowledgeContext.verification.unverified', tone: 'warning' },
};
