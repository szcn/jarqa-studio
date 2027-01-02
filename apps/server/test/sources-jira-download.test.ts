import { describe, expect, it } from 'vitest';
import { AttachmentRefused, JiraReadClient } from '../src/jira/client.ts';
import type { FetchLike } from '../src/jira/client.ts';
import { JiraError } from '../src/jira/errors.ts';
import { normalizeSite } from '../src/jira/site.ts';

/*
 * K-442: the bytes of an attachment. A scripted `fetch` (no network): what matters is which
 * address gets the credential. Site, media host and token are made up.
 */

const SITE = 'https://ornek.atlassian.net';
const MEDIA = 'https://api.media.atlassian.com/file/abc/binary?token=imzali-deger';
const TOKEN = 'uydurma-jira-belirteci-0123456789';

type Step = { status: number; location?: string; body?: Uint8Array; length?: string };

function scripted(steps: Record<string, Step>) {
  const calls: { url: string; method: string; authorization: boolean; redirect: string }[] = [];
  const fetchLike: FetchLike = async (input, init) => {
    const headers = new Headers(init.headers);
    calls.push({
      url: input,
      method: init.method ?? 'GET',
      authorization: headers.has('authorization'),
      redirect: String(init.redirect),
    });
    const step = steps[input];
    if (!step) throw new Error(`unexpected request: ${input}`);
    const responseHeaders = new Headers();
    if (step.location) responseHeaders.set('location', step.location);
    if (step.length) responseHeaders.set('content-length', step.length);
    return new Response(step.status >= 300 && step.status < 400 ? null : (step.body ?? null), {
      status: step.status,
      headers: responseHeaders,
    });
  };
  const client = new JiraReadClient({
    site: normalizeSite(SITE, { testMode: false }),
    deployment: 'cloud',
    auth: { kind: 'basic', email: 'qa@example.test', token: TOKEN },
    fetch: fetchLike,
  });
  return { client, calls };
}

const CONTENT = `${SITE}/rest/api/3/attachment/content/42?redirect=false`;
const media = (url: URL) => url.hostname === 'api.media.atlassian.com';
const ask = (
  client: JiraReadClient,
  more: { mediaAllowed?: (url: URL) => boolean; maxBytes?: number } = {},
) =>
  client.download('/attachment/content/42', {
    query: { redirect: 'false' },
    maxBytes: more.maxBytes ?? 1000,
    ...(more.mediaAllowed ? { mediaAllowed: more.mediaAllowed } : {}),
  });
const refusal = async (work: Promise<unknown>): Promise<string> => {
  try {
    await work;
  } catch (err) {
    if (err instanceof AttachmentRefused) return err.reason;
    throw err;
  }
  throw new Error('indirildi; reddedilmesi bekleniyordu');
};

describe('JiraReadClient.download', () => {
  it('the site answers with the bytes: one GET, with the credential, redirects by hand', async () => {
    const { client, calls } = scripted({ [CONTENT]: { status: 200, body: Buffer.from('veri') } });
    expect((await ask(client)).toString()).toBe('veri');
    expect(calls).toEqual([
      { url: CONTENT, method: 'GET', authorization: true, redirect: 'manual' },
    ]);
  });

  it('a redirect to the media host is followed WITHOUT the credential', async () => {
    const { client, calls } = scripted({
      [CONTENT]: { status: 303, location: MEDIA },
      [MEDIA]: { status: 200, body: Buffer.from('veri') },
    });
    expect((await ask(client, { mediaAllowed: media })).toString()).toBe('veri');
    expect(calls.map(({ url, authorization }) => [url, authorization])).toEqual([
      [CONTENT, true],
      [MEDIA, false],
    ]);
  });

  it('a redirect to any other host is refused before a request is sent there', async () => {
    for (const location of [
      'https://evil.example/file',
      'https://api.media.atlassian.com.evil.example/file',
      'http://169.254.169.254/latest/meta-data',
      `${SITE}.evil.example/x`,
    ]) {
      const { client, calls } = scripted({ [CONTENT]: { status: 302, location } });
      expect(await refusal(ask(client, { mediaAllowed: media })), location).toBe(
        'redirect_refused',
      );
      expect(calls).toHaveLength(1);
    }
    // Without a media rule even Atlassian's own host is refused.
    const { client, calls } = scripted({ [CONTENT]: { status: 303, location: MEDIA } });
    expect(await refusal(ask(client))).toBe('redirect_refused');
    expect(calls).toHaveLength(1);
  });

  it('once off the site the credential never comes back, even to the site itself', async () => {
    const back = `${SITE}/rest/api/3/myself`;
    const { client, calls } = scripted({
      [CONTENT]: { status: 303, location: MEDIA },
      [MEDIA]: { status: 302, location: back },
      [back]: { status: 200, body: Buffer.from('x') },
    });
    // The site is not a media host: the hop back is refused, and nothing was sent with a credential.
    expect(await refusal(ask(client, { mediaAllowed: media }))).toBe('redirect_refused');
    expect(calls.filter(({ authorization }) => authorization)).toHaveLength(1);
    // Even where the rule would let it through, it goes without the credential.
    const loose = scripted({
      [CONTENT]: { status: 303, location: MEDIA },
      [MEDIA]: { status: 302, location: back },
      [back]: { status: 200, body: Buffer.from('x') },
    });
    await ask(loose.client, { mediaAllowed: () => true });
    expect(loose.calls.map(({ authorization }) => authorization)).toEqual([true, false, false]);
  });

  it('a redirect inside the site keeps the credential; a loop ends', async () => {
    const inside = `${SITE}/rest/api/3/attachment/content/42/a`;
    const { client, calls } = scripted({
      [CONTENT]: { status: 302, location: inside },
      [inside]: { status: 200, body: Buffer.from('veri') },
    });
    await ask(client);
    expect(calls.map(({ authorization }) => authorization)).toEqual([true, true]);
    const loop = scripted({ [CONTENT]: { status: 302, location: CONTENT } });
    expect(await refusal(ask(loop.client))).toBe('redirect_refused');
    expect(loop.calls.length).toBeLessThan(10);
  });

  it('too large: by the declared length, and by the bytes when the length lies', async () => {
    const declared = scripted({
      [CONTENT]: { status: 200, body: Buffer.alloc(10), length: '5000' },
    });
    expect(await refusal(ask(declared.client))).toBe('too_large');
    const lying = scripted({ [CONTENT]: { status: 200, body: Buffer.alloc(5000) } });
    expect(await refusal(ask(lying.client))).toBe('too_large');
    const exact = scripted({ [CONTENT]: { status: 200, body: Buffer.alloc(1000) } });
    expect(await ask(exact.client)).toHaveLength(1000);
  });

  it('Jira’s own refusal is a JiraError; the media host’s says nothing about the credential', async () => {
    for (const [status, code] of [
      [401, 'jira_auth_invalid'],
      [403, 'jira_forbidden'],
      [429, 'jira_rate_limited'],
    ] as const) {
      const { client } = scripted({ [CONTENT]: { status } });
      await expect(ask(client)).rejects.toMatchObject({ jiraCode: code });
    }
    const { client } = scripted({
      [CONTENT]: { status: 303, location: MEDIA },
      [MEDIA]: { status: 403 },
    });
    const failure = await ask(client, { mediaAllowed: media }).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(JiraError);
    expect(failure).toMatchObject({ jiraCode: 'jira_unavailable' });
    expect(JSON.stringify(failure) + String((failure as Error).message)).not.toContain('imzali');
  });

  it('an address Jira gave (Data Center) must be inside the site', async () => {
    const own = new URL(`${SITE}/secure/attachment/42/ek.pdf`);
    const { client, calls } = scripted({ [own.href]: { status: 200, body: Buffer.from('veri') } });
    expect((await client.download(own, { maxBytes: 100 })).toString()).toBe('veri');
    expect(calls[0]).toMatchObject({ authorization: true });
    for (const other of [
      'https://evil.example/secure/attachment/42/ek.pdf',
      `http://ornek.atlassian.net/x`,
    ])
      expect(await refusal(client.download(new URL(other), { maxBytes: 100 })), other).toBe(
        'redirect_refused',
      );
    expect(calls).toHaveLength(1);
  });
});
