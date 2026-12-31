import type { RunAppBuild, TestRun } from '@studio/contracts';
import { AppBuildFacts, AppBuildWarnings, Fact } from '../appBuilds/parts';
import { t } from '../i18n';
import { formatDateTime } from '../lib/format';

/** One card per mobile build that was installed for a run; the same on its page and its report. */
export function RunAppBuildCards({ builds }: { builds: readonly RunAppBuild[] }) {
  return builds.map((item) => (
    <div
      key={`${item.appBuildId}-${item.installedAt}`}
      className="flex min-w-0 flex-col gap-2 rounded-sm border border-line-subtle px-3 py-2.5"
      data-testid="run-app-build"
    >
      <AppBuildFacts build={item.build} source={item.source}>
        <Fact label={t('appBuilds.facts.issue')}>{item.issueKey}</Fact>
        {item.device === null ? null : (
          <Fact label={t('appBuilds.facts.device')} mono>
            {item.device}
          </Fact>
        )}
        <Fact label={t('appBuilds.facts.installedAt')}>{formatDateTime(item.installedAt)}</Fact>
      </AppBuildFacts>
      <AppBuildWarnings warnings={item.warnings} />
    </div>
  ));
}

/**
 * "Test edilen uygulama": the mobile builds that were installed for this run (`appBuilds`).
 * A run without any (every web run, and runs recorded before the field) has no such row.
 */
export function RunAppBuilds({ run }: { run: Pick<TestRun, 'appBuilds'> }) {
  const builds = run.appBuilds ?? [];
  if (builds.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="run-app-builds">
      <h3 className="kicker">{t('appBuilds.run.title')}</h3>
      <RunAppBuildCards builds={builds} />
    </div>
  );
}
