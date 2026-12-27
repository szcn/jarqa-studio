import { sameProxy, type RunSnapshot, type SnapshotDefinition } from '@studio/contracts';
import type { ReactNode } from 'react';
import { Notice } from '../../agents/parts';
import { readFailureText } from '../../api/readFailure';
import { Badge, Button, Skeleton } from '../../ds';
import { t } from '../../i18n';
import { ProxyNote, RunSection } from '../../runs/parts';
import { definitionPairs, shortDigest } from './model';

const cell = 'min-w-0 px-3 py-2 align-top text-sm break-words text-fg-body';
const head = 'kicker px-3 py-2 text-left font-normal';

function Row({
  label,
  base,
  target,
  differs,
  testId,
}: {
  label: ReactNode;
  base: ReactNode;
  target: ReactNode;
  differs: boolean;
  testId: string;
}) {
  return (
    <tr
      className="border-t border-line-subtle"
      data-testid={testId}
      data-differs={differs ? 'true' : 'false'}
    >
      <th scope="row" className={`${cell} w-1/4 text-left font-normal text-fg-secondary`}>
        <span className="flex flex-col items-start gap-1">
          {label}
          <Badge tone={differs ? 'warning' : 'neutral'}>
            {t(differs ? 'compare.snapshot.differs' : 'compare.snapshot.same')}
          </Badge>
        </span>
      </th>
      <td className={cell}>{base}</td>
      <td className={cell}>{target}</td>
    </tr>
  );
}

function Definition({ definition }: { definition: SnapshotDefinition | null }) {
  if (definition === null)
    return <span className="text-fg-muted">{t('compare.snapshot.absentHere')}</span>;
  const digest = shortDigest(definition.sha256);
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      <span>
        {definition.version !== null
          ? t('rerun.definitions.version', { version: definition.version })
          : t('rerun.definitions.versionUnknown')}
        {definition.revision !== null
          ? ` · ${t('rerun.definitions.revision', { revision: definition.revision })}`
          : ''}
      </span>
      {digest !== null ? (
        <span className="font-mono text-xs text-fg-secondary">
          {t('compare.snapshot.digest', { digest })}
        </span>
      ) : null}
      <span className="text-xs text-fg-secondary">
        {t(`compare.snapshot.source.${definition.source}`)}
      </span>
      {definition.note !== null ? (
        <span className="text-xs text-fg-muted">{definition.note}</span>
      ) : null}
    </span>
  );
}

function Environment({ snapshot }: { snapshot: RunSnapshot }) {
  const { environment } = snapshot;
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      <span>{environment.name}</span>
      <span className="font-mono text-xs break-all text-fg-secondary">{environment.baseUrl}</span>
      <ProxyNote proxy={environment.proxy} />
      <span className="text-xs text-fg-secondary">
        {t(`environments.kind.${environment.kind}`)} ·{' '}
        {t(
          environment.allowWrites ? 'environments.writes.allowed' : 'environments.writes.readOnly',
        )}
      </span>
    </span>
  );
}

const model = (snapshot: RunSnapshot) =>
  snapshot.provider.model ?? snapshot.provider.kind ?? t('compare.snapshot.noModel');

/**
 * The two runs' start records side by side: environment, model, and every agent and skill with
 * the version, revision and content digest that was RECORDED when each run started. A later
 * edit of a skill does not change what is shown here.
 */
export function SnapshotDiff({
  base,
  target,
  loading,
  failed,
  error,
  onRetry,
}: {
  base: RunSnapshot | undefined;
  target: RunSnapshot | undefined;
  loading: boolean;
  failed: boolean;
  /** What the failed read threw; told the shared way (#211). */
  error?: unknown;
  onRetry(): void;
}) {
  return (
    <RunSection title={t('compare.snapshot.title')} testId="compare-snapshot">
      {base === undefined || target === undefined ? (
        failed ? (
          <Notice
            tone="failure"
            title={t('compare.snapshot.error')}
            testId="compare-snapshot-error"
            actions={
              <Button size="sm" onClick={onRetry}>
                {t('common.retry')}
              </Button>
            }
          >
            {error === undefined || error === null ? null : readFailureText(error).summary}
          </Notice>
        ) : loading ? (
          <div role="status" aria-label={t('compare.loading')} className="flex flex-col gap-2">
            <Skeleton className="h-3 w-64 max-w-full" />
            <Skeleton className="h-3 w-48 max-w-full" />
          </div>
        ) : null
      ) : (
        <>
          {[base, target].map((snapshot) =>
            snapshot.status === 'absent' ? (
              <Notice key={snapshot.runId} tone="warning" testId="compare-snapshot-absent">
                <span className="font-mono text-xs">{snapshot.runId}</span>:{' '}
                {snapshot.absentReason !== null && snapshot.absentReason !== undefined
                  ? `${t(`report.header.snapshotAbsentReason.${snapshot.absentReason}`)} `
                  : null}
                {snapshot.note ?? t('compare.snapshot.absent')}
              </Notice>
            ) : null,
          )}
          {target.inheritedFrom !== null || base.inheritedFrom !== null ? (
            <p className="text-xs text-pretty text-fg-secondary" data-testid="compare-inherited">
              {t('compare.snapshot.inherited')}
            </p>
          ) : null}
          <div
            className="-mx-4 overflow-x-auto"
            tabIndex={0}
            role="group"
            aria-label={t('compare.snapshot.title')}
          >
            <table className="w-full min-w-120 table-fixed border-collapse">
              <caption className="sr-only">{t('compare.snapshot.title')}</caption>
              <thead>
                <tr>
                  <th scope="col" className={`${head} w-1/4`}>
                    {t('compare.snapshot.field')}
                  </th>
                  <th scope="col" className={head}>
                    {t('compare.base')}
                  </th>
                  <th scope="col" className={head}>
                    {t('compare.target')}
                  </th>
                </tr>
              </thead>
              <tbody>
                <Row
                  label={t('compare.snapshot.environment')}
                  base={<Environment snapshot={base} />}
                  target={<Environment snapshot={target} />}
                  differs={
                    base.environment.baseUrl !== target.environment.baseUrl ||
                    base.environment.name !== target.environment.name ||
                    base.environment.kind !== target.environment.kind ||
                    base.environment.allowWrites !== target.environment.allowWrites ||
                    !sameProxy(base.environment.proxy, target.environment.proxy)
                  }
                  testId="compare-snapshot-environment"
                />
                <Row
                  label={t('compare.snapshot.model')}
                  base={model(base)}
                  target={model(target)}
                  differs={model(base) !== model(target)}
                  testId="compare-snapshot-model"
                />
                {definitionPairs(base, target).map((pair) => (
                  <Row
                    key={pair.key}
                    label={
                      <span className="flex min-w-0 flex-col">
                        <span>{t(`rerun.definitions.kind.${pair.kind}`)}</span>
                        <span className="font-mono text-xs break-all text-fg">{pair.name}</span>
                      </span>
                    }
                    base={<Definition definition={pair.base} />}
                    target={<Definition definition={pair.target} />}
                    differs={pair.differs}
                    testId="compare-snapshot-definition"
                  />
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </RunSection>
  );
}
