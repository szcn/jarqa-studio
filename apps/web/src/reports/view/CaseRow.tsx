import {
  reportCaseBoxes,
  reportCaseLine,
  reportCaseStatus,
  reportScreenshots,
  type ReportCase,
  type ReportCaseBox,
  type ReportCaseStatus,
  type ReportEvidence,
} from '@studio/contracts';
import { Check, ChevronDown } from 'lucide-react';
import { Badge, Button } from '../../ds';
import { t } from '../../i18n';
import { cx } from '../../lib/cx';
import { formatDuration } from '../../lib/format';
import { tagLabel } from '../../runs/tags';
import { CASE_STATUS, statusLabel, typeLabel } from './model';
import { Shots } from './Shots';

/** Names the agent wrote in backticks are shown as code. */
function Prose({ text }: { text: string }) {
  return text.split(/`([^`]+)`/).map((part, index) =>
    index % 2 === 1 ? (
      <code key={index} className="font-mono text-xs">
        {part}
      </code>
    ) : (
      part
    ),
  );
}

const RESULT_BOX: Partial<Record<ReportCaseStatus, string>> = {
  passed: 'bg-success-soft',
  failed: 'bg-failure-soft',
  question: 'bg-warning-soft',
  inconclusive: 'bg-warning-soft',
  error: 'bg-warning-soft',
};

function Box({ box, status }: { box: ReportCaseBox; status: ReportCaseStatus }) {
  const notRun = box.kind === 'reason' && ['skipped', 'blocked', 'cancelled'].includes(status);
  return (
    <section
      className={cx(
        'flex min-w-0 flex-col gap-1.5 rounded-md border p-3.5',
        box.kind === 'expected'
          ? 'border-line bg-canvas'
          : cx('border-transparent', RESULT_BOX[status] ?? 'bg-raised'),
      )}
      data-testid={`report-box-${box.kind}`}
    >
      <h4 className="text-xs font-semibold text-fg-secondary">
        {t(notRun ? 'report.view.box.notRun' : `report.view.box.${box.kind}`)}
      </h4>
      {box.lead !== null ? (
        <p className="text-base font-semibold break-words text-fg">
          <Prose text={box.lead} />
        </p>
      ) : null}
      {box.points.length > 0 ? (
        <ul
          className={cx(
            'flex flex-col gap-1 text-base break-words text-fg-body',
            box.points.length > 1 || box.lead !== null ? 'list-disc pl-4 marker:text-fg-muted' : '',
          )}
        >
          {box.points.map((point, index) => (
            <li key={index}>
              <Prose text={point} />
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function Body({
  item,
  status,
  shots,
  onOpenRecord,
}: {
  item: ReportCase;
  status: ReportCaseStatus;
  shots: readonly ReportEvidence[];
  onOpenRecord?: ((caseId: string) => void) | undefined;
}) {
  const boxes = reportCaseBoxes(item);
  const steps = item.steps ?? [];
  const facts = [
    ...(item.testType !== undefined ? [typeLabel(item.testType)] : []),
    ...(item.durationMs !== null
      ? [t('report.view.took', { duration: formatDuration(item.durationMs) })]
      : []),
    ...(item.requirement ? [t('report.view.basis', { text: item.requirement })] : []),
    ...(item.retracted ? [t('report.sections.retracted')] : []),
  ];
  return (
    <div className="flex min-w-0 flex-col gap-5 px-4 pt-1 pb-4 @xl:px-5">
      <div
        className={cx(
          'grid min-w-0 grid-cols-1 items-start gap-x-8 gap-y-5',
          steps.length > 0 && boxes.length > 0 && '@3xl:grid-cols-2',
        )}
      >
        {steps.length > 0 ? (
          <div className="flex min-w-0 flex-col gap-2">
            <h4 className="text-xs font-semibold text-fg-secondary">
              {t('report.view.whatWasDone')}
            </h4>
            <ol className="flex flex-col gap-2.5" data-testid="report-row-steps">
              {steps.map((step, index) => (
                <li key={index} className="flex min-w-0 gap-3 text-base text-fg-body">
                  <span
                    className="grid size-6 shrink-0 place-items-center rounded-full border border-line bg-canvas text-xs font-medium text-fg tabular-nums"
                    aria-hidden="true"
                  >
                    {index + 1}
                  </span>
                  <span className="min-w-0 break-words">
                    <Prose text={step} />
                  </span>
                </li>
              ))}
            </ol>
          </div>
        ) : null}
        {boxes.length > 0 ? (
          <div className="flex min-w-0 flex-col gap-3">
            {boxes.map((box) => (
              <Box key={box.kind} box={box} status={status} />
            ))}
          </div>
        ) : null}
      </div>
      {shots.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-2">
          <h4 className="text-xs font-semibold text-fg-secondary">{t('report.view.shots')}</h4>
          <Shots
            items={shots}
            narrow={item.platform !== undefined && !['web', 'api'].includes(item.platform)}
          />
        </div>
      ) : null}
      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 text-xs text-fg-muted">
        {facts.map((fact) => (
          <span key={fact} className="min-w-0 break-words">
            {fact}
          </span>
        ))}
        {onOpenRecord === undefined ? null : (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => onOpenRecord(item.id)}
            data-testid="report-row-record"
          >
            {t('report.view.openInRecord')}
          </Button>
        )}
      </div>
    </div>
  );
}

/**
 * One test. Closed: what it is, how it ended and one sentence. Open: what was done, what was
 * expected, what happened, and its screenshots (read only then).
 */
export function CaseRow({
  item,
  evidence,
  final,
  open,
  onToggle,
  onOpenRecord,
}: {
  item: ReportCase;
  evidence: readonly ReportEvidence[];
  /** The run has ended. */
  final: boolean;
  open: boolean;
  onToggle(): void;
  onOpenRecord?: ((caseId: string) => void) | undefined;
}) {
  const status = reportCaseStatus(item);
  const line = reportCaseLine(item);
  const bodyId = `report-row-${item.id}-body`;
  return (
    <li
      className="min-w-0"
      data-testid={`report-row-${item.id}`}
      data-status={status}
      data-platform={item.platform ?? ''}
      data-type={item.testType ?? ''}
    >
      <button
        type="button"
        className="flex min-h-12 w-full items-center gap-3 px-4 py-2 text-left transition-colors motion-fast hover:bg-hover @xl:px-5"
        aria-expanded={open}
        aria-controls={open ? bodyId : undefined}
        onClick={onToggle}
      >
        <span className="grid size-4 shrink-0 place-items-center" aria-hidden="true">
          {status === 'passed' ? (
            <Check className="size-4 text-success" />
          ) : (
            <span className={cx('size-2 rounded-full', CASE_STATUS[status].fill)} />
          )}
        </span>
        <span className="min-w-0 flex-1 break-words">
          <span className="text-base font-medium text-fg">{item.title}</span>
          {(item.tags ?? []).map((tag) => (
            <Badge key={tag} className="ml-2 align-middle">
              {tagLabel(tag)}
            </Badge>
          ))}
          {line !== '' && !open ? (
            <span className="block text-sm text-fg-secondary" data-testid="report-row-line">
              <Prose text={line} />
            </span>
          ) : null}
        </span>
        {status === 'passed' ? (
          <span className="shrink-0 text-xs text-fg-muted tabular-nums">
            <span className="sr-only">{t(CASE_STATUS.passed.labelKey)} </span>
            {item.durationMs === null ? null : formatDuration(item.durationMs)}
          </span>
        ) : (
          <span className={cx('shrink-0 text-sm font-medium', CASE_STATUS[status].text)}>
            {statusLabel(status, final)}
          </span>
        )}
        <ChevronDown
          className={cx(
            'size-4 shrink-0 text-fg-muted transition-transform motion-fast',
            open && 'rotate-180',
          )}
          aria-hidden="true"
        />
      </button>
      {open ? (
        <div id={bodyId} data-testid="report-row-body">
          <Body
            item={item}
            status={status}
            shots={reportScreenshots(evidence, item.id)}
            onOpenRecord={onOpenRecord}
          />
        </div>
      ) : null}
    </li>
  );
}
