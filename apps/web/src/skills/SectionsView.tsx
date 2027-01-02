import type { SkillDocument, SkillSection, SkillSectionKind } from '@studio/contracts';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { useId, useState, type FormEvent } from 'react';
import type { SkillEditOpInput } from '../api/skills';
import { Button, IconButton, Input, Textarea } from '../ds';
import { t } from '../i18n';
import { sameLabel, SectionMarkdown, ViewBlock } from './parts';
import {
  bulletItems,
  LIST_KINDS,
  sectionsOfKind,
  VIEW_SECTIONS,
  withBullet,
  withoutBullet,
  type SectionView,
} from './sections';

type Apply = (ops: SkillEditOpInput[]) => Promise<boolean>;

interface SectionsViewProps {
  view: SectionView;
  definition: SkillDocument;
  /** Present when the skill may be edited; every change goes to the server as edit operations. */
  apply?: Apply;
  pending: boolean;
}

/**
 * The body sections of one workspace view (instructions, rules, inputs, outputs). A section is
 * shown as the file has it; changes are sent as `set_section` / `add_section` /
 * `remove_section` and the server writes them into the file text.
 */
export function SectionsView({ view, definition, apply, pending }: SectionsViewProps) {
  const kinds: readonly SkillSectionKind[] = VIEW_SECTIONS[view];
  const blocks = kinds.flatMap((kind) => {
    const sections = sectionsOfKind(definition.sections, kind);
    if (sections.length > 0)
      return sections.map((section) => (
        <SectionBlock key={section.id} section={section} apply={apply} pending={pending} />
      ));
    if (kind === 'other') return [];
    return [<MissingSection key={kind} kind={kind} apply={apply} pending={pending} />];
  });
  return (
    // A view always has two sections or more (a kind the file lacks is drawn as "missing"):
    // from a workspace width of 56rem they stand two to a row, each at a reading measure, and
    // the two of a row are as tall as each other.
    <div className="grid grid-cols-1 gap-4 @4xl:grid-cols-2" data-testid={`skill-view-${view}`}>
      {blocks}
      {view === 'instructions' && apply ? <NewSection apply={apply} pending={pending} /> : null}
    </div>
  );
}

function AddItem({
  kind,
  pending,
  onAdd,
}: {
  kind: SkillSectionKind;
  pending: boolean;
  onAdd(text: string): Promise<boolean>;
}) {
  const [text, setText] = useState('');
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (text.trim() === '') return;
    if (await onAdd(text)) setText('');
  };
  return (
    <form
      onSubmit={(event) => void submit(event)}
      className="flex items-end gap-2"
      data-testid={`add-item-${kind}`}
    >
      <div className="min-w-0 flex-1">
        <Input
          label={t(`skills.sections.addItem.${kind as ListKind}`)}
          value={text}
          onChange={(event) => setText(event.target.value)}
          maxLength={500}
          disabled={pending}
        />
      </div>
      <Button
        type="submit"
        icon={<Plus className="size-3.5" aria-hidden="true" />}
        disabled={text.trim() === ''}
        loading={pending}
      >
        {t('skills.sections.add')}
      </Button>
    </form>
  );
}

type ListKind =
  | 'rules'
  | 'decision_points'
  | 'quality_gates'
  | 'inputs'
  | 'preconditions'
  | 'outputs'
  | 'evidence';

function SectionBlock({
  section,
  apply,
  pending,
}: {
  section: SkillSection;
  apply?: Apply;
  pending: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const isList = LIST_KINDS.includes(section.kind);
  const items = isList ? bulletItems(section.markdown) : null;
  const empty = section.markdown.trim() === '';
  const kindLabel = t(`skills.sectionKind.${section.kind}`);

  const startEdit = () => {
    setText(section.markdown.replace(/\s+$/, ''));
    setEditing(true);
  };
  const saveEdit = async (event: FormEvent) => {
    event.preventDefault();
    if (await apply?.([{ op: 'set_section', id: section.id, markdown: text }])) setEditing(false);
  };

  return (
    <ViewBlock
      title={section.heading}
      kicker={sameLabel(section.heading, kindLabel) ? undefined : kindLabel}
      testId={`section-${section.id}`}
      actions={
        apply && !editing ? (
          <>
            <IconButton
              size="sm"
              label={t('skills.sections.editSection', { heading: section.heading })}
              onClick={startEdit}
              disabled={pending}
            >
              <Pencil aria-hidden="true" />
            </IconButton>
            <IconButton
              size="sm"
              label={t('skills.sections.removeSection', { heading: section.heading })}
              onClick={() => void apply([{ op: 'remove_section', id: section.id }])}
              disabled={pending}
            >
              <Trash2 aria-hidden="true" />
            </IconButton>
          </>
        ) : null
      }
    >
      {editing ? (
        <form onSubmit={(event) => void saveEdit(event)} className="flex flex-col gap-3">
          <Textarea
            label={t('skills.sections.bodyLabel', { heading: section.heading })}
            hint={t('skills.sections.bodyHint')}
            value={text}
            onChange={(event) => setText(event.target.value)}
            maxHeight={420}
            rows={6}
            className="font-mono"
            disabled={pending}
          />
          <div className="flex justify-end gap-2">
            <Button onClick={() => setEditing(false)} disabled={pending}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" variant="primary" loading={pending}>
              {t('skills.sections.apply')}
            </Button>
          </div>
        </form>
      ) : (
        <>
          {empty ? (
            <p className="text-sm text-fg-muted">{t('skills.sections.emptyBody')}</p>
          ) : items !== null ? (
            <ul className="flex flex-col gap-1" data-testid={`items-${section.id}`}>
              {items.map((item, position) => (
                <li
                  key={`${position}-${item.text}`}
                  className="flex items-start gap-2 rounded-sm px-1 py-0.5 text-sm text-fg-body"
                >
                  <span
                    aria-hidden="true"
                    className="mt-2 size-1 shrink-0 rounded-full bg-neutral"
                  />
                  <span className="min-w-0 flex-1 break-words whitespace-pre-wrap">
                    {item.text}
                  </span>
                  {apply ? (
                    <IconButton
                      size="sm"
                      label={t('skills.sections.removeItem', { text: item.text.slice(0, 60) })}
                      disabled={pending}
                      onClick={() =>
                        void apply([
                          {
                            op: 'set_section',
                            id: section.id,
                            markdown: withoutBullet(section.markdown, position),
                          },
                        ])
                      }
                    >
                      <Trash2 aria-hidden="true" />
                    </IconButton>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <SectionMarkdown text={section.markdown} />
          )}
          {apply && isList && (items !== null || empty) ? (
            <AddItem
              kind={section.kind}
              pending={pending}
              onAdd={(item) =>
                apply([
                  {
                    op: 'set_section',
                    id: section.id,
                    markdown: withBullet(section.markdown, item),
                  },
                ])
              }
            />
          ) : null}
        </>
      )}
    </ViewBlock>
  );
}

/** A section kind the file does not have yet: says so, and offers to add it. */
function MissingSection({
  kind,
  apply,
  pending,
}: {
  kind: Exclude<SkillSectionKind, 'other'>;
  apply?: Apply;
  pending: boolean;
}) {
  const [text, setText] = useState('');
  const heading = t(`skills.sectionKind.${kind}`);
  const isList = LIST_KINDS.includes(kind);
  const add = (markdown: string) =>
    apply ? apply([{ op: 'add_section', kind, heading, markdown }]) : Promise.resolve(false);

  return (
    <ViewBlock title={heading} testId={`section-missing-${kind}`}>
      <p className="text-sm text-fg-muted">{t('skills.sections.missing')}</p>
      {!apply ? null : isList ? (
        <AddItem kind={kind} pending={pending} onAdd={(item) => add(withBullet('', item))} />
      ) : (
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (text.trim() !== '') void add(text).then((done) => done && setText(''));
          }}
        >
          <Textarea
            label={t('skills.sections.bodyLabel', { heading })}
            value={text}
            onChange={(event) => setText(event.target.value)}
            rows={3}
            disabled={pending}
          />
          <div className="flex justify-end">
            <Button type="submit" disabled={text.trim() === ''} loading={pending}>
              {t('skills.sections.addSection')}
            </Button>
          </div>
        </form>
      )}
    </ViewBlock>
  );
}

/** A free section with its own heading (`other`): kept by the parser as the user wrote it. */
function NewSection({ apply, pending }: { apply: Apply; pending: boolean }) {
  const [open, setOpen] = useState(false);
  const [heading, setHeading] = useState('');
  const [text, setText] = useState('');
  const formId = useId();

  if (!open)
    return (
      <div>
        <Button
          icon={<Plus className="size-3.5" aria-hidden="true" />}
          onClick={() => setOpen(true)}
          data-testid="new-section-open"
        >
          {t('skills.sections.newSection')}
        </Button>
      </div>
    );
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (heading.trim() === '') return;
    const done = await apply([
      { op: 'add_section', kind: 'other', heading: heading.trim(), markdown: text },
    ]);
    if (done) {
      setOpen(false);
      setHeading('');
      setText('');
    }
  };
  return (
    <ViewBlock title={t('skills.sections.newSection')} testId="new-section">
      <form id={formId} onSubmit={(event) => void submit(event)} className="flex flex-col gap-3">
        <Input
          label={t('skills.sections.headingLabel')}
          value={heading}
          onChange={(event) => setHeading(event.target.value)}
          maxLength={200}
          required
          disabled={pending}
        />
        <Textarea
          label={t('skills.sections.newBodyLabel')}
          hint={t('skills.sections.bodyHint')}
          value={text}
          onChange={(event) => setText(event.target.value)}
          rows={4}
          disabled={pending}
        />
        <div className="flex justify-end gap-2">
          <Button onClick={() => setOpen(false)} disabled={pending}>
            {t('common.cancel')}
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={heading.trim() === ''}
            loading={pending}
          >
            {t('skills.sections.addSection')}
          </Button>
        </div>
      </form>
    </ViewBlock>
  );
}
