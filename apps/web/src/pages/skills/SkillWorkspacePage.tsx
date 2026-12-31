import type { SkillDetail, SkillSummary } from '@studio/contracts';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  CircleCheck,
  Copy,
  Download,
  Ellipsis,
  Lock,
  Save,
  Trash2,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { ApiClientError } from '../../api/client';
import { useSkill } from '../../api/definitionQueries';
import { readFailureText } from '../../api/readFailure';
import {
  Badge,
  Button,
  ErrorState,
  Input,
  Menu,
  Skeleton,
  StatusIndicator,
  toast,
  type MenuEntry,
} from '../../ds';
import { SharedReadOnlyNote } from '../../deploy/RoleNotes';
import { useMayWriteShared } from '../../deploy/useDeploymentFacts';
import { t } from '../../i18n';
import { exportSkill, rollbackSkill, setSkillArchived } from '../../skills/actions';
import { DeleteSkillDialog, DuplicateSkillDialog } from '../../skills/SkillDialogs';
import { SkillWorkspace, type SkillTab } from '../../skills/SkillWorkspace';
import { useDocumentItem } from '../../shell/itemTitle';
import { useSkillEditor } from '../../skills/useSkillEditor';
import { skillStatus } from './SkillsPage';

const frame =
  'mx-auto flex w-full max-w-(--layout-page-w) flex-col gap-5 px-4 py-8 @2xl:px-8 @2xl:py-10';

const BackLink = () => (
  <Link
    to="/skills"
    className="inline-flex items-center gap-1.5 self-start text-sm text-fg-secondary hover:text-fg"
  >
    <ArrowLeft className="size-3.5" aria-hidden="true" />
    {t('skills.page.back')}
  </Link>
);

/** `/skills/$name`: the live workspace of one saved skill. */
export default function SkillWorkspacePage() {
  const { name } = useParams({ strict: false });
  const skill = useSkill(name ?? null);
  useDocumentItem(skill.data?.skill.title ?? null);

  if (skill.isPending)
    return (
      <div className={frame} aria-busy="true" data-testid="skill-workspace-loading">
        <BackLink />
        <span className="sr-only">{t('common.loading')}</span>
        <Skeleton className="h-6 w-1/3" />
        <Skeleton className="h-4 w-2/3" />
        <Skeleton className="h-64 w-full" />
      </div>
    );

  if (skill.isError) {
    const missing = skill.error instanceof ApiClientError && skill.error.status === 404;
    return (
      <div className={frame} data-testid="skill-workspace-error">
        <BackLink />
        <ErrorState
          compact
          title={missing ? t('skills.page.notFound') : t('skills.page.loadFailed')}
          description={
            missing
              ? t('skills.page.notFoundBody', { name: name ?? '' })
              : readFailureText(skill.error).summary
          }
          detail={missing ? undefined : (readFailureText(skill.error).detail ?? undefined)}
          actions={
            missing ? undefined : (
              <Button onClick={() => void skill.refetch()}>{t('common.retry')}</Button>
            )
          }
        />
      </div>
    );
  }

  // A new address is a new editing session: unsaved state never follows to another skill.
  return <SkillEditorPage key={skill.data.skill.name} detail={skill.data} />;
}

function SkillEditorPage({ detail }: { detail: SkillDetail }) {
  const navigate = useNavigate();
  const editor = useSkillEditor(detail);
  const [tab, setTab] = useState<SkillTab>('overview');
  const [note, setNote] = useState('');
  const [duplicating, setDuplicating] = useState<SkillSummary | null>(null);
  const [deleting, setDeleting] = useState<SkillSummary | null>(null);

  const { skill } = detail;
  const builtin = skill.source === 'builtin';
  // K-429: a Test mühendisi reads a skill (and checks or exports it); nothing that would change
  // the library is drawn.
  const mayWrite = useMayWriteShared();
  const status = skillStatus(skill);
  const working = editor.working;

  // Leaving the page with unsaved changes asks first (the browser's own prompt).
  useEffect(() => {
    if (!editor.dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [editor.dirty]);

  const save = async () => {
    if (await editor.save(note)) {
      setNote('');
      toast({ tone: 'success', title: t('skills.save.done') });
    }
  };

  const fullMenu: MenuEntry[] = [
    {
      id: 'duplicate',
      label: t('skills.actions.duplicate'),
      icon: <Copy aria-hidden="true" />,
      onSelect: () => setDuplicating(skill),
    },
    {
      id: 'export',
      label: t('skills.actions.export'),
      icon: <Download aria-hidden="true" />,
      onSelect: () => void exportSkill(skill.name),
    },
    { separator: true, id: 'sep' },
    skill.archived
      ? {
          id: 'unarchive',
          label: t('skills.actions.unarchive'),
          icon: <ArchiveRestore aria-hidden="true" />,
          onSelect: () => void setSkillArchived(skill.name, false),
        }
      : {
          id: 'archive',
          label: t('skills.actions.archive'),
          icon: <Archive aria-hidden="true" />,
          onSelect: () => void setSkillArchived(skill.name, true),
        },
    {
      id: 'delete',
      label: t('skills.actions.delete'),
      icon: <Trash2 aria-hidden="true" />,
      danger: !builtin,
      disabled: builtin,
      onSelect: () => setDeleting(skill),
    },
  ];
  const menu = mayWrite ? fullMenu : fullMenu.filter((item) => item.id === 'export');

  return (
    <div className={frame} data-testid="skill-workspace-page" data-skill={skill.name}>
      <BackLink />

      <header className="flex flex-wrap items-start gap-x-4 gap-y-3">
        <div className="flex min-w-0 flex-1 basis-72 flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h1 className="text-lg font-semibold tracking-tight break-words text-fg">
              {working?.document.metadata.title ?? skill.title}
            </h1>
            {builtin ? <Badge>{t('skills.source.builtin')}</Badge> : null}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-muted">
            <span className="font-mono">{skill.name}</span>
            <span className="font-mono">v{skill.version}</span>
            <span>{t('skills.history.revision', { n: skill.revision })}</span>
            <StatusIndicator tone={status.tone} label={status.label} />
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            icon={<CircleCheck className="size-3.5" aria-hidden="true" />}
            loading={editor.validating}
            onClick={() => void editor.validate()}
            data-testid="skill-validate"
          >
            {t('skills.actions.validate')}
          </Button>
          <Menu
            items={menu}
            trigger={
              <Button
                icon={<Ellipsis className="size-3.5" aria-hidden="true" />}
                data-testid="skill-menu"
              >
                {t('skills.actions.more')}
              </Button>
            }
          />
        </div>
      </header>

      {!mayWrite ? (
        <SharedReadOnlyNote />
      ) : builtin ? (
        <div
          className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-md border border-line bg-panel px-4 py-3"
          data-testid="skill-builtin-note"
        >
          <Lock className="size-4 shrink-0 text-fg-secondary" aria-hidden="true" />
          <p className="min-w-0 flex-1 basis-64 text-sm text-pretty text-fg-body">
            {t('skills.page.builtinBody')}
          </p>
          <Button
            variant="primary"
            icon={<Copy className="size-3.5" aria-hidden="true" />}
            onClick={() => setDuplicating(skill)}
            data-testid="skill-duplicate-edit"
          >
            {t('skills.actions.duplicateEdit')}
          </Button>
        </div>
      ) : null}

      {skill.archived ? (
        <div
          className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-md border border-line bg-panel px-4 py-3"
          data-testid="skill-archived-note"
        >
          <p className="min-w-0 flex-1 basis-64 text-sm text-pretty text-fg-body">
            {t('skills.page.archivedBody')}
          </p>
          {mayWrite ? (
            <Button onClick={() => void setSkillArchived(skill.name, false)}>
              {t('skills.actions.unarchive')}
            </Button>
          ) : null}
        </div>
      ) : null}

      {editor.validation ? (
        <p
          role="status"
          className="flex items-center gap-2 text-sm text-fg-body"
          data-testid="skill-validation"
          data-valid={editor.validation.valid}
        >
          <StatusIndicator
            tone={
              !editor.validation.valid
                ? 'failure'
                : editor.validation.warnings > 0
                  ? 'warning'
                  : 'success'
            }
            label={
              editor.validation.valid ? t('skills.validate.valid') : t('skills.validate.invalid')
            }
          />
          <span className="text-fg-secondary">
            {t('skills.validate.counts', {
              errors: editor.validation.errors,
              warnings: editor.validation.warnings,
            })}
          </span>
        </p>
      ) : null}

      {editor.failure ? (
        <div
          role="alert"
          className="flex flex-wrap items-start gap-x-4 gap-y-2 rounded-md border border-line bg-failure-soft px-4 py-3"
          data-testid="skill-error"
        >
          <div className="min-w-0 flex-1 basis-64 text-sm">
            <p className="font-medium text-fg">{editor.failure.message}</p>
            {editor.failure.details.length > 0 ? (
              <ul className="mt-1 list-disc pl-4 text-fg-body">
                {editor.failure.details.map((detail, index) => (
                  <li key={index} className="break-words">
                    {detail}
                  </li>
                ))}
              </ul>
            ) : null}
            <p className="mt-1 text-fg-secondary">{t('skills.errors.fileUntouched')}</p>
          </div>
          <Button size="sm" onClick={editor.clearFailure}>
            {t('common.close')}
          </Button>
        </div>
      ) : null}

      {editor.stale ? (
        <div
          role="alert"
          className="flex flex-col gap-3 rounded-md border border-line bg-warning-soft px-4 py-3"
          data-testid="skill-stale"
        >
          <div className="text-sm">
            <p className="font-medium text-fg">{t('skills.stale.title')}</p>
            <p className="text-pretty text-fg-body">
              {t('skills.stale.body', { n: skill.revision })}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => setTab('diff')} data-testid="stale-diff">
              {t('skills.stale.diff')}
            </Button>
            <Button size="sm" onClick={() => void editor.reapply()} data-testid="stale-reapply">
              {t('skills.stale.reapply')}
            </Button>
            <Button size="sm" variant="danger" onClick={editor.discard} data-testid="stale-reload">
              {t('skills.stale.reload')}
            </Button>
          </div>
        </div>
      ) : null}

      {working ? (
        <div
          className="sticky top-2 z-sticky flex flex-wrap items-end gap-x-4 gap-y-3 rounded-md border border-line-strong bg-raised px-4 py-3"
          data-testid="skill-save-bar"
        >
          <div className="min-w-0 flex-1 basis-64">
            <p className="text-sm font-medium text-fg" role="status">
              {t('skills.save.pending', { n: working.ops.length })}
            </p>
            <p className="text-sm text-pretty text-fg-secondary">
              {working.valid ? t('skills.save.pendingBody') : t('skills.save.blocked')}
            </p>
          </div>
          <div className="min-w-40 flex-1 basis-48">
            <Input
              label={t('skills.save.note')}
              value={note}
              onChange={(event) => setNote(event.target.value)}
              maxLength={300}
              disabled={editor.saving}
            />
          </div>
          <div className="flex gap-2">
            <Button
              onClick={() => {
                editor.discard();
                setNote('');
              }}
              disabled={editor.saving}
              data-testid="skill-discard"
            >
              {t('skills.save.discard')}
            </Button>
            <Button
              variant="primary"
              icon={<Save className="size-3.5" aria-hidden="true" />}
              disabled={!working.valid || editor.stale}
              loading={editor.saving}
              onClick={() => void save()}
              data-testid="skill-save"
            >
              {t('skills.save.submit')}
            </Button>
          </div>
        </div>
      ) : null}

      <SkillWorkspace
        mode="saved"
        definitionMarkdown={working?.markdown ?? detail.markdown}
        definition={working?.document ?? detail.document}
        issues={working?.issues ?? detail.issues}
        onEditOp={editor.applyOps}
        readOnly={builtin || !mayWrite}
        saved={{
          skill,
          markdown: detail.markdown,
          revisions: detail.revisions,
          files: detail.files,
          onRollback: (revision) => rollbackSkill(skill.name, revision),
        }}
        linkAgent={(agentId, label) => (
          <Link
            to="/agents/$agentId"
            params={{ agentId }}
            className="underline-offset-2 hover:underline"
          >
            {label}
          </Link>
        )}
        tab={tab}
        onTabChange={setTab}
      />

      {mayWrite ? (
        <>
          <DuplicateSkillDialog
            skill={duplicating}
            onOpenChange={(next) => {
              if (!next) setDuplicating(null);
            }}
            onDuplicated={(copy) => {
              setDuplicating(null);
              toast({
                tone: 'success',
                title: t('skills.duplicate.done', { name: copy.skill.name }),
              });
              void navigate({ to: '/skills/$name', params: { name: copy.skill.name } });
            }}
          />
          <DeleteSkillDialog
            skill={deleting}
            onOpenChange={(next) => {
              if (!next) setDeleting(null);
            }}
            onDeleted={(removed) => {
              setDeleting(null);
              toast({ tone: 'success', title: t('skills.delete.done', { name: removed }) });
              void navigate({ to: '/skills' });
            }}
          />
        </>
      ) : null}
    </div>
  );
}
