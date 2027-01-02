import type { KnowledgeSyncPlan } from '@studio/contracts';
import { Badge, Panel } from '../ds';
import { t } from '../i18n';
import { formatNumber } from '../lib/format';
import { EXCLUDED_REASON, fileErrorText } from './labels';

export interface MarkdownImportPanelProps {
  /** The preview of a file source (Markdown, Git): its `files`, `excluded` and `roots`. */
  plan: Pick<KnowledgeSyncPlan, 'files' | 'excluded' | 'roots'>;
}

/**
 * Markdown import, before the import: each inspected file's frontmatter (masked and shortened
 * by the server) and validation errors, what was left out (.env, .git, secrets) and the roots a
 * source directory may live under. It comes with the import preview of a file source and
 * imports nothing. Paths and frontmatter are text: never a link, never rendered Markdown.
 */
export function MarkdownImportPanel({ plan }: MarkdownImportPanelProps) {
  return (
    <Panel title={t('knowledge.markdown.title')} data-testid="knowledge-markdown">
      <div className="flex flex-col gap-4">
        <section className="flex flex-col gap-1" data-testid="knowledge-markdown-roots">
          <h3 className="text-sm font-medium text-fg">{t('knowledge.markdown.roots')}</h3>
          {plan.roots.length === 0 ? (
            <p
              className="text-sm text-fg-secondary"
              data-testid="knowledge-markdown-no-directories"
            >
              {t('knowledge.markdown.noDirectories')}
            </p>
          ) : (
            <ul className="flex flex-col gap-0.5">
              {plan.roots.map((root) => (
                <li key={root} className="font-mono text-xs wrap-anywhere text-fg-secondary">
                  {root}
                </li>
              ))}
            </ul>
          )}
          <p className="text-xs text-fg-muted">{t('knowledge.markdown.directoryNote')}</p>
        </section>
        <section className="flex flex-col gap-2" data-testid="knowledge-markdown-files">
          <h3 className="text-sm font-medium text-fg">
            {t('knowledge.markdown.files', { count: formatNumber(plan.files.length) })}
          </h3>
          {plan.files.length === 0 ? (
            <p className="text-sm text-fg-secondary">{t('knowledge.markdown.noFiles')}</p>
          ) : (
            <ul
              className="flex max-h-[28rem] flex-col overflow-auto rounded-sm border border-line"
              aria-label={t('knowledge.markdown.filesLabel')}
              // A long list scrolls: it must be reachable from the keyboard.
              tabIndex={0}
            >
              {plan.files.map((file) => (
                <li
                  key={file.path}
                  className="flex flex-col gap-2 border-b border-line-subtle px-3 py-2.5 last:border-b-0"
                  data-testid="knowledge-markdown-file"
                  data-path={file.path}
                  data-valid={file.errors.length === 0 ? 'true' : 'false'}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="min-w-0 font-mono text-xs wrap-anywhere text-fg">
                      {file.path}
                    </span>
                    <Badge tone={file.errors.length === 0 ? 'success' : 'failure'}>
                      {file.errors.length === 0
                        ? t('knowledge.markdown.valid')
                        : t('knowledge.markdown.invalid', { count: file.errors.length })}
                    </Badge>
                  </div>
                  {file.frontmatter.length === 0 ? (
                    <p className="text-xs text-fg-muted">{t('knowledge.markdown.noFrontmatter')}</p>
                  ) : (
                    <dl
                      title={t('knowledge.markdown.frontmatter')}
                      className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-0.5 text-xs"
                      data-testid="knowledge-markdown-frontmatter"
                    >
                      {file.frontmatter.map((entry) => (
                        <div key={entry.key} className="contents">
                          <dt className="font-mono text-fg-muted">{entry.key}</dt>
                          <dd className="min-w-0 break-words whitespace-pre-wrap text-fg-body">
                            {entry.value}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  )}
                  {file.errors.length > 0 ? (
                    <ul
                      className="flex flex-col gap-0.5 text-xs text-failure"
                      aria-label={t('knowledge.markdown.errorsLabel')}
                      data-testid="knowledge-markdown-errors"
                    >
                      {file.errors.map((error, index) => (
                        <li key={index} className="break-words" data-code={error}>
                          {fileErrorText(error)}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </section>
        {plan.excluded.length > 0 ? (
          <section className="flex flex-col gap-2" data-testid="knowledge-markdown-excluded">
            <h3 className="text-sm font-medium text-fg">
              {t('knowledge.markdown.excluded', { count: formatNumber(plan.excluded.length) })}
            </h3>
            <p className="text-xs text-fg-muted">{t('knowledge.markdown.excludedNote')}</p>
            <ul className="flex flex-col gap-1" aria-label={t('knowledge.markdown.excludedLabel')}>
              {plan.excluded.map((entry) => (
                <li
                  key={entry.path}
                  className="flex flex-wrap items-center gap-2 text-xs"
                  data-reason={entry.reason}
                >
                  <span className="min-w-0 font-mono wrap-anywhere text-fg-secondary">
                    {entry.path}
                  </span>
                  <Badge tone="warning">{t(EXCLUDED_REASON[entry.reason].labelKey)}</Badge>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>
    </Panel>
  );
}
