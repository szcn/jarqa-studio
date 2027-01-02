import {
  AgentCapability,
  TaskType,
  type DefinitionIssue,
  type SkillDocument,
  type SkillFile,
  type SkillSummary,
} from '@studio/contracts';
import { Pencil } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import type { SkillEditOpInput } from '../api/skills';
import { Button, Input, Textarea } from '../ds';
import { t } from '../i18n';
import { cx } from '../lib/cx';
import { formatDateTime, formatNumber } from '../lib/format';
import { Fact, FactList } from '../pages/PageFrame';
import { IssueList, sameLabel, SectionMarkdown, ToggleChips, ValueChips, ViewBlock } from './parts';
import { sectionsOfKind } from './sections';
import { SkillKnowledge } from './SkillKnowledge';

type Apply = (ops: SkillEditOpInput[]) => Promise<boolean>;

const splitList = (text: string) =>
  text
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');

function MetadataForm({
  definition,
  apply,
  pending,
  onDone,
}: {
  definition: SkillDocument;
  apply: Apply;
  pending: boolean;
  onDone(): void;
}) {
  const { metadata } = definition;
  const initial = {
    title: metadata.title,
    description: metadata.description,
    version: metadata.version,
    author: metadata.author ?? '',
    domain: metadata.domain ?? '',
    tags: metadata.tags.join(', '),
  };
  const [value, setValue] = useState(initial);
  const set = (field: keyof typeof initial) => (event: { target: { value: string } }) =>
    setValue({ ...value, [field]: event.target.value });

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const ops: SkillEditOpInput[] = [];
    for (const field of ['title', 'description', 'version', 'author', 'domain'] as const) {
      if (value[field].trim() !== initial[field].trim())
        ops.push({ op: 'set_metadata', field, value: value[field].trim() });
    }
    if (splitList(value.tags).join(',') !== metadata.tags.join(','))
      ops.push({ op: 'set_metadata', field: 'tags', value: splitList(value.tags) });
    if (ops.length === 0 || (await apply(ops))) onDone();
  };

  return (
    <form
      onSubmit={(event) => void submit(event)}
      // Short fields: they stop at the width of a line of text, however wide the card is.
      className="flex max-w-(--layout-content-w) flex-col gap-3"
      data-testid="metadata-form"
    >
      <Input
        label={t('skills.fields.title')}
        value={value.title}
        onChange={set('title')}
        maxLength={120}
        disabled={pending}
      />
      <Textarea
        label={t('skills.fields.description')}
        hint={t('skills.fields.descriptionHint')}
        value={value.description}
        onChange={set('description')}
        maxLength={1024}
        rows={3}
        required
        disabled={pending}
      />
      <div className="grid grid-cols-1 gap-3 @2xl:grid-cols-3">
        <Input
          label={t('skills.fields.version')}
          hint={t('skills.fields.versionHint')}
          value={value.version}
          onChange={set('version')}
          maxLength={40}
          className="font-mono"
          disabled={pending}
        />
        <Input
          label={t('skills.fields.author')}
          value={value.author}
          onChange={set('author')}
          maxLength={120}
          disabled={pending}
        />
        <Input
          label={t('skills.fields.domain')}
          value={value.domain}
          onChange={set('domain')}
          maxLength={80}
          disabled={pending}
        />
      </div>
      <Input
        label={t('skills.fields.tags')}
        hint={t('skills.fields.tagsHint')}
        value={value.tags}
        onChange={set('tags')}
        disabled={pending}
      />
      <div className="flex justify-end gap-2">
        <Button onClick={onDone} disabled={pending}>
          {t('common.cancel')}
        </Button>
        <Button type="submit" variant="primary" loading={pending}>
          {t('skills.sections.apply')}
        </Button>
      </div>
    </form>
  );
}

export interface OverviewViewProps {
  definition: SkillDocument;
  issues: readonly DefinitionIssue[];
  /** The saved skill; absent for a draft that has not been saved yet. */
  skill?: SkillSummary;
  files?: readonly SkillFile[];
  apply?: Apply;
  pending: boolean;
}

export function OverviewView({
  definition,
  issues,
  skill,
  files,
  apply,
  pending,
}: OverviewViewProps) {
  const [editing, setEditing] = useState(false);
  const { metadata } = definition;
  const purpose = [
    ...sectionsOfKind(definition.sections, 'purpose'),
    ...sectionsOfKind(definition.sections, 'when_to_use'),
  ];
  const errors = issues.filter((issue) => issue.severity === 'error').length;
  const none = <span className="text-fg-muted">{t('skills.overview.none')}</span>;

  // From a workspace width of 56rem the view has two columns: what the skill is (its card, its
  // purpose, its files) on the left, and how it is matched and run (task types, capabilities,
  // privacy mode) in a narrower column on the right. The three groups stay in the order the
  // narrow view stacks them, so the keyboard order is the same in both; the right column spans
  // the two rows of the left one, and the second row takes the height that is left over.
  const group = 'flex min-w-0 flex-col gap-4 empty:hidden';
  return (
    <div
      className="grid grid-cols-1 gap-4 @4xl:grid-cols-[minmax(0,1fr)_22rem] @4xl:grid-rows-[auto_1fr]"
      data-testid="skill-view-overview"
    >
      <div className={cx(group, '@4xl:col-start-1 @4xl:row-start-1')}>
        {issues.length > 0 ? (
          <ViewBlock
            title={t('skills.issues.title')}
            description={errors > 0 ? t('skills.issues.blocking') : t('skills.issues.warningsOnly')}
          >
            <IssueList issues={issues} />
          </ViewBlock>
        ) : null}

        <ViewBlock
          title={metadata.title}
          testId="overview-metadata"
          actions={
            apply && !editing ? (
              <Button
                size="sm"
                icon={<Pencil className="size-3.5" aria-hidden="true" />}
                onClick={() => setEditing(true)}
                disabled={pending}
                data-testid="metadata-edit"
              >
                {t('skills.overview.editMetadata')}
              </Button>
            ) : null
          }
        >
          {apply && editing ? (
            <MetadataForm
              definition={definition}
              apply={apply}
              pending={pending}
              onDone={() => setEditing(false)}
            />
          ) : (
            <>
              <p className="text-sm text-pretty break-words text-fg-body">
                {metadata.description === '' ? none : metadata.description}
              </p>
              <div className="overflow-hidden rounded-md border border-line-subtle">
                <FactList>
                  <Fact label={t('skills.fields.name')} mono>
                    {metadata.name}
                  </Fact>
                  <Fact label={t('skills.fields.version')} mono>
                    {metadata.version}
                  </Fact>
                  <Fact label={t('skills.fields.author')}>{metadata.author ?? none}</Fact>
                  <Fact label={t('skills.fields.domain')}>{metadata.domain ?? none}</Fact>
                  <Fact label={t('skills.fields.license')}>{metadata.license ?? none}</Fact>
                  <Fact label={t('skills.fields.steps')}>
                    {formatNumber(definition.workflow.length)}
                  </Fact>
                  {skill ? (
                    <>
                      <Fact label={t('skills.fields.source')}>
                        {t(`skills.source.${skill.source}`)}
                      </Fact>
                      <Fact label={t('skills.fields.revision')} mono>
                        {skill.revision}
                      </Fact>
                      <Fact label={t('skills.fields.updatedAt')}>
                        {formatDateTime(skill.updatedAt)}
                      </Fact>
                      <Fact label={t('skills.fields.assigned')}>
                        {formatNumber(skill.assignedAgents.length)}
                      </Fact>
                    </>
                  ) : null}
                </FactList>
              </div>
              <div className="flex flex-col gap-1.5">
                <h3 className="text-xs font-medium text-fg-secondary">{t('skills.fields.tags')}</h3>
                {metadata.tags.length === 0 ? (
                  <p className="text-sm">{none}</p>
                ) : (
                  <ValueChips values={metadata.tags} />
                )}
              </div>
            </>
          )}
        </ViewBlock>
      </div>

      <div className={cx(group, '@4xl:col-start-2 @4xl:row-start-1 @4xl:row-end-3')}>
        <ViewBlock
          title={t('skills.fields.taskTypes')}
          description={t('skills.overview.taskTypesBody')}
          testId="overview-task-types"
        >
          {apply ? (
            <ToggleChips
              label={t('skills.fields.taskTypes')}
              options={TaskType.options}
              selected={metadata.taskTypes}
              disabled={pending}
              onChange={(value) => void apply([{ op: 'set_metadata', field: 'taskTypes', value }])}
            />
          ) : metadata.taskTypes.length === 0 ? (
            <p className="text-sm">{none}</p>
          ) : (
            <ValueChips values={metadata.taskTypes} mono />
          )}
        </ViewBlock>

        <ViewBlock
          title={t('skills.fields.requiredCapabilities')}
          description={t('skills.overview.capabilitiesBody')}
          testId="overview-capabilities"
        >
          {apply ? (
            <ToggleChips
              label={t('skills.fields.requiredCapabilities')}
              options={AgentCapability.options}
              selected={metadata.requiredCapabilities}
              disabled={pending}
              onChange={(value) =>
                void apply([{ op: 'set_metadata', field: 'requiredCapabilities', value }])
              }
            />
          ) : metadata.requiredCapabilities.length === 0 ? (
            <p className="text-sm">{none}</p>
          ) : (
            <ValueChips values={metadata.requiredCapabilities} mono />
          )}
        </ViewBlock>

        {skill ? <SkillKnowledge skill={skill.name} /> : null}
      </div>

      <div className={cx(group, '@4xl:col-start-1 @4xl:row-start-2')}>
        {purpose.map((section) => {
          const kindLabel = t(`skills.sectionKind.${section.kind}`);
          return (
            <ViewBlock
              key={section.id}
              title={section.heading}
              // The same rule as the section tabs: a heading that already says its kind is not repeated.
              kicker={sameLabel(section.heading, kindLabel) ? undefined : kindLabel}
            >
              <SectionMarkdown text={section.markdown} />
            </ViewBlock>
          );
        })}

        {definition.unknownFrontmatterKeys.length > 0 ? (
          <ViewBlock
            title={t('skills.overview.unknownKeys')}
            description={t('skills.overview.unknownKeysBody')}
            testId="overview-unknown-keys"
          >
            <ValueChips values={definition.unknownFrontmatterKeys} mono />
          </ViewBlock>
        ) : null}

        {files && files.length > 0 ? (
          <ViewBlock
            title={t('skills.overview.files')}
            description={t('skills.overview.filesBody')}
            testId="overview-files"
          >
            <ul className="flex flex-col divide-y divide-line-subtle rounded-sm border border-line-subtle">
              {files.map((file) => (
                // A long path wraps on a narrow screen; it is not cut.
                <li key={file.path} className="flex items-center gap-3 px-3 py-1.5 text-sm">
                  <span className="min-w-0 flex-1 font-mono text-xs break-all text-fg">
                    {file.path}
                  </span>
                  <span className="text-xs text-fg-secondary">
                    {t(`skills.fileKind.${file.kind}`)}
                  </span>
                  <span className="font-mono text-xs text-fg-muted">
                    {t('skills.overview.bytes', { n: formatNumber(file.size) })}
                  </span>
                </li>
              ))}
            </ul>
          </ViewBlock>
        ) : null}

        {definition.links.length > 0 ? (
          <ViewBlock title={t('skills.overview.links')} testId="overview-links">
            <ul className="flex flex-col gap-1">
              {definition.links.map((link) => (
                <li key={link.path} className="flex items-center gap-3 text-sm">
                  <span className="min-w-0 flex-1 font-mono text-xs break-all text-fg">
                    {link.path}
                  </span>
                  <span
                    className={link.exists ? 'text-xs text-fg-secondary' : 'text-xs text-warning'}
                  >
                    {link.exists
                      ? t('skills.overview.linkExists')
                      : t('skills.overview.linkMissing')}
                  </span>
                </li>
              ))}
            </ul>
          </ViewBlock>
        ) : null}
      </div>
    </div>
  );
}
