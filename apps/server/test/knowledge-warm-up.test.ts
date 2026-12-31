/**
 * K-394: the throw-away search after the start (`knowledge/warm-up.ts`). Units with injected
 * calls and fake timers; then through the real app against the in-process fake Hindsight
 * (test-only): it asks one bank once, leaves no row behind, and a test's app never runs it.
 */
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_KNOWLEDGE_GATEWAY, loadConfig } from '../src/config.ts';
import { KnowledgeServiceError } from '../src/knowledge/hindsight.ts';
import { WARM_UP_TIMEOUT_MS, warmUpKnowledge } from '../src/knowledge/warm-up.ts';
import { captureLogger, startApp, tempDir } from './helpers.ts';
import { FAKE_KEY, FakeHindsight, FakeProbe } from './knowledge-fakes.ts';

afterEach(() => {
  vi.useRealTimers();
});

function lines() {
  const seen: { level: 'info' | 'warn'; fields: Record<string, unknown>; text: string }[] = [];
  const logger = {
    info: (fields: Record<string, unknown>, text: string) =>
      void seen.push({ level: 'info', fields, text }),
    warn: (fields: Record<string, unknown>, text: string) =>
      void seen.push({ level: 'warn', fields, text }),
  };
  return { seen, logger: logger as never };
}

describe('the knowledge warm-up (K-394)', () => {
  it('asks the first bank once, under the two minute limit, and says how long it took in one line', async () => {
    expect(WARM_UP_TIMEOUT_MS).toBe(120_000);
    let at = 5_000;
    const recall = vi.fn(async () => {
      at += 11_000;
      return 3;
    });
    const { seen, logger } = lines();
    const done = await warmUpKnowledge({
      banks: async () => ['ext-a', 'ext-b'],
      recall,
      logger,
      clock: () => at,
    });
    expect(done).toEqual({ result: 'ok', durationMs: 11_000 });
    expect(recall).toHaveBeenCalledTimes(1);
    expect(recall.mock.calls[0]!.slice(0, 3)).toEqual(['ext-a', 'test', 120_000]);
    expect(seen).toEqual([
      {
        level: 'info',
        text: 'knowledge warm-up',
        fields: { durationMs: 11_000, result: 'ok', hits: 3 },
      },
    ]);
  });

  it('a failure is one log line and nothing else: it never rejects, and no message is logged', async () => {
    const { seen, logger } = lines();
    const done = await warmUpKnowledge({
      banks: async () => ['ext-a'],
      recall: async () => {
        throw new KnowledgeServiceError('knowledge_unavailable', null, true);
      },
      logger,
      clock: () => 0,
    });
    expect(done.result).toBe('failed');
    expect(seen).toEqual([
      {
        level: 'warn',
        text: 'knowledge warm-up',
        fields: { durationMs: 0, result: 'failed', errorCode: 'knowledge_unavailable' },
      },
    ]);
    // The list of banks failing is the same: a line, no rejection.
    const again = lines();
    const other = await warmUpKnowledge({
      banks: async () => {
        throw new Error('gizli metin: Favoriler kuralı');
      },
      recall: async () => 0,
      logger: again.logger,
    });
    expect(other.result).toBe('failed');
    expect(JSON.stringify(again.seen)).not.toContain('Favoriler');
  });

  it('a search that never answers is cut at two minutes and told to stop', async () => {
    vi.useFakeTimers();
    const { seen, logger } = lines();
    let signal: AbortSignal | undefined;
    let settled = false;
    const running = warmUpKnowledge({
      banks: async () => ['ext-a'],
      recall: (_bank, _query, _limit, given) => {
        signal = given;
        return new Promise<number>(() => {});
      },
      logger,
    }).then((value) => {
      settled = true;
      return value;
    });
    await vi.advanceTimersByTimeAsync(WARM_UP_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await running).result).toBe('timeout');
    expect(signal?.aborted).toBe(true);
    expect(seen.map((line) => [line.level, line.fields.result])).toEqual([['warn', 'timeout']]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('with no bank to ask nothing is asked', async () => {
    const recall = vi.fn(async () => 0);
    const { seen, logger } = lines();
    const done = await warmUpKnowledge({ banks: async () => [], recall, logger });
    expect(done.result).toBe('no_banks');
    expect(recall).not.toHaveBeenCalled();
    expect(seen[0]!.level).toBe('info');
  });
});

/* -------------------------------------------------------------------- the app */

async function setup() {
  const hs = new FakeHindsight();
  const doc = {
    id: 'jira/s1/1',
    text: 'Favoriler kuralı',
    context: null,
    metadata: {},
    tags: [],
    timestamp: null,
  };
  hs.banks.set('ext-jira', { settings: {}, docs: new Map([[doc.id, doc]]) });
  hs.banks.set('ext-wiki', { settings: {}, docs: new Map([[doc.id, doc]]) });
  const { logger, lines: logged } = await captureLogger('info');
  const built = await startApp({
    logger,
    config: {
      knowledge: {
        enabled: true,
        url: 'http://127.0.0.1:8928',
        timeoutMs: 2000,
        roots: [tempDir('kb-warm-')],
        bankPrefix: 'tst',
        profileProbe: 'off',
        // What the shipped configuration says; a test's app still does not warm up by itself.
        warmUp: true,
        gateway: { ...DEFAULT_KNOWLEDGE_GATEWAY, attachedBanks: ['ext-*'] },
      },
    },
    knowledge: { apiKey: async () => FAKE_KEY, fetch: hs.fetch, profileProbe: new FakeProbe() },
  });
  return { ...built, hs, logged };
}

/** Every table's row count, read through a second, read-only connection. */
function rowCounts(dataDir: string): Record<string, number> {
  const db = new DatabaseSync(path.join(dataDir, 'studio.db'), { readOnly: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[];
    return Object.fromEntries(
      tables.map(({ name }) => [
        name,
        (db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n: number }).n,
      ]),
    );
  } finally {
    db.close();
  }
}

describe('the warm-up through the app (K-394)', () => {
  it('the setting is on by default and can be turned off', () => {
    const base = { STUDIO_KNOWLEDGE_ENABLED: '1', STUDIO_KNOWLEDGE_URL: 'http://127.0.0.1:8928' };
    expect(loadConfig(base).knowledge?.warmUp).toBe(true);
    expect(loadConfig({ ...base, STUDIO_KNOWLEDGE_WARMUP: '0' }).knowledge?.warmUp).toBe(false);
  });

  it('building the app asks nothing (only the shipped entry point warms up); asked for, it searches one bank once', async () => {
    const { app, hs, logged } = await setup();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(hs.recalls()).toHaveLength(0);

    const done = await app.studio.knowledge!.warmUp();
    expect(done.result).toBe('ok');
    expect(hs.recalls()).toHaveLength(1);
    const line = logged.filter((entry) => entry.msg === 'knowledge warm-up');
    expect(line).toHaveLength(1);
    expect(line[0]).toMatchObject({ result: 'ok' });
    expect(typeof line[0]!.durationMs).toBe('number');
    // Neither the question nor any text of the answer.
    expect(JSON.stringify(line[0])).not.toMatch(/Favoriler|query|"test"/);
  });

  it('leaves no row in any table: no run, no budget, no usage, no activity, no event', async () => {
    const { app, dataDir, hs } = await setup();
    // The banks are read once before, so that only the search itself is measured.
    await app.inject({ method: 'GET', url: '/api/knowledge/gateway/status' });
    const before = rowCounts(dataDir);
    expect(Object.keys(before).length).toBeGreaterThan(10);
    expect((await app.studio.knowledge!.warmUp()).result).toBe('ok');
    expect(hs.recalls()).toHaveLength(1);
    expect(rowCounts(dataDir)).toEqual(before);
  });

  it('a service that does not answer: a warning line; the app goes on answering', async () => {
    const { app, hs, logged } = await setup();
    hs.down = true;
    const done = await app.studio.knowledge!.warmUp();
    // The banks cannot even be listed then: nothing to ask, nothing thrown.
    expect(done.result).toBe('no_banks');
    expect(hs.recalls()).toHaveLength(0);
    expect(logged.filter((entry) => entry.msg === 'knowledge warm-up')).toHaveLength(1);
    expect((await app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
  });
});
