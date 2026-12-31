/** Wiring of the mobile test builds. */
import type BetterSqlite3 from 'better-sqlite3';
import type { AppBuildDefinitionFile } from '@studio/contracts';
import type { appBuildsOf } from '../config.ts';
import { AndroidInstaller } from './adb.ts';
import { CachedApkDownloader } from './download.ts';
import { AppBuildService } from './service.ts';
import type { AppBuildServiceDeps } from './service.ts';
import { AppBuildStore } from './store.ts';

export { appBuildToolModule } from './tool.ts';
export type { AppBuildService } from './service.ts';

/** One per server: the locks and the shared downloads live in it. */
export function createAppBuilds(
  options: Pick<
    AppBuildServiceDeps,
    'refs' | 'reader' | 'runs' | 'publish' | 'logger' | 'bridge'
  > & {
    sqlite: BetterSqlite3.Database;
    file: AppBuildDefinitionFile;
    settings: ReturnType<typeof appBuildsOf>;
    /** The `adb` executable; null: this machine has none, builds are only downloaded. */
    adb: string | null;
  },
): AppBuildService {
  const { sqlite, file, settings, adb, ...rest } = options;
  const store = new AppBuildStore(sqlite);
  return new AppBuildService({
    ...rest,
    definitions: file.apps,
    downloader: new CachedApkDownloader({
      dir: settings.cacheDir,
      maxBytes: settings.cacheMaxBytes,
      maxAgeMs: settings.cacheMaxAgeMs,
      allowedHosts: file.downloadHosts,
      allowLoopback: settings.testMode,
      inUse: () => store.artifactsInUse(),
    }),
    installer: new AndroidInstaller(adb),
    store,
  });
}
