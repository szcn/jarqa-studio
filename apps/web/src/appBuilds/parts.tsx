import {
  appBuildWarningText,
  type AppBuildInfo,
  type AppBuildSource,
  type AppBuildWarning,
} from '@studio/contracts';
import type { ReactNode } from 'react';
import { t } from '../i18n';

/**
 * A mobile test build in words, the same under an `app.acquire` call and on the run's page.
 * What Bitrise did not tell is "Bilinmiyor"; nothing is derived or guessed here.
 */

const known = (value: string | null) => value ?? t('common.notAvailable');

/** "6.1.8 (579)"; without a version code the name alone. */
export function versionText(build: Pick<AppBuildInfo, 'versionName' | 'versionCode'>): string {
  const name = known(build.versionName);
  return build.versionCode === null
    ? name
    : t('appBuilds.facts.versionWithCode', { name, code: build.versionCode });
}

/** Label and value lines; the labels keep their own letter case ("Commit", "Build"). */
export function Facts({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <dl
      className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs"
      data-testid={testId}
    >
      {children}
    </dl>
  );
}

export function Fact({
  label,
  mono = false,
  children,
}: {
  label: string;
  /** A name a machine gave (branch, package): it may break anywhere. */
  mono?: boolean;
  children: ReactNode;
}) {
  return (
    <>
      <dt className="text-fg-muted">{label}</dt>
      <dd className={mono ? 'font-mono break-all text-fg-body' : 'break-words text-fg-body'}>
        {children}
      </dd>
    </>
  );
}

/** Branch, commit and package: the lines a build and a candidate share. */
export function OriginFacts({
  branch,
  commit,
  packageName,
}: {
  branch: string | null;
  commit: string | null;
  packageName: string | null;
}) {
  return (
    <>
      <Fact label={t('appBuilds.facts.branch')} mono={branch !== null}>
        {known(branch)}
      </Fact>
      <Fact label={t('appBuilds.facts.commit')} mono={commit !== null}>
        {known(commit)}
      </Fact>
      <Fact label={t('appBuilds.facts.package')} mono={packageName !== null}>
        {known(packageName)}
      </Fact>
    </>
  );
}

/** The build that was selected, and where it was found; `children` are the caller's own lines. */
export function AppBuildFacts({
  build,
  source,
  children,
}: {
  build: AppBuildInfo;
  source: AppBuildSource | null;
  children?: ReactNode;
}) {
  return (
    <Facts testId="app-build-facts">
      <Fact label={t('appBuilds.facts.build')}>
        {build.appTitle} #{build.buildNumber}
      </Fact>
      <Fact label={t('appBuilds.facts.version')} mono={build.versionName !== null}>
        {versionText(build)}
      </Fact>
      <OriginFacts {...build} />
      {source === null ? null : (
        <Fact label={t('appBuilds.facts.source')}>{t(`appBuilds.source.${source}`)}</Fact>
      )}
      {children}
    </Facts>
  );
}

export function AppBuildWarnings({ warnings }: { warnings: readonly AppBuildWarning[] }) {
  if (warnings.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col gap-1 text-xs" data-testid="app-build-warnings">
      <p className="font-medium text-warning">{t('appBuilds.warnings')}</p>
      <ul className="flex list-disc flex-col gap-0.5 pl-4 text-pretty break-words text-fg-body">
        {warnings.map((warning, index) => (
          <li key={`${warning.code}-${index}`}>{appBuildWarningText(warning)}</li>
        ))}
      </ul>
    </div>
  );
}
