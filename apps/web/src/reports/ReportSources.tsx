import {
  runSourceLines,
  runSourceNoteLines,
  runSourceSummary,
  type RunSource,
  type RunSourceNote,
} from '@studio/contracts';
import { StatusIndicator } from '../ds';
import { t } from '../i18n';

/**
 * K-445: "Kaynaklar": the attachments and designs the test looked at, read or why not. The lines
 * are the contract's (`runSourceLines`), so the screen, the downloaded HTML and the workspace
 * index say the same words. Names only: no content, no address.
 *
 * `notes` are said above the list: the reading of an issue's sources failed, was left incomplete
 * or was never asked for. Without a note and without a source there is no section: "nothing was
 * attached" and "could not be read" must not look alike.
 */
export function ReportSources({
  sources,
  notes = [],
}: {
  sources: readonly RunSource[];
  notes?: readonly RunSourceNote[];
}) {
  if (sources.length === 0 && notes.length === 0) return null;
  const noteLines = runSourceNoteLines(notes, sources);
  return (
    <section
      aria-labelledby="report-sources-title"
      className="flex min-w-0 flex-col gap-3 rounded-lg border border-line bg-panel p-5"
      data-testid="report-sources"
    >
      <header className="flex flex-col gap-0.5">
        <h2 id="report-sources-title" className="text-md font-semibold text-fg">
          {t('sources.report.title')}
        </h2>
        {sources.length > 0 ? (
          <p className="text-sm text-fg-secondary" data-testid="report-sources-summary">
            {t('sources.report.note')} · {runSourceSummary(sources)}
          </p>
        ) : null}
      </header>
      {noteLines.map((note) => (
        <p
          key={note.id}
          className="text-sm font-medium text-fg"
          data-testid={`report-source-note-${note.id}`}
          data-state={note.state}
        >
          <StatusIndicator variant="pill" tone="warning" label={note.text} />
        </p>
      ))}
      {sources.length > 0 ? (
        <ul className="flex flex-col" aria-labelledby="report-sources-title">
          {runSourceLines(sources).map((line) => (
            <li
              key={line.id}
              className="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-t border-line-subtle py-2.5"
              data-testid={`report-source-${line.id}`}
              data-state={line.read ? 'read' : line.leftOut ? 'left_out' : 'unreadable'}
            >
              <span className="min-w-0 text-sm font-medium break-words text-fg">{line.name}</span>
              <span className="text-xs text-fg-secondary">{line.detail}</span>
              <span className="ml-auto">
                <StatusIndicator
                  variant="pill"
                  tone={line.read ? 'success' : line.leftOut ? 'neutral' : 'warning'}
                  label={line.status}
                />
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
