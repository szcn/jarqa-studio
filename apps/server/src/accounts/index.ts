/**
 * K-333: wiring of test-site account acquisition. Off (no definitions, the tool unavailable)
 * unless `STUDIO_ACCOUNT_ACQUISITION_FILE` names a definition file; an invalid file stops the
 * server at startup.
 */
import type BetterSqlite3 from 'better-sqlite3';
import type { AccountAcquisitionDefinition } from '@studio/contracts';
import type { Config } from '../config.ts';
import type { EventBus } from '../events/bus.ts';
import type { EnvironmentSecrets } from '../execution/environment-secrets.ts';
import type { EnvironmentService } from '../execution/environments.ts';
import type { Roles } from '../identity/roles.ts';
import type { Logger } from '../logger.ts';
import type { McpService } from '../mcp/service.ts';
import { loadDefinitionFile } from './definitions.ts';
import { AccountLocks, defaultLockDir } from './lock.ts';
import { resolveReader } from './reader.ts';
import type { ReaderProblem, TestDbReader } from './reader.ts';
import { httpResetPoster } from './reset-http.ts';
import type { ResetPoster } from './reset-http.ts';
import { AccountAcquisitionService } from './service.ts';
import type { WorkVault } from './service.ts';
import { AccountAcquisitionStore } from './store.ts';

export { accountToolModule } from './tool.ts';
export { AccountAcquisitionService } from './service.ts';

/** Test seams: a fake reader / poster / definitions instead of the real ones. */
export interface AccountAcquisitionOverrides {
  definitions?: AccountAcquisitionDefinition[];
  reader?: (connection: string) => Promise<{ reader: TestDbReader } | { problem: ReaderProblem }>;
  poster?: ResetPoster;
  lockDir?: string;
  password?: () => string;
}

export function createAccountAcquisition(options: {
  sqlite: BetterSqlite3.Database;
  bus: EventBus;
  logger: Logger;
  config: Config;
  environments: EnvironmentService;
  secrets: EnvironmentSecrets | null;
  mcp: McpService;
  processEnv: () => Record<string, string>;
  onSealed: (environmentId: string, values: ReadonlyMap<string, string>) => void;
  /** K-429: roles and the runs' own vaults; absent = every account is sealed as before. */
  roles?: Roles | undefined;
  workVault?: WorkVault | undefined;
  overrides?: AccountAcquisitionOverrides | undefined;
}): AccountAcquisitionService {
  const settings = options.config.accountAcquisition ?? {};
  const overrides = options.overrides ?? {};
  const definitions =
    overrides.definitions ?? (settings.file !== undefined ? loadDefinitionFile(settings.file) : []);
  if (definitions.length > 0)
    options.logger.info(
      { definitions: definitions.map((definition) => definition.id) },
      'account acquisition definitions loaded',
    );
  return new AccountAcquisitionService({
    definitions,
    requireEnvMatch: settings.requireEnvMatch === true,
    environment: (id) => {
      try {
        return options.environments.get(id);
      } catch {
        return null;
      }
    },
    environments: () => options.environments.list(),
    vault: options.secrets,
    reader:
      overrides.reader ??
      ((connection) =>
        resolveReader(
          {
            connection: (name) => options.mcp.resolved(name),
            processEnv: options.processEnv,
            querySh: settings.querySh,
            sqlReaderEnv: settings.sqlReaderEnv,
            rawReadApproved: settings.rawRead === true,
          },
          connection,
        )),
    poster: overrides.poster ?? httpResetPoster(),
    locks: new AccountLocks(overrides.lockDir ?? settings.lockDir ?? defaultLockDir()),
    store: new AccountAcquisitionStore(options.sqlite),
    publish: (event) => options.bus.publish(event),
    logger: options.logger,
    onSealed: options.onSealed,
    roles: options.roles,
    workVault: options.workVault,
    ...(overrides.password ? { password: overrides.password } : {}),
  });
}
