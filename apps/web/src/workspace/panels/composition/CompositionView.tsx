import type {
  ComposedRule,
  ComposedSkill,
  CompositionStageRecord,
  CompositionStatus,
  PinnedSkill,
  ResolveConflictRequest,
  RuleConflict,
  RuleProvenance,
} from '@studio/contracts';
import { useState } from 'react';
import { ApiClientError } from '../../../api/client';
import { compositionsApi } from '../../../api/compositions';
import { conflictKind } from '../../../api/conflict';
import { definitionKeys, useComposition } from '../../../api/definitionQueries';
import { useTaskGraph } from '../../../api/graphs';
import { queryClient } from '../../../api/queries';
import { useMayWriteShared } from '../../../deploy/useDeploymentFacts';
import { Badge, Button, StatusIndicator, type Tone } from '../../../ds';
import { t } from '../../../i18n';
import { formatTime } from '../../../lib/format';
import { errorText, Muted, PanelLoading, Section } from '../parts';
import { PinnedSkillBadge } from './PinnedSkillBadge';
import { RuleApplicability } from './RuleApplicability';
import { StandardProposals } from './StandardProposals';

/*
 * The composition of a task-specific skill (FAZ 8 §7), as the server recorded it: every rule
 * with where it came from, what was merged into it, the conflicts the user decides, the steps
 * that cannot be applied here and the mandatory checks. Everything shown is read from the
 * `ComposedSkill` record; nothing is inferred on the client. The only write is a conflict
 * decision; saving the skill to the library is the draft's own save (K-146).
 */

const STATUS_TONE: Record<CompositionStatus, Tone> = {
  running: 'running',
  needs_resolution: 'warning',
  ready: 'success',
  failed: 'failure',
  cancelled: 'neutral',
};

const STAGE_TONE: Record<CompositionStageRecord['status'], Tone> = {
  pending: 'neutral',
  running: 'running',
  done: 'success',
  skipped: 'neutral',
  failed: 'failure',
};

/** Stage codes this build has words for (#394); any other is shown as a code. */
const STAGE_CODES = [
  'mandatory_rule_missing',
  'issues_found',
  'knowledge_disabled',
  'knowledge_unavailable',
  'no_documents',
  'no_candidates',
  'not_permitted',
  'not_reached',
  'budget_exhausted',
  'provider_error',
  'provider_unavailable',
  'agent_unusable',
  'invalid_submission',
  'no_submission',
  'cancelled',
  'interrupted',
] as const;
type StageCode = (typeof STAGE_CODES)[number];

export function stageCodeText(code: string): string {
  return (STAGE_CODES as readonly string[]).includes(code)
    ? t(`composition.stages.code.${code as StageCode}`)
    : t('composition.stages.code.unknown', { code });
}

/** One source of a rule in words. Knowledge comes with its role: a past defect is not a rule. */
export function sourceText(source: RuleProvenance): string {
  switch (source.kind) {
    case 'skill':
      return source.stepIndex === null
        ? t('composition.source.skill', { name: source.name, revision: source.revision })
        : t('composition.source.skillStep', {
            name: source.name,
            revision: source.revision,
            step: source.stepIndex + 1,
          });
    case 'knowledge':
      return t('composition.source.knowledge', {
        label: source.label,
        role: t(`composition.role.${source.role}`),
        verification: t(`knowledge.explorer.verification.${source.verification}`),
      });
    case 'jira':
      return t('composition.source.jira', { criterion: source.criterionId });
    case 'user':
      return t('composition.source.user');
    case 'agent':
      return t('composition.source.agent', { agent: source.agentId });
  }
}

/** Reads the composition and shows it; used inside a skill draft and on its own. */
export function CompositionSection({ compositionId }: { compositionId: string }) {
  const query = useComposition(compositionId);
  if (query.data) return <CompositionView composition={query.data} />;
  if (query.isError) {
    return (
      <div
        role="alert"
        data-testid="composition-error"
        className="flex flex-wrap items-center gap-2 rounded-sm border border-line bg-failure-soft px-3 py-2 text-sm text-fg-body"
      >
        <span>
          {t('composition.errors.load')} {errorText(query.error)}
        </span>
        <Button size="sm" onClick={() => void query.refetch()}>
          {t('errors.tryAgain')}
        </Button>
      </div>
    );
  }
  return <PanelLoading />;
}

export function CompositionView({ composition }: { composition: ComposedSkill }) {
  const { counts, rules } = composition;
  const byId = new Map(rules.map((rule) => [rule.id, rule]));
  const accepted = acceptedUnresolvedIds(composition);
  const decidable = composition.status !== 'failed' && composition.status !== 'cancelled';
  const notApplicable = rules.filter((rule) => rule.applicability.status === 'not_applicable');
  const merged = rules.filter((rule) => rule.mergedFrom.length > 0);
  const headingId = `composition-${composition.id}-heading`;
  // K-433: saving to the library is not a Test mühendisi's to do; they are not told to.
  const maySave = useMayWriteShared();

  return (
    <section
      data-testid="composition"
      data-composition-id={composition.id}
      data-status={composition.status}
      data-revision={composition.revision}
      aria-labelledby={headingId}
      className="flex min-w-0 flex-col gap-4 rounded-md border border-line bg-panel p-3"
    >
      <header className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <h4 id={headingId} className="text-sm font-semibold text-fg">
            {t('composition.heading')}
          </h4>
          <Badge tone={STATUS_TONE[composition.status]}>
            {t(`composition.status.${composition.status}`)}
          </Badge>
        </div>
        <p className="text-xs text-fg-secondary">
          {t('composition.target', { name: composition.targetName })}
        </p>
        <p data-testid="composition-counts" className="font-mono text-xs text-fg-muted">
          {t('composition.counts', {
            rules: counts.rules,
            merged: counts.merged,
            mandatory: counts.mandatory,
            notApplicable: counts.notApplicable,
            conflicts: counts.conflicts,
          })}
        </p>
        <p data-testid="composition-library" className="text-xs text-fg-secondary">
          {composition.savedRevision === null
            ? composition.draftId === null
              ? t('composition.noDraft')
              : t(maySave ? 'composition.notSaved' : 'roles.compositionNotSaved')
            : t('composition.saved', { revision: composition.savedRevision })}
        </p>
      </header>

      <Stages stages={composition.stages} />
      <Proposed composition={composition} />
      <PinnedVersions composition={composition} />
      <MandatoryChecks composition={composition} />

      {composition.conflicts.length > 0 ? (
        <Section title={t('composition.conflicts.heading')} count={composition.conflicts.length}>
          <ul className="flex flex-col gap-2" data-testid="composition-conflicts">
            {composition.conflicts.map((conflict) => (
              <ConflictCard
                key={conflict.id}
                composition={composition}
                conflict={conflict}
                rules={byId}
                decidable={decidable}
                accepted={accepted.has(conflict.id)}
              />
            ))}
          </ul>
        </Section>
      ) : null}

      {notApplicable.length > 0 ? (
        <Section title={t('composition.notApplicable.heading')} count={notApplicable.length}>
          <ul className="flex flex-col gap-1" data-testid="composition-not-applicable">
            {notApplicable.map((rule) =>
              rule.applicability.status === 'not_applicable' ? (
                <li
                  key={rule.id}
                  data-rule-id={rule.id}
                  className="flex flex-col gap-0.5 rounded-sm border border-line-subtle px-2 py-1.5"
                >
                  <span className="flex flex-wrap items-center gap-2 text-sm text-fg-body">
                    <span className="font-mono text-xs text-fg-muted">{rule.id}</span>
                    <Badge tone="warning">
                      {t(`composition.notApplicable.code.${rule.applicability.code}`)}
                    </Badge>
                    <span className="break-words">{rule.text}</span>
                  </span>
                  {rule.applicability.detail === '' ? null : (
                    <span className="text-xs break-words text-fg-secondary">
                      {rule.applicability.detail}
                    </span>
                  )}
                </li>
              ) : null,
            )}
          </ul>
        </Section>
      ) : null}

      {merged.length > 0 ? (
        <Section title={t('composition.rules.mergedHeading')} count={counts.merged}>
          <ul className="flex flex-col gap-1 text-sm text-fg-body" data-testid="composition-merged">
            {merged.map((rule) => (
              <li key={rule.id} data-rule-id={rule.id} className="break-words">
                <span className="font-mono text-xs text-fg-muted">{rule.id}</span>{' '}
                {t('composition.rules.merged', { ids: rule.mergedFrom.join(', ') })}
              </li>
            ))}
          </ul>
        </Section>
      ) : null}

      {composition.status === 'ready' ? <StandardProposals composition={composition} /> : null}

      <Section title={t('composition.rules.heading')} count={rules.length}>
        {rules.length === 0 ? (
          <Muted>{t('composition.rules.none')}</Muted>
        ) : (
          <ol className="flex flex-col gap-2" data-testid="composition-rules">
            {rules.map((rule) => (
              <RuleItem
                key={rule.id}
                rule={rule}
                conflicts={composition.conflicts}
                accepted={accepted}
                composition={
                  (composition.status === 'ready' || composition.status === 'needs_resolution') &&
                  composition.draftId !== null
                    ? composition
                    : null
                }
              />
            ))}
          </ol>
        )}
      </Section>
    </section>
  );
}

function Stages({ stages }: { stages: readonly CompositionStageRecord[] }) {
  if (stages.length === 0) return null;
  return (
    <ol
      aria-label={t('composition.stages.label')}
      data-testid="composition-stages"
      className="flex flex-wrap gap-x-3 gap-y-1"
    >
      {stages.map((stage) => (
        <li
          key={stage.stage}
          data-stage={stage.stage}
          data-status={stage.status}
          data-code={stage.code ?? undefined}
        >
          <StatusIndicator
            tone={STAGE_TONE[stage.status]}
            label={`${t(`composition.stages.name.${stage.stage}`)}: ${t(
              `composition.stages.status.${stage.status}`,
            )}${stage.code === null ? '' : ` (${stageCodeText(stage.code)})`}`}
          />
        </li>
      ))}
    </ol>
  );
}

/**
 * The versions the graph tasks of this composition pinned when they started (`GraphTask
 * .pinnedSkills`). A task that has not started has pinned nothing yet; that is said, not drawn.
 */
function PinnedVersions({ composition }: { composition: ComposedSkill }) {
  const graph = useTaskGraph(composition.graphId);
  const title = t('composition.pinned.heading');
  if (composition.graphId === null) {
    return (
      <Section title={title}>
        <Muted>{t('composition.pinned.noGraph')}</Muted>
      </Section>
    );
  }
  if (graph.isError) {
    return (
      <Section title={title}>
        <Muted>{t('composition.pinned.loadError')}</Muted>
      </Section>
    );
  }
  if (!graph.data) return null;

  const pins: { task: string; pin: PinnedSkill }[] = graph.data.tasks
    .filter((task) => task.compositionId === composition.id || task.id === composition.graphTaskId)
    .flatMap((task) => task.pinnedSkills.map((pin) => ({ task: task.id, pin })));
  const own = pins.find(
    ({ pin }) => pin.source === 'draft' && pin.draftId === composition.draftId,
  )?.pin;
  const behind =
    own !== undefined &&
    own.source === 'draft' &&
    composition.draftIteration !== null &&
    own.iteration < composition.draftIteration;

  return (
    <Section title={title}>
      {pins.length === 0 ? (
        <Muted>{t('composition.pinned.notStarted')}</Muted>
      ) : (
        <ul className="flex flex-wrap gap-2" data-testid="composition-pins">
          {pins.map(({ task, pin }, index) => (
            <li key={`${task}:${index}`} className="flex items-center gap-1 text-xs text-fg-muted">
              <PinnedSkillBadge pin={pin} />
              <span>{t('composition.pinned.task', { task })}</span>
            </li>
          ))}
        </ul>
      )}
      {behind ? (
        <p data-testid="composition-pin-behind" className="text-xs text-fg-secondary">
          {t('composition.pinned.behind', { n: composition.draftIteration ?? '' })}
        </p>
      ) : null}
    </Section>
  );
}

/**
 * #421 (K-290): the agent's composition arrived on a draft the user had edited, so it waits as
 * a proposal (accepted or rejected in the draft's proposals) and the composition stays
 * `needs_resolution`. Its rules are shown here as proposed, apart from the draft's own.
 */
function Proposed({ composition }: { composition: ComposedSkill }) {
  const proposed = composition.proposed ?? null;
  if (proposed === null) return null;
  return (
    <Section title={t('composition.proposed.heading')} count={proposed.rules.length}>
      <div
        className="flex min-w-0 flex-col gap-2"
        data-testid="composition-proposed"
        data-proposal-id={proposed.proposalId}
      >
        <p className="text-xs text-fg-secondary" data-testid="composition-proposed-waiting">
          {t('composition.proposed.waiting')}
        </p>
        <p className="text-xs text-fg-muted">
          {t('composition.proposed.target', { name: proposed.targetName })}
          {proposed.conflicts.length > 0
            ? ` · ${t('composition.proposed.conflicts', { n: proposed.conflicts.length })}`
            : null}
        </p>
        <ol className="flex flex-col gap-2">
          {proposed.rules.map((rule) => (
            <RuleItem key={rule.id} rule={rule} />
          ))}
        </ol>
      </div>
    </Section>
  );
}

function MandatoryChecks({ composition }: { composition: ComposedSkill }) {
  const { quality } = composition;
  const mandatory = composition.rules.filter((rule) => rule.mandatory);
  return (
    <Section title={t('composition.quality.heading')}>
      {quality === null ? (
        <Muted>{t('composition.quality.none')}</Muted>
      ) : (
        <div className="flex flex-col gap-1" data-testid="composition-quality">
          <StatusIndicator
            data-testid="composition-mandatory"
            tone={
              quality.mandatory.preserved === quality.mandatory.total &&
              quality.mandatory.missing.length === 0
                ? 'success'
                : 'failure'
            }
            label={t('composition.quality.mandatory', {
              preserved: quality.mandatory.preserved,
              total: quality.mandatory.total,
            })}
          />
          {quality.mandatory.missing.length > 0 ? (
            <div className="flex flex-col gap-1">
              <span className="text-xs text-fg-secondary">
                {t('composition.quality.missingHeading')}
              </span>
              <ul
                data-testid="composition-missing"
                className="flex list-disc flex-col gap-0.5 pl-5 text-sm text-fg-body"
              >
                {quality.mandatory.missing.map((step) => (
                  <li key={`${step.name}@${step.revision}:${step.stepIndex}`}>
                    {t('composition.quality.missingStep', {
                      name: step.name,
                      revision: step.revision,
                      step: step.stepIndex + 1,
                      title: step.title,
                    })}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {(quality.mandatory.missingRules ?? []).length > 0 ? (
            <div className="flex flex-col gap-1">
              <span className="text-xs text-fg-secondary">
                {t('composition.quality.missingRules')}
              </span>
              <ul
                data-testid="composition-missing-rules"
                className="flex list-disc flex-col gap-0.5 pl-5 text-sm text-fg-body"
              >
                {(quality.mandatory.missingRules ?? []).map((id) => (
                  <li key={id} data-rule-id={id} className="break-words">
                    <span className="font-mono text-xs text-fg-muted">{id}</span>{' '}
                    {composition.rules.find((rule) => rule.id === id)?.text ?? ''}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <StatusIndicator
            tone={quality.unsourcedRules === 0 ? 'success' : 'warning'}
            label={t('composition.quality.unsourced', { n: quality.unsourcedRules })}
          />
          <StatusIndicator
            tone={quality.unresolvedConflicts === 0 ? 'success' : 'warning'}
            label={t('composition.quality.unresolved', { n: quality.unresolvedConflicts })}
          />
          <StatusIndicator
            tone="neutral"
            label={t('composition.quality.notApplicable', { n: quality.notApplicable })}
          />
          <StatusIndicator
            tone={quality.draftValid ? 'success' : 'failure'}
            label={
              quality.draftValid
                ? t('composition.quality.draftValid')
                : t('composition.quality.draftInvalid', { n: quality.issueCount })
            }
          />
        </div>
      )}
      {mandatory.length > 0 ? (
        <ul
          data-testid="composition-mandatory-rules"
          aria-label={t('composition.quality.mandatoryRules')}
          className="flex flex-col gap-0.5 text-sm text-fg-body"
        >
          {mandatory.map((rule) => (
            <li key={rule.id} data-rule-id={rule.id} className="break-words">
              <span className="font-mono text-xs text-fg-muted">{rule.id}</span> {rule.text}
            </li>
          ))}
        </ul>
      ) : null}
    </Section>
  );
}

/** `composition` given: the user may change where the rule applies (§7 customization). */
const NO_IDS: ReadonlySet<string> = new Set();

/**
 * #437 (K-311): conflicts the user accepted unresolved when saving the draft
 * (`accept_unresolved_conflict`). They stay `unresolved` on the server, but are no longer waiting
 * for a decision: the panel shows them as accepted, not as open.
 */
export function acceptedUnresolvedIds(
  composition: Pick<ComposedSkill, 'customizations' | 'conflicts'>,
): Set<string> {
  const unresolved = new Set(
    composition.conflicts
      .filter((conflict) => conflict.resolution.status === 'unresolved')
      .map((conflict) => conflict.id),
  );
  return new Set(
    composition.customizations.flatMap((record) =>
      record.op === 'accept_unresolved_conflict' &&
      typeof record.conflictId === 'string' &&
      unresolved.has(record.conflictId)
        ? [record.conflictId]
        : [],
    ),
  );
}

function RuleItem({
  rule,
  conflicts = null,
  accepted = NO_IDS,
  composition = null,
}: {
  rule: ComposedRule;
  /** The composition's conflicts: a resolved one is not shown as open (#442). */
  conflicts?: readonly RuleConflict[] | null;
  /** Conflicts accepted unresolved at a save (#437): not open either. */
  accepted?: ReadonlySet<string>;
  composition?: ComposedSkill | null;
}) {
  const resolvedIds = new Set(
    (conflicts ?? [])
      .filter((conflict) => conflict.resolution.status === 'resolved')
      .map((conflict) => conflict.id),
  );
  const openConflicts = rule.conflictIds.filter((id) => !resolvedIds.has(id) && !accepted.has(id));
  const resolvedConflicts = rule.conflictIds.filter((id) => resolvedIds.has(id));
  const acceptedConflicts = rule.conflictIds.filter((id) => accepted.has(id));
  return (
    <li
      data-testid="composed-rule"
      data-rule-id={rule.id}
      data-mandatory={rule.mandatory ? 'true' : 'false'}
      data-applicability={rule.applicability.status}
      className="flex min-w-0 flex-col gap-1 rounded-sm border border-line-subtle px-2 py-1.5"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-xs text-fg-muted">{rule.id}</span>
        <span className="text-xs text-fg-secondary">{t(`skills.sectionKind.${rule.section}`)}</span>
        {rule.mandatory ? <Badge tone="warning">{t('composition.rules.mandatory')}</Badge> : null}
        {rule.applicability.status === 'not_applicable' ? (
          <Badge tone="warning">
            {t(`composition.notApplicable.code.${rule.applicability.code}`)}
          </Badge>
        ) : null}
      </div>
      <p className="text-sm break-words text-fg-body">{rule.text}</p>
      {rule.mergedFrom.length > 0 ? (
        <p className="text-xs text-fg-secondary" data-testid="rule-merged">
          {t('composition.rules.merged', { ids: rule.mergedFrom.join(', ') })}
        </p>
      ) : null}
      {openConflicts.length > 0 ? (
        <p className="text-xs text-warning" data-testid="rule-conflicts">
          {t('composition.rules.conflicts', { ids: openConflicts.join(', ') })}
        </p>
      ) : null}
      {resolvedConflicts.length > 0 ? (
        <p className="text-xs text-fg-muted" data-testid="rule-conflicts-resolved">
          {t('composition.rules.resolvedConflicts', { ids: resolvedConflicts.join(', ') })}
        </p>
      ) : null}
      {acceptedConflicts.length > 0 ? (
        <p className="text-xs text-fg-muted" data-testid="rule-conflicts-accepted">
          {t('composition.rules.acceptedConflicts', { ids: acceptedConflicts.join(', ') })}
        </p>
      ) : null}
      <ul
        aria-label={t('composition.rules.sources')}
        data-testid="rule-sources"
        className="flex flex-col gap-0.5 text-xs text-fg-secondary"
      >
        {rule.provenance.map((source, index) => (
          <li key={index} data-source-kind={source.kind} className="break-words">
            {sourceText(source)}
            {source.kind === 'skill' && source.required ? (
              <span className="text-fg-muted"> · {t('composition.source.skillRequired')}</span>
            ) : null}
          </li>
        ))}
      </ul>
      {composition === null ? null : <RuleApplicability composition={composition} rule={rule} />}
    </li>
  );
}

type Decision = Omit<ResolveConflictRequest, 'baseRevision'>;

function ConflictCard({
  composition,
  conflict,
  rules,
  decidable,
  accepted = false,
}: {
  /** #437: accepted unresolved at a save; it can still be decided here. */
  accepted?: boolean;
  composition: ComposedSkill;
  conflict: RuleConflict;
  rules: ReadonlyMap<string, ComposedRule>;
  decidable: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const involved = conflict.ruleIds.map((id) => ({ id, rule: rules.get(id) ?? null }));
  const hasMandatory = involved.some(({ rule }) => rule?.mandatory === true);
  const { resolution } = conflict;

  async function decide(decision: Decision) {
    setBusy(true);
    setError(null);
    try {
      const next = await compositionsApi.resolveConflict(composition.id, conflict.id, {
        ...decision,
        baseRevision: composition.revision,
      });
      queryClient.setQueryData(definitionKeys.composition(next.id), next);
    } catch (cause) {
      if (conflictKind(cause) === 'stale_revision') {
        // Someone (or the agent) changed the composition first: read it again, decide again.
        setError(t('composition.conflicts.stale'));
        void queryClient.invalidateQueries({
          queryKey: definitionKeys.composition(composition.id),
        });
      } else if (cause instanceof ApiClientError && cause.code === 'mandatory_rule_protected') {
        setError(t('composition.conflicts.mandatory'));
      } else {
        setError(errorText(cause));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <li
      data-testid="composition-conflict"
      data-conflict-id={conflict.id}
      data-resolution={resolution.status}
      data-accepted={accepted ? 'true' : undefined}
      className="flex min-w-0 flex-col gap-2 rounded-sm border border-line px-3 py-2"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-xs text-fg-muted">{conflict.id}</span>
        <Badge
          tone={resolution.status === 'unresolved' ? (accepted ? 'neutral' : 'warning') : 'success'}
        >
          {t(`composition.conflicts.kind.${conflict.kind}`)}
        </Badge>
        {resolution.status === 'unresolved' ? (
          accepted ? (
            <span className="text-xs text-fg-secondary" data-testid="conflict-accepted">
              {t('composition.conflicts.acceptedUnresolved')}
            </span>
          ) : (
            <span className="text-xs text-warning">{t('composition.conflicts.unresolved')}</span>
          )
        ) : null}
      </div>
      <p className="text-sm break-words text-fg-body">{conflict.summary}</p>
      <ul className="flex flex-col gap-1">
        {involved.map(({ id, rule }) => (
          <li
            key={id}
            data-rule-id={id}
            data-suggested={conflict.suggestedRuleId === id ? 'true' : undefined}
            className="flex flex-col gap-0.5 rounded-xs bg-sunken px-2 py-1"
          >
            <span className="flex flex-wrap items-center gap-2 text-sm text-fg-body">
              <span className="font-mono text-xs text-fg-muted">{id}</span>
              {rule?.mandatory ? (
                <Badge tone="warning">{t('composition.rules.mandatory')}</Badge>
              ) : null}
              {conflict.suggestedRuleId === id ? (
                <Badge tone="ai">{t('composition.conflicts.suggested')}</Badge>
              ) : null}
              <span className="break-words">{rule?.text ?? ''}</span>
            </span>
            {rule ? (
              <span className="text-xs break-words text-fg-secondary">
                {rule.provenance.map(sourceText).join(' · ')}
              </span>
            ) : null}
          </li>
        ))}
      </ul>

      {resolution.status === 'resolved' ? (
        <p data-testid="conflict-resolution" className="text-xs text-fg-secondary">
          {t('composition.conflicts.resolvedBy', {
            choice:
              resolution.choice === 'keep_one'
                ? t('composition.conflicts.resolved.keep_one', {
                    rule: resolution.keptRuleId ?? '',
                  })
                : t(`composition.conflicts.resolved.${resolution.choice}`),
            by: t(`composition.conflicts.by.${resolution.by}`),
            time: formatTime(new Date(resolution.at)),
          })}
          {resolution.note ? ` · ${resolution.note}` : null}
        </p>
      ) : decidable ? (
        <div className="flex flex-col gap-1">
          {conflict.suggestedRuleId !== null ? (
            <p className="text-xs text-fg-muted">{t('composition.conflicts.suggestedNote')}</p>
          ) : null}
          <div
            role="group"
            aria-label={t('composition.conflicts.decide', { id: conflict.id })}
            className="flex flex-wrap items-center gap-2"
          >
            {conflict.ruleIds.map((id) => (
              <Button
                key={id}
                size="sm"
                variant={conflict.suggestedRuleId === id ? 'primary' : 'secondary'}
                disabled={busy}
                onClick={() => void decide({ choice: 'keep_one', keptRuleId: id })}
              >
                {t('composition.conflicts.keepOne', { rule: id })}
              </Button>
            ))}
            <Button size="sm" disabled={busy} onClick={() => void decide({ choice: 'keep_all' })}>
              {t('composition.conflicts.keepAll')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy || hasMandatory}
              onClick={() => void decide({ choice: 'drop_all' })}
            >
              {t('composition.conflicts.dropAll')}
            </Button>
          </div>
          {hasMandatory ? (
            <p className="text-xs text-fg-muted">{t('composition.conflicts.dropMandatory')}</p>
          ) : null}
        </div>
      ) : null}
      {error ? (
        <p role="alert" data-testid="conflict-error" className="text-sm text-failure">
          {error}
        </p>
      ) : null}
    </li>
  );
}
