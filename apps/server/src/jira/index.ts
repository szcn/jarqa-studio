/**
 * FAZ 7 Jira module, wired (`docs/JIRA.md`). One per app instance.
 */
import type BetterSqlite3 from 'better-sqlite3';
import type { EventBus } from '../events/bus.ts';
import type { Execution } from '../execution/index.ts';
import type { Logger } from '../logger.ts';
import type { FetchLike, JiraClientOptions } from './client.ts';
import { JiraCredentials, KeychainJiraSecrets } from './credentials.ts';
import type { JiraSecretStore } from './credentials.ts';
import { DefectService } from './defects.ts';
import { ATLASSIAN_GATEWAY, parseGatewayBase } from './gateway.ts';
import { relinkOrphanedRows } from './relink.ts';
import { JiraService } from './service.ts';
import { JiraStore } from './store.ts';

/** What tests (and only tests) override. The defaults are the real keychain and network. */
export interface JiraOptions {
  secrets?: JiraSecretStore;
  /** Overrides `config.jiraTestMode`. */
  testMode?: boolean;
  /** Overrides `config.jiraWrite`. */
  siteWrites?: boolean;
  /**
   * Overrides `config.jiraGatewayBase` (the Atlassian gateway origin of scoped-token
   * connections). Only `https://api.atlassian.com` or, in test mode, `http://127.0.0.1:<port>`.
   */
  gatewayBase?: string;
  fetch?: FetchLike;
  client?: Pick<JiraClientOptions, 'timeoutMs' | 'maxRetries' | 'baseDelayMs' | 'maxDelayMs'>;
  writeTimeoutMs?: number;
  /** See `DefectServiceOptions.settleMs`. */
  writeSettleMs?: number;
}

export interface Jira {
  readonly service: JiraService;
  readonly defects: DefectService;
  readonly store: JiraStore;
  dispose(): void;
}

export function createJira(options: {
  sqlite: BetterSqlite3.Database;
  bus: EventBus;
  logger: Logger;
  execution: Execution;
  testMode: boolean;
  /** `config.jiraWrite` (`STUDIO_JIRA_WRITE=1`); default off. */
  siteWrites?: boolean | undefined;
  /** `config.jiraGatewayBase`; default the real gateway. */
  gatewayBase?: string | undefined;
  /** K-342: the server's keyed secret store (keychain or encrypted file). */
  secretStore?: JiraSecretStore | undefined;
  /** See `JiraServiceOptions.automaticCommentAuthors`. */
  automaticCommentAuthors?: readonly string[] | undefined;
  overrides?: JiraOptions | undefined;
}): Jira {
  const overrides = options.overrides ?? {};
  const testMode = overrides.testMode ?? options.testMode;
  const requested = overrides.gatewayBase ?? options.gatewayBase ?? ATLASSIAN_GATEWAY;
  const gatewayOrigin = parseGatewayBase(requested, testMode);
  // Never silently fall back: a wrong gateway would send scoped tokens somewhere unexpected.
  if (gatewayOrigin === null)
    throw new Error(
      `Jira gateway base must be ${ATLASSIAN_GATEWAY} or, in Jira test mode, http://127.0.0.1:<port>`,
    );
  const store = new JiraStore(options.sqlite);
  const logger = options.logger.child({ module: 'jira' });
  const service = new JiraService({
    store,
    credentials: new JiraCredentials(
      overrides.secrets ?? options.secretStore ?? new KeychainJiraSecrets(),
    ),
    policy: { testMode, siteWrites: overrides.siteWrites ?? options.siteWrites ?? false },
    gatewayOrigin,
    bus: options.bus,
    logger,
    environments: () => options.execution.environments.list(),
    ...(options.execution.secrets
      ? { vaultNames: (id: string) => options.execution.secrets!.names(id) }
      : {}),
    runs: options.execution.store,
    fetch: overrides.fetch,
    ...(overrides.client ? { client: overrides.client } : {}),
    automaticCommentAuthors: options.automaticCommentAuthors,
    onConnectionAdded: () => void relinkOrphanedRows(options.sqlite, logger, 'connection_added'),
  });
  const defects = new DefectService({
    store,
    jira: service,
    runs: options.execution.store,
    bus: options.bus,
    logger,
    fetch: overrides.fetch,
    writeTimeoutMs: overrides.writeTimeoutMs,
    settleMs: overrides.writeSettleMs,
  });
  // A write that was in flight when the process stopped is unsettled, never "still executing".
  const stuck = store.reconcileExecuting(
    "Sunucu yazma sırasında durdu; yazılıp yazılmadığı belirsiz. Yeniden yürütmede önce Jira'da aranır.",
  );
  if (stuck.length > 0)
    logger.warn({ approvals: stuck.length }, 'unsettled jira writes after restart');
  // #227: rows orphaned by a delete + re-add of a site before this start are healed once here.
  relinkOrphanedRows(options.sqlite, logger, 'startup');
  // Synchronous subscriber: the link exists before the run executes its first step.
  const unsubscribe = options.bus.subscribe((event) => service.onEvent(event));
  return { service, defects, store, dispose: unsubscribe };
}
