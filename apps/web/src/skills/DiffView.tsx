import { t } from '../i18n';
import { cx } from '../lib/cx';
import type { DiffData } from './lineDiff';

/**
 * Line diff of two versions of a definition file. Shared by the skill workspace and the agent
 * page.
 *
 * PROPS (fixed):
 * - `diff`: the server's diff answer as it is (`DefinitionDiff` of
 *   `GET /api/skills/:name/diff` and `GET /api/agents/:id/diff`); only `added`, `removed` and
 *   `hunks` are read. For two texts that are not saved revisions build the same shape with
 *   `textDiff(before, after)` from `./lineDiff`.
 * - `beforeLabel`, `afterLabel`: what the two sides are ("Revizyon 2", "Kaydedilmemiş").
 */
export interface DiffViewProps {
  diff: DiffData;
  beforeLabel: string;
  afterLabel: string;
  className?: string;
}

const SIGN = { context: ' ', added: '+', removed: '−' } as const;

export function DiffView({ diff, beforeLabel, afterLabel, className }: DiffViewProps) {
  const unchanged = diff.hunks.length === 0;
  return (
    <div
      data-testid="diff-view"
      className={cx('min-w-0 overflow-hidden rounded-md border border-line bg-sunken', className)}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line-subtle px-3 py-2 text-xs text-fg-secondary">
        <span className="min-w-0 truncate">
          <span className="text-fg-muted">{t('skills.diff.before')}</span> {beforeLabel}
        </span>
        <span aria-hidden="true" className="text-fg-muted">
          →
        </span>
        <span className="min-w-0 flex-1 truncate">
          <span className="text-fg-muted">{t('skills.diff.after')}</span> {afterLabel}
        </span>
        <span className="font-mono" data-testid="diff-counts">
          <span className="text-success">{t('skills.diff.added', { n: diff.added })}</span>{' '}
          <span className="text-failure">{t('skills.diff.removed', { n: diff.removed })}</span>
        </span>
      </div>
      {unchanged ? (
        <p className="px-3 py-4 text-sm text-fg-secondary" data-testid="diff-empty">
          {t('skills.diff.none')}
        </p>
      ) : (
        <div className="max-h-[32rem] overflow-auto" tabIndex={0}>
          <table className="w-full border-collapse font-mono text-xs leading-5">
            <caption className="sr-only">
              {t('skills.diff.caption', { before: beforeLabel, after: afterLabel })}
            </caption>
            <thead className="sr-only">
              <tr>
                <th scope="col">{t('skills.diff.oldLine')}</th>
                <th scope="col">{t('skills.diff.newLine')}</th>
                <th scope="col">{t('skills.diff.change')}</th>
                <th scope="col">{t('skills.diff.text')}</th>
              </tr>
            </thead>
            {diff.hunks.map((hunk, hunkIndex) => (
              <tbody
                key={hunkIndex}
                className={hunkIndex > 0 ? 'border-t border-line' : undefined}
                data-testid="diff-hunk"
              >
                {hunk.lines.map((line, index) => (
                  <tr
                    key={index}
                    data-kind={line.kind}
                    className={cx(
                      line.kind === 'added' && 'bg-success-soft',
                      line.kind === 'removed' && 'bg-failure-soft',
                    )}
                  >
                    <td className="w-10 px-2 text-right align-top text-fg-muted select-none">
                      {line.oldLine ?? ''}
                    </td>
                    <td className="w-10 px-2 text-right align-top text-fg-muted select-none">
                      {line.newLine ?? ''}
                    </td>
                    <td
                      className={cx(
                        'w-5 text-center align-top select-none',
                        line.kind === 'added' && 'text-success',
                        line.kind === 'removed' && 'text-failure',
                      )}
                    >
                      <span aria-hidden="true">{SIGN[line.kind]}</span>
                      <span className="sr-only">{t(`skills.diff.kind.${line.kind}`)}</span>
                    </td>
                    <td className="pr-3 break-words whitespace-pre-wrap text-fg-body">
                      {line.text}
                    </td>
                  </tr>
                ))}
              </tbody>
            ))}
          </table>
        </div>
      )}
    </div>
  );
}
