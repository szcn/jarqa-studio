import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { JiraReadClient, parseRetryAfter } from '../src/jira/client.ts';
import type { FetchLike, JiraAuth } from '../src/jira/client.ts';
import { JiraError } from '../src/jira/errors.ts';
import { normalizeSite } from '../src/jira/site.ts';
import { MOCK_EMAIL, MOCK_EXPIRED_TOKEN, MOCK_PAT, MOCK_TOKEN, mockOn } from './jira-helpers.ts';
import type { JiraMock } from './jira-helpers.ts';

/** The client against the mock Jira over real HTTP (port 8902). */
let mock: JiraMock;
beforeAll(async () => {
  mock = await mockOn(8902);
});
afterAll(async () => {
  await mock.close();
});
beforeEach(() => mock.reset());

const cloud: JiraAuth = { kind: 'basic', email: MOCK_EMAIL, token: MOCK_TOKEN };
const waits: number[] = [];

function client(
  auth: JiraAuth = cloud,
  options: Partial<ConstructorParameters<typeof JiraReadClient>[0]> = {},
): JiraReadClient {
  waits.length = 0;
  return new JiraReadClient({
    site: normalizeSite(mock.url, { testMode: true }),
    deployment: 'cloud',
    auth,
    timeoutMs: 1000,
    maxRetries: 2,
    baseDelayMs: 10,
    maxDelayMs: 3000,
    // Records the waits instead of sleeping them; Retry-After shows up here.
    sleep: async (ms) => {
      waits.push(ms);
    },
    random: () => 0.5,
    ...options,
  });
}

async function failure(promise: Promise<unknown>): Promise<JiraError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(JiraError);
    return err as JiraError;
  }
  throw new Error('expected a JiraError');
}

describe('Jira okuma istemcisi', () => {
  it('myself, kayıt, alan listesi; Cloud v3 yolları ve Basic kimlik', async () => {
    const c = client();
    expect((await c.myself()).displayName).toBe('QA Bot');
    const issue = await c.issue('DEMO-1', ['summary', 'updated']);
    expect(issue).toMatchObject({
      key: 'DEMO-1',
      fields: { summary: 'Giriş formu e-posta doğrulaması' },
    });
    expect((await c.fields()).length).toBeGreaterThan(2);
    expect(mock.requests.map((r) => r.path.split('?')[0])).toEqual([
      '/rest/api/3/myself',
      '/rest/api/3/issue/DEMO-1',
      '/rest/api/3/field',
    ]);
    expect(mock.requests.every((r) => r.auth === 'valid')).toBe(true);
  });

  it('Data Center: v2 yolları ve Bearer PAT', async () => {
    const c = new JiraReadClient({
      site: normalizeSite(mock.url, { testMode: true }),
      deployment: 'data_center',
      auth: { kind: 'bearer', token: MOCK_PAT },
    });
    const issue = await c.issue('WIKI-1', ['description']);
    expect(String((issue.fields as Record<string, unknown>).description)).toContain(
      'h2. Kabul kriterleri',
    );
    expect(mock.requests[0]).toMatchObject({
      path: '/rest/api/2/issue/WIKI-1?fields=description',
      auth: 'valid',
    });
  });

  it('hata türleri ayrıdır: yok, izin yok, oturum geçersiz', async () => {
    expect((await failure(client().issue('MISSING-1', ['summary']))).jiraCode).toBe(
      'jira_issue_not_found',
    );
    expect((await failure(client().issue('DENIED-1', ['summary']))).jiraCode).toBe(
      'jira_forbidden',
    );
    expect((await failure(client().issue('EXPIRED-1', ['summary']))).jiraCode).toBe(
      'jira_auth_invalid',
    );
    const bad = client({ kind: 'basic', email: MOCK_EMAIL, token: MOCK_EXPIRED_TOKEN });
    const err = await failure(bad.myself());
    expect(err).toMatchObject({ jiraCode: 'jira_auth_invalid', httpStatus: 401, statusCode: 502 });
    // No response body or header value leaks into the message.
    expect(err.message).not.toContain('not authenticated');
  });

  it('429: Retry-After kadar bekler, sınırlı dener, sonra hız sınırı der', async () => {
    const err = await failure(client().issue('LIMIT-1', ['summary']));
    expect(err).toMatchObject({ jiraCode: 'jira_rate_limited', retryAfterSec: 1, statusCode: 429 });
    expect(waits).toEqual([1000, 1000]);
    expect(mock.requests).toHaveLength(3);
  });

  it('429 bir kez, sonra yanıt: bekleyip başarır', async () => {
    const issue = await client().issue('BURST-1', ['summary']);
    expect(issue.key).toBe('BURST-1');
    expect(waits).toEqual([1000]);
  });

  it('503 sonra yanıt: geri çekilmeyle başarır; sürekli 503 geçici kesintidir', async () => {
    expect((await client().issue('FLAKY-1', ['summary'])).key).toBe('FLAKY-1');
    expect(waits).toEqual([10]);
    const err = await failure(client().issue('DOWN-1', ['summary']));
    expect(err).toMatchObject({ jiraCode: 'jira_unavailable', reason: 'server', httpStatus: 503 });
    expect(waits).toEqual([10, 20]);
  });

  it('Retry-After tavandan uzunsa beklemez', async () => {
    const err = await failure(client(cloud, { maxDelayMs: 500 }).issue('LIMIT-1', ['summary']));
    expect(err.jiraCode).toBe('jira_rate_limited');
    expect(waits).toEqual([]);
  });

  it('404, 401, 403 yeniden denenmez', async () => {
    await failure(client().issue('MISSING-1', ['summary']));
    await failure(client().issue('DENIED-1', ['summary']));
    expect(mock.requests).toHaveLength(2);
  });

  it('zaman aşımı ve iptal', async () => {
    const started = Date.now();
    const err = await failure(client(cloud, { timeoutMs: 300 }).issue('SLOW-1', ['summary']));
    expect(err).toMatchObject({ jiraCode: 'jira_unavailable', reason: 'timeout' });
    expect(Date.now() - started).toBeLessThan(2000);
    const controller = new AbortController();
    const pending = client(cloud, { timeoutMs: 5000 }).issue(
      'SLOW-1',
      ['summary'],
      controller.signal,
    );
    setTimeout(() => controller.abort(), 50);
    expect(await failure(pending)).toMatchObject({ reason: 'cancelled' });
  });

  it('başka kökene yönlendirme izlenmez; kimlik oraya gitmez', async () => {
    const seen: string[] = [];
    const tracking: FetchLike = (input, init) => {
      seen.push(input);
      return fetch(input, init);
    };
    const err = await failure(client(cloud, { fetch: tracking }).issue('REDIR-1', ['summary']));
    expect(err).toMatchObject({ jiraCode: 'jira_site_not_allowed', reason: 'redirect' });
    expect(seen.every((url) => url.startsWith(mock.url))).toBe(true);
  });

  it('yorumlar sayfalanır ve sınırlanır', async () => {
    const page = await client().comments('DEMO-4', 5);
    expect(page.total).toBe(1);
    expect(page.comments).toHaveLength(1);
    expect(mock.requests[0]!.path).toContain('startAt=0');
  });

  it('istemci YALNIZ GET gönderir: yazma yöntemi yoktur, yalnız GET çağrılır', async () => {
    const methods: string[] = [];
    const recording: FetchLike = (input, init) => {
      methods.push(String(init.method));
      return fetch(input, init);
    };
    const c = client(cloud, { fetch: recording });
    await c.myself();
    await c.issue('DEMO-1', ['summary']);
    await c.comments('DEMO-1', 10);
    await c.fields();
    await c.search('labels = "x"', 5);
    expect(new Set(methods)).toEqual(new Set(['GET']));
    const names = Object.getOwnPropertyNames(JiraReadClient.prototype);
    for (const write of ['post', 'put', 'patch', 'delete', 'request', 'send'])
      expect(names).not.toContain(write);
    expect(mock.writes).toEqual([]);
    // Cloud search uses the enhanced endpoint (the old one answers 410 on the mock, as on Cloud).
    expect(mock.requests.at(-1)!.path).toMatch(/^\/rest\/api\/3\/search\/jql\?/);
  });

  it('Retry-After saniye ya da HTTP tarihi', () => {
    expect(parseRetryAfter('7')).toBe(7);
    expect(parseRetryAfter(new Date(Date.now() + 5000).toUTCString())).toBeGreaterThanOrEqual(4);
    expect(parseRetryAfter('yarın')).toBeNull();
    expect(parseRetryAfter(null)).toBeNull();
  });

  it('yol site dışına çıkamaz', () => {
    expect(() => client().urlFor('/../x')).toThrow(JiraError);
    expect(() => client().urlFor('//evil.example.test/x')).toThrow(JiraError);
  });
});
