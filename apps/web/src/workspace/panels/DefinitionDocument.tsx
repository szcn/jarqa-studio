import { lazy, Suspense, useMemo, useState } from 'react';
import { Badge, Button, Tab, TabList, TabPanel, Tabs, Textarea } from '../../ds';
import { t, type MessageKey } from '../../i18n';
import { cx } from '../../lib/cx';
import { formatNumber } from '../../lib/format';
import {
  changedFields,
  fieldItems,
  removedFields,
  splitDefinition,
  type FieldChange,
} from './frontmatter';
import { diffHunks, diffLines, summarizeDiff } from './lineDiff';
import { Muted, PanelLoading, Section } from './parts';

const Markdown = lazy(() =>
  import('../../chat/Markdown').then((module) => ({ default: module.Markdown })),
);

/** Display names of the front matter keys of `SKILL.md` and `AGENT.md`; others show as written. */
const FIELD_LABELS: Record<string, MessageKey> = {
  name: 'drafts.fields.name',
  description: 'drafts.fields.description',
  model: 'drafts.fields.model',
  tools: 'drafts.fields.tools',
  license: 'drafts.fields.license',
  'allowed-tools': 'drafts.fields.tools',
  'metadata.studio-title': 'drafts.fields.title',
  'metadata.studio-version': 'drafts.fields.version',
  'studio.title': 'drafts.fields.title',
  'studio.role': 'drafts.fields.role',
  'studio.version': 'drafts.fields.version',
  'studio.status': 'drafts.fields.status',
  'studio.provider': 'drafts.fields.provider',
  'studio.expertise': 'drafts.fields.expertise',
  'studio.capabilities': 'drafts.fields.capabilities',
  'studio.supported-tasks': 'drafts.fields.supportedTasks',
  'studio.skills': 'drafts.fields.skills',
  'studio.inputs': 'drafts.fields.inputs',
  'studio.output-format': 'drafts.fields.outputFormat',
  'studio.quality-criteria': 'drafts.fields.qualityCriteria',
  'studio.evidence-requirements': 'drafts.fields.evidenceRequirements',
  'studio.limits': 'drafts.fields.limits',
};

const CHANGE_LABEL: Record<FieldChange, MessageKey> = {
  added: 'drafts.changes.fieldAdded',
  changed: 'drafts.changes.fieldChanged',
};

/**
 * One line naming what the last update changed: the fields, the body, and the line counts.
 * Nothing when there is no previous text or nothing differs.
 */
export function ChangeSummary({
  markdown,
  previous,
}: {
  markdown: string;
  previous: string | null;
}) {
  const change = useMemo(() => {
    if (previous === null || previous === markdown) return null;
    const now = splitDefinition(markdown);
    const before = splitDefinition(previous);
    const summary = summarizeDiff(diffLines(previous, markdown));
    return {
      fields: Object.keys(changedFields(before.fields, now.fields)),
      removed: removedFields(before.fields, now.fields),
      body: before.body !== now.body,
      added: summary.added,
      removedLines: summary.removed,
    };
  }, [markdown, previous]);
  if (change === null) return null;
  const label = (key: string) => (FIELD_LABELS[key] ? t(FIELD_LABELS[key]) : key);
  const names = [...change.fields.map(label), ...(change.body ? [t('drafts.body.heading')] : [])];
  return (
    <div
      data-testid="draft-change-summary"
      className="flex flex-col gap-1.5 rounded-sm border border-ai-line bg-ai-soft px-3 py-2"
    >
      <p className="text-xs text-fg-secondary">
        {t('drafts.changes.summary', {
          added: formatNumber(change.added),
          removed: formatNumber(change.removedLines),
        })}
      </p>
      {names.length > 0 ? (
        <ul aria-label={t('drafts.changes.changedList')} className="flex flex-wrap gap-1.5">
          {names.map((name) => (
            <li key={name}>
              <Badge tone="ai">{name}</Badge>
            </li>
          ))}
        </ul>
      ) : null}
      {change.removed.length > 0 ? (
        <p className="text-xs text-fg-muted">
          {t('drafts.changes.fieldsRemoved', { fields: change.removed.map(label).join(', ') })}
        </p>
      ) : null}
    </div>
  );
}

type View = 'overview' | 'source' | 'changes';

/** The text an edit was made on (FAZ 8, K-248): sent as `baseIteration` with the edit. */
export interface EditBase {
  iteration: number;
  markdown: string;
}

export interface DefinitionDocumentProps {
  /** The file text (`SKILL.md` or `AGENT.md`). */
  markdown: string;
  /** The text before the last update; null when there is nothing to compare with. */
  previous?: string | null;
  /** The draft iteration `markdown` is; an edit remembers the one it started on. */
  iteration?: number;
  /**
   * Given: the source can be edited by hand and applied. Rejects with the reason on failure.
   * `base` is the text (and iteration) the edit started from, when `iteration` is known.
   */
  onApply?: (content: string, base?: EditBase) => Promise<void>;
  /** Text of a failed `onApply`. */
  applyError?: string | null;
}

/**
 * A definition file in three views: the front matter fields with the rendered body, the source
 * with line numbers, and what changed since `previous`. Changed fields and lines are marked in
 * all three (a badge or a "+" column, never colour alone).
 */
export function DefinitionDocument({
  markdown,
  previous = null,
  iteration,
  onApply,
  applyError = null,
}: DefinitionDocumentProps) {
  const [view, setView] = useState<View>('overview');
  const [editing, setEditing] = useState<string | null>(null);
  const [editBase, setEditBase] = useState<EditBase | undefined>(undefined);
  const [applying, setApplying] = useState(false);

  const parts = useMemo(() => splitDefinition(markdown), [markdown]);
  const before = useMemo(() => (previous === null ? null : splitDefinition(previous)), [previous]);
  const rows = useMemo(
    () => (previous === null ? [] : diffLines(previous, markdown)),
    [previous, markdown],
  );
  const summary = useMemo(() => summarizeDiff(rows), [rows]);
  const fieldChanges = before === null ? {} : changedFields(before.fields, parts.fields);
  const goneFields = before === null ? [] : removedFields(before.fields, parts.fields);
  const bodyChanged = before !== null && before.body !== parts.body;
  const hasChanges = summary.added + summary.removed > 0;
  const sourceLines = useMemo(() => markdown.replace(/\n$/, '').split('\n'), [markdown]);

  async function apply() {
    if (editing === null || !onApply) return;
    setApplying(true);
    try {
      await onApply(editing, editBase);
      setEditing(null);
    } catch {
      // The caller shows the reason (`applyError`); the text stays in the field.
    } finally {
      setApplying(false);
    }
  }

  return (
    <Tabs
      value={view}
      onValueChange={(value) => setView(value as View)}
      className="flex min-w-0 flex-col gap-3"
    >
      <div className="flex h-8 items-stretch border-b border-line-subtle">
        <TabList aria-label={t('drafts.views.label')}>
          <Tab value="overview">{t('drafts.views.overview')}</Tab>
          <Tab value="source">{t('drafts.views.source')}</Tab>
          <Tab value="changes" disabled={previous === null}>
            {t('drafts.views.changes')}
            {hasChanges ? (
              <span className="font-mono text-xs text-fg-muted">
                +{formatNumber(summary.added)} −{formatNumber(summary.removed)}
              </span>
            ) : null}
          </Tab>
        </TabList>
      </div>

      <TabPanel value="overview" className="flex flex-col gap-4">
        {parts.hasFrontmatter ? (
          <Section title={t('drafts.fields.heading')}>
            <dl data-testid="definition-fields" className="flex flex-col">
              {parts.fields.map((field) => {
                const change = fieldChanges[field.key];
                const items = fieldItems(field.raw);
                const labelKey = FIELD_LABELS[field.key];
                return (
                  <div
                    key={field.key}
                    data-field={field.key}
                    data-changed={change}
                    className={cx(
                      'flex flex-col gap-1 border-b border-line-subtle px-2 py-2 last:border-b-0',
                      change && 'bg-ai-soft',
                    )}
                  >
                    <dt className="flex flex-wrap items-center gap-2 text-xs text-fg-secondary">
                      <span className={labelKey ? undefined : 'font-mono'}>
                        {labelKey ? t(labelKey) : field.key}
                      </span>
                      {change ? <Badge tone="ai">{t(CHANGE_LABEL[change])}</Badge> : null}
                    </dt>
                    <dd className="min-w-0 text-sm break-words text-fg-body">
                      {items.length === 0 ? (
                        <span className="text-fg-muted">{t('drafts.fields.empty')}</span>
                      ) : items.length === 1 ? (
                        <span className="whitespace-pre-wrap">{items[0]}</span>
                      ) : (
                        <ul className="flex flex-wrap gap-1.5">
                          {items.map((item, index) => (
                            <li
                              key={`${index}:${item}`}
                              className="rounded-xs border border-line bg-panel px-1.5 py-0.5 text-xs"
                            >
                              {item}
                            </li>
                          ))}
                        </ul>
                      )}
                    </dd>
                  </div>
                );
              })}
            </dl>
            {goneFields.length > 0 ? (
              <p data-testid="definition-removed-fields" className="text-xs text-fg-muted">
                {t('drafts.changes.fieldsRemoved', { fields: goneFields.join(', ') })}
              </p>
            ) : null}
          </Section>
        ) : (
          <Muted>{t('drafts.fields.none')}</Muted>
        )}
        <Section title={t('drafts.body.heading')}>
          {bodyChanged ? (
            <p className="flex items-center gap-2 text-xs text-fg-secondary">
              <Badge tone="ai">{t('drafts.changes.fieldChanged')}</Badge>
              {t('drafts.changes.bodyChanged')}
            </p>
          ) : null}
          {parts.body.trim() === '' ? (
            <Muted>{t('drafts.body.empty')}</Muted>
          ) : (
            <div data-testid="definition-preview" className="rounded-sm border border-line p-3">
              <Suspense fallback={<PanelLoading />}>
                <Markdown text={parts.body} />
              </Suspense>
            </div>
          )}
        </Section>
      </TabPanel>

      <TabPanel value="source" className="flex flex-col gap-2">
        {editing === null ? (
          <>
            {onApply ? (
              <div className="flex justify-end">
                <Button
                  size="sm"
                  onClick={() => {
                    setEditing(markdown);
                    setEditBase(iteration === undefined ? undefined : { iteration, markdown });
                  }}
                >
                  {t('drafts.edit.start')}
                </Button>
              </div>
            ) : null}
            <ol
              aria-label={t('drafts.views.source')}
              data-testid="definition-source"
              className="overflow-x-auto rounded-sm border border-line bg-sunken py-1.5 font-mono text-xs text-fg-body"
            >
              {sourceLines.map((line, index) => {
                const changed = summary.addedLines.has(index + 1);
                return (
                  <li
                    key={index}
                    data-changed={changed ? '' : undefined}
                    className={cx('flex min-w-max gap-2 px-2', changed && 'bg-success-soft')}
                  >
                    <span aria-hidden="true" className="w-8 shrink-0 text-right text-fg-muted">
                      {index + 1}
                    </span>
                    <span className="w-3 shrink-0 text-success">
                      {changed ? (
                        <>
                          <span aria-hidden="true">+</span>
                          <span className="sr-only">{t('drafts.changes.lineChanged')}</span>
                        </>
                      ) : null}
                    </span>
                    <span className="whitespace-pre">{line === '' ? ' ' : line}</span>
                  </li>
                );
              })}
            </ol>
          </>
        ) : (
          <form
            className="flex flex-col gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void apply();
            }}
          >
            <Textarea
              label={t('drafts.edit.label')}
              hint={t('drafts.edit.hint')}
              error={applyError ?? undefined}
              value={editing}
              onChange={(event) => setEditing(event.target.value)}
              maxHeight={480}
              rows={12}
              spellCheck={false}
              className="font-mono"
            />
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" disabled={applying} onClick={() => setEditing(null)}>
                {t('drafts.edit.cancel')}
              </Button>
              <Button
                type="submit"
                variant="primary"
                loading={applying}
                disabled={editing === markdown || editing.trim() === ''}
              >
                {t('drafts.edit.apply')}
              </Button>
            </div>
          </form>
        )}
      </TabPanel>

      <TabPanel value="changes" className="flex flex-col gap-2">
        {previous === null ? (
          <Muted>{t('drafts.changes.first')}</Muted>
        ) : !hasChanges ? (
          <Muted>{t('drafts.changes.none')}</Muted>
        ) : (
          <>
            <p className="text-xs text-fg-secondary">
              {t('drafts.changes.summary', {
                added: formatNumber(summary.added),
                removed: formatNumber(summary.removed),
              })}
            </p>
            {diffHunks(rows).map((hunk, hunkIndex) => (
              <ol
                key={hunkIndex}
                data-testid="definition-diff"
                className="overflow-x-auto rounded-sm border border-line bg-sunken py-1.5 font-mono text-xs text-fg-body"
              >
                {hunk.map((row, index) => (
                  <li
                    key={index}
                    data-kind={row.kind}
                    className={cx(
                      'flex min-w-max gap-2 px-2',
                      row.kind === 'added' && 'bg-success-soft',
                      row.kind === 'removed' && 'bg-failure-soft',
                    )}
                  >
                    <span aria-hidden="true" className="w-8 shrink-0 text-right text-fg-muted">
                      {row.oldLine ?? ''}
                    </span>
                    <span aria-hidden="true" className="w-8 shrink-0 text-right text-fg-muted">
                      {row.newLine ?? ''}
                    </span>
                    <span className="w-3 shrink-0">
                      {row.kind === 'context' ? null : (
                        <>
                          <span aria-hidden="true">{row.kind === 'added' ? '+' : '−'}</span>
                          <span className="sr-only">
                            {t(
                              row.kind === 'added'
                                ? 'drafts.changes.lineAdded'
                                : 'drafts.changes.lineRemoved',
                            )}
                          </span>
                        </>
                      )}
                    </span>
                    <span className="whitespace-pre">{row.text === '' ? ' ' : row.text}</span>
                  </li>
                ))}
              </ol>
            ))}
          </>
        )}
      </TabPanel>
    </Tabs>
  );
}
