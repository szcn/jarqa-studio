import { Writable } from 'node:stream';
import { MemoryJiraSecrets } from '../../../tests/fixtures/jira-mock/secrets.ts';
import type { Config } from '../src/config.ts';
import { createLogger } from '../src/logger.ts';
import type { SlackOverrides } from '../src/slack/index.ts';
import { world } from './faz6-helpers.ts';
import type { World } from './faz6-helpers.ts';
import { onCleanup, tempDir, waitFor } from './helpers.ts';
import { FAKE_APP_TOKEN, FAKE_BOT, FAKE_BOT_TOKEN, startFakeSlack } from './slack-fake.ts';
import type { FakeMessage, FakeSlack } from './slack-fake.ts';

export const AYSE = { id: 'U0AYSE', email: 'ayse@example.test' };
export const BORA = { id: 'U0BORA', email: 'bora@example.test' };
export const CHANNEL = 'C0KANAL';
export const STUDIO = 'https://studio.example.test';
/** How the mention arrives: Slack writes the bot's id, not its name. */
export const at = (text: string): string => `<@${FAKE_BOT.userId}> ${text}`.trim();

export interface SlackRig extends World {
  slack: FakeSlack;
  secrets: MemoryJiraSecrets;
  /** Every log line of the server, at the most talkative level. */
  logs: string[];
  /** The bot's messages in a thread (or, with no thread, in a channel), oldest first. */
  thread(threadTs: string | null, channel?: string): FakeMessage[];
}

export interface SlackRigOptions {
  /** Tokens in the secret store before the start. Default true. */
  tokens?: boolean;
  /** Local "who may use" list. Default: Ayşe. */
  allowed?: string[];
  config?: Partial<Config>;
  slack?: SlackOverrides;
  dataDir?: string;
  fake?: FakeSlack;
  secrets?: MemoryJiraSecrets;
  /** Wait for the socket. Default: when tokens are stored and somebody is allowed. */
  connect?: boolean;
  /** False: the data directory already has the rig's environment (a restart). */
  environment?: boolean;
  /** K-448: how often a retest is looked at. */
  fixTickMs?: number;
}

/** The real server against the fake Slack: the secret store is in memory, the model is scripted. */
export async function slackRig(options: SlackRigOptions = {}): Promise<SlackRig> {
  const slack = options.fake ?? (await startFakeSlack());
  if (!options.fake) onCleanup(() => slack.close());
  slack.members.set(AYSE.id, { email: AYSE.email });
  slack.members.set(BORA.id, { email: BORA.email });
  const secrets = options.secrets ?? new MemoryJiraSecrets();
  const pod = options.config?.deployment === 'pod';
  const allowed = options.allowed ?? [AYSE.email];
  if (!options.secrets) {
    if (options.tokens ?? true) {
      secrets.values.set('slack-bot-token', FAKE_BOT_TOKEN);
      secrets.values.set('slack-app-token', FAKE_APP_TOKEN);
    }
    if (!pod && allowed.length > 0)
      secrets.values.set('slack-allowed-emails', JSON.stringify(allowed));
  }
  const logs: string[] = [];
  const dataDir = options.dataDir ?? tempDir();
  const logger = await createLogger({
    level: 'debug',
    dataDir,
    stream: new Writable({
      write(chunk: Buffer, _encoding, done) {
        logs.push(chunk.toString());
        done();
      },
    }),
  });
  const built = await world({
    dataDir,
    logger,
    ...(options.environment === false ? { environment: false } : {}),
    ...(options.fixTickMs === undefined ? {} : { fixTickMs: options.fixTickMs }),
    environmentSecrets: secrets,
    slack: {
      statusIntervalMs: 40,
      socket: { minBackoffMs: 10, maxBackoffMs: 60, retireMs: 200 },
      sleep: () => Promise.resolve(),
      ...options.slack,
    },
    config: {
      logLevel: 'debug',
      publicUrl: STUDIO,
      slack: { testMode: true, apiBase: slack.apiBase },
      ...options.config,
    },
  });
  built.provider.toolUse = true;
  const expectsSocket = (options.tokens ?? true) && (pod || allowed.length > 0);
  if (options.connect ?? expectsSocket) {
    await slack.connected();
    await waitFor(() => logs.join('').includes('"state":"connected"'));
  }
  return {
    ...built,
    slack,
    secrets,
    logs,
    thread: (threadTs, channel = CHANNEL) =>
      slack.messages.filter((item) => item.channel === channel && item.threadTs === threadTs),
  };
}

/** The mrkdwn of a message's sections, joined. */
export const textOf = (message: FakeMessage | undefined): string =>
  message === undefined
    ? ''
    : message.blocks.length === 0
      ? message.text
      : message.blocks
          .flatMap((block) => {
            const text = (block.text as { text?: string } | undefined)?.text;
            return text === undefined ? [] : [text];
          })
          .join('\n');

/** The action elements of a message. */
export const elementsOf = (
  message: FakeMessage | undefined,
): { type: string; action_id: string; value?: string; url?: string; text?: { text: string } }[] =>
  (message?.blocks ?? []).flatMap((block) =>
    Array.isArray(block.elements) ? (block.elements as never[]) : [],
  );
