/**
 * K-438: Slack (`docs/SLACK.md`). `createSlack` wires the pieces; nothing connects until
 * `service.start()` and nothing at all without the two tokens.
 */
import { slackOf } from '../config.ts';
import type { StudioContext } from '../context.ts';
import type { ClaudeAccounts } from '../identity/claude-accounts.ts';
import type { JiraSecretStore } from '../jira/credentials.ts';
import type { Logger } from '../logger.ts';
import { SlackClient, SlackSecrets } from './client.ts';
import { SlackService } from './service.ts';
import type { SlackServiceOptions } from './service.ts';
import { SlackStore } from './store.ts';

export interface SlackOptions {
  ctx: SlackServiceOptions['ctx'] & Pick<StudioContext, 'database'>;
  secrets: JiraSecretStore;
  claudeAccounts: ClaudeAccounts | null;
  studioOrigin: () => string | null;
  logger: Logger;
  /** Tests: the pace of the status message, the waits of the socket and of a rate limit. */
  overrides?: SlackOverrides | undefined;
}

export interface SlackOverrides {
  statusIntervalMs?: number | undefined;
  /** The first wait before an owed message is sent again. */
  retryMs?: number | undefined;
  /** How long a reading of a channel's audience is relied on. */
  audienceTtlMs?: number | undefined;
  socket?: SlackServiceOptions['socket'];
  sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
}

export interface Slack {
  readonly service: SlackService;
  readonly secrets: SlackSecrets;
  readonly store: SlackStore;
}

export function createSlack(options: SlackOptions): Slack {
  const settings = slackOf(options.ctx.config);
  const secrets = new SlackSecrets(options.secrets);
  const store = new SlackStore(options.ctx.database.sqlite);
  const client = new SlackClient({
    apiBase: settings.apiBase,
    testMode: settings.testMode,
    token: (kind) => secrets.read(kind),
    sleep: options.overrides?.sleep,
  });
  const service = new SlackService({
    ctx: options.ctx,
    store,
    client,
    secrets,
    claudeAccounts: options.claudeAccounts,
    studioOrigin: options.studioOrigin,
    testMode: settings.testMode,
    logger: options.logger,
    statusIntervalMs: options.overrides?.statusIntervalMs,
    retryMs: options.overrides?.retryMs,
    audienceTtlMs: options.overrides?.audienceTtlMs,
    socket: options.overrides?.socket,
  });
  return { service, secrets, store };
}

export { SlackService } from './service.ts';
export { SLACK_APP_TOKEN_ACCOUNT, SLACK_BOT_TOKEN_ACCOUNT } from './client.ts';
