import {
  knowledgeRolePriority,
  KNOWLEDGE_SOURCE_ROLE_PRIORITY,
  type GraphKnowledgeBriefing,
  type KnowledgeRecordStatus,
  type KnowledgeSourceRole,
  type KnowledgeUncertainty,
} from '@studio/contracts';
import { Badge, type Tone } from '../../../ds';
import { t, type MessageKey } from '../../../i18n';
import { cx } from '../../../lib/cx';
import { formatNumber } from '../../../lib/format';
import { Section } from '../parts';

/*
 * FAZ 8 §9 (W6): the role of a knowledge source and the uncertainties between sources. The
 * server writes both (package D: `KnowledgePlanSource.role`, `TestPlan.knowledgeUncertainties`,
 * `TaskGraph.knowledge`); this only names them. Roles are kept apart on purpose: a historical
 * defect is not a defect that is still open, and an AI suggestion is not a verification.
 */

/**
 * Strongest first. Only the two roles that are never an expected behaviour are marked; no role
 * is drawn in the success tone (a source is not a passed test).
 */
const ROLE_TONE: Record<KnowledgeSourceRole, Tone> = {
  acceptance_criteria: 'neutral',
  business_rule: 'neutral',
  technical_contract: 'neutral',
  technical_doc: 'neutral',
  historical_defect: 'warning',
  qa_learning: 'neutral',
  ai_suggestion: 'ai',
};

const ROLE_HINT: Partial<Record<KnowledgeSourceRole, MessageKey>> = {
  historical_defect: 'knowledgeRoles.hint.historical_defect',
  ai_suggestion: 'knowledgeRoles.hint.ai_suggestion',
};

export const roleLabel = (role: KnowledgeSourceRole) => t(`knowledgeRoles.role.${role}`);

/** The role as a badge; a record written before FAZ 8 has none and shows nothing. */
export function RoleBadge({ role }: { role: KnowledgeSourceRole | undefined }) {
  if (role === undefined) return null;
  const hint = ROLE_HINT[role];
  return (
    <span
      data-testid="knowledge-role"
      data-role={role}
      title={hint === undefined ? undefined : t(hint)}
      className="inline-flex items-center"
    >
      <Badge tone={ROLE_TONE[role]}>{roleLabel(role)}</Badge>
    </span>
  );
}

const RECORD_STATUS_TONE: Record<KnowledgeRecordStatus, Tone> = {
  open: 'neutral',
  resolved: 'success',
  obsolete: 'warning',
};

/** The record's state at its source (paket D, K-255); nothing when the server does not know. */
export function RecordStatusBadge({
  status,
}: {
  status: KnowledgeRecordStatus | null | undefined;
}) {
  if (status === null || status === undefined) return null;
  return (
    <span
      data-testid="knowledge-record-status"
      data-record-status={status}
      title={t('knowledgeRoles.recordStatus.hint')}
      className="inline-flex items-center"
    >
      <Badge tone={RECORD_STATUS_TONE[status]}>{t(`knowledgeRoles.recordStatus.${status}`)}</Badge>
    </span>
  );
}

/**
 * Sources in the §9 priority order (`KNOWLEDGE_SOURCE_ROLE_PRIORITY`), the server's order kept
 * within a role; a source without a role comes last.
 */
export function sortByRole<T extends { role?: KnowledgeSourceRole }>(items: readonly T[]): T[] {
  const rank = (item: T) =>
    item.role === undefined
      ? KNOWLEDGE_SOURCE_ROLE_PRIORITY.length + 1
      : knowledgeRolePriority(item.role);
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => rank(a.item) - rank(b.item) || a.index - b.index)
    .map(({ item }) => item);
}

const UNCERTAINTY_TONE: Record<KnowledgeUncertainty['kind'], Tone> = {
  conflict: 'failure',
  stale: 'warning',
  unverified_only: 'warning',
  historical_only: 'warning',
  code_only: 'warning',
};

/**
 * Paket D writes a conflict between what the code does and a business rule with this prefix:
 * the code's behaviour is not the expected behaviour, so it gets a mark of its own.
 */
const CODE_VS_RULE = 'Kod ↔ iş kuralı:';
const isCodeVsRule = (item: KnowledgeUncertainty) =>
  item.kind === 'conflict' && (item.note ?? '').startsWith(CODE_VS_RULE);

/** The uncertainties the server found between sources: kind, the labels it concerns, its note. */
export function KnowledgeUncertainties({
  items,
  level = 4,
}: {
  items: readonly KnowledgeUncertainty[];
  level?: 3 | 4;
}) {
  if (items.length === 0) return null;
  return (
    <Section title={t('knowledgeRoles.uncertainties.title')} count={items.length} level={level}>
      <ul className="flex flex-col gap-1.5" data-testid="knowledge-uncertainties">
        {items.map((item, index) => (
          <li
            key={`${index}:${item.kind}:${item.labels.join(',')}`}
            data-testid="knowledge-uncertainty"
            data-kind={item.kind}
            data-code-vs-rule={isCodeVsRule(item) ? 'true' : undefined}
            className={cx(
              'flex min-w-0 flex-col gap-1 rounded-sm border px-3 py-2',
              item.kind === 'conflict' ? 'border-failure bg-failure-soft' : 'border-line bg-panel',
            )}
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Badge tone={UNCERTAINTY_TONE[item.kind]}>
                {t(`knowledgeRoles.uncertainties.kind.${item.kind}`)}
              </Badge>
              {isCodeVsRule(item) ? (
                <Badge tone="failure">{t('knowledgeRoles.uncertainties.codeVsRule')}</Badge>
              ) : null}
              <span className="font-mono text-xs break-all text-fg-muted">
                {item.labels.join(', ')}
              </span>
            </div>
            {item.note === null ? null : (
              <p className="text-sm break-words text-fg-body">{item.note}</p>
            )}
          </li>
        ))}
      </ul>
      <p className="text-xs text-fg-muted">{t('knowledgeRoles.uncertainties.note')}</p>
    </Section>
  );
}

/**
 * §9 one retrieval at the start of a task graph (`TaskGraph.knowledge`): status, counts and the
 * documents per role. For the graph panels (W1) to mount; numbers only.
 */
export function KnowledgeBriefingSummary({ briefing }: { briefing: GraphKnowledgeBriefing }) {
  const roles = KNOWLEDGE_SOURCE_ROLE_PRIORITY.filter(
    (role) => briefing.byRole[role] !== undefined,
  );
  return (
    <section
      className="flex min-w-0 flex-col gap-1.5"
      data-testid="knowledge-briefing"
      data-status={briefing.status}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-medium text-fg-secondary">
          {t('knowledgeRoles.briefing.title')}
        </span>
        <Badge tone={briefing.status === 'ready' ? 'neutral' : 'warning'}>
          {t(`knowledgeRoles.briefing.status.${briefing.status}`)}
        </Badge>
      </div>
      <p className="text-xs text-fg-secondary">
        {t('knowledgeRoles.briefing.counts', {
          queries: formatNumber(briefing.queries),
          documents: formatNumber(briefing.documents),
          uncertainties: formatNumber(briefing.uncertainties),
          reused: formatNumber(briefing.reusedByTasks),
        })}
      </p>
      {roles.length === 0 ? null : (
        <ul className="flex flex-wrap gap-1.5">
          {roles.map((role) => (
            <li key={role} data-role={role} className="inline-flex items-center gap-1 text-xs">
              <RoleBadge role={role} />
              <span className="font-mono text-fg-body">{formatNumber(briefing.byRole[role]!)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
