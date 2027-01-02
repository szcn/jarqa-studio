/**
 * K-466: the line for a device as a person meets it: the message is accepted, the chat and every
 * other reader say where the test stands, nothing is asked of the model meanwhile, and the test
 * starts by itself. Synthetic data only.
 */
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  ConversationDetail,
  ConversationOutcome,
  EVENT_LOG_PATH,
  EVENTS_WS_PATH,
  ServerMessage,
  TestRunDetailResponse,
  TestRunListResponse,
} from '@studio/contracts';
import type { ExecutionEvent, RunQueueState } from '@studio/contracts';
import type { RuntimeEvent } from '../src/providers/types.ts';
import { AYSE, BORA, bearer, BRIDGE, hello, READY, web, world } from './bridge-rig.ts';
import { idle } from './chat-helpers.ts';
import { untilAborted } from './fake-provider.ts';
import { captureLogger, listen, onCleanup, tempDir, waitFor } from './helpers.ts';

const NOTES = 'Android emülatöründe Notes uygulamasını test et';
const CALENDAR = 'Android emülatöründe Takvim uygulamasını test et';
const MAPS = 'Android emülatöründe Harita uygulamasını test et';

type World = Awaited<ReturnType<typeof world>>;

/** A provider that holds every answer until `finish(prompt)`; `started` is what it was asked. */
function held(w: World) {
  const started: string[] = [];
  const gates = new Map<string, PromiseWithResolvers<void>>();
  const gate = (prompt: string): PromiseWithResolvers<void> => {
    if (!gates.has(prompt)) gates.set(prompt, Promise.withResolvers<void>());
    return gates.get(prompt)!;
  };
  w.provider.script = async function* (input): AsyncGenerator<RuntimeEvent> {
    started.push(input.prompt);
    yield { type: 'session', sessionId: null, mode: 'new' };
    await Promise.race([gate(input.prompt).promise, untilAborted(input.signal)]);
    if (input.signal.aborted) return;
    yield { type: 'text', text: 'tamam' };
    yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
  };
  return { started, finish: (prompt: string) => gate(prompt).resolve() };
}

const IPHONE = {
  id: '11111111-2222-3333-4444-555555555555',
  platform: 'ios',
  kind: 'simulator',
  name: 'iPhone 17',
  osVersion: '27.0',
  online: true,
};
/** Ayşe's Mac, connected as its two parts: one bridge program, one key, two sessions. */
async function mac(
  w: World,
  /** What the Android part answers when it is asked for a device. */
  androidAnswer?: () => string | Promise<string>,
) {
  const of = 'aaaaaaaa-0001';
  const key = await w.key(AYSE);
  const part = async (platform: 'android' | 'ios', state: object) => {
    const opened = await w.call('POST', BRIDGE + '/sessions', bearer(key), {
      ...hello(platform === 'ios' ? 'aaaaaaaa-0001-05' : of),
      bridge: 'mac/4',
      part: { of, platform },
    });
    expect(opened.statusCode, opened.body).toBe(201);
    const session = opened.json().session as string;
    const told = await w.call('PUT', BRIDGE + '/state', bearer(session), state);
    expect(told.statusCode, told.body).toBe(204);
    return session;
  };
  const android = await part('android', { ...READY, ios: 'no_simulator' });
  const ios = await part('ios', {
    ...READY,
    android: 'no_device',
    ios: 'ready',
    devices: [IPHONE],
  });
  const plain = () => ({ body: '{}' });
  return [
    w.bridgeLoop(android, plain, androidAnswer),
    w.bridgeLoop(ios, plain, () =>
      JSON.stringify({ status: 'ready', device: IPHONE, android: 'no_device', ios: 'ready' }),
    ),
  ];
}

const send = async (w: World, who: string, text: string, agentId = 'mobile-test-expert') => {
  const sent = await w.call('POST', '/api/conversations', web(who), {
    text,
    clientRequestId: randomUUID(),
    agentId,
  });
  expect(sent.statusCode, sent.body).toBe(202);
  return sent.json().conversation.id as string;
};
const detail = async (w: World, who: string, id: string) =>
  ConversationDetail.parse((await w.call('GET', '/api/conversations/' + id, web(who))).json());
/** The model as the real one is: the device's tools are fetched before its first word. */
function launching(w: World): void {
  const plain = w.provider.script!;
  w.provider.script = async function* (input, call): AsyncGenerator<RuntimeEvent> {
    await input.profile!.externalMcp!.launch();
    yield* plain(input, call);
  };
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const SHOP = { name: 'Mağaza', baseUrl: 'https://magaza.example.test', extraOrigins: [] };
const queueEvents = (w: World, id: string) =>
  w.events.flatMap((event) =>
    event.type === 'run.queue' && event.sessionId === id ? [event.payload.queue] : [],
  );

/** Conversations whose agent hands the task to a specialist; `answers`: what came back. */
function delegating(w: World) {
  const answers: Record<string, { text: string; isError?: boolean }> = {};
  const inner = w.provider.script!;
  w.provider.script = async function* (input, call): AsyncGenerator<RuntimeEvent> {
    const tool = input.profile!.tools.find((spec) => spec.id === 'agent.run');
    if (tool === undefined) return yield* inner(input, call);
    yield { type: 'session', sessionId: null, mode: 'new' };
    const [agentId = '', task = ''] = input.prompt.split(': ');
    answers[task] = (await tool.run({ agentId, task })) as (typeof answers)[string];
    yield { type: 'text', text: 'tamam' };
    yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
  };
  const ask = (agentId: string, task: string) =>
    send(w, AYSE, `${agentId}: ${task}`, 'qa-orchestrator');
  return { ask, answers };
}

/** A container with 1000 MB, of which `use(mb)` is in use; a run and an agent take 100 MB. */
const MB = 1024 * 1024;
const container = () => {
  const cgroupRoot = tempDir();
  const use = (mb: number): void => {
    writeFileSync(path.join(cgroupRoot, 'memory.max'), `${1000 * MB}\n`);
    writeFileSync(path.join(cgroupRoot, 'memory.current'), `${mb * MB}\n`);
    writeFileSync(
      path.join(cgroupRoot, 'memory.stat'),
      `anon ${mb * MB}\ninactive_file 0\nshmem 0\n`,
    );
  };
  use(100);
  return {
    use,
    capacity: { admitPercent: 85, runBytes: 100 * MB, agentBytes: 100 * MB, cgroupRoot },
  };
};
const reservedOf = async (w: World): Promise<number> =>
  (await w.call('GET', '/api/system/capacity', web(AYSE))).json().reservedBytes as number;

describe('K-466: a test that waits for the device, in a conversation', () => {
  it('is accepted, says where it stands everywhere, and starts when the one before it ends', async () => {
    const w = await world();
    const loop = w.bridgeLoop(await w.connect(AYSE), () => ({ body: '{}' }));
    const model = held(w);
    const first = await send(w, AYSE, NOTES);
    await waitFor(() => model.started.length === 1);
    const second = await send(w, AYSE, CALENDAR);
    await waitFor(() => queueEvents(w, second).length === 1);

    const sentence =
      "Test sırada: bilgisayarında Android'de başka bir testin sürüyor. O bitince kendiliğinden başlar.";
    const seen = await detail(w, AYSE, second);
    expect(seen.queue).toMatchObject({
      ahead: 0,
      running: 1,
      limit: 1,
      reason: 'device',
      device: {
        platform: 'android',
        computer: 'Ayse MacBook',
        holder: { conversationId: first, title: NOTES },
      },
      message: sentence,
    });
    expect(seen.conversation.activeMessageId).not.toBeNull();
    expect((await detail(w, AYSE, first)).queue).toBeNull();
    const outcome = ConversationOutcome.parse(
      (await w.call('GET', `/api/conversations/${second}/outcome`, web(AYSE))).json(),
    );
    expect(outcome.queue?.message).toBe(sentence);
    const runs = TestRunListResponse.parse(
      (await w.call('GET', '/api/test-runs?conversationId=' + second, web(AYSE))).json(),
    );
    expect(runs.queue?.message).toBe(sentence);
    expect(queueEvents(w, second)).toEqual([seen.queue]);

    // A third one: its own place, and the second's does not change.
    const third = await send(w, AYSE, MAPS);
    await waitFor(() => queueEvents(w, third).length === 1);
    expect((await detail(w, AYSE, third)).queue!.message).toContain('Önünde 1 test daha var');
    expect(queueEvents(w, second)).toHaveLength(1);
    // Nothing was asked of the model, and nothing of the device.
    expect(model.started).toEqual([NOTES]);

    model.finish(NOTES);
    await idle(w.app, first);
    await waitFor(() => model.started.length === 2);
    expect(model.started).toEqual([NOTES, CALENDAR]);
    await waitFor(() => queueEvents(w, second).at(-1) === null);
    expect((await detail(w, AYSE, second)).queue).toBeNull();
    await waitFor(() => queueEvents(w, third).length === 2);
    expect(queueEvents(w, third)[1]).toMatchObject({
      ahead: 0,
      device: { holder: { conversationId: second } },
    });

    model.finish(CALENDAR);
    model.finish(MAPS);
    await idle(w.app, second);
    await idle(w.app, third);
    expect(model.started).toEqual([NOTES, CALENDAR, MAPS]);
    expect(queueEvents(w, third).at(-1)).toBeNull();
    await loop.stop();
  });

  it("somebody else's test neither waits for it nor hears of it", async () => {
    const w = await world();
    const loops = [
      w.bridgeLoop(await w.connect(AYSE), () => ({ body: '{}' })),
      w.bridgeLoop(await w.connect(BORA, hello('bbbbbbbb-0001', 'Bora PC')), () => ({
        body: '{}',
      })),
    ];
    const model = held(w);
    await send(w, AYSE, NOTES);
    const waiting = await send(w, AYSE, CALENDAR);
    await waitFor(() => queueEvents(w, waiting).length === 1);
    const other = await send(w, BORA, MAPS);
    await waitFor(() => model.started.length === 2);
    expect(model.started).toEqual([NOTES, MAPS]);
    expect((await detail(w, BORA, other)).queue).toBeNull();
    expect((await w.call('GET', '/api/conversations/' + waiting, web(BORA))).statusCode).toBe(404);
    for (const text of [NOTES, CALENDAR, MAPS]) model.finish(text);
    await idle(w.app, waiting);
    await idle(w.app, other);
    for (const loop of loops) await loop.stop();
  });

  it('stopped while it waits: nothing was asked of the model, the next one moves up', async () => {
    const w = await world();
    const loop = w.bridgeLoop(await w.connect(AYSE), () => ({ body: '{}' }));
    const model = held(w);
    const first = await send(w, AYSE, NOTES);
    await waitFor(() => model.started.length === 1);
    const second = await send(w, AYSE, CALENDAR);
    const third = await send(w, AYSE, MAPS);
    await waitFor(() => queueEvents(w, third).length === 1);
    const stopped = await w.call('POST', `/api/conversations/${second}/cancel`, web(AYSE));
    expect(stopped.statusCode, stopped.body).toBeLessThan(300);
    await idle(w.app, second);
    const after = await detail(w, AYSE, second);
    expect(after.queue).toBeNull();
    expect(after.messages.at(-1)!.status).toBe('cancelled');
    await waitFor(() => queueEvents(w, second).at(-1) === null);
    await waitFor(() => queueEvents(w, third).length === 2);
    expect(queueEvents(w, third)[1]!.ahead).toBe(0);
    model.finish(NOTES);
    await waitFor(() => model.started.length === 2);
    expect(model.started).toEqual([NOTES, MAPS]);
    model.finish(MAPS);
    await idle(w.app, first);
    await idle(w.app, third);
    await loop.stop();
    // The computer was asked to prepare twice: for the two that ran.
    expect(loop.seen.filter((job) => job.kind === 'prepare').length).toBeLessThanOrEqual(2);
  });

  it('the device that came free is on another of their computers: the model is told which', async () => {
    const w = await world();
    const loops = [w.bridgeLoop(await w.connect(AYSE), () => ({ body: '{}' }))];
    const model = held(w);
    await send(w, AYSE, NOTES);
    await waitFor(() => model.started.length === 1);
    let after = '';
    const plain = w.provider.script!;
    w.provider.script = async function* (input, call): AsyncGenerator<RuntimeEvent> {
      await input.profile!.externalMcp!.launch();
      after = input.profile!.externalMcp!.promptAfterLaunch?.() ?? '';
      yield* plain(input, call);
    };
    const second = await send(w, AYSE, CALENDAR);
    await waitFor(() => queueEvents(w, second).length === 1);
    const opened = await w.call(
      'POST',
      BRIDGE + '/sessions',
      bearer(await w.key(AYSE)),
      hello('aaaaaaaa-0002', 'Ofis PC'),
    );
    const session = opened.json().session as string;
    await w.call('PUT', BRIDGE + '/state', bearer(session), READY);
    loops.push(w.bridgeLoop(session, () => ({ body: '{}' })));
    await waitFor(() => model.started.length === 2);
    expect(after).toContain('başka bir bilgisayarda başladı: Ofis PC.');
    for (const text of [NOTES, CALENDAR]) model.finish(text);
    await idle(w.app, second);
    for (const loop of loops) await loop.stop();
  });

  it('a test of both platforms waits for the second one and goes on with it by itself', async () => {
    const w = await world();
    const loops = await mac(w);
    const model = held(w);
    const plain = w.provider.script!;
    const said: { text: string; isError?: boolean }[] = [];
    w.provider.script = async function* (input, call): AsyncGenerator<RuntimeEvent> {
      await input.profile!.externalMcp!.launch();
      if (input.prompt.startsWith('Hem ')) {
        const tool = (id: string) => input.profile!.tools.find((spec) => spec.id === id)!;
        const android = { title: 'Takvim', task: BOTH, baseUrl: 'https://magaza.example.test' };
        await tool('run.start').run(android);
        said.push((await tool('device.use').run({ platform: 'ios' })) as (typeof said)[number]);
      }
      yield* plain(input, call);
    };
    const IPHONE_TEST = 'iPhone simülatöründe Notes uygulamasını test et';
    const BOTH = 'Hem Androidde hem iPhoneda Takvim uygulamasını test et';
    const environment = { ...SHOP, kind: 'test', allowWrites: false };
    const added = await w.call('POST', '/api/environments', web(AYSE), environment);
    expect(added.statusCode, added.body).toBe(201);
    const ios = await send(w, AYSE, IPHONE_TEST);
    await waitFor(() => model.started.length === 1);
    const both = await send(w, AYSE, BOTH);
    await waitFor(() => queueEvents(w, both).length === 1);
    const seen = await detail(w, AYSE, both);
    expect(seen.queue).toMatchObject({
      reason: 'device',
      device: { platform: 'ios', holder: { conversationId: ios } },
      message:
        "Testin iPhone bölümü sırada: bilgisayarında iPhone'da başka bir testin sürüyor. O bitince kendiliğinden sürer.",
    });
    // So does the run that has begun, for whoever watches it.
    const listed = await w.call('GET', '/api/test-runs?conversationId=' + both, web(AYSE));
    const [begun] = TestRunListResponse.parse(listed.json()).items;
    const run = async () =>
      TestRunDetailResponse.parse(
        (await w.call('GET', '/api/test-runs/' + begun!.id, web(AYSE))).json(),
      );
    expect(await run()).toMatchObject({ run: { state: 'planning' }, queue: seen.queue });
    // It let go of Android: a third test runs there meanwhile.
    const third = await send(w, AYSE, MAPS);
    await waitFor(() => model.started.length === 2);
    expect(model.started).toEqual([IPHONE_TEST, MAPS]);
    expect(said).toEqual([]);

    model.finish(IPHONE_TEST);
    await waitFor(() => model.started.length === 3);
    expect(said[0]!.isError).toBeUndefined();
    expect(said[0]!.text).toContain('Etkin cihaz: iPhone 17');
    expect((await detail(w, AYSE, both)).queue).toBeNull();
    expect((await run()).queue).toBeNull();
    for (const text of [BOTH, MAPS]) model.finish(text);
    for (const id of [ios, both, third]) await idle(w.app, id);
    for (const loop of loops) await loop.stop();
  });

  it('a switch lets the next test have the device the run left, whatever became of the switch', async () => {
    const w = await world();
    const loops = await mac(w);
    const model = held(w);
    const plain = w.provider.script!;
    w.provider.script = async function* (input, call): AsyncGenerator<RuntimeEvent> {
      await input.profile!.externalMcp!.launch();
      if (input.prompt.startsWith('Hem '))
        await input
          .profile!.tools.find((spec) => spec.id === 'device.use')!
          .run({
            platform: 'ios',
          });
      yield* plain(input, call);
    };
    const BOTH = 'Hem Androidde hem iPhoneda Takvim uygulamasını test et';
    const both = await send(w, AYSE, BOTH);
    await waitFor(() => model.started.length === 1);
    // It is on the iPhone now; Android is free without a word from anybody.
    const next = await send(w, AYSE, NOTES);
    await waitFor(() => model.started.length === 2);
    expect(queueEvents(w, next)).toEqual([]);
    for (const text of [BOTH, NOTES]) model.finish(text);
    for (const id of [both, next]) await idle(w.app, id);
    for (const loop of loops) await loop.stop();
  });

  it('a waiting test takes nobody else’s place among the agent runs', async () => {
    const w = await world({ config: { maxAgentRuns: 2 } });
    const loop = w.bridgeLoop(await w.connect(AYSE), () => ({ body: '{}' }));
    const model = held(w);
    const { ask, answers } = delegating(w);
    const first = await ask('mobile-test-expert', NOTES);
    await waitFor(() => model.started.length === 1);
    const second = await ask('mobile-test-expert', CALENDAR);
    await waitFor(() => queueEvents(w, second).length === 1);
    expect((await detail(w, AYSE, second)).queue!.device!.holder).toMatchObject({
      conversationId: first,
    });
    // Two runs are on the books and one of them waits: the web test still starts.
    const web2 = await ask('ui-test-expert', 'Ana sayfaya bak');
    await waitFor(() => model.started.length === 2);
    expect(model.started).toEqual([NOTES, 'Ana sayfaya bak']);
    for (const text of [NOTES, CALENDAR, 'Ana sayfaya bak']) model.finish(text);
    for (const id of [first, second, web2]) await idle(w.app, id);
    for (const text of [NOTES, CALENDAR, 'Ana sayfaya bak'])
      expect(answers[text]?.isError ?? false, answers[text]?.text).toBe(false);
    await loop.stop();
  });

  it('one whose device is being started has its place: its process is about to start', async () => {
    const w = await world({ config: { maxAgentRuns: 1 }, timeouts: { prepare: 5000 } });
    const device = Promise.withResolvers<string>();
    const loop = w.bridgeLoop(
      await w.connect(AYSE),
      () => ({ body: '{}' }),
      () => device.promise,
    );
    const model = held(w);
    const { ask, answers } = delegating(w);
    const first = await ask('mobile-test-expert', NOTES);
    await waitFor(() => loop.seen.some((job) => job.kind === 'prepare'));
    const web2 = await ask('ui-test-expert', 'Ana sayfaya bak');
    await idle(w.app, web2);
    expect(answers['Ana sayfaya bak']).toMatchObject({ isError: true });
    expect(answers['Ana sayfaya bak']!.text).toContain('en çok 1 ajan çalıştırması');
    device.resolve(w.prepared);
    await waitFor(() => model.started.length === 1);
    model.finish(NOTES);
    await idle(w.app, first);
    expect(answers[NOTES]!.isError).toBeUndefined();
    await loop.stop();
  });

  it('whose turn comes while the memory is full starts when it frees (K-419)', async () => {
    const { use, capacity } = container();
    const w = await world({ config: { capacity } });
    const loop = w.bridgeLoop(await w.connect(AYSE), () => ({ body: '{}' }));
    const model = held(w);
    const first = await send(w, AYSE, NOTES);
    await waitFor(() => model.started.length === 1);
    const second = await send(w, AYSE, CALENDAR);
    await waitFor(() => queueEvents(w, second).length === 1);
    // Another conversation's agent is at work, so this is not the only run.
    const busy = await w.app.studio.agents.runtime.start({
      agentId: 'ui-test-expert',
      input: MAPS,
    });
    await waitFor(() => model.started.length === 2);
    use(900);
    // A reading of the memory is good for a second.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    model.finish(NOTES);
    await idle(w.app, first);
    await waitFor(() => queueEvents(w, second).at(-1) === null);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(model.started).toEqual([NOTES, MAPS]);
    use(100);
    await waitFor(() => model.started.length === 3, 10_000);
    for (const text of [CALENDAR, MAPS]) model.finish(text);
    await idle(w.app, second);
    await busy.done;
    await loop.stop();
  }, 20_000);
});

describe('K-466: the names in the line are for the person whose line it is', () => {
  const ADMIN = 'yonetici@example.test';
  /** Studio's own MCP server, which shows what a signed link names to whoever opens it. */
  const SERVICE = { 'x-studio-delegate-service': 'kume-mcp-ortak-sirri-0123456789' };
  const IPHONE_TEST = 'iPhone simülatöründe Ödeme iadesini test et';
  const BOTH = 'Hem Androidde hem iPhoneda Takvim uygulamasını test et';
  const SENTENCE =
    "Testin iPhone bölümü sırada: bilgisayarında iPhone'da başka bir testin sürüyor. O bitince kendiliğinden sürer.";

  it('an administrator and a signed link read the same sentence without them, wherever it is read', async () => {
    const w = await world({ config: { admins: [ADMIN] } });
    const loops = await mac(w);
    const model = held(w);
    const plain = w.provider.script!;
    w.provider.script = async function* (input, call): AsyncGenerator<RuntimeEvent> {
      await input.profile!.externalMcp!.launch();
      if (input.prompt === BOTH) {
        const tool = (id: string) => input.profile!.tools.find((spec) => spec.id === id)!;
        await tool('run.start').run({ title: 'Takvim', task: BOTH, baseUrl: SHOP.baseUrl });
        await tool('device.use').run({ platform: 'ios' });
      }
      yield* plain(input, call);
    };
    const environment = { ...SHOP, kind: 'test', allowWrites: false };
    const added = await w.call('POST', '/api/environments', web(ADMIN), environment);
    expect(added.statusCode, added.body).toBe(201);
    const port = await listen(w.app);
    /** What a person's event stream says of the line; `from`: it was opened later and catches up. */
    const stream = async (who: string, from?: number) => {
      const socket = new WebSocket(
        `ws://127.0.0.1:${port}${EVENTS_WS_PATH}${from === undefined ? '' : `?resumeFrom=${from}`}`,
        { headers: web(who) },
      );
      onCleanup(() => socket.terminate());
      const told: RunQueueState[] = [];
      let greeted = false;
      socket.on('message', (data) => {
        const message = ServerMessage.parse(JSON.parse(String(data)));
        greeted = true;
        if (message.kind === 'event' && message.event.type === 'run.queue')
          if (message.event.payload.queue !== null) told.push(message.event.payload.queue);
      });
      await waitFor(() => greeted);
      return told;
    };
    const live = { ayse: await stream(AYSE), admin: await stream(ADMIN), bora: await stream(BORA) };

    const ios = await send(w, AYSE, IPHONE_TEST);
    await waitFor(() => model.started.length === 1);
    const both = await send(w, AYSE, BOTH);
    await waitFor(() => queueEvents(w, both).length === 1);
    const [run] = TestRunListResponse.parse(
      (await w.call('GET', '/api/test-runs?conversationId=' + both, web(AYSE))).json(),
    ).items;
    /** The line as each of Studio's answers gives it to one reader; null: not theirs to read. */
    const read = async (headers: Record<string, string>, from?: string) => {
      const urls = {
        chat: '/api/conversations/' + both,
        outcome: `/api/conversations/${both}/outcome`,
        list: '/api/test-runs?conversationId=' + both,
        run: '/api/test-runs/' + run!.id,
        log: `${EVENT_LOG_PATH}?scope=conversation&id=${both}&limit=500`,
      };
      const answers = await Promise.all(
        Object.entries(urls).map(async ([name, url]) => {
          const got = await w.call('GET', url, headers, undefined, from);
          if (got.statusCode === 403) return [name, null] as const;
          expect(got.statusCode, url + got.body).toBe(200);
          const body = got.json() as { queue?: RunQueueState | null; items?: ExecutionEvent[] };
          const logged = body.items?.findLast((event) => event.type === 'run.queue');
          return [
            name,
            name !== 'log'
              ? (body.queue ?? null)
              : logged?.type === 'run.queue'
                ? logged.payload.queue
                : null,
          ] as const;
        }),
      );
      return Object.fromEntries(answers) as Record<keyof typeof urls, RunQueueState | null>;
    };
    const names = {
      platform: 'ios',
      computer: 'Ayse MacBook',
      holder: { conversationId: ios, title: IPHONE_TEST },
    };
    const own = Object.values(await read(web(AYSE)));
    expect(own).toHaveLength(5);
    for (const queue of own) expect(queue).toMatchObject({ device: names, message: SENTENCE });
    const admin = Object.values(await read(web(ADMIN)));
    for (const queue of admin) {
      expect(queue).toMatchObject({ reason: 'device', ahead: 0, message: SENTENCE });
      expect(queue).not.toHaveProperty('device');
    }
    const shared = await read(SERVICE, '127.0.0.1');
    for (const queue of [shared.list, shared.run]) {
      expect(queue).toMatchObject({ reason: 'device', message: SENTENCE });
      expect(queue).not.toHaveProperty('device');
    }
    // The stream, as it happens and for somebody who connects later.
    await waitFor(() => live.ayse.length === 1 && live.admin.length === 1);
    const later = { ayse: await stream(AYSE, 0), admin: await stream(ADMIN, 0) };
    await waitFor(() => later.ayse.length === 1 && later.admin.length === 1);
    for (const told of [live.ayse, later.ayse]) expect(told[0]!.device).toEqual(names);
    for (const told of [live.admin, later.admin]) {
      expect(told[0]!.message).toBe(SENTENCE);
      expect(told[0]).not.toHaveProperty('device');
    }
    expect(live.bora).toEqual([]);

    for (const text of [IPHONE_TEST, BOTH]) model.finish(text);
    for (const id of [ios, both]) await idle(w.app, id);
    for (const loop of loops) await loop.stop();
  });
});

describe('K-466: the device is made ready before the model is asked', () => {
  // The real provider fetches the device's tools before its first word, and may be silent for
  // two minutes; an emulator that has to start, or a test that waits, takes longer than that.
  const SHORT = { engineTimeouts: { firstEventMs: 120 } };

  it('a device that takes long to start is not the model being silent', async () => {
    const w = await world({ ...SHORT, timeouts: { prepare: 5000 } });
    const device = Promise.withResolvers<string>();
    const loop = w.bridgeLoop(
      await w.connect(AYSE),
      () => ({ body: '{}' }),
      () => device.promise,
    );
    const model = held(w);
    launching(w);
    const id = await send(w, AYSE, NOTES);
    await waitFor(() => loop.seen.some((job) => job.kind === 'prepare'));
    await pause(400);
    expect((await detail(w, AYSE, id)).messages.at(-1)!.status).toBe('streaming');
    expect(model.started).toEqual([]);
    device.resolve(w.prepared);
    await waitFor(() => model.started.length === 1);
    model.finish(NOTES);
    await idle(w.app, id);
    expect((await detail(w, AYSE, id)).messages.at(-1)!.status).toBe('completed');
    // It did not wait for another test, and nothing said so.
    expect(queueEvents(w, id)).toEqual([]);
    await loop.stop();
  });

  it('a test that named no platform waits on the other part, says so, and starts there', async () => {
    const w = await world(SHORT);
    const none = { status: 'no_emulator', device: null, android: 'startable', ios: 'no_simulator' };
    const loops = await mac(w, () => JSON.stringify(none));
    const model = held(w);
    launching(w);
    const IPHONE_TEST = 'iPhone simülatöründe Notes uygulamasını test et';
    const OPEN = 'Takvim uygulamasını test et';
    const ios = await send(w, AYSE, IPHONE_TEST);
    await waitFor(() => model.started.length === 1);
    const open = await send(w, AYSE, OPEN);
    await waitFor(() => queueEvents(w, open).length === 1);
    await pause(400);
    const seen = await detail(w, AYSE, open);
    expect(seen.messages.at(-1)!.status).toBe('streaming');
    expect(seen.queue).toMatchObject({
      device: { platform: 'ios', holder: { conversationId: ios } },
      message:
        "Test sırada: bilgisayarında iPhone'da başka bir testin sürüyor. O bitince kendiliğinden başlar.",
    });
    model.finish(IPHONE_TEST);
    await waitFor(() => model.started.length === 2);
    expect((await detail(w, AYSE, open)).queue).toBeNull();
    model.finish(OPEN);
    await idle(w.app, open);
    expect((await detail(w, AYSE, open)).messages.at(-1)!.status).toBe('completed');
    for (const loop of loops) await loop.stop();
  });

  it.each([
    [NOTES, 'Android cihazı'],
    ['Notes uygulamasını mobilde test et', 'cihaz'],
  ])(
    'stopped while the device starts (%s): the model is not asked, the next test is told what it waits for',
    async (text, said) => {
      const w = await world({ timeouts: { prepare: 5000 } });
      const device = Promise.withResolvers<string>();
      const loop = w.bridgeLoop(
        await w.connect(AYSE),
        () => ({ body: '{}' }),
        () => device.promise,
      );
      const model = held(w);
      launching(w);
      const first = await send(w, AYSE, text);
      await waitFor(() => loop.seen.some((job) => job.kind === 'prepare'));
      const began = Date.now();
      await w.call('POST', `/api/conversations/${first}/cancel`, web(AYSE));
      await idle(w.app, first);
      // At once, not when the device would have been ready.
      expect(Date.now() - began).toBeLessThan(2000);
      expect((await detail(w, AYSE, first)).messages.at(-1)!.status).toBe('cancelled');
      // The computer is still at the device it was starting for the stopped test.
      const next = await send(w, AYSE, CALENDAR);
      await waitFor(() => queueEvents(w, next).length === 1);
      expect((await detail(w, AYSE, next)).queue).toMatchObject({
        ahead: 0,
        reason: 'device',
        device: { platform: 'android', holder: null },
        message: `Test sırada: bilgisayarındaki ${said} hâlâ durdurulan test için hazırlanıyor. Hazır olunca kendiliğinden başlar.`,
      });
      expect(model.started).toEqual([]);
      device.resolve(w.prepared);
      await waitFor(() => model.started.length === 1);
      expect(model.started).toEqual([CALENDAR]);
      expect(queueEvents(w, next).at(-1)).toBeNull();
      expect(loop.seen.map((job) => job.kind)).toEqual(['prepare', 'release', 'prepare']);
      model.finish(CALENDAR);
      await idle(w.app, next);
      await loop.stop();
    },
  );

  it('a run whose set-up fails holds no device the next test would wait for', async () => {
    const w = await world();
    const loop = w.bridgeLoop(await w.connect(AYSE), () => ({ body: '{}' }));
    const model = held(w);
    const store = vi.spyOn(w.app.studio.agents.runs, 'insert').mockImplementationOnce(() => {
      throw new Error('synthetic');
    });
    const failed = await w.call('POST', '/api/conversations', web(AYSE), {
      text: NOTES,
      clientRequestId: randomUUID(),
      agentId: 'mobile-test-expert',
    });
    if (failed.statusCode === 202) await idle(w.app, failed.json().conversation.id as string);
    expect(store).toHaveBeenCalledTimes(1);
    const next = await send(w, AYSE, CALENDAR);
    await waitFor(() => model.started.length === 1);
    expect(model.started).toEqual([CALENDAR]);
    expect(queueEvents(w, next)).toEqual([]);
    model.finish(CALENDAR);
    await idle(w.app, next);
    await loop.stop();
  });
});

describe('K-466: two switches of one run', () => {
  it('asked for at once they are made one after the other, and nobody shares a device', async () => {
    const w = await world();
    const loops = await mac(w);
    const model = held(w);
    const plain = w.provider.script!;
    const BOTH = 'Hem Androidde hem iPhoneda Takvim uygulamasını test et';
    const go = Promise.withResolvers<void>();
    const said: { text: string; isError?: boolean }[] = [];
    w.provider.script = async function* (input, call): AsyncGenerator<RuntimeEvent> {
      await input.profile!.externalMcp!.launch();
      if (input.prompt === BOTH) {
        await go.promise;
        const tool = input.profile!.tools.find((spec) => spec.id === 'device.use')!;
        const use = async (platform: string) =>
          void said.push((await tool.run({ platform })) as (typeof said)[number]);
        await Promise.all([use('ios'), use('android')]);
      }
      yield* plain(input, call);
    };
    const both = await send(w, AYSE, BOTH);
    await waitFor(() => w.provider.calls.length === 1);
    const next = await send(w, AYSE, NOTES);
    await waitFor(() => queueEvents(w, next).length === 1);
    go.resolve();
    // The first switch is over: Android went to the test that waited for it. The second one asks
    // for it again and waits like any other.
    await waitFor(() => model.started.includes(NOTES));
    await waitFor(() => queueEvents(w, both).length === 1);
    expect(said.map((one) => one.text)).toEqual([expect.stringContaining('iPhone 17')]);
    expect((await detail(w, AYSE, both)).queue).toMatchObject({
      device: { platform: 'android', holder: { conversationId: next } },
    });
    model.finish(NOTES);
    await waitFor(() => said.length === 2);
    expect(said[1]!.isError).toBeUndefined();
    expect(said[1]!.text).toContain('Etkin cihaz: Pixel 8');
    model.finish(BOTH);
    for (const id of [both, next]) await idle(w.app, id);
    for (const loop of loops) await loop.stop();
  });

  it('one that breaks off does not take the next one with it', async () => {
    const w = await world();
    const loops = await mac(w);
    const model = held(w);
    const chat = await send(w, AYSE, NOTES);
    await waitFor(() => model.started.length === 1);
    const runId = w.app.studio.database.sqlite
      .prepare('SELECT id FROM agent_runs WHERE conversation_id = ?')
      .pluck()
      .get(chat) as string;
    vi.spyOn(w.bridge.hub, 'use').mockRejectedValueOnce(new Error('bozuk'));
    const [broken, next] = await Promise.allSettled([
      w.bridge.use(runId, 'ios'),
      w.bridge.use(runId, 'ios'),
    ]);
    expect(broken.status).toBe('rejected');
    expect(next).toMatchObject({ value: { ok: true, device: { platform: 'ios' } } });
    model.finish(NOTES);
    await idle(w.app, chat);
    for (const loop of loops) await loop.stop();
  });
});

describe('K-466: memory for a test whose device takes longer than the time it is set aside for', () => {
  it('is set aside again when its process starts, and is never counted twice', async () => {
    const real = Date.now;
    let later = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + later);
    onCleanup(() => clock.mockRestore());
    const { capacity } = container();
    const w = await world({ config: { capacity }, timeouts: { prepare: 5000 } });
    let device = Promise.withResolvers<string>();
    const loop = w.bridgeLoop(
      await w.connect(AYSE),
      () => ({ body: '{}' }),
      () => device.promise,
    );
    const model = held(w);
    const { ask } = delegating(w);
    const first = await ask('mobile-test-expert', NOTES);
    await waitFor(() => loop.seen.some((job) => job.kind === 'prepare'));
    expect(await reservedOf(w)).toBe(100 * MB);
    // An emulator that takes over a minute: nothing is left of it, and nothing has started yet.
    later += 61_000;
    expect(await reservedOf(w)).toBe(0);
    device.resolve(w.prepared);
    await waitFor(() => model.started.length === 1);
    expect(await reservedOf(w)).toBe(100 * MB);
    // The next one waits in line for a moment and then starts at once: one place, not two.
    device = Promise.withResolvers<string>();
    device.resolve(w.prepared);
    const second = await ask('mobile-test-expert', CALENDAR);
    await waitFor(() => queueEvents(w, second).length === 1);
    expect(await reservedOf(w)).toBe(200 * MB);
    model.finish(NOTES);
    await waitFor(() => model.started.length === 2);
    expect(await reservedOf(w)).toBe(200 * MB);
    model.finish(CALENDAR);
    for (const id of [first, second]) await idle(w.app, id);
    // Stopped while its device is still being started: there will be no process.
    device = Promise.withResolvers<string>();
    const third = await ask('mobile-test-expert', MAPS);
    await waitFor(() => loop.seen.filter((job) => job.kind === 'prepare').length === 3);
    later += 61_000;
    await w.call('POST', `/api/conversations/${third}/cancel`, web(AYSE));
    await idle(w.app, third);
    expect(await reservedOf(w)).toBe(0);
    device.resolve(w.prepared);
    await loop.stop();
  });
});

describe('K-466: a test stopped while it waits for memory', () => {
  it('sets none aside, and nothing says that it starts', async () => {
    const { use, capacity } = container();
    const { logger, lines } = await captureLogger('warn');
    const w = await world({ logger, config: { capacity } });
    const reserved = (): Promise<number> => reservedOf(w);
    const loop = w.bridgeLoop(await w.connect(AYSE), () => ({ body: '{}' }));
    const model = held(w);
    const first = await send(w, AYSE, NOTES);
    await waitFor(() => model.started.length === 1);
    // It did not wait: nothing was set aside for it here.
    expect(await reserved()).toBe(0);
    const second = await send(w, AYSE, CALENDAR);
    await waitFor(() => queueEvents(w, second).length === 1);
    const busy = await w.app.studio.agents.runtime.start({
      agentId: 'ui-test-expert',
      input: MAPS,
    });
    await waitFor(() => model.started.length === 2);
    use(900);
    await pause(1100);
    model.finish(NOTES);
    await idle(w.app, first);
    await waitFor(() => queueEvents(w, second).at(-1) === null);
    await pause(100);
    const before = await reserved();
    await w.call('POST', `/api/conversations/${second}/cancel`, web(AYSE));
    await idle(w.app, second);
    expect(model.started).toEqual([NOTES, MAPS]);
    expect(await reserved()).toBe(before);
    expect(JSON.stringify(lines)).not.toContain('although memory is short');
    model.finish(MAPS);
    await busy.done;
    await loop.stop();
  }, 20_000);
});
