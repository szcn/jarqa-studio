import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { expect } from 'vitest';
import { AgentRun, AppAcquireResult, TestRun } from '@studio/contracts';
import type { ToolCallRecord } from '@studio/contracts';
import type { BitriseRef } from '../src/app-builds/types.ts';
import { REPO_ROOT } from '../src/paths.ts';
import type { RuntimeEvent, ToolResult, TurnInput } from '../src/providers/types.ts';
import { createAdbMock, MOCK_LOGCAT } from '../../../tests/fixtures/adb-mock/index.ts';
import type { MockDevice } from '../../../tests/fixtures/adb-mock/index.ts';
import { mockApk, sha256Of } from '../../../tests/fixtures/adb-mock/apk.ts';
import {
  MOCK_BITRISE_TOKEN,
  MOCK_COMMIT_MESSAGE,
  MOCK_INSTALL_PAGE,
  MOCK_PERSON,
  MOCK_SIGNATURE,
  mockArtifactSlug,
  mockBuildSlug,
  startBitriseMock,
} from '../../../tests/fixtures/bitrise-mock/server.ts';
import { MemoryJiraSecrets } from '../../../tests/fixtures/jira-mock/secrets.ts';
import { agentChat, agentMd, FIXTURE_SKILLS, writeLibrary } from './agent-helpers.ts';
import { KLM_7008, template, XYZ_6940 } from './app-build-examples.ts';
import { ANDROID_APP } from './app-build-helpers.ts';
import { create } from './chat-helpers.ts';
import { FakeBrowser, FakeHttp } from './execution-fakes.ts';
import { callTool } from './fake-provider.ts';
import { captureLogger, onCleanup, tempDir, waitFor } from './helpers.ts';

/*
 * What the tests of `app.acquire` share: the real server, an agent that calls the tool, the mock
 * Bitrise and a mock `adb` that is a real process. Nothing here reaches a device, the keychain or
 * the network.
 */

/** How long a wait may take where processes are started. */
export const SLOW = 20_000;
export const PACKAGE = 'com.example.shop.test';
export const PRODUCTION = 'com.example.shop';
export const AVD = 'Uydurma_Pixel_API_31';
export const PHONE = 'R58UYDURMA1';
export const TARGET = 'http://127.0.0.1:8890';
export const EXPERT = 'ui-test-expert';
export const LEAD = 'qa-orchestrator';

export const emulator = (more: Partial<MockDevice> = {}): MockDevice => ({
  serials: ['emulator-5554'],
  avd: AVD,
  ...more,
});
/** On a cable: `adb` lists it by the number the phone itself gives. */
export const phone = (more: Partial<MockDevice> = {}): MockDevice => ({
  serials: [PHONE],
  avd: null,
  props: { 'ro.serialno': PHONE, 'ro.product.model': 'Uydurma Telefon 8' },
  ...more,
});
export const PHONE_LABEL = 'Uydurma Telefon 8 · …RMA1';
const TOOLS = ['user.ask', 'run.start', 'run.case', 'run.finish', 'browser.open'];
const AGENTS = {
  [EXPERT]: agentMd(EXPERT, {
    tools: [...TOOLS, 'app.acquire'],
    capabilities: ['ui_testing'],
    tasks: ['ui_test'],
  }),
  [LEAD]: agentMd(LEAD, {
    tools: [...TOOLS, 'agent.run'],
    capabilities: ['orchestration'],
    tasks: ['general'],
  }),
};

export type Call = (tool: string, args?: Record<string, unknown>) => Promise<ToolResult | null>;
export type Turn = (call: Call, input: TurnInput) => Promise<void>;

/** Plays a turn written with plain `await`s: the events of its calls come out as they happen. */
export async function* play(input: TurnInput, turn: Turn): AsyncGenerator<RuntimeEvent> {
  yield { type: 'session', sessionId: null, mode: 'new' };
  const events: RuntimeEvent[] = [];
  let wake = (): void => {};
  let over = false;
  const call: Call = async (tool, args = {}) => {
    const steps = callTool(input, tool, args);
    for (;;) {
      const { done, value } = await steps.next();
      if (done) return value;
      events.push(value);
      wake();
    }
  };
  const playing = turn(call, input).finally(() => {
    over = true;
    wake();
  });
  for (;;) {
    const event = events.shift();
    if (event) yield event;
    else if (over) break;
    else await new Promise<void>((resolve) => (wake = resolve));
  }
  await playing;
  if (!input.signal.aborted) yield { type: 'done', stopReason: 'end_turn', usage: null };
}

export async function rig(
  options: { definitions?: boolean; adb?: boolean; guards?: 'on' | 'off' } = {},
) {
  const bitrise = await startBitriseMock();
  onCleanup(() => bitrise.close());
  const adb = createAdbMock(tempDir('adb-'));
  adb.setDevices(emulator());
  const { logger, lines } = await captureLogger('debug');
  const keychain = new MemoryJiraSecrets();
  keychain.values.set('bitrise-api-token', MOCK_BITRISE_TOKEN);
  const jira: { refs: BitriseRef[] } = { refs: [] };
  const appBuilds = {
    file: options.definitions === false ? null : `${REPO_ROOT}/config/mobile-builds/example.json`,
    testMode: true,
    apiBase: bitrise.url,
    cacheMaxBytes: 1e9,
    cacheMaxAgeMs: 1e9,
  };
  const built = await agentChat({
    libraryDir: writeLibrary(AGENTS, FIXTURE_SKILLS),
    logger,
    environmentSecrets: keychain,
    execution: {
      browser: new FakeBrowser(),
      http: new FakeHttp(),
      probe: () => Promise.resolve(true),
    },
    bitriseRefs: { bitriseRefs: async () => ({ refs: jira.refs, incomplete: false }) },
    appBuildAdb: options.adb === false ? null : adb.path,
    config: {
      guards: options.guards ?? 'on',
      appBuilds,
    },
  });
  const { app, events, provider } = built;
  await app.studio.execution.environments.create({
    name: 'Mobil arka uç',
    baseUrl: TARGET,
    extraOrigins: [],
    kind: 'test',
    allowWrites: false,
  });

  /** A file of build `n`, as `adb` and Bitrise's file server know it. */
  const file = (n: number, packageName = PACKAGE, body?: Buffer): string => {
    const apk = body ?? mockApk({ packageName, content: `#${n}` });
    bitrise.setFile(mockArtifactSlug(n), apk);
    adb.addApk(sha256Of(apk), { packageName });
    return sha256Of(apk);
  };
  bitrise.setBuilds(ANDROID_APP, [...XYZ_6940, ...KLM_7008]);
  jira.refs = [template(1937, 'XYZ-6940')];
  const sha256 = file(1937);

  /** A new conversation in which the agent plays `turn`. */
  const chat = (turn: Turn, agentId = EXPERT) => {
    provider.script = (input) => play(input, turn);
    return finished(app, 'Mobil uygulamayı test et', agentId);
  };
  const records = () => app.studio.agents.runs;
  const agentRun = (conversationId: string, nth = 0): AgentRun =>
    AgentRun.parse(records().listByConversation(conversationId)[nth]);
  const acquired = (record: ToolCallRecord | undefined): AppAcquireResult =>
    AppAcquireResult.parse(record?.outcome);
  /** What one call in a conversation of its own gives. */
  const acquire = async (args: Record<string, unknown>) => {
    let answer: ToolResult | null = null;
    const { conversation } = await chat(async (call) => {
      answer = await call('app.acquire', args);
    });
    const [record] = agentRun(conversation.id).toolCalls;
    return { answer: answer as ToolResult | null, record, result: acquired(record) };
  };
  const testRuns = (): TestRun[] =>
    app.studio.execution.store.listRuns({ limit: 20 }).map((run) => TestRun.parse(run));
  const sqlite = app.studio.database.sqlite;
  const rows = () =>
    sqlite.prepare('SELECT * FROM app_builds ORDER BY rowid').all() as Array<
      Record<string, unknown>
    >;
  const downloads = () => bitrise.requests.filter(({ url }) => url.startsWith('/indir/'));
  return {
    ...{ ...built, bitrise, adb, jira, lines, sqlite, sha256, file, provider, events },
    ...{ appBuilds, chat, acquire, acquired, agentRun, testRuns, rows, downloads },
  };
}

/** Creates a conversation and waits for the answer; every `adb` call in it is a real process. */
async function finished(app: FastifyInstance, text: string, agentId: string) {
  const accepted = await create(app, text, { agentId });
  await ended(app, accepted.conversation.id);
  return accepted;
}

/** `idle`, with time for real processes. */
export const ended = (app: FastifyInstance, conversationId: string): Promise<void> =>
  waitFor(
    () =>
      app.studio.stores.conversations.getConversation(conversationId)?.conversation
        .activeMessageId === null,
    SLOW,
  );

export type World = Awaited<ReturnType<typeof rig>>;

/** Every table, log line, event and file of the data directory, and what the agent was told. */
export function everythingWritten(
  { sqlite, lines, events, dataDir }: World,
  told: unknown,
): string {
  const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  const files = readdirSync(dataDir, { recursive: true, withFileTypes: true })
    // The cached files themselves are what was downloaded; the database is read above.
    .filter((entry) => entry.isFile() && !/\.apk$|\.db(-\w+)?$/.test(entry.name))
    .map((entry) => readFileSync(path.join(entry.parentPath, entry.name), 'latin1'));
  return [
    ...(tables as Array<{ name: string }>).map(({ name }) =>
      JSON.stringify(sqlite.prepare(`SELECT * FROM "${name}"`).all()),
    ),
    ...[lines, events, told].map((value) => JSON.stringify(value)),
    ...files,
  ].join('\n');
}

/** Signed address, token, people, raw `adb` output, serial numbers, local and device paths. */
export function noSecretIn(content: string, { bitrise, dataDir, adb }: World): void {
  for (const secret of [
    ...[MOCK_SIGNATURE, MOCK_BITRISE_TOKEN, MOCK_INSTALL_PAGE, MOCK_COMMIT_MESSAGE, MOCK_PERSON],
    ...[MOCK_LOGCAT, 'emulator-5554', '/data/app/', path.dirname(adb.path)],
    ...[`${bitrise.url}/`, mockBuildSlug(1937), path.join(dataDir, 'app-builds')],
  ])
    expect(content.includes(secret), `sızıntı: ${secret}`).toBe(false);
}

export const START = { title: 'Mobil koşu', baseUrl: TARGET };
export const ISSUE = { issueKey: 'XYZ-6940', device: AVD };
