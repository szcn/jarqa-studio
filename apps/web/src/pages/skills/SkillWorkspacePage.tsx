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
import { useEffect, useState, type ComponentProps } from 'react';
import { ApiClientError } from '../../api/client';
import { useSkill } from '../../api/definitionQueries';
import { readFailureText } from '../../api/readFailure';
import {
  Badge,
  Button,
  ErrorState,
  IconButton,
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
import { cx } from '../../lib/cx';
import { exportSkill, rollbackSkill, setSkillArchived } from '../../skills/actions';
import { DeleteSkillDialog, DuplicateSkillDialog } from '../../skills/SkillDialogs';
import { SkillWorkspace, type SkillTab } from '../../skills/SkillWorkspace';
import { useDocumentItem } from '../../shell/itemTitle';
import { useSkillEditor } from '../../skills/useSkillEditor';
import { skillStatus } from './SkillsPage';

/**
 * The page is as wide as the window (K-467), like the list it comes from: the shell's page
 * padding, and one column for the header, the notes and the workspace. The column stops at
 * the width the agent page stops at; what must stay readable inside it (notes, forms) sets
 * its own narrower measure.
 */
function Frame({ children, ...rest }: ComponentProps<'div'>) {
  return (
    <div className="flex w-full flex-col px-4 py-5 @2xl:px-6" {...rest}>
      <div className="flex max-w-7xl min-w-0 flex-col gap-5">{children}</div>
    </div>
  );
}

/** A note above the tabs: a sentence or two and what can be done about it. */
const noteBox = 'flex flex-wrap gap-x-4 gap-y-2 rounded-md border border-line px-4 py-3';

const BackLink = () => (
  <Link
    to="/skills"
    className="inline-flex items-center gap-1.5 self-start text-sm text-fg-secondary underline-offset-2 hover:text-fg hover:underline"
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
      <Frame aria-busy="true" data-testid="skill-workspace-loading">
        <div className="flex flex-col gap-3">
          <BackLink />
          <span className="sr-only">{t('common.loading')}</span>
          {/* K-451: the page names itself while it loads, by what the address says. */}
          <h1 className="font-mono text-lg font-semibold tracking-tight break-words text-fg">
            {name}
          </h1>
          <Skeleton className="h-4 w-80 max-w-full" />
        </div>
        {/* Where the tabs and the first blocks come. */}
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-64 w-full" />
      </Frame>
    );

  if (skill.isError) {
    const missing = skill.error instanceof ApiClientError && skill.error.status === 404;
    return (
      <Frame data-testid="skill-workspace-error">
        <BackLink />
        <div className="rounded-md border border-line bg-panel p-4">
          <ErrorState
            compact
            headingLevel={1}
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
      </Frame>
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
    <Frame data-testid="skill-workspace-page" data-skill={skill.name}>
      {/* One header, as on the agent page: the way back, then the name with what identifies
          the skill on the left and what is done to the whole skill on the right. */}
      <header className="flex flex-col gap-3">
        <BackLink />
        <div className="flex flex-wrap items-start gap-x-6 gap-y-3">
          <div className="flex min-w-0 flex-1 basis-80 flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
              <h1 className="min-w-0 text-lg font-semibold tracking-tight break-words text-fg">
                {working?.document.metadata.title ?? skill.title}
              </h1>
              <span className="font-mono text-xs break-all text-fg-muted">{skill.name}</span>
              {builtin ? <Badge>{t('skills.source.builtin')}</Badge> : null}
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
              <StatusIndicator tone={status.tone} label={status.label} />
              <span className="text-fg-secondary">
                {t('skills.history.revision', { n: skill.revision })}
              </span>
              <span className="font-mono text-fg-muted">v{skill.version}</span>
            </div>
            {/* The server's answer to "Doğrula" is said where the skill's state is read. */}
            {editor.validation ? (
              <p
                role="status"
                className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fg-secondary"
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
                    editor.validation.valid
                      ? t('skills.validate.valid')
                      : t('skills.validate.invalid')
                  }
                />
                <span>
                  {t('skills.validate.counts', {
                    errors: editor.validation.errors,
                    warnings: editor.validation.warnings,
                  })}
                </span>
              </p>
            ) : null}
          </div>
          {/* The same three places as on the agent page: check the definition, the page's one
              primary action (a built-in skill is changed through a copy of it), and the rest
              behind the overflow button. `max-w-full`: on a narrow phone the buttons wrap
              instead of pushing the page sideways. */}
          <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">
            <Button
              icon={<CircleCheck className="size-3.5" aria-hidden="true" />}
              loading={editor.validating}
              onClick={() => void editor.validate()}
              data-testid="skill-validate"
            >
              {t('skills.actions.validate')}
            </Button>
            {mayWrite && builtin ? (
              <Button
                variant="primary"
                icon={<Copy className="size-3.5" aria-hidden="true" />}
                onClick={() => setDuplicating(skill)}
                data-testid="skill-duplicate-edit"
              >
                {t('skills.actions.duplicateEdit')}
              </Button>
            ) : null}
            <Menu
              items={menu}
              trigger={
                // The icon alone, as on the agent page and in the list rows; the button keeps
                // the name it had ("Diğer"), now as its accessible name and its tooltip.
                <IconButton
                  label={t('skills.actions.more')}
                  variant="outline"
                  data-testid="skill-menu"
                >
                  <Ellipsis className="size-4" aria-hidden="true" />
                </IconButton>
              }
            />
          </div>
        </div>
      </header>

      {/* What the reader must know before the tabs, each a sentence or two: at the reading
          width, so a sentence is not a single line across the window. */}
      <div className="flex max-w-(--layout-page-w) flex-col gap-3 empty:hidden">
        {!mayWrite ? (
          <SharedReadOnlyNote />
        ) : builtin ? (
          // Only the explanation: the copy it speaks of is made from the header's primary button.
          <div className={cx(noteBox, 'items-start bg-panel')} data-testid="skill-builtin-note">
            <Lock className="mt-0.5 size-4 shrink-0 text-fg-secondary" aria-hidden="true" />
            <p className="min-w-0 flex-1 basis-64 text-sm text-pretty text-fg-body">
              {t('skills.page.builtinBody')}
            </p>
          </div>
        ) : null}

        {skill.archived ? (
          <div className={cx(noteBox, 'items-center bg-panel')} data-testid="skill-archived-note">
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

        {editor.failure ? (
          <div
            role="alert"
            className={cx(noteBox, 'items-start bg-failure-soft')}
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
              <Button
                size="sm"
                variant="danger"
                onClick={editor.discard}
                data-testid="stale-reload"
              >
                {t('skills.stale.reload')}
              </Button>
            </div>
          </div>
        ) : null}
      </div>

      {/* A child of the page column itself: it stays in sight for as long as the column is
          scrolled. As wide as the tabs it acts on; the note field keeps a short measure. */}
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
          <div className="min-w-40 flex-1 basis-48 @3xl:max-w-sm">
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
    </Frame>
  );
}
