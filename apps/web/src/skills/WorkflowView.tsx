import type { SkillWorkflowStep } from '@studio/contracts';
import type { ReactNode } from 'react';
import { Badge } from '../ds';
import { t } from '../i18n';

/**
 * The workflow of a skill, drawn from its real steps (`SkillDocument.workflow`): an ordered
 * list read top to bottom, each step joined to the next by a connector. No graph library: the
 * order of the list is the flow, and it reads the same with a screen reader.
 *
 * PROPS (fixed):
 * - `steps`: the parsed steps, in order.
 * - `renderActions`: optional controls drawn at the right of a step (the editor's buttons).
 */
export interface WorkflowViewProps {
  steps: readonly SkillWorkflowStep[];
  renderActions?: (step: SkillWorkflowStep, position: number) => ReactNode;
  className?: string;
}

export function WorkflowView({ steps, renderActions, className }: WorkflowViewProps) {
  if (steps.length === 0) {
    return (
      <p className="text-sm text-fg-secondary" data-testid="workflow-empty">
        {t('skills.workflow.empty')}
      </p>
    );
  }
  return (
    <ol
      className={className ?? 'flex flex-col'}
      aria-label={t('skills.workflow.listLabel')}
      data-testid="workflow-view"
    >
      {steps.map((step, position) => {
        const last = position === steps.length - 1;
        return (
          <li
            key={`${step.index}-${step.title}`}
            // `relative`: the screen-reader-only step number is absolutely positioned; without
            // a positioned step it is laid out against the document and makes the page taller
            // than the window.
            className="relative flex gap-3"
            data-testid="workflow-step"
          >
            <div className="flex w-7 shrink-0 flex-col items-center" aria-hidden="true">
              <span className="flex size-7 items-center justify-center rounded-full border border-line-strong bg-panel font-mono text-xs text-fg">
                {position + 1}
              </span>
              {last ? null : (
                <>
                  <span className="w-px flex-1 bg-line-strong" />
                  <span className="-mt-1 text-xs leading-3 text-fg-muted">↓</span>
                </>
              )}
            </div>
            <div className={last ? 'min-w-0 flex-1' : 'min-w-0 flex-1 pb-4'}>
              <div className="flex min-w-0 items-start gap-2 rounded-md border border-line bg-panel px-3 py-2">
                {/* From a container width of 56rem the title has a column of its own and the
                    detail reads beside it, so the steps line up like the rows of a table. */}
                <div className="min-w-0 flex-1 @4xl:grid @4xl:grid-cols-[minmax(0,18rem)_minmax(0,1fr)] @4xl:items-baseline @4xl:gap-x-6">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="sr-only">
                      {t('skills.workflow.stepNumber', { n: position + 1 })}
                    </span>
                    <h3 className="text-sm font-medium break-words text-fg">{step.title}</h3>
                    {step.required ? (
                      <Badge tone="warning">{t('skills.workflow.required')}</Badge>
                    ) : null}
                  </div>
                  {step.detail.trim() === '' ? null : (
                    <p className="mt-1 text-sm break-words whitespace-pre-wrap text-fg-secondary @4xl:mt-0">
                      {step.detail}
                    </p>
                  )}
                </div>
                {renderActions ? (
                  <div className="flex shrink-0 items-center gap-0.5">
                    {renderActions(step, position)}
                  </div>
                ) : null}
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}
