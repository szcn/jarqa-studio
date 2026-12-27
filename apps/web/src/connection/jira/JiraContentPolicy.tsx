import { JiraContentPolicy as Policy, type JiraConnection } from '@studio/contracts';
import { useId, useRef, useState } from 'react';
import { jiraApi } from '../../api/jira';
import { applyJiraConnection } from '../../api/jiraQueries';
import { t } from '../../i18n';
import { jiraFailureText, type JiraFailureText } from './model';
import { FailureNote, InlineConfirm, Notice, restoreFocus } from './parts';

/**
 * Where this connection's Jira content may go (`contentPolicy`, `PATCH`): to the Claude-backed
 * agents, or nowhere outside Studio. What is drawn as chosen is always what the server last
 * answered. Narrowing to "local only" is saved at once; widening back to the model is asked
 * for in the page first.
 */
export function JiraContentPolicy({ connection }: { connection: JiraConnection }) {
  const testId = `jira-connection-${connection.id}-policy`;
  const name = useId();
  const noteId = useId();
  const current = connection.contentPolicy;
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [failure, setFailure] = useState<JiraFailureText | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const externalRef = useRef<HTMLInputElement>(null);

  async function save(next: Policy) {
    setConfirming(false);
    setBusy(true);
    setFailure(null);
    setNotice(null);
    try {
      applyJiraConnection(await jiraApi.connections.update(connection.id, { contentPolicy: next }));
      setNotice(t(`jira.connection.contentPolicy.saved.${next}`));
    } catch (cause) {
      setFailure(jiraFailureText(cause));
    } finally {
      setBusy(false);
    }
  }

  function pick(next: Policy) {
    if (next === current || busy) return;
    setNotice(null);
    setFailure(null);
    if (next === 'external_model_allowed') setConfirming(true);
    else void save(next);
  }

  return (
    <section className="flex flex-col gap-3" data-testid={testId} data-policy={current}>
      <fieldset className="flex min-w-0 flex-col gap-2" disabled={busy || confirming}>
        <legend className="text-xs font-medium text-fg-secondary">
          {t('jira.connection.contentPolicy.title')}
        </legend>
        <p className="mt-1 text-sm text-pretty text-fg-secondary">
          {t('jira.connection.contentPolicy.body')}
        </p>
        <div className="grid grid-cols-1 gap-2 @2xl:grid-cols-2">
          {Policy.options.map((policy) => (
            <label
              key={policy}
              className="flex cursor-pointer items-start gap-2.5 rounded-sm border border-line px-3 py-2.5 transition-colors motion-fast hover:border-line-strong hover:bg-hover has-checked:border-line-strong has-checked:bg-raised has-disabled:cursor-not-allowed"
            >
              <input
                ref={policy === 'external_model_allowed' ? externalRef : undefined}
                type="radio"
                name={name}
                value={policy}
                checked={current === policy}
                onChange={() => pick(policy)}
                aria-describedby={`${noteId}-${policy}`}
                className="mt-0.5 size-3.5 shrink-0 accent-brand"
                data-testid={`${testId}-${policy}`}
              />
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="text-sm font-medium text-fg">
                  {t(`jira.contentPolicy.${policy}`)}
                </span>
                <span
                  id={`${noteId}-${policy}`}
                  className="text-sm text-pretty text-fg-secondary"
                  data-testid={`${testId}-${policy}-note`}
                >
                  {policy === 'local_only'
                    ? t('jira.contentPolicy.localOnlyNote')
                    : t('jira.connection.contentPolicy.option.external_model_allowed.note')}
                </span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      {confirming ? (
        <InlineConfirm
          title={t('jira.connection.contentPolicy.confirmTitle')}
          body={t('jira.connection.contentPolicy.confirmBody')}
          confirmLabel={t('jira.connection.contentPolicy.confirm')}
          onConfirm={() =>
            void save('external_model_allowed').finally(() => restoreFocus(externalRef))
          }
          onCancel={() => {
            setConfirming(false);
            restoreFocus(externalRef);
          }}
          testId={`${testId}-confirm`}
        />
      ) : null}
      <Notice text={notice} testId={`${testId}-notice`} />
      {failure ? (
        <FailureNote
          title={t('jira.connection.contentPolicy.error')}
          failure={failure}
          testId={`${testId}-error`}
        />
      ) : null}
    </section>
  );
}
