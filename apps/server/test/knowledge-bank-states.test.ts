/**
 * The overview's truth about the attached banks (`knowledge/bank-states.ts`): each bank's real
 * document count asked with the key, at most 4 requests at once, 5 s each, kept for 60 s; and
 * whether a keyed request succeeded at all. Units with injected calls and fake timers, then the
 * route through the real app against the in-process fake Hindsight (test-only).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  KnowledgeBankStatesResponse,
  KnowledgeGatewayStatus,
  KnowledgeHealth,
} from '@studio/contracts';
import { DEFAULT_KNOWLEDGE_GATEWAY } from '../src/config.ts';
import {
  BANK_STATES_FAILED_TTL_MS,
  BANK_STATES_PARALLEL,
  BANK_STATES_TIMEOUT_MS,
  BANK_STATES_TTL_MS,
  BankStates,
} from '../src/knowledge/bank-states.ts';
import type { BankStatesOptions } from '../src/knowledge/bank-states.ts';
import { KnowledgeServiceError } from '../src/knowledge/hindsight.ts';
import { startApp, tempDir } from './helpers.ts';
import { FAKE_KEY, FakeHindsight, FakeProbe } from './knowledge-fakes.ts';
import type { FakeDoc } from './knowledge-fakes.ts';

type Count = { exists: boolean; total: number };

/** Never answers; rejects (as a cut request does) when it is told to stop. */
const hang = <T>(signal: AbortSignal): Promise<T> =>
  new Promise<T>((_, reject) =>
    signal.addEventListener('abort', () =>
      reject(new KnowledgeServiceError('cancelled', null, false)),
    ),
  );

function states(
  banks: Record<string, Count | 'auth' | 'network' | 'hang' | 'bad'>,
  over: Partial<BankStatesOptions> & { existing?: string[] } = {},
) {
  const { existing, ...options } = over;
  const listBanks = vi.fn(
    async (_signal: AbortSignal): Promise<readonly string[]> => existing ?? Object.keys(banks),
  );
  const documentCount = vi.fn(async (bank: string, signal: AbortSignal): Promise<Count> => {
    const answer = banks[bank]!;
    if (answer === 'auth') throw new KnowledgeServiceError('knowledge_auth', 403, false);
    if (answer === 'network') throw new KnowledgeServiceError('knowledge_unavailable', null, true);
    if (answer === 'bad') throw new KnowledgeServiceError('knowledge_bad_response', 200, false);
    if (answer === 'hang') return hang<Count>(signal);
    return answer;
  });
  const subject = new BankStates({
    attached: async () => Object.keys(banks),
    listBanks,
    documentCount,
    ...options,
  });
  return { subject, listBanks, documentCount };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('bank states: what each attached bank holds', () => {
  it('tells full, empty, missing, key refused and no answer apart, with the real counts', async () => {
    vi.useFakeTimers();
    const { subject } = states(
      {
        'ext-dolu': { exists: true, total: 1234 },
        'ext-bos': { exists: true, total: 0 },
        'ext-yok': { exists: false, total: 0 },
        'ext-anahtar': 'auth',
        'ext-kopuk': 'network',
        'ext-yavas': 'hang',
      },
      { existing: ['ext-dolu', 'ext-bos', 'ext-anahtar', 'ext-kopuk', 'ext-yavas'] },
    );
    const reading = subject.read();
    await vi.advanceTimersByTimeAsync(BANK_STATES_TIMEOUT_MS);
    const answer = await reading;
    expect(KnowledgeBankStatesResponse.safeParse(answer).success).toBe(true);
    expect(answer.items).toEqual([
      { bank: 'ext-anahtar', state: 'auth', documents: null },
      { bank: 'ext-bos', state: 'empty', documents: 0 },
      { bank: 'ext-dolu', state: 'filled', documents: 1234 },
      { bank: 'ext-kopuk', state: 'unreachable', documents: null },
      { bank: 'ext-yavas', state: 'unreachable', documents: null },
      { bank: 'ext-yok', state: 'missing', documents: 0 },
    ]);
    expect(answer.documents).toBe(1234);
    // The list of banks was read with the key: that request succeeded.
    expect(answer.key).toBe('accepted');
  });

  it('a bank the service does not list is missing even when its listing answers an empty page', async () => {
    const { subject } = states(
      { 'ext-var': { exists: true, total: 0 }, 'ext-listede-yok': { exists: true, total: 0 } },
      { existing: ['ext-var'] },
    );
    expect((await subject.read()).items).toEqual([
      { bank: 'ext-listede-yok', state: 'missing', documents: 0 },
      { bank: 'ext-var', state: 'empty', documents: 0 },
    ]);
  });

  it('a count that cannot be read as a number is no count: the bank did not answer', async () => {
    const { subject } = states({ 'ext-bozuk': 'bad', 'ext-dolu': { exists: true, total: 3 } });
    const answer = await subject.read();
    expect(answer.items[0]).toEqual({ bank: 'ext-bozuk', state: 'unreachable', documents: null });
    expect(answer.documents).toBe(3);
  });
});

describe('bank states: limits', () => {
  it(`never has more than ${BANK_STATES_PARALLEL} requests in flight`, async () => {
    const names = Array.from({ length: 10 }, (_, i) => `ext-banka-${String(i).padStart(2, '0')}`);
    let inFlight = 0;
    let most = 0;
    const waiting: (() => void)[] = [];
    const subject = new BankStates({
      attached: async () => names,
      listBanks: async () => names,
      documentCount: async () => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        await new Promise<void>((resolve) => waiting.push(resolve));
        inFlight -= 1;
        return { exists: true, total: 1 };
      },
    });
    const reading = subject.read();
    let answered = 0;
    while (answered < names.length) {
      await vi.waitFor(() => expect(waiting.length).toBeGreaterThan(0));
      // The queue is full before anything is let through.
      if (answered === 0) await vi.waitFor(() => expect(inFlight).toBe(BANK_STATES_PARALLEL));
      waiting.shift()!();
      answered += 1;
    }
    const answer = await reading;
    expect(most).toBe(BANK_STATES_PARALLEL);
    expect(answer.items).toHaveLength(10);
    expect(answer.documents).toBe(10);
  });

  it('gives one bank 5 s, then stops waiting and tells the request to stop', async () => {
    vi.useFakeTimers();
    expect(BANK_STATES_TIMEOUT_MS).toBe(5_000);
    const { subject, documentCount } = states({
      'ext-dolu': { exists: true, total: 2 },
      'ext-yavas': 'hang',
    });
    let settled = false;
    const reading = subject.read().then((answer) => {
      settled = true;
      return answer;
    });
    await vi.advanceTimersByTimeAsync(BANK_STATES_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const answer = await reading;
    expect(answer.items).toEqual([
      { bank: 'ext-dolu', state: 'filled', documents: 2 },
      { bank: 'ext-yavas', state: 'unreachable', documents: null },
    ]);
    const slow = documentCount.mock.calls.find(([bank]) => bank === 'ext-yavas')!;
    expect(slow[1].aborted).toBe(true);
  });

  it('keeps the answer for 60 s and asks once for callers that arrive together', async () => {
    expect(BANK_STATES_TTL_MS).toBe(60_000);
    let at = 1_000_000;
    const { subject, listBanks, documentCount } = states(
      { 'ext-dolu': { exists: true, total: 5 } },
      { clock: () => at },
    );
    const [first, second] = await Promise.all([subject.read(), subject.read()]);
    expect(second).toBe(first);
    expect(listBanks).toHaveBeenCalledTimes(1);
    expect(documentCount).toHaveBeenCalledTimes(1);
    at += BANK_STATES_TTL_MS - 1;
    expect(await subject.read()).toBe(first);
    expect(documentCount).toHaveBeenCalledTimes(1);
    at += 1;
    const later = await subject.read();
    expect(later).not.toBe(first);
    expect(later.items).toEqual(first.items);
    expect(listBanks).toHaveBeenCalledTimes(2);
    expect(documentCount).toHaveBeenCalledTimes(2);
  });
});

describe('bank states: is the key accepted', () => {
  it('an answer that reports a refused key is kept 5 s, not 60: a key put right shows at once', async () => {
    expect(BANK_STATES_FAILED_TTL_MS).toBe(5_000);
    let at = 1_000_000;
    let refuse = true;
    const { subject, listBanks } = states(
      { 'ext-a': { exists: true, total: 3 } },
      {
        clock: () => at,
        listBanks: vi.fn(async () => {
          if (refuse) throw new KnowledgeServiceError('knowledge_auth', 401, false);
          return ['ext-a'];
        }),
      },
    );
    expect((await subject.read()).key).toBe('rejected');
    refuse = false;
    at += BANK_STATES_FAILED_TTL_MS - 1;
    expect((await subject.read()).key).toBe('rejected');
    at += 1;
    const fixed = await subject.read();
    expect(fixed).toMatchObject({ key: 'accepted', documents: 3 });
    // The sound answer is kept the full minute.
    at += BANK_STATES_TTL_MS - 1;
    expect(await subject.read()).toBe(fixed);
    void listBanks;
  });

  it('a refused key is said once for every bank, without asking each', async () => {
    const { subject, documentCount } = states(
      { 'ext-a': { exists: true, total: 1 }, 'ext-b': { exists: true, total: 1 } },
      {
        listBanks: async () => {
          throw new KnowledgeServiceError('knowledge_auth', 401, false);
        },
      },
    );
    const answer = await subject.read();
    expect(answer.key).toBe('rejected');
    expect(answer.items.map((item) => item.state)).toEqual(['auth', 'auth']);
    expect(answer.documents).toBe(0);
    expect(documentCount).not.toHaveBeenCalled();
  });

  it('no stored key is a refused key too (no request can carry it)', async () => {
    const { subject } = states(
      {},
      {
        listBanks: async () => {
          throw new KnowledgeServiceError('knowledge_auth', null, false);
        },
      },
    );
    expect(await subject.read()).toMatchObject({ key: 'rejected', items: [] });
  });

  it('no answer to the keyed request within 5 s: not accepted, every bank unanswered', async () => {
    vi.useFakeTimers();
    const { subject, documentCount } = states(
      { 'ext-a': { exists: true, total: 1 } },
      { listBanks: (signal) => hang<string[]>(signal) },
    );
    const reading = subject.read();
    await vi.advanceTimersByTimeAsync(BANK_STATES_TIMEOUT_MS);
    const answer = await reading;
    expect(answer.key).toBe('unreachable');
    expect(answer.items).toEqual([{ bank: 'ext-a', state: 'unreachable', documents: null }]);
    expect(documentCount).not.toHaveBeenCalled();
  });

  it('with no attached bank the key is still checked', async () => {
    const { subject, listBanks } = states({});
    expect(await subject.read()).toMatchObject({ key: 'accepted', items: [], documents: 0 });
    expect(listBanks).toHaveBeenCalledTimes(1);
  });

  it('when only the list of banks fails, the banks are asked and their answers decide', async () => {
    const broken = {
      listBanks: async (): Promise<string[]> => {
        throw new KnowledgeServiceError('knowledge_bad_response', 200, false);
      },
    };
    const answered = await states(
      { 'ext-a': { exists: true, total: 4 }, 'ext-b': 'network' },
      broken,
    ).subject.read();
    expect(answered.key).toBe('accepted');
    expect(answered.items.map((item) => item.state)).toEqual(['filled', 'unreachable']);
    const refused = await states({ 'ext-a': 'auth' }, broken).subject.read();
    expect(refused.key).toBe('rejected');
    const silent = await states({ 'ext-a': 'network' }, broken).subject.read();
    expect(silent.key).toBe('unreachable');
  });
});

/* ------------------------------------------------------------------- the route */

const doc = (id: string): [string, FakeDoc] => [
  id,
  { id, text: 'Favoriler', context: null, metadata: {}, tags: [], timestamp: null },
];

async function setup(
  options: {
    apiKey?: string;
    attached?: string[];
    /** Leave the profile probe to the configuration (`off`) instead of the test's fake. */
    configProbe?: boolean;
  } = {},
) {
  const hs = new FakeHindsight();
  hs.banks.set('ext-jira', { settings: {}, docs: new Map([doc('jira/s1/1'), doc('jira/s1/2')]) });
  hs.banks.set('ext-bos', { settings: {}, docs: new Map() });
  const { app } = await startApp({
    config: {
      knowledge: {
        enabled: true,
        url: 'http://127.0.0.1:8928',
        timeoutMs: 2000,
        roots: [tempDir('kb-states-')],
        bankPrefix: 'tst',
        profileProbe: 'off',
        gateway: {
          ...DEFAULT_KNOWLEDGE_GATEWAY,
          attachedBanks: options.attached ?? ['ext-jira', 'ext-bos', 'ext-yok'],
        },
      },
    },
    knowledge: {
      apiKey: async () => options.apiKey ?? FAKE_KEY,
      fetch: hs.fetch,
      ...(options.configProbe ? {} : { profileProbe: new FakeProbe() }),
    },
  });
  const read = async () => {
    const res = await app.inject({ method: 'GET', url: '/api/knowledge/gateway/bank-states' });
    expect(res.statusCode, res.body).toBe(200);
    return { body: KnowledgeBankStatesResponse.parse(res.json()), raw: res.body };
  };
  return { app, hs, read };
}

describe('GET /api/knowledge/gateway/bank-states', () => {
  it('answers the real counts of the attached banks, asked with the key, and keeps them', async () => {
    const { hs, read } = await setup();
    const { body, raw } = await read();
    expect(body.key).toBe('accepted');
    expect(body.items).toEqual([
      { bank: 'ext-bos', state: 'empty', documents: 0 },
      { bank: 'ext-jira', state: 'filled', documents: 2 },
      { bank: 'ext-yok', state: 'missing', documents: 0 },
    ]);
    expect(body.documents).toBe(2);
    expect(raw).not.toContain(FAKE_KEY);
    const asked = hs.calls.filter((call) => call.path.endsWith('/documents'));
    expect(asked.map((call) => call.path).sort()).toEqual([
      '/v1/default/banks/ext-bos/documents',
      '/v1/default/banks/ext-jira/documents',
      '/v1/default/banks/ext-yok/documents',
    ]);
    // A second read within the minute asks Hindsight nothing.
    const before = hs.calls.length;
    expect((await read()).body).toEqual(body);
    expect(hs.calls.length).toBe(before);
  });

  it('a key the service refuses: not accepted, although /health answers', async () => {
    const wrong = 'yanlis-anahtar-0123456789abcdef';
    const { app, read } = await setup({ apiKey: wrong });
    const status = KnowledgeGatewayStatus.parse(
      (await app.inject({ method: 'GET', url: '/api/knowledge/gateway/status' })).json(),
    );
    // The unkeyed check alone still says reachable: it does not test the key.
    expect(status.available).toBe(true);
    const { body, raw } = await read();
    expect(body.key).toBe('rejected');
    expect(body.items.map((item) => item.state)).toEqual(['auth', 'auth', 'auth']);
    expect(raw).not.toContain(wrong);
  });

  it('an unreachable service: no bank answered', async () => {
    const { hs, read } = await setup();
    hs.down = true;
    const { body } = await read();
    expect(body.key).toBe('unreachable');
    expect(body.items.map((item) => item.state)).toEqual([
      'unreachable',
      'unreachable',
      'unreachable',
    ]);
  });

  it('with the module off it is refused like every other knowledge read', async () => {
    const { app } = await startApp();
    const res = await app.inject({ method: 'GET', url: '/api/knowledge/gateway/bank-states' });
    expect(res.statusCode).toBe(409);
    expect((res.json() as { error: { code: string } }).error.code).toBe('knowledge_disabled');
  });
});

describe('an installation that cannot read the profile says so', () => {
  const read = async (app: Awaited<ReturnType<typeof setup>>['app']) => ({
    health: KnowledgeHealth.parse(
      (await app.inject({ method: 'GET', url: '/api/knowledge/health' })).json(),
    ),
    status: KnowledgeGatewayStatus.parse(
      (await app.inject({ method: 'GET', url: '/api/knowledge/gateway/status' })).json(),
    ),
  });

  it('STUDIO_KNOWLEDGE_PROFILE_PROBE=off: profileReadable is false in both answers', async () => {
    const { app } = await setup({ configProbe: true });
    const { health, status } = await read(app);
    expect(health.profileReadable).toBe(false);
    expect(health.status).toBe('degraded');
    expect(status.profileReadable).toBe(false);
  });

  it('where a probe reads the profile nothing changes: profileReadable is true', async () => {
    const { app } = await setup();
    const { health, status } = await read(app);
    expect(health.profileReadable).toBe(true);
    expect(status.profileReadable).toBe(true);
  });
});
