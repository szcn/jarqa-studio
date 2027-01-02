import type { DefinitionIssue, DefinitionSource } from '@studio/contracts';
import { useAgent, useSkill } from '../../api/definitionQueries';
import { useMayWriteShared } from '../../deploy/useDeploymentFacts';
import { Badge, StatusIndicator } from '../../ds';
import { t } from '../../i18n';
import { DefinitionDocument } from './DefinitionDocument';
import { IssueList, issueCounts, LibraryLink, PanelError, PanelLoading } from './parts';

interface Saved {
  id: string;
  title: string;
  markdown: string;
  revision: number;
  version: string;
  source: DefinitionSource;
  valid: boolean;
  issues: DefinitionIssue[];
}

/**
 * A saved skill or agent, read only, as it is on disk right now (`skill.changed` and
 * `agent.changed` read it again). Editing happens on its library page.
 */
export function SavedDefinition({ kind, id }: { kind: 'skill' | 'agent'; id: string }) {
  const skill = useSkill(kind === 'skill' ? id : null);
  const agent = useAgent(kind === 'agent' ? id : null);
  const query = kind === 'skill' ? skill : agent;
  // K-433: "edit it on its page" / "duplicate it" is not a Test mühendisi's to do.
  const mayWrite = useMayWriteShared();

  let saved: Saved | null = null;
  if (kind === 'skill' && skill.data) {
    const { skill: summary, markdown, issues } = skill.data;
    saved = { id: summary.name, title: summary.title, markdown, issues, ...pick(summary) };
  } else if (kind === 'agent' && agent.data) {
    const { agent: summary, markdown, issues } = agent.data;
    saved = { id: summary.id, title: summary.name, markdown, issues, ...pick(summary) };
  }

  if (saved === null) {
    if (query.isError) {
      return <PanelError error={query.error} onRetry={() => void query.refetch()} />;
    }
    return <PanelLoading />;
  }
  const { errors, warnings } = issueCounts(saved.issues);

  return (
    <article
      data-testid="saved-definition"
      data-kind={kind}
      data-revision={saved.revision}
      className="flex min-w-0 flex-col gap-4 p-4"
    >
      <header className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="min-w-0 text-base font-semibold break-words text-fg">{saved.title}</h3>
          <Badge>{t('drafts.savedView.revision', { revision: saved.revision })}</Badge>
          <Badge>{saved.version}</Badge>
          {saved.source === 'builtin' ? <Badge>{t('drafts.savedView.builtin')}</Badge> : null}
        </div>
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-muted">
          <span className="font-mono break-all">{saved.id}</span>
          <LibraryLink kind={kind} id={saved.id}>
            {t(`drafts.openSaved.${kind}`)}
          </LibraryLink>
        </p>
        <StatusIndicator
          tone={saved.valid ? 'success' : 'failure'}
          label={
            saved.valid
              ? warnings > 0
                ? t('drafts.validation.validWithWarnings', { warnings })
                : t('drafts.validation.valid')
              : t('drafts.validation.invalid', { errors, warnings })
          }
        />
        <p className="text-xs text-fg-muted" data-testid="saved-definition-note">
          {t(
            saved.source === 'builtin'
              ? mayWrite
                ? 'drafts.savedView.builtinNote'
                : 'roles.savedBuiltinNote'
              : mayWrite
                ? 'drafts.savedView.note'
                : 'roles.savedNote',
          )}
        </p>
      </header>
      <IssueList issues={saved.issues} />
      <DefinitionDocument markdown={saved.markdown} />
    </article>
  );
}

const pick = (summary: {
  revision: number;
  version: string;
  source: DefinitionSource;
  valid: boolean;
}) => ({
  revision: summary.revision,
  version: summary.version,
  source: summary.source,
  valid: summary.valid,
});
