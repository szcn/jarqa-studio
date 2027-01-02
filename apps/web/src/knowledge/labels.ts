import {
  KnowledgeBlockedReason,
  KnowledgeFilterReason,
  KnowledgePrivacyMode,
} from '@studio/contracts';
import type {
  KnowledgeAgentAccess,
  KnowledgeBankFill,
  KnowledgeBankOrigin,
  KnowledgeDocKind,
  KnowledgeDocumentStatus,
  KnowledgeErrorCode,
  KnowledgeExcludedFile,
  KnowledgeHealthStatus,
  KnowledgeLlmProfile,
  KnowledgeLogicalArea,
  KnowledgePlanCounts,
  KnowledgeQueryStatus,
  KnowledgeReflectResponse,
  KnowledgeSkipReason,
  KnowledgeSourceKind,
  KnowledgeSourceStatus,
  KnowledgeSourceOptions,
  KnowledgeSyncStatus,
  KnowledgeVerification,
  SourceContentPolicy,
} from '@studio/contracts';
import type { Tone } from '../ds';
import { t, type MessageKey } from '../i18n';

export type KnowledgeCodeDocs = KnowledgeSourceOptions['codeDocs'];

interface Label {
  labelKey: MessageKey;
}
interface StatusLabel extends Label {
  tone: Tone;
}

export const SOURCE_KIND: Record<KnowledgeSourceKind, Label> = {
  jira: { labelKey: 'knowledge.sources.type.jira' },
  confluence: { labelKey: 'knowledge.sources.type.confluence' },
  markdown: { labelKey: 'knowledge.sources.type.markdown' },
  git: { labelKey: 'knowledge.sources.type.git' },
};

export const SOURCE_STATUS: Record<KnowledgeSourceStatus, StatusLabel> = {
  ready: { labelKey: 'knowledge.sources.status.ready', tone: 'success' },
  syncing: { labelKey: 'knowledge.sources.status.syncing', tone: 'running' },
  error: { labelKey: 'knowledge.sources.status.error', tone: 'failure' },
  never_synced: { labelKey: 'knowledge.sources.status.never_synced', tone: 'neutral' },
  access_revoked: { labelKey: 'knowledge.sources.status.access_revoked', tone: 'warning' },
};

/** The Jira connection's wording, reused as it is. */
export const CONTENT_POLICY: Record<SourceContentPolicy, Label> = {
  external_model_allowed: { labelKey: 'jira.contentPolicy.external_model_allowed' },
  local_only: { labelKey: 'jira.contentPolicy.local_only' },
};

/** K-202: when a `git` source has the local model write documents from code. */
export const CODE_DOCS: Record<KnowledgeCodeDocs, Label> = {
  auto: { labelKey: 'knowledge.codeDocs.auto' },
  always: { labelKey: 'knowledge.codeDocs.always' },
  off: { labelKey: 'knowledge.codeDocs.off' },
};
export const CODE_DOCS_ORDER: readonly KnowledgeCodeDocs[] = ['auto', 'always', 'off'];

/**
 * The file a dump adapter reads inside the chosen dump directory (`JIRA_DUMP_FILE`,
 * `CONFLUENCE_DUMP_FILE` on the server). Fixed: the user never types a file name.
 */
export const DUMP_FILE: Partial<Record<KnowledgeSourceKind, string>> = {
  jira: 'jira.jsonl',
  confluence: 'confluence.jsonl',
};

export const AREAS: readonly KnowledgeLogicalArea[] = [
  'company_general',
  'business_rules',
  'architecture',
  'qa_standards',
  'historical_defects',
  'domain_knowledge',
  'verified_findings',
];

export const HINDSIGHT_HEALTH: Record<KnowledgeHealthStatus, StatusLabel> = {
  ok: { labelKey: 'knowledge.hindsight.state.ok', tone: 'success' },
  degraded: { labelKey: 'knowledge.hindsight.state.degraded', tone: 'warning' },
  down: { labelKey: 'knowledge.hindsight.state.down', tone: 'failure' },
  unknown: { labelKey: 'knowledge.hindsight.state.unknown', tone: 'neutral' },
};

/**
 * The service's state as the screen says it. Where the profile cannot be read at all
 * (`profileReadable: false`: a shared installation, or the probe is off) "not verified" is how
 * this installation always is, not something to act on: it is shown as running.
 */
export function hindsightHealth(
  status: KnowledgeHealthStatus,
  profileReadable: boolean | undefined,
): StatusLabel {
  return HINDSIGHT_HEALTH[status === 'degraded' && profileReadable === false ? 'ok' : status];
}

/** What an attached bank really holds (asked with the key). */
export const BANK_FILL: Record<KnowledgeBankFill, StatusLabel> = {
  filled: { labelKey: 'knowledge.overview.bankState.filled', tone: 'success' },
  empty: { labelKey: 'knowledge.overview.bankState.empty', tone: 'neutral' },
  missing: { labelKey: 'knowledge.overview.bankState.missing', tone: 'failure' },
  auth: { labelKey: 'knowledge.overview.bankState.auth', tone: 'failure' },
  unreachable: { labelKey: 'knowledge.overview.bankState.unreachable', tone: 'warning' },
};

export const LLM_PROFILE: Record<KnowledgeLlmProfile, Label> = {
  local: { labelKey: 'knowledge.hindsight.profile.local' },
  subscription: { labelKey: 'knowledge.hindsight.profile.subscription' },
  unknown: { labelKey: 'knowledge.hindsight.profile.unknown' },
};

export const SYNC_STATE: Record<KnowledgeSyncStatus, StatusLabel> = {
  running: { labelKey: 'knowledge.sync.state.running', tone: 'running' },
  cancelling: { labelKey: 'knowledge.sync.state.cancelling', tone: 'warning' },
  cancelled: { labelKey: 'knowledge.sync.state.cancelled', tone: 'neutral' },
  interrupted: { labelKey: 'knowledge.sync.state.interrupted', tone: 'warning' },
  failed: { labelKey: 'knowledge.sync.state.failed', tone: 'failure' },
  completed: { labelKey: 'knowledge.sync.state.completed', tone: 'success' },
};

export const DOCUMENT_STATUS: Record<KnowledgeDocumentStatus, StatusLabel> = {
  synced: { labelKey: 'knowledge.documents.status.synced', tone: 'success' },
  failed: { labelKey: 'knowledge.documents.status.failed', tone: 'failure' },
  skipped: { labelKey: 'knowledge.documents.status.skipped', tone: 'neutral' },
  deleted: { labelKey: 'knowledge.documents.status.deleted', tone: 'neutral' },
};

type PlainCount = Exclude<keyof KnowledgePlanCounts, 'skipped'>;

/** Column order of the preview counts (`skipped` is drawn from the server's total). */
export const PLAN_COUNTS: { id: PlainCount; labelKey: MessageKey }[] = [
  { id: 'new', labelKey: 'knowledge.preview.counts.new' },
  { id: 'changed', labelKey: 'knowledge.preview.counts.changed' },
  { id: 'unchanged', labelKey: 'knowledge.preview.counts.unchanged' },
  { id: 'deleted', labelKey: 'knowledge.preview.counts.deleted' },
  { id: 'deferred', labelKey: 'knowledge.preview.counts.deferred' },
  { id: 'deleteHeld', labelKey: 'knowledge.preview.counts.deleteHeld' },
];

export const SKIP_REASONS: readonly KnowledgeSkipReason[] = [
  'restricted',
  'secret',
  'excluded',
  'user_excluded',
  'binary',
  'too_large',
  'invalid',
  'duplicate',
];

const ERROR_CODES: readonly KnowledgeErrorCode[] = [
  'source_unreachable',
  'source_forbidden',
  'source_invalid',
  'item_unreadable',
  'knowledge_unavailable',
  'knowledge_auth',
  'knowledge_rate_limited',
  'knowledge_rejected',
  'knowledge_bad_response',
  'profile_not_local',
  'adapter_missing',
  'cancelled',
  'interrupted',
  'internal',
];
const isOneOf = <T extends string>(list: readonly T[], value: string): value is T =>
  (list as readonly string[]).includes(value);

/**
 * A run or document error in words. The server sends a code only (no message, so no document
 * text can ride on it); a code this build does not know is said as such, with the code.
 */
export function errorCodeText(code: string): string {
  return isOneOf(ERROR_CODES, code)
    ? t(`knowledge.errorCode.${code}`)
    : t('knowledge.errorCode.other', { code });
}

export function skipReasonText(reason: string): string {
  return isOneOf(SKIP_REASONS, reason)
    ? t(`knowledge.skipReason.${reason}`)
    : t('knowledge.skipReason.other', { code: reason });
}

/** Every reason the contract names; `t()` below fails to compile if one has no text in tr.ts. */
const BLOCKED: readonly KnowledgeBlockedReason[] = KnowledgeBlockedReason.options;

/** Why an import cannot start now (`plan.blockedBy`). */
export function blockedByText(code: string): string {
  return isOneOf(BLOCKED, code)
    ? t(`knowledge.preview.blocked.${code}`)
    : t('knowledge.preview.blocked.other', { code });
}

const FILE_ERRORS = ['invalid_frontmatter', 'empty', 'too_large', 'binary'] as const;

/** A file's validation code (`plan.files[].errors`). */
export function fileErrorText(code: string): string {
  return isOneOf(FILE_ERRORS, code)
    ? t(`knowledge.markdown.fileError.${code}`)
    : t('knowledge.markdown.fileError.other', { code });
}

export const EXCLUDED_REASON: Record<KnowledgeExcludedFile['reason'], Label> = {
  env: { labelKey: 'knowledge.markdown.excludedReason.env' },
  git: { labelKey: 'knowledge.markdown.excludedReason.git' },
  secret: { labelKey: 'knowledge.markdown.excludedReason.secret' },
  outside_allowed: { labelKey: 'knowledge.markdown.excludedReason.outside_allowed' },
  other: { labelKey: 'knowledge.markdown.excludedReason.other' },
};

/** Shared table cell classes (the report tables' recipe). */
export const cell = 'px-2.5 py-2 align-top';
export const head = 'kicker px-2.5 py-2 font-normal whitespace-nowrap';

/** A radio with its text, drawn as a chip (the environments dialog's recipe). */
export const radioLabel =
  'flex h-8 cursor-pointer items-center gap-2 rounded-sm border border-line px-2.5 text-sm text-fg-body transition-colors motion-fast hover:border-line-strong hover:bg-hover has-checked:border-line-strong has-checked:bg-raised has-checked:text-fg has-disabled:cursor-not-allowed has-disabled:text-fg-muted pointer-coarse:h-10';

/**
 * The same chip where it fills a column and its text may take two lines (a source type with the
 * reason it cannot be used, a root path): a least height instead of a fixed one, so the text
 * never leaves the chip.
 */
const tallChip =
  'min-h-8 cursor-pointer items-center gap-x-2 rounded-sm border border-line px-2.5 py-1 text-sm text-fg-body transition-colors motion-fast hover:border-line-strong hover:bg-hover has-checked:border-line-strong has-checked:bg-raised has-checked:text-fg has-disabled:cursor-not-allowed has-disabled:text-fg-muted pointer-coarse:min-h-10';
export const radioLabelTall = `flex ${tallChip}`;
/**
 * The tall chip with a note under its text (why the option cannot be picked): the note is given
 * `col-start-2`, so it starts where the text does and not under the radio.
 */
export const radioLabelNoted = `grid grid-cols-[auto_1fr] ${tallChip}`;

/* ------------------------------------------------------------ FAZ 7.4 geçit */

/** The three privacy modes, in the order the settings offer them (strictest first). */
export const PRIVACY_MODES: readonly KnowledgePrivacyMode[] = KnowledgePrivacyMode.options;

export const PRIVACY_MODE: Record<KnowledgePrivacyMode, Label & { descriptionKey: MessageKey }> = {
  full_local: {
    labelKey: 'knowledge.settings.privacyMode.full_local',
    descriptionKey: 'knowledge.settings.privacyModeBody.full_local',
  },
  company_allowed: {
    labelKey: 'knowledge.settings.privacyMode.company_allowed',
    descriptionKey: 'knowledge.settings.privacyModeBody.company_allowed',
  },
  company_and_code_derived: {
    labelKey: 'knowledge.settings.privacyMode.company_and_code_derived',
    descriptionKey: 'knowledge.settings.privacyModeBody.company_and_code_derived',
  },
};

export const AGENT_ACCESS: Record<KnowledgeAgentAccess, StatusLabel> = {
  allowed: { labelKey: 'knowledge.settings.access.allowed', tone: 'success' },
  code_derived_only: { labelKey: 'knowledge.settings.access.code_derived_only', tone: 'warning' },
  denied: { labelKey: 'knowledge.settings.access.denied', tone: 'neutral' },
};

export const BANK_ORIGIN: Record<KnowledgeBankOrigin, Label> = {
  source: { labelKey: 'knowledge.settings.origin.source' },
  attached: { labelKey: 'knowledge.settings.origin.attached' },
};

export const VERIFICATION: Record<KnowledgeVerification, StatusLabel> = {
  source: { labelKey: 'knowledge.explorer.verification.source', tone: 'success' },
  derived: { labelKey: 'knowledge.explorer.verification.derived', tone: 'warning' },
  unverified: { labelKey: 'knowledge.explorer.verification.unverified', tone: 'warning' },
};

export const DOC_KIND: Record<KnowledgeDocKind, Label> = {
  document: { labelKey: 'knowledge.explorer.docKind.document' },
  code_direct: { labelKey: 'knowledge.explorer.docKind.code_direct' },
  code_change: { labelKey: 'knowledge.explorer.docKind.code_change' },
  code_generated: { labelKey: 'knowledge.explorer.docKind.code_generated' },
};

export const QUERY_STATUS: Record<KnowledgeQueryStatus, StatusLabel> = {
  ok: { labelKey: 'knowledge.explorer.status.ok', tone: 'success' },
  partial: { labelKey: 'knowledge.explorer.status.partial', tone: 'warning' },
  empty: { labelKey: 'knowledge.explorer.status.empty', tone: 'neutral' },
  unavailable: { labelKey: 'knowledge.explorer.status.unavailable', tone: 'failure' },
  disabled: { labelKey: 'knowledge.explorer.status.disabled', tone: 'neutral' },
  denied: { labelKey: 'knowledge.explorer.status.denied', tone: 'warning' },
  budget_exhausted: { labelKey: 'knowledge.explorer.status.budget_exhausted', tone: 'warning' },
};

export type KnowledgeReflectStatus = KnowledgeReflectResponse['status'];

export const REFLECT_STATUS: Record<KnowledgeReflectStatus, StatusLabel> = {
  ok: { labelKey: 'knowledge.explorer.synthStatus.ok', tone: 'success' },
  abstained: { labelKey: 'knowledge.explorer.synthStatus.abstained', tone: 'neutral' },
  unavailable: { labelKey: 'knowledge.explorer.synthStatus.unavailable', tone: 'failure' },
  llm_busy: { labelKey: 'knowledge.explorer.synthStatus.llm_busy', tone: 'warning' },
  refused: { labelKey: 'knowledge.explorer.synthStatus.refused', tone: 'warning' },
  disabled: { labelKey: 'knowledge.explorer.synthStatus.disabled', tone: 'neutral' },
  no_llm: { labelKey: 'knowledge.explorer.synthStatus.no_llm', tone: 'neutral' },
};

const FILTER_REASONS: readonly KnowledgeFilterReason[] = KnowledgeFilterReason.options;

/** Why the gateway filtered facts out before any model saw them (counts only). */
export function filterReasonText(reason: string): string {
  return isOneOf(FILTER_REASONS, reason)
    ? t(`knowledge.explorer.filterReason.${reason}`)
    : t('knowledge.explorer.filterReason.other', { code: reason });
}
