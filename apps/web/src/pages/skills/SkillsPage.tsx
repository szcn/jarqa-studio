import type { SkillDetail, SkillSummary } from '@studio/contracts';
import { Link, useNavigate } from '@tanstack/react-router';
import {
  Archive,
  ArchiveRestore,
  BookOpen,
  Copy,
  Download,
  Ellipsis,
  FileUp,
  Plus,
  SquareArrowOutUpRight,
  Trash2,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { useSkills } from '../../api/definitionQueries';
import { readFailureText } from '../../api/readFailure';
import {
  Badge,
  Button,
  EmptyState,
  ErrorState,
  IconButton,
  listCard,
  listHeadWide,
  listMono,
  listRowWide,
  ListSkeleton,
  listText,
  listTitleWide,
  Menu,
  SearchField,
  Select,
  StatusIndicator,
  toast,
  type MenuEntry,
} from '../../ds';
import { SharedReadOnlyNote } from '../../deploy/RoleNotes';
import { useMayWriteShared } from '../../deploy/useDeploymentFacts';
import { t } from '../../i18n';
import { cx } from '../../lib/cx';
import { formatDateTime } from '../../lib/format';
import { exportSkill, setSkillArchived } from '../../skills/actions';
import {
  DeleteSkillDialog,
  DuplicateSkillDialog,
  ImportSkillDialog,
  NewSkillDialog,
} from '../../skills/SkillDialogs';
import { PageCount, PageFrame, PageToolbar } from '../PageFrame';

type SourceFilter = 'all' | SkillSummary['source'];
type Shelf = 'active' | 'archived';

const fold = (text: string) => text.toLocaleLowerCase('tr-TR');

/** Free-text match over what the row shows: title, name, description, domain and tags. */
export function matchesSkill(skill: SkillSummary, query: string): boolean {
  const needle = fold(query.trim());
  if (needle === '') return true;
  return [skill.title, skill.name, skill.description, skill.domain ?? '', ...skill.tags].some(
    (value) => fold(value).includes(needle),
  );
}

export function skillStatus(skill: SkillSummary): {
  tone: 'success' | 'warning' | 'failure' | 'neutral';
  label: string;
} {
  if (skill.archived) return { tone: 'neutral', label: t('skills.status.archived') };
  if (!skill.valid)
    return { tone: 'failure', label: t('skills.status.invalid', { n: skill.errorCount }) };
  if (skill.warningCount > 0)
    return { tone: 'warning', label: t('skills.status.warnings', { n: skill.warningCount }) };
  return { tone: 'success', label: t('skills.status.valid') };
}

/**
 * The columns of the list: head and rows share them. Six columns need room, so the list is a
 * table from the container width of 64rem on (the `…Wide` recipes) and stacks below that.
 */
const COLUMNS = '@5xl:grid-cols-[minmax(0,1fr)_12rem_8.5rem_4.5rem_8.5rem_2rem]';

function SkillRow({
  skill,
  mayWrite,
  onDuplicate,
  onDelete,
}: {
  skill: SkillSummary;
  /** K-429: false for a Test mühendisi: the row opens and exports, nothing else. */
  mayWrite: boolean;
  onDuplicate(skill: SkillSummary): void;
  onDelete(skill: SkillSummary): void;
}) {
  const navigate = useNavigate();
  const status = skillStatus(skill);
  const builtin = skill.source === 'builtin';
  const all: MenuEntry[] = [
    {
      id: 'open',
      label: t('skills.actions.open'),
      icon: <SquareArrowOutUpRight aria-hidden="true" />,
      onSelect: () => void navigate({ to: '/skills/$name', params: { name: skill.name } }),
    },
    {
      id: 'duplicate',
      label: builtin ? t('skills.actions.duplicateEdit') : t('skills.actions.duplicate'),
      icon: <Copy aria-hidden="true" />,
      onSelect: () => onDuplicate(skill),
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
      onSelect: () => onDelete(skill),
    },
  ];
  // K-429: reading and exporting change nothing; the rest is an administrator's.
  const items = mayWrite ? all : all.filter((item) => item.id === 'open' || item.id === 'export');

  return (
    <li
      className={cx(listRowWide, 'grid-cols-[minmax(0,1fr)_2rem]', COLUMNS)}
      data-testid={`skill-row-${skill.name}`}
      data-source={skill.source}
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <Link to="/skills/$name" params={{ name: skill.name }} className={listTitleWide}>
            {skill.title}
          </Link>
          {builtin ? <Badge>{t('skills.source.builtin')}</Badge> : null}
          {skill.source === 'imported' ? <Badge>{t('skills.source.imported')}</Badge> : null}
        </div>
        <p className="line-clamp-2 text-sm text-pretty text-fg-secondary @5xl:line-clamp-1">
          {skill.description}
        </p>
      </div>
      <div className="col-start-2 row-start-1 flex justify-end @5xl:order-last @5xl:col-auto @5xl:row-auto">
        <Menu
          items={items}
          trigger={
            <IconButton label={t('skills.actions.menu', { title: skill.title })} tooltip={false}>
              <Ellipsis aria-hidden="true" />
            </IconButton>
          }
        />
      </div>
      <div className="col-span-2 flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1 @5xl:contents">
        <span className={cx(listMono, 'flex items-baseline gap-2')}>
          <span className="truncate" title={skill.name}>
            {skill.name}
          </span>
          <span className="shrink-0 text-fg-muted">v{skill.version}</span>
        </span>
        <span className="min-w-0">
          <StatusIndicator tone={status.tone} label={status.label} />
        </span>
        <span className={listText}>{t('skills.list.steps', { n: skill.workflowStepCount })}</span>
        <span className={listText}>
          {/* K-469: the head of the table is not read out (`aria-hidden`); the name stays for a screen reader. */}
          <span className="@5xl:sr-only">{t('skills.list.updatedLabel')}: </span>
          {formatDateTime(skill.updatedAt)}
        </span>
      </div>
    </li>
  );
}

/**
 * `/skills`: the skill library. Rows are exactly what `GET /api/skills` returns; the list is
 * kept fresh by `skill.changed` (see `startDefinitionSync`).
 */
export default function SkillsPage() {
  const navigate = useNavigate();
  const [shelf, setShelf] = useState<Shelf>('active');
  const [source, setSource] = useState<SourceFilter>('all');
  const [query, setQuery] = useState('');
  // K-429: a Test mühendisi reads the library; nothing that would change it is drawn.
  const mayWrite = useMayWriteShared();
  const [creating, setCreating] = useState(false);
  const [importing, setImporting] = useState(false);
  const [duplicating, setDuplicating] = useState<SkillSummary | null>(null);
  const [deleting, setDeleting] = useState<SkillSummary | null>(null);

  const skills = useSkills({ archived: shelf === 'archived' });
  const all = skills.data?.items;
  const shown = useMemo(
    () =>
      (all ?? [])
        .filter((skill) => source === 'all' || skill.source === source)
        .filter((skill) => matchesSkill(skill, query))
        .sort((a, b) => a.title.localeCompare(b.title, 'tr-TR')),
    [all, source, query],
  );

  const open = (detail: SkillDetail) =>
    void navigate({ to: '/skills/$name', params: { name: detail.skill.name } });
  const filtered = query.trim() !== '' || source !== 'all';

  return (
    <PageFrame
      title={t('skills.title')}
      description={t('skills.list.intro')}
      count={
        !skills.isPending && !skills.isError && shown.length > 0 ? (
          <PageCount role="status" data-testid="skills-count">
            {t('skills.list.count', { shown: shown.length, total: all?.length ?? 0 })}
          </PageCount>
        ) : null
      }
      actions={
        mayWrite ? (
          <>
            <Button
              icon={<FileUp className="size-3.5" aria-hidden="true" />}
              onClick={() => setImporting(true)}
              data-testid="skills-import"
            >
              {t('skills.actions.import')}
            </Button>
            <Button
              variant="primary"
              icon={<Plus className="size-3.5" aria-hidden="true" />}
              onClick={() => setCreating(true)}
              data-testid="skills-new"
            >
              {t('skills.actions.new')}
            </Button>
          </>
        ) : (
          <SharedReadOnlyNote />
        )
      }
    >
      <div className="flex flex-col gap-4" data-testid="skills-page">
        <PageToolbar>
          <div className="w-full @2xl:w-72">
            <SearchField
              aria-label={t('skills.list.search')}
              placeholder={t('skills.list.searchPlaceholder')}
              value={query}
              onValueChange={setQuery}
              clearLabel={t('skills.list.clearSearch')}
              data-testid="skills-search"
            />
          </div>
          <Select<SourceFilter>
            aria-label={t('skills.list.source')}
            prefix={t('skills.list.source')}
            data-testid="skills-source"
            className="h-9 pointer-coarse:h-10"
            value={source}
            onValueChange={setSource}
            options={[
              { value: 'all', label: t('skills.list.sourceAll') },
              { value: 'builtin', label: t('skills.source.builtin') },
              { value: 'user', label: t('skills.source.user') },
              { value: 'imported', label: t('skills.source.imported') },
            ]}
          />
          <Select<Shelf>
            aria-label={t('skills.list.shelf')}
            prefix={t('skills.list.shelf')}
            data-testid="skills-shelf"
            className="h-9 pointer-coarse:h-10"
            value={shelf}
            onValueChange={setShelf}
            options={[
              { value: 'active', label: t('skills.list.shelfActive') },
              { value: 'archived', label: t('skills.list.shelfArchived') },
            ]}
          />
        </PageToolbar>

        {skills.isPending ? (
          <ListSkeleton label={t('common.loading')} data-testid="skills-loading" />
        ) : skills.isError ? (
          <ErrorState
            compact
            title={t('skills.list.loadFailed')}
            description={readFailureText(skills.error).summary}
            detail={readFailureText(skills.error).detail ?? undefined}
            actions={<Button onClick={() => void skills.refetch()}>{t('common.retry')}</Button>}
          />
        ) : shown.length === 0 ? (
          <div className="flex justify-center rounded-md border border-line bg-panel px-4 py-10">
            <EmptyState
              icon={<BookOpen aria-hidden="true" />}
              title={
                filtered
                  ? t('skills.list.noMatch')
                  : shelf === 'archived'
                    ? t('skills.list.emptyArchived')
                    : t('skills.list.empty')
              }
              description={
                filtered
                  ? t('skills.list.noMatchBody')
                  : shelf === 'archived'
                    ? t('skills.list.emptyArchivedBody')
                    : t('skills.list.emptyBody')
              }
            />
          </div>
        ) : (
          <div className={listCard}>
            <div aria-hidden="true" className={cx(listHeadWide, COLUMNS)}>
              <span>{t('skills.list.column.skill')}</span>
              <span>{t('skills.list.column.name')}</span>
              <span>{t('skills.list.column.status')}</span>
              <span>{t('skills.list.column.steps')}</span>
              <span>{t('skills.list.column.updated')}</span>
              <span />
            </div>
            <ul aria-label={t('skills.list.label')} data-testid="skills-list">
              {shown.map((skill) => (
                <SkillRow
                  key={skill.name}
                  skill={skill}
                  mayWrite={mayWrite}
                  onDuplicate={setDuplicating}
                  onDelete={setDeleting}
                />
              ))}
            </ul>
          </div>
        )}
      </div>

      {mayWrite ? (
        <>
          <NewSkillDialog
            open={creating}
            onOpenChange={setCreating}
            onCreated={(detail) => {
              setCreating(false);
              toast({
                tone: 'success',
                title: t('skills.new.done', { title: detail.skill.title }),
              });
              open(detail);
            }}
          />
          <ImportSkillDialog
            open={importing}
            onOpenChange={setImporting}
            onImported={(detail) => {
              setImporting(false);
              toast({
                tone: 'success',
                title: t('skills.import.done', { title: detail.skill.title }),
                description: t('skills.import.doneBody', {
                  name: detail.skill.name,
                  n: detail.skill.revision,
                }),
              });
              open(detail);
            }}
          />
          <DuplicateSkillDialog
            skill={duplicating}
            onOpenChange={(next) => {
              if (!next) setDuplicating(null);
            }}
            onDuplicated={(detail) => {
              setDuplicating(null);
              toast({
                tone: 'success',
                title: t('skills.duplicate.done', { name: detail.skill.name }),
              });
              open(detail);
            }}
          />
          <DeleteSkillDialog
            skill={deleting}
            onOpenChange={(next) => {
              if (!next) setDeleting(null);
            }}
            onDeleted={(name) => {
              setDeleting(null);
              toast({ tone: 'success', title: t('skills.delete.done', { name }) });
            }}
          />
        </>
      ) : null}
    </PageFrame>
  );
}
