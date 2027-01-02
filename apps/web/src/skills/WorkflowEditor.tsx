import type { SkillWorkflowStep } from '@studio/contracts';
import { ArrowDown, ArrowUp, Pencil, Plus, Trash2 } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import type { SkillEditOpInput } from '../api/skills';
import { Button, IconButton, Input, Textarea } from '../ds';
import { t } from '../i18n';
import { ViewBlock } from './parts';
import { WorkflowView } from './WorkflowView';

type Apply = (ops: SkillEditOpInput[]) => Promise<boolean>;

interface StepFormValue {
  title: string;
  detail: string;
  required: boolean;
}

function StepForm({
  initial,
  submitLabel,
  pending,
  onSubmit,
  onCancel,
  testId,
}: {
  initial: StepFormValue;
  submitLabel: string;
  pending: boolean;
  onSubmit(value: StepFormValue): Promise<boolean>;
  onCancel?(): void;
  testId: string;
}) {
  const [value, setValue] = useState(initial);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (value.title.trim() === '') return;
    if ((await onSubmit(value)) && !onCancel) setValue(initial);
  };
  return (
    <form
      onSubmit={(event) => void submit(event)}
      className="flex flex-col gap-3"
      data-testid={testId}
    >
      <Input
        label={t('skills.workflow.stepTitle')}
        value={value.title}
        onChange={(event) => setValue({ ...value, title: event.target.value })}
        maxLength={200}
        required
        disabled={pending}
      />
      <Textarea
        label={t('skills.workflow.stepDetail')}
        value={value.detail}
        onChange={(event) => setValue({ ...value, detail: event.target.value })}
        maxLength={4000}
        rows={2}
        disabled={pending}
      />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="inline-flex items-center gap-2 text-sm text-fg-body">
          <input
            type="checkbox"
            checked={value.required}
            onChange={(event) => setValue({ ...value, required: event.target.checked })}
            disabled={pending}
          />
          {t('skills.workflow.stepRequired')}
        </label>
        <div className="flex gap-2">
          {onCancel ? (
            <Button onClick={onCancel} disabled={pending}>
              {t('common.cancel')}
            </Button>
          ) : null}
          <Button
            type="submit"
            variant={onCancel ? 'primary' : 'secondary'}
            disabled={value.title.trim() === ''}
            loading={pending}
            icon={onCancel ? undefined : <Plus className="size-3.5" aria-hidden="true" />}
          >
            {submitLabel}
          </Button>
        </div>
      </div>
    </form>
  );
}

/**
 * The workflow view of the workspace: the flow drawn from the real steps, and (when the skill
 * may be edited) step operations sent to the server: add, change, remove, move.
 */
export function WorkflowEditor({
  steps,
  apply,
  pending,
}: {
  steps: readonly SkillWorkflowStep[];
  apply?: Apply;
  pending: boolean;
}) {
  const [editing, setEditing] = useState<number | null>(null);
  const edited = editing === null ? undefined : steps.find((step) => step.index === editing);

  return (
    <div className="flex flex-col gap-4" data-testid="skill-view-workflow">
      {/* B71-10: the steps are h3; the other views open with their h2 (ViewBlock), this one too. */}
      <h2 className="sr-only">{t('skills.workflow.listLabel')}</h2>
      <WorkflowView
        steps={steps}
        renderActions={
          apply
            ? (step, position) => (
                <>
                  <IconButton
                    size="sm"
                    label={t('skills.workflow.moveUp', { title: step.title })}
                    disabled={pending || position === 0}
                    onClick={() =>
                      void apply([{ op: 'move_step', from: step.index, to: step.index - 1 }])
                    }
                  >
                    <ArrowUp aria-hidden="true" />
                  </IconButton>
                  <IconButton
                    size="sm"
                    label={t('skills.workflow.moveDown', { title: step.title })}
                    disabled={pending || position === steps.length - 1}
                    onClick={() =>
                      void apply([{ op: 'move_step', from: step.index, to: step.index + 1 }])
                    }
                  >
                    <ArrowDown aria-hidden="true" />
                  </IconButton>
                  <IconButton
                    size="sm"
                    label={t('skills.workflow.editStep', { title: step.title })}
                    disabled={pending}
                    onClick={() => setEditing(step.index)}
                  >
                    <Pencil aria-hidden="true" />
                  </IconButton>
                  <IconButton
                    size="sm"
                    label={t('skills.workflow.removeStep', { title: step.title })}
                    disabled={pending}
                    onClick={() => {
                      setEditing(null);
                      void apply([{ op: 'remove_step', index: step.index }]);
                    }}
                  >
                    <Trash2 aria-hidden="true" />
                  </IconButton>
                </>
              )
            : undefined
        }
      />
      {/* The step forms are short fields: their card keeps the width of a line of text under
          a list that is as wide as the page, and starts where the step cards start (past the
          column of step numbers). */}
      {apply && edited ? (
        <div className="max-w-(--layout-content-w) @4xl:ml-10">
          <ViewBlock title={t('skills.workflow.editTitle', { title: edited.title })}>
            <StepForm
              key={edited.index}
              testId="step-edit-form"
              initial={{ title: edited.title, detail: edited.detail, required: edited.required }}
              submitLabel={t('skills.sections.apply')}
              pending={pending}
              onCancel={() => setEditing(null)}
              onSubmit={async (value) => {
                const done = await apply([
                  {
                    op: 'update_step',
                    index: edited.index,
                    title: value.title.trim(),
                    detail: value.detail,
                    required: value.required,
                  },
                ]);
                if (done) setEditing(null);
                return done;
              }}
            />
          </ViewBlock>
        </div>
      ) : null}
      {apply && !edited ? (
        <div className="max-w-(--layout-content-w) @4xl:ml-10">
          <ViewBlock title={t('skills.workflow.addTitle')}>
            <StepForm
              testId="step-add-form"
              initial={{ title: '', detail: '', required: false }}
              submitLabel={t('skills.workflow.addStep')}
              pending={pending}
              onSubmit={(value) =>
                apply([
                  {
                    op: 'add_step',
                    title: value.title.trim(),
                    detail: value.detail,
                    required: value.required,
                  },
                ])
              }
            />
          </ViewBlock>
        </div>
      ) : null}
    </div>
  );
}
