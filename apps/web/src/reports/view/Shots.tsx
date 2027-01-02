import { screenshotCaption, type ReportEvidence } from '@studio/contracts';
import { ChevronLeft, ChevronRight, EyeOff, ImageOff } from 'lucide-react';
import { useEffect, useState } from 'react';
import { evidenceContentUrl } from '../../api/evidence';
import { Button, Dialog } from '../../ds';
import { t } from '../../i18n';
import { cx } from '../../lib/cx';
import { useReportEvidence } from '../evidence/context';

interface Shot {
  record: ReportEvidence;
  caption: string;
}

const frame = 'grid w-full place-items-center overflow-hidden rounded-md border bg-sunken';

/** The pictures of one test, one after the other; Esc and a click outside close it. */
function Viewer({
  shots,
  at,
  onMove,
}: {
  shots: readonly Shot[];
  at: number;
  onMove(at: number | null): void;
}) {
  const last = shots.length - 1;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'ArrowLeft' && at > 0) onMove(at - 1);
      if (event.key === 'ArrowRight' && at < last) onMove(at + 1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [at, last, onMove]);
  const shot = shots[at]!;
  return (
    <Dialog
      open
      size="wide"
      onOpenChange={(open) => (open ? undefined : onMove(null))}
      title={shot.caption}
      description={t('report.view.shotOf', { n: at + 1, total: shots.length })}
      closeLabel={t('common.close')}
      footer={
        shots.length > 1 ? (
          <>
            <Button
              icon={<ChevronLeft className="size-4" aria-hidden="true" />}
              disabled={at === 0}
              onClick={() => onMove(at - 1)}
              data-testid="report-shot-previous"
            >
              {t('report.view.previous')}
            </Button>
            <Button
              disabled={at === last}
              onClick={() => onMove(at + 1)}
              data-testid="report-shot-next"
            >
              {t('report.view.next')}
              <ChevronRight className="size-4" aria-hidden="true" />
            </Button>
          </>
        ) : undefined
      }
    >
      <img
        src={evidenceContentUrl(shot.record.id)}
        alt={shot.caption}
        className="mx-auto max-h-[calc(100dvh-12rem)] max-w-full rounded-sm"
        data-testid="report-shot-large"
      />
    </Dialog>
  );
}

/**
 * The screenshots of a test as a strip; a click shows one large. The file is read only when the
 * test is open and the picture is in view. A sensitive one is not requested here: it opens in
 * the evidence preview, which asks first. One whose file is gone says so.
 * `narrow`: phone screens, which are tall. In a wide strip a picture that turns out wider than
 * tall gives up part of a narrow strip's width, so that the edge of the next one is seen.
 */
export function Shots({ items, narrow }: { items: readonly ReportEvidence[]; narrow: boolean }) {
  const [at, setAt] = useState<number | null>(null);
  const [landscape, setLandscape] = useState<ReadonlySet<string>>(new Set());
  const evidence = useReportEvidence();
  const all: Shot[] = items.map((record, index) => ({
    record,
    caption: screenshotCaption(record.title) ?? t('report.view.shot', { n: index + 1 }),
  }));
  const shown = all.filter(({ record }) => !record.missing && !record.sensitive);
  const ratio = narrow ? 'aspect-[9/19]' : 'aspect-[8/5]';

  return (
    <>
      {/* `relative`: a hidden text in the strip is held by it, not by the page. */}
      <ul className="relative flex min-w-0 gap-3 overflow-x-auto pb-2" data-testid="report-shots">
        {all.map((shot) => {
          const { record, caption } = shot;
          return (
            <li
              key={record.id}
              className={cx(
                'flex min-w-0 shrink-0 flex-col gap-1.5',
                narrow ? 'w-40' : 'w-80',
                !narrow && landscape.has(record.id) && 'max-w-[88%]',
              )}
              data-landscape={landscape.has(record.id) ? 'true' : undefined}
              data-testid={`report-shot-${record.id}`}
              data-sensitive={record.sensitive ? 'true' : undefined}
              data-missing={record.missing ? 'true' : undefined}
            >
              {record.missing ? (
                <span className={cx(frame, ratio, 'border-dashed border-line text-fg-muted')}>
                  <ImageOff className="size-5" aria-hidden="true" />
                  <span className="sr-only">{t('report.view.shotMissing')}</span>
                </span>
              ) : record.sensitive ? (
                <button
                  type="button"
                  className={cx(frame, ratio, 'border-dashed border-line text-fg-secondary')}
                  aria-label={t('report.view.shotSensitiveOpen', { title: caption })}
                  onClick={() =>
                    evidence?.open({
                      runId: evidence.runId,
                      evidenceId: record.id,
                      caseId: record.caseId,
                      stepId: record.stepId,
                    })
                  }
                >
                  <span className="flex flex-col items-center gap-1.5 text-xs">
                    <EyeOff className="size-5" aria-hidden="true" />
                    {t('report.view.shotSensitive')}
                  </span>
                </button>
              ) : (
                <button
                  type="button"
                  className={cx(frame, ratio, 'cursor-zoom-in border-line')}
                  aria-label={t('report.view.enlarge', { title: caption })}
                  aria-haspopup="dialog"
                  onClick={() => setAt(shown.indexOf(shot))}
                >
                  <img
                    src={evidenceContentUrl(record.id)}
                    alt=""
                    loading="lazy"
                    onLoad={({ currentTarget: image }) => {
                      if (image.naturalWidth > image.naturalHeight)
                        setLandscape((known) => new Set(known).add(record.id));
                    }}
                    className="size-full object-cover object-top"
                  />
                </button>
              )}
              <span className="text-xs break-words text-fg-secondary">
                {caption}
                {record.missing ? ` · ${t('report.view.shotMissing')}` : null}
              </span>
            </li>
          );
        })}
      </ul>
      {at === null ? null : <Viewer shots={shown} at={at} onMove={setAt} />}
    </>
  );
}
