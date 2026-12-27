import type { WorkspaceDraft } from '@studio/contracts';
import { TriangleAlert } from 'lucide-react';
import { useMemo } from 'react';
import { useSkillRevision, useWorkspaceDraftRevisions } from '../../../api/definitionQueries';
import { Badge, Button, StatusIndicator, type Tone } from '../../../ds';
import { t } from '../../../i18n';
import { cx } from '../../../lib/cx';
import { formatTime } from '../../../lib/format';
import { DiffView } from '../../../skills/DiffView';
import { textDiff, type DiffData } from '../../../skills/lineDiff';
import { Muted, Section } from '../parts';
import { rememberVersion, versionsFromRevisions } from './draftVersions';
import { compareWithSaved, ruleChanges } from './ruleDiff';

const stepCard =
  'flex min-w-0 flex-1 basis-32 flex-col gap-1 rounded-sm border border-line bg-panel px-3 py-2';

function Step({
  n,
  name,
  tone,
  state,
  testId,
}: {
  n: number;
  name: string;
  tone: Tone;
  state: string;
  testId: string;
}) {
  return (
    <li className={stepCard} data-testid={testId} data-tone={tone}>
      <span className="kicker">
        <span className="font-mono">{n}</span> {name}
      </span>
      <StatusIndicator tone={tone} label={state} />
    </li>
  );
}

function RuleList({
  title,
  rules,
  kind,
}: {
  title: string;
  rules: string[];
  kind: 'added' | 'removed';
}) {
  if (rules.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-xs text-fg-secondary">
        {title} <span className="font-mono text-fg-muted">{rules.length}</span>
      </span>
      <ul className="flex min-w-0 flex-col gap-1" data-testid={`rule-${kind}`}>
        {rules.map((rule, index) => (
          <li
            key={`${index}:${rule}`}
            className={cx(
              'flex min-w-0 items-start gap-2 rounded-xs px-2 py-1 text-sm text-fg-body',
              kind === 'added' ? 'bg-success-soft' : 'bg-failure-soft',
            )}
          >
            <span
              aria-hidden="true"
              className={cx('font-mono', kind === 'added' ? 'text-success' : 'text-failure')}
            >
              {kind === 'added' ? '+' : '−'}
            </span>
            <span className="sr-only">
              {t(kind === 'added' ? 'skills.diff.kind.added' : 'skills.diff.kind.removed')}
            </span>
            <span className="min-w-0 break-words">{rule}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The text a draft is compared with: its previous iteration, or for the first iteration of an
 * edit of a stored skill the revision it started from (`baseRevision`), read from the server.
 * A new skill's first iteration has nothing before it.
 */
type Older =
  | { state: 'ready'; text: string | null; label: string; retry?: undefined }
  | { state: 'loading'; label: string; retry?: undefined }
  | { state: 'error'; label: string; retry: () => void };

function useOlder(draft: WorkspaceDraft, base: BaseText | null): Older {
  return useMemo((): Older => {
    if (draft.previousContent !== null) {
      return {
        state: 'ready',
        text: draft.previousContent,
        label: t('context.skill.versions.item', { n: draft.iteration - 1 }),
      };
    }
    if (base === null) {
      return { state: 'ready', text: null, label: t('context.skill.rules.nothing') };
    }
    return base.older;
  }, [draft.previousContent, draft.iteration, base]);
}

interface BaseText {
  revision: number;
  older: Older;
}

/** The stored revision an edit of an existing skill started from; null for a new skill. */
function useBaseText(draft: WorkspaceDraft): BaseText | null {
  const revision = draft.kind === 'skill' && draft.name !== null ? draft.baseRevision : null;
  const query = useSkillRevision(revision === null ? null : draft.name, revision);
  const text = query.data?.markdown;
  const failed = query.isError;
  const { refetch } = query;
  return useMemo((): BaseText | null => {
    if (revision === null) return null;
    const label = t('context.skill.rules.base', { revision });
    const older: Older =
      text !== undefined
        ? { state: 'ready', text, label }
        : failed
          ? { state: 'error', label, retry: () => void refetch() }
          : { state: 'loading', label };
    return { revision, older };
  }, [revision, text, failed, refetch]);
}

/** Rules added and removed between two texts, with the line diff. */
function RuleDiff({
  diff,
  before,
  after,
  testId,
}: {
  diff: DiffData;
  before: string;
  after: string;
  testId: string;
}) {
  const rules = useMemo(() => ruleChanges(diff), [diff]);
  return (
    <div
      className="flex min-w-0 flex-col gap-2"
      data-testid={testId}
      data-added={diff.added}
      data-removed={diff.removed}
    >
      {rules.added.length + rules.removed.length === 0 ? (
        <Muted>{t('context.skill.rules.none')}</Muted>
      ) : (
        <>
          <RuleList title={t('context.skill.rules.added')} rules={rules.added} kind="added" />
          <RuleList title={t('context.skill.rules.removed')} rules={rules.removed} kind="removed" />
        </>
      )}
      {rules.otherAdded + rules.otherRemoved > 0 ? (
        <p className="text-xs text-fg-muted">
          {t('context.skill.rules.other', {
            added: rules.otherAdded,
            removed: rules.otherRemoved,
          })}
        </p>
      ) : null}
      <DiffView diff={diff} beforeLabel={before} afterLabel={after} />
    </div>
  );
}

/** Says why a comparison with a stored revision is not on screen yet. */
function OlderPending({ older, revision }: { older: Older; revision: number }) {
  if (older.state === 'error') {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-fg-body">
        {t('context.skill.rules.baseError', { revision })}
        <Button size="sm" onClick={older.retry}>
          {t('common.retry')}
        </Button>
      </div>
    );
  }
  return (
    <p role="status" className="text-sm text-fg-muted">
      {t('context.skill.rules.baseLoading', { revision })}
    </p>
  );
}

/**
 * The text the server stored for the revision a draft was saved as, compared with what the
 * panel showed (acceptance 1). The verdict is computed from the stored text, never assumed:
 * while it is not read, or cannot be, nothing claims the two are equal.
 */
function SavedRevision({
  draft,
  revision,
  older,
}: {
  draft: WorkspaceDraft;
  revision: number;
  older: Older;
}) {
  const query = useSkillRevision(draft.name, revision);
  const stored = query.data?.markdown;
  const comparison = useMemo(
    () =>
      stored === undefined || older.state !== 'ready'
        ? null
        : compareWithSaved(older.text, draft.content, stored),
    [older, draft.content, stored],
  );
  const failed = query.isError || older.state === 'error';

  return (
    <Section title={t('context.skill.saved.title')}>
      {comparison === null ? (
        failed ? (
          <div
            role="alert"
            data-testid="saved-diff-error"
            className="flex flex-wrap items-center gap-2 text-sm text-fg-body"
          >
            {t('context.skill.saved.error')}
            <Button
              size="sm"
              onClick={() => {
                void query.refetch();
                older.retry?.();
              }}
            >
              {t('common.retry')}
            </Button>
          </div>
        ) : (
          <p role="status" className="text-sm text-fg-muted">
            {t('context.skill.saved.loading')}
          </p>
        )
      ) : (
        <>
          <p
            role="status"
            data-testid="saved-diff-match"
            data-same={comparison.same ? 'true' : 'false'}
            data-revision={revision}
            data-added={comparison.saved.added}
            data-removed={comparison.saved.removed}
            data-version-bump={
              comparison.versionBump === null
                ? undefined
                : `${comparison.versionBump.from}>${comparison.versionBump.to}`
            }
            className={cx(
              'flex min-w-0 items-start gap-2 rounded-sm border border-line px-3 py-2 text-sm text-fg-body',
              comparison.same ? 'bg-success-soft' : 'bg-warning-soft',
            )}
          >
            {comparison.same ? null : (
              <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
            )}
            <span className="min-w-0">
              <span className="font-medium text-fg">
                {t(comparison.same ? 'context.skill.saved.same' : 'context.skill.saved.different')}
              </span>{' '}
              {t(
                comparison.same
                  ? 'context.skill.saved.sameBody'
                  : 'context.skill.saved.differentBody',
                { revision },
              )}
              {comparison.versionBump === null ? null : (
                <span className="block text-fg-secondary" data-testid="saved-version-bump">
                  {t('context.skill.saved.versionBump', comparison.versionBump)}
                </span>
              )}
            </span>
          </p>
          <div data-testid="saved-diff">
            <DiffView
              diff={comparison.saved}
              beforeLabel={older.label}
              afterLabel={t('context.skill.saved.revision', { revision })}
            />
          </div>
          {comparison.same ? null : (
            <div data-testid="saved-drift" className="flex min-w-0 flex-col gap-1">
              <span className="text-xs text-fg-secondary">
                {t('context.skill.saved.driftTitle')}
              </span>
              <DiffView
                diff={comparison.drift}
                beforeLabel={t('context.skill.saved.onScreen')}
                afterLabel={t('context.skill.saved.revision', { revision })}
              />
            </div>
          )}
        </>
      )}
    </Section>
  );
}

/**
 * Skill writing in context (FAZ 5): where the draft is (written → validated → saved), the
 * iterations seen so far, the rules the last iteration added and removed with the line diff,
 * and after a save the stored revision beside what was on screen.
 */
export function SkillDraftContext({ draft }: { draft: WorkspaceDraft }) {
  // The server's history of the draft; until it is read (or when it cannot be), what this
  // browser session saw.
  const revisions = useWorkspaceDraftRevisions(draft.id);
  const sessionVersions = rememberVersion(draft);
  const versions = useMemo(
    () =>
      revisions.data === undefined ? sessionVersions : versionsFromRevisions(revisions.data, draft),
    [revisions.data, sessionVersions, draft],
  );
  const base = useBaseText(draft);
  const older = useOlder(draft, base);
  const diff = useMemo(
    () =>
      older.state === 'ready' && older.text !== null ? textDiff(older.text, draft.content) : null,
    [older, draft.content],
  );
  // An edit of a stored skill past its first iteration: the whole change since that revision.
  const total = useMemo(
    () =>
      base !== null &&
      draft.previousContent !== null &&
      base.older.state === 'ready' &&
      base.older.text !== null
        ? textDiff(base.older.text, draft.content)
        : null,
    [base, draft.previousContent, draft.content],
  );
  const errors = draft.issues.filter((issue) => issue.severity === 'error').length;
  const saved = draft.status === 'saved' && draft.savedRevision !== null;

  return (
    <div
      className="@container flex min-w-0 flex-col gap-4"
      data-testid="skill-context"
      data-iteration={draft.iteration}
    >
      <ol aria-label={t('context.skill.steps.label')} className="flex min-w-0 flex-wrap gap-2">
        <Step
          n={1}
          name={t('context.skill.steps.write')}
          tone="ai"
          state={t('context.skill.steps.written', { n: draft.iteration })}
          testId="skill-step-write"
        />
        <Step
          n={2}
          name={t('context.skill.steps.validate')}
          tone={draft.valid ? 'success' : 'failure'}
          state={
            draft.valid
              ? t('context.skill.steps.valid')
              : t('context.skill.steps.invalid', { errors })
          }
          testId="skill-step-validate"
        />
        <Step
          n={3}
          name={t('context.skill.steps.save')}
          tone={saved ? 'success' : 'neutral'}
          state={
            saved
              ? t('context.skill.saved.revision', { revision: draft.savedRevision! })
              : t(
                  draft.status === 'discarded'
                    ? 'context.skill.steps.discarded'
                    : 'context.skill.steps.notSaved',
                )
          }
          testId="skill-step-save"
        />
      </ol>

      <Section title={t('context.skill.versions.title')} count={versions.length}>
        <ol
          className="flex min-w-0 flex-wrap gap-1.5"
          data-testid="skill-versions"
          data-source={revisions.data === undefined ? 'session' : 'server'}
        >
          {versions.map((version) => {
            const current = version.iteration === draft.iteration;
            return (
              <li
                key={version.iteration}
                data-version={version.iteration}
                data-seen={version.seen ? 'true' : 'false'}
                aria-current={current ? 'step' : undefined}
                className={cx(
                  'flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-sm border px-2 py-1 text-xs',
                  current
                    ? 'border-ai-line bg-ai-soft text-fg'
                    : 'border-line bg-panel text-fg-body',
                )}
              >
                <span className="font-medium">
                  {t('context.skill.versions.item', { n: version.iteration })}
                </span>
                {!version.seen ? (
                  <span className="text-fg-muted">{t('context.skill.versions.notSeen')}</span>
                ) : (
                  <>
                    <span className="font-mono text-fg-muted">
                      {version.added === null || version.removed === null
                        ? t('context.skill.versions.first')
                        : t('context.skill.versions.lines', {
                            added: version.added,
                            removed: version.removed,
                          })}
                    </span>
                    <Badge tone={version.valid ? 'success' : 'failure'}>
                      {version.valid
                        ? t('context.skill.steps.valid')
                        : t('context.skill.steps.invalid', { errors: version.errors ?? 0 })}
                    </Badge>
                    {version.at === null ? null : (
                      <time dateTime={version.at} className="font-mono text-fg-muted">
                        {formatTime(new Date(version.at))}
                      </time>
                    )}
                  </>
                )}
              </li>
            );
          })}
        </ol>
      </Section>

      <Section title={t('context.skill.rules.title')}>
        {diff !== null ? (
          <RuleDiff
            diff={diff}
            before={older.label}
            after={t('context.skill.versions.item', { n: draft.iteration })}
            testId="rule-diff"
          />
        ) : older.state === 'ready' || base === null ? (
          <Muted>{t('context.skill.rules.first')}</Muted>
        ) : (
          <OlderPending older={older} revision={base.revision} />
        )}
      </Section>

      {base !== null && draft.previousContent !== null ? (
        <Section title={t('context.skill.total.title')}>
          {total !== null ? (
            <>
              <Muted>{t('context.skill.total.body', { revision: base.revision })}</Muted>
              <RuleDiff
                diff={total}
                before={base.older.label}
                after={t('context.skill.versions.item', { n: draft.iteration })}
                testId="rule-diff-total"
              />
            </>
          ) : (
            <OlderPending older={base.older} revision={base.revision} />
          )}
        </Section>
      ) : null}

      {saved ? <SavedRevision draft={draft} revision={draft.savedRevision!} older={older} /> : null}
    </div>
  );
}
