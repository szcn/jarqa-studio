/**
 * K-440 with K-448: a test started from Slack, whose failure a development agent fixed. The retest
 * Studio sends into the same conversation is told in the same thread: one more result, nothing
 * twice, and never the instruction Studio wrote for its own agent. Synthetic data only.
 */
import { describe, expect, it } from 'vitest';
import type { Fix, TestRun } from '@studio/contracts';
import { ended, failedCase, start, uiCase } from './faz6-helpers.ts';
import { waitFor } from './helpers.ts';
import { at, AYSE, CHANNEL, elementsOf, slackRig, STUDIO, textOf } from './slack-helpers.ts';
import type { SlackRig } from './slack-helpers.ts';

const ADMIN = 'sahip@example.test';
const KEY = 'PROJE-123';
const RETEST = `${KEY} için bir düzeltme test ortamına çıktı.`;
const CLAUDE_TOKEN = ['sk-ant-oat01', 'uydurma_claude_jetonu_0123456789'].join('-');

const call = (
  r: SlackRig,
  method: string,
  url: string,
  headers: Record<string, string>,
  payload?: object,
) =>
  r.app.inject({
    method: method as 'GET',
    url,
    headers,
    remoteAddress: '10.42.0.17',
    ...(payload !== undefined ? { payload } : {}),
  });

async function run(r: SlackRig, conversationId: string, failing: boolean): Promise<TestRun> {
  const caller = r.caller({ conversationId });
  const made = await start(r, caller, { title: 'İlan formu' });
  r.app.studio.database.sqlite
    .prepare('UPDATE test_runs SET jira_key = ? WHERE id = ?')
    .run(KEY, made.id);
  // K-453: the retest has to run the test that failed, by its name, or the fix is not verified.
  const failed = { title: 'Fiyat boş bırakılınca uyarı çıkar' };
  if (failing) await failedCase(r, made.id, caller, failed);
  else await uiCase(r, made.id, caller, failed);
  await uiCase(r, made.id, caller, { title: 'Başlık yazılır' });
  await r.tools.finish(made.id, { summary: 'bitti' }, caller);
  return ended(r, made.id);
}

describe('a fix retested in a conversation that Slack opened', () => {
  it('the thread gets the retest’s own result, once; the request closes as passed', async () => {
    const r = await slackRig({
      fixTickMs: 20,
      config: { deployment: 'pod', identityHeader: 'x-forwarded-email', admins: [ADMIN] },
    });
    const { identity } = r.app.studio;
    // K-457: an application may act only for a person who signed in themselves.
    const ayse = identity.signIn(AYSE.email)!;
    identity.saveAccount(
      ayse.id,
      new Date().toISOString(),
      new Date(Date.now() + 86_400_000).toISOString(),
    );
    r.secrets.values.set(`claude-token-${ayse.id}`, CLAUDE_TOKEN);
    const runs: TestRun[] = [];
    r.provider.script = async function* (input) {
      const retest = input.prompt.startsWith(RETEST);
      runs.push(await run(r, input.conversationId, !retest));
      yield { type: 'text', text: retest ? 'Hepsi geçti.' : 'Bir test kaldı.' };
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };

    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at(`${KEY} test et`) });
    await waitFor(() => r.thread(ts).length === 2);
    expect(textOf(r.thread(ts)[1])).toContain('*Başarısız* · İlan formu');

    // The agent's side, with its key: it asks for the findings, fixes, and says it is deployed.
    const made = await call(
      r,
      'POST',
      '/api/me/admin-keys',
      { 'x-forwarded-email': ADMIN },
      { scope: 'fixes:write', days: 7 },
    );
    const issued = made.json() as { id: string; key: string };
    const key = { authorization: `Bearer ${issued.key}` };
    const opened = await call(
      r,
      'POST',
      '/api/external/fixes',
      { ...key, 'x-studio-person': AYSE.email },
      { runId: runs[0]!.id },
    );
    expect(opened.statusCode, opened.body).toBe(201);
    const { id } = opened.json() as Fix;
    for (const state of ['taken', 'ready', 'deployed']) {
      const said = await call(r, 'POST', `/api/external/fixes/${id}`, key, {
        state,
        ...(state === 'ready' ? { pullRequests: ['https://git.example.test/web/pulls/7'] } : {}),
      });
      expect(said.statusCode, `${state}: ${said.body}`).toBe(200);
    }
    await waitFor(() => r.app.studio.fixes.get(id, issued.id).state === 'passed', 5000);
    await waitFor(() => r.thread(ts).length === 3);
    await waitFor(() => textOf(r.thread(ts)[0]).includes('Bitti'));

    const [status, first, second] = r.thread(ts);
    expect(runs).toHaveLength(2);
    expect(elementsOf(first).map((item) => item.url)).toEqual([
      `${STUDIO}/runs/${runs[0]!.id}/report`,
    ]);
    expect(textOf(second)).toContain('*Geçti* · İlan formu');
    expect(textOf(second)).toContain('Hepsi geçti.');
    expect(elementsOf(second).map((item) => item.url)).toEqual([
      `${STUDIO}/runs/${runs[1]!.id}/report`,
    ]);
    // Over: nothing left to stop, and nothing more comes.
    expect(elementsOf(status).map((item) => item.action_id)).toEqual(['studio_link_0']);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(r.thread(ts)).toHaveLength(3);
    // What Studio told its own agent stays in Studio.
    expect(JSON.stringify([r.slack.messages, r.slack.ephemerals])).not.toContain(
      'test ortamına çıktı',
    );
  });
});
