import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { AppResolveResponse } from '@studio/contracts';
import { createLogger } from '../src/logger.ts';
import {
  MOCK_BITRISE_TOKEN,
  mockArtifactSlug,
  mockBuildSlug,
  startBitriseMock,
} from '../../../tests/fixtures/bitrise-mock/server.ts';
import type { MockBuild } from '../../../tests/fixtures/bitrise-mock/server.ts';
import { KLM_7008, outcomeOf, picked, refused } from './app-build-examples.ts';
import {
  ANDROID_APP,
  OTHER_ACCOUNT,
  SHARED_ACCOUNT,
  definitionFile,
  installUrl,
  manualComment,
  templateComment,
} from './app-build-helpers.ts';
import { onCleanup, startApp, tempDir } from './helpers.ts';
import {
  FAST_CLIENT,
  MOCK_EMAIL,
  MOCK_TOKEN,
  MemoryJiraSecrets,
  startJiraMock,
} from './jira-helpers.ts';
import type { JiraMock } from './jira-helpers.ts';

/*
 * Who wrote the comment, from the definition file to the answer of `POST /api/app-builds/resolve`:
 * the real server between a mock Jira and a mock Bitrise. Every account and id is made up.
 */

type Comment = Parameters<JiraMock['addIssue']>[0]['comments'][number];

const THIRD_ACCOUNT = '557058:uydurma-ikinci-kisi';
const KEY = 'MOB-1';
const OWN = `feature/${KEY}`;
const FOREIGN = 'feature/MOB-9';

async function resolve(builds: MockBuild[], comments: Comment[]) {
  const jira = await startJiraMock({ port: 0 });
  onCleanup(() => jira.close());
  const bitrise = await startBitriseMock();
  onCleanup(() => bitrise.close());
  bitrise.setBuilds(ANDROID_APP, builds);
  const lines: string[] = [];
  const dataDir = tempDir();
  const logger = await createLogger({
    level: 'debug',
    dataDir,
    stream: new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(chunk.toString());
        done();
      },
    }),
  });
  const secrets = new MemoryJiraSecrets();
  secrets.values.set('bitrise-api-token', MOCK_BITRISE_TOKEN);
  const { app } = await startApp({
    dataDir,
    logger,
    environmentSecrets: secrets,
    jira: { secrets: new MemoryJiraSecrets(), testMode: true, client: FAST_CLIENT },
    config: {
      logLevel: 'debug',
      appBuilds: {
        file: definitionFile(),
        testMode: true,
        apiBase: bitrise.url,
        cacheMaxBytes: 1e9,
        cacheMaxAgeMs: 1e9,
      },
    },
  });
  const connected = await app.inject({
    method: 'POST',
    url: '/api/jira/connections',
    payload: {
      baseUrl: jira.url,
      deployment: 'cloud',
      authMethod: 'api_token',
      accountLabel: 'Uydurma bağlantı',
      email: MOCK_EMAIL,
      token: MOCK_TOKEN,
    },
  });
  expect(connected.statusCode, connected.body).toBe(201);
  jira.addIssue({
    key: KEY,
    summary: 'Uydurma mobil iş',
    description: null,
    status: 'To Do',
    issueType: 'Story',
    priority: 'Medium',
    labels: [],
    components: [],
    fixVersions: [],
    created: '2026-10-01T09:00:00.000+0000',
    updated: '2026-10-14T09:00:00.000+0000',
    comments,
    subtasks: [],
    links: [],
    attachments: [],
  });
  const response = await app.inject({
    method: 'POST',
    url: '/api/app-builds/resolve',
    payload: { issueKey: KEY },
  });
  expect(response.statusCode, response.body).toBe(200);
  const { sqlite } = app.studio.database;
  const tables = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name: string }>;
  const written = [
    response.body,
    ...lines,
    ...tables.map(({ name }) => JSON.stringify(sqlite.prepare(`SELECT * FROM "${name}"`).all())),
  ].join('\n');
  return {
    result: AppResolveResponse.parse(response.json()),
    /** The answer, the log and every table. */
    written,
  };
}

let next = 1;
/** Written one hour after the previous comment of the test. */
const comment = (accountId: string, body: Comment['body'], more: Partial<Comment> = {}) => ({
  id: String(80_000 + next),
  author: 'Uydurma Kişi',
  accountId,
  created: new Date(Date.UTC(2026, 9, 14) + next++ * 3_600_000).toISOString(),
  body,
  wiki: '',
  ...more,
});
/** A comment that looks exactly like Bitrise's automatic one. */
const automatic = (number: number, key = KEY) =>
  templateComment({ build: mockBuildSlug(number), artifact: mockArtifactSlug(number), key });

describe('otomatik yorumun yazarı (S1), Jira’dan yanıta kadar', () => {
  const builds: MockBuild[] = [
    { number: 100, branch: OWN },
    { number: 200, branch: FOREIGN },
  ];
  const options = (result: AppResolveResponse) =>
    result.candidates.map((c) => [c.buildNumber, c.origin, c.installable]);

  it('başka hesabın aynı biçimde yazdığı yorum seçimi değiştirmez, sorulur', async () => {
    const { result, written } = await resolve(builds, [
      comment(SHARED_ACCOUNT, automatic(100)),
      comment(OTHER_ACCOUNT, automatic(200, 'MOB-9')),
    ]);
    expect(outcomeOf(result)).toEqual(refused('secim_gerekli'));
    expect(result.questionReason).toBe('insan_yorumu');
    expect(options(result)).toEqual([
      [200, 'manual', true],
      [100, 'template', true],
    ]);
    // Who wrote or edited a comment is looked at and forgotten.
    expect(written).not.toContain(OTHER_ACCOUNT);
    expect(written).not.toContain(SHARED_ACCOUNT);
  });

  it('ortak hesabın yorumunu başkası düzenlediyse de sorulur', async () => {
    const { result, written } = await resolve(builds, [
      comment(SHARED_ACCOUNT, automatic(100)),
      comment(SHARED_ACCOUNT, automatic(200, 'MOB-9'), {
        people: { updateAuthor: { accountId: OTHER_ACCOUNT } },
      }),
    ]);
    expect(result.questionReason).toBe('insan_yorumu');
    expect(written).not.toContain(OTHER_ACCOUNT);
  });

  it('başkasının otomatik görünen yorumu, bir kişinin linkini geride bırakamaz', async () => {
    const { result } = await resolve(
      [100, 110, 120].map((number) => ({ number, branch: OWN })),
      [
        comment(SHARED_ACCOUNT, automatic(100)),
        comment(OTHER_ACCOUNT, manualComment(installUrl(mockArtifactSlug(110)))),
        comment(OTHER_ACCOUNT, automatic(120)),
      ],
    );
    expect(result.questionReason).toBe('insan_yorumu');
  });

  it('iki yorum da ortak hesabınsa soru çıkmaz', async () => {
    const { result } = await resolve(builds, [
      comment(SHARED_ACCOUNT, automatic(100)),
      comment(SHARED_ACCOUNT, automatic(200, 'MOB-9')),
    ]);
    expect(outcomeOf(result)).toEqual(picked(200, 'issue', ['farkli_dal']));
  });

  /** Until November 2026 some of Bitrise's own comments came from a person's account. */
  it('eski otomatik yorum kişisel hesaptan, yenisi ortak hesaptan: aynı build, soru yok', async () => {
    const { result } = await resolve(
      [100, 110].map((number) => ({ number, branch: OWN })),
      [comment(OTHER_ACCOUNT, automatic(100)), comment(SHARED_ACCOUNT, automatic(110))],
    );
    expect(outcomeOf(result)).toEqual(picked(110, 'issue', ['yorumdakinden_yeni', 100]));
  });

  it('eskisinin dosyası Bitrise’dan silinmişse sorulur (bilinen bedel)', async () => {
    const { result } = await resolve(
      [
        { number: 100, branch: OWN, artifacts: [] },
        { number: 110, branch: OWN },
      ],
      [comment(OTHER_ACCOUNT, automatic(100)), comment(SHARED_ACCOUNT, automatic(110))],
    );
    expect(result.questionReason).toBe('insan_yorumu');
  });

  /** KLM-7049 as it really is: two comments of one minute, neither by the shared account. */
  describe('üretime yönlendiren yorum (KLM-7049)', () => {
    const at = { created: '2026-10-14T09:00:00.000Z' };
    const comments = (author: string) => [
      comment(author, automatic(1409, 'KLM-7008'), at),
      comment(THIRD_ACCOUNT, manualComment(installUrl(mockArtifactSlug(1410))), at),
    ];

    it('otomatik görünen yorum başka hesabınsa da sorulur; üretim build’i kurulamaz', async () => {
      const { result, written } = await resolve(KLM_7008, comments(OTHER_ACCOUNT));
      expect(outcomeOf(result)).toEqual(refused('secim_gerekli'));
      expect(result.questionReason).toBe('insan_yorumu');
      expect(options(result)).toEqual([
        [1612, 'branch', true],
        [1410, 'manual', false],
        [1409, 'manual', true],
      ]);
      // The rule really had no automatic comment to lean on.
      expect(written).toMatch(/"links":3,"automatic":0/);
      for (const account of [OTHER_ACCOUNT, THIRD_ACCOUNT]) expect(written).not.toContain(account);
    });

    it('otomatik yorum ortak hesabınsa sonuç aynı', async () => {
      const { result, written } = await resolve(KLM_7008, comments(SHARED_ACCOUNT));
      expect(result.questionReason).toBe('insan_yorumu');
      expect(options(result)).toEqual([
        [1612, 'branch', true],
        [1410, 'manual', false],
        [1409, 'template', true],
      ]);
      expect(written).toMatch(/"links":2,"automatic":1/);
    });

    it('üretim linki ortak hesabın otomatik yorumundaysa soru çıkmaz, söylenir', async () => {
      const { result } = await resolve(KLM_7008, [
        comment(SHARED_ACCOUNT, automatic(1409, 'KLM-7008'), at),
        comment(SHARED_ACCOUNT, automatic(1410, 'KLM-7008'), at),
      ]);
      expect(outcomeOf(result)).toEqual(
        picked(
          1612,
          'issue',
          ['uretim_linki_atlandi', 1410],
          ['farkli_dal'],
          ['yorumdakinden_yeni', 1409],
        ),
      );
    });
  });

  it('işteki tek yorum başka hesabınsa doğru build yine bulunur', async () => {
    const { result } = await resolve(builds, [comment(OTHER_ACCOUNT, automatic(100))]);
    expect(outcomeOf(result)).toEqual(picked(100, 'issue'));
  });
});
