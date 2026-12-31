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
  Search,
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
  Input,
  Menu,
  Select,
  Skeleton,
  StatusIndicator,
  toast,
  type MenuEntry,
} from '../../ds';
import { SharedReadOnlyNote } from '../../deploy/RoleNotes';
import { useMayWriteShared } from '../../deploy/useDeploymentFacts';
import { t } from '../../i18n';
import { formatDateTime } from '../../lib/format';
import { exportSkill, setSkillArchived } from '../../skills/actions';
import {
  DeleteSkillDialog,
  DuplicateSkillDialog,
  ImportSkillDialog,
  NewSkillDialog,
} from '../../skills/SkillDialogs';
import { PageFrame } from '../PageFrame';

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
      className="flex items-start gap-3 px-4 py-3"
      data-testid={`skill-row-${skill.name}`}
      data-source={skill.source}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Link
            to="/skills/$name"
            params={{ name: skill.name }}
            className="text-sm font-semibold break-words text-fg underline-offset-2 hover:underline"
          >
            {skill.title}
          </Link>
          {builtin ? <Badge>{t('skills.source.builtin')}</Badge> : null}
          {skill.source === 'imported' ? <Badge>{t('skills.source.imported')}</Badge> : null}
        </div>
        <p className="line-clamp-2 text-sm text-pretty text-fg-secondary">{skill.description}</p>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-muted">
          <span className="font-mono">{skill.name}</span>
          <span className="font-mono">v{skill.version}</span>
          <StatusIndicator tone={status.tone} label={status.label} />
          <span>{t('skills.list.steps', { n: skill.workflowStepCount })}</span>
          <span>{t('skills.list.updated', { time: formatDateTime(skill.updatedAt) })}</span>
        </div>
      </div>
      <Menu
        items={items}
        trigger={
          <IconButton label={t('skills.actions.menu', { title: skill.title })} tooltip={false}>
            <Ellipsis aria-hidden="true" />
          </IconButton>
        }
      />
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
    <PageFrame title={t('skills.title')} description={t('skills.list.intro')}>
      <div className="flex flex-col gap-4" data-testid="skills-page">
        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-48 flex-1">
            <Input
              type="search"
              label={t('skills.list.search')}
              placeholder={t('skills.list.searchPlaceholder')}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              leading={<Search aria-hidden="true" />}
              data-testid="skills-search"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <span id="skills-source-label" className="text-xs font-medium text-fg-secondary">
              {t('skills.list.source')}
            </span>
            <Select<SourceFilter>
              aria-labelledby="skills-source-label"
              data-testid="skills-source"
              value={source}
              onValueChange={setSource}
              options={[
                { value: 'all', label: t('skills.list.sourceAll') },
                { value: 'builtin', label: t('skills.source.builtin') },
                { value: 'user', label: t('skills.source.user') },
                { value: 'imported', label: t('skills.source.imported') },
              ]}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <span id="skills-shelf-label" className="text-xs font-medium text-fg-secondary">
              {t('skills.list.shelf')}
            </span>
            <Select<Shelf>
              aria-labelledby="skills-shelf-label"
              data-testid="skills-shelf"
              value={shelf}
              onValueChange={setShelf}
              options={[
                { value: 'active', label: t('skills.list.shelfActive') },
                { value: 'archived', label: t('skills.list.shelfArchived') },
              ]}
            />
          </div>
          {mayWrite ? (
            <div className="flex gap-2">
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
            </div>
          ) : (
            <SharedReadOnlyNote className="pb-1.5" />
          )}
        </div>

        {skills.isPending ? (
          <div
            className="flex flex-col gap-3 rounded-md border border-line bg-panel p-4"
            aria-busy="true"
            aria-label={t('common.loading')}
            data-testid="skills-loading"
          >
            <Skeleton className="h-5 w-1/3" />
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-5 w-1/4" />
            <Skeleton className="h-4 w-1/2" />
          </div>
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
          <>
            <p className="text-xs text-fg-muted" role="status" data-testid="skills-count">
              {t('skills.list.count', { shown: shown.length, total: all?.length ?? 0 })}
            </p>
            <ul
              className="flex flex-col divide-y divide-line-subtle rounded-md border border-line bg-panel"
              aria-label={t('skills.list.label')}
              data-testid="skills-list"
            >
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
          </>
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
