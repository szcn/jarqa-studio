/**
 * K-446: a shared installation with a person's finished run (one failed, one passed test), tied to
 * a Jira issue, and a development agent that holds its own external system key. Synthetic data only.
 */
import { expect } from 'vitest';
import type { Evidence, Fix, RunFixStatus, TestRun } from '@studio/contracts';
import { rid } from './chat-helpers.ts';
import { ended, failedCase, start, uiCase, world } from './faz6-helpers.ts';
import type { World } from './faz6-helpers.ts';
import { waitFor } from './helpers.ts';

export const ADMIN = 'sahip@example.test';
export const AYSE = 'ayse@example.test';
export const BORA = 'bora@example.test';
export const KEY = 'PROJE-123';
export const FIXES = '/api/external/fixes';
export const STUDIO = 'https://studio.example.test';
/** The test of a run that fails, and that its retest brings to a pass. */
export const FAILED = 'Fiyat boş bırakılınca uyarı çıkar';
const TOKEN = `sk-ant-oat01-${'SenteticJeton_'.repeat(4)}abc`;

export const web = (who: string) => ({ 'x-forwarded-email': who });
export const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

export async function fixWorld(options: Parameters<typeof world>[0] = {}) {
  const w = await world({
    fixTickMs: 20,
    ...options,
    config: {
      deployment: 'pod',
      identityHeader: 'x-forwarded-email',
      admins: [ADMIN],
      publicUrl: STUDIO,
      ...options.config,
    },
  });
  w.provider.script = async function* () {
    yield { type: 'text', text: 'tamam' };
    yield { type: 'done', stopReason: 'end_turn', usage: null };
  };
  const sqlite = w.app.studio.database.sqlite;
  const call = (
    method: string,
    url: string,
    headers: Record<string, string> = {},
    payload?: unknown,
  ) =>
    w.app.inject({
      method: method as 'GET',
      url,
      headers,
      remoteAddress: '10.42.0.17',
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
  const issue = async (scope = 'fixes:write'): Promise<string> => {
    const made = await call('POST', '/api/me/admin-keys', web(ADMIN), { scope, days: 7 });
    expect(made.statusCode, made.body).toBe(201);
    return made.json().key as string;
  };
  const connectClaude = async (who: string): Promise<void> => {
    const saved = await call('PUT', '/api/me/claude-account', web(who), { token: TOKEN });
    expect(saved.statusCode, saved.body).toBe(200);
  };
  const quiet = (conversationId: string): Promise<void> =>
    waitFor(
      () =>
        w.app.studio.stores.conversations.getConversation(conversationId)!.conversation
          .activeMessageId === null,
    );
  const conversation = async (who: string): Promise<string> => {
    const created = await call('POST', '/api/conversations', web(who), {
      text: `${KEY} işini oku ve test et.`,
      clientRequestId: rid(),
    });
    expect(created.statusCode, created.body).toBe(202);
    const id = created.json().conversation.id as string;
    await quiet(id);
    return id;
  };
  const link = (runId: string, jiraKey: string | null): void =>
    void sqlite.prepare('UPDATE test_runs SET jira_key = ? WHERE id = ?').run(jiraKey, runId);
  /**
   * One run in that conversation: with a failed test besides a passed one, or (`failing: false`)
   * with both passed, as a retest after the fix.
   */
  const run = async (
    conversationId: string,
    options: {
      failing?: boolean;
      finish?: boolean;
      jiraKey?: string | null;
      title?: string;
      /** The tests that fail (with `failing`), and those that pass. */
      failed?: string[];
      passed?: string[];
    } = {},
  ): Promise<TestRun> => {
    const { failing = true, finish = true, jiraKey = KEY, title = 'İlan formu' } = options;
    const { failed = [FAILED], passed = [...(failing ? [] : [FAILED]), 'Başlık yazılır'] } =
      options;
    const caller = w.caller({ conversationId });
    const made = await start(w, caller, { title });
    link(made.id, jiraKey);
    if (failing)
      for (const name of failed)
        await failedCase(w, made.id, caller, { title: name, requirement: 'Fiyat zorunludur' });
    for (const name of passed) await uiCase(w, made.id, caller, { title: name });
    if (!finish) return w.execution.runs.get(made.id);
    await w.tools.finish(made.id, { summary: 'bitti' }, caller);
    return ended(w, made.id);
  };
  const statusOf = async (runId: string, who = AYSE): Promise<RunFixStatus> => {
    const answer = await call('GET', `/api/test-runs/${runId}/fix`, web(who));
    expect(answer.statusCode, answer.body).toBe(200);
    return answer.json() as RunFixStatus;
  };
  const send = (runId: string, who = AYSE, body: object = {}) =>
    call('POST', `/api/test-runs/${runId}/fix`, web(who), body);
  /** The agent's side, with its key. */
  const agentOf = (key: string) => ({
    list: async (query = ''): Promise<Fix[]> => {
      const answer = await call('GET', `${FIXES}${query}`, bearer(key));
      expect(answer.statusCode, answer.body).toBe(200);
      return (answer.json() as { items: Fix[] }).items;
    },
    get: (path: string) => call('GET', `${FIXES}/${path}`, bearer(key)),
    say: (id: string, body: object) => call('POST', `${FIXES}/${id}`, bearer(key), body),
    open: (body: object, person?: string) =>
      call(
        'POST',
        FIXES,
        { ...bearer(key), ...(person !== undefined ? { 'x-studio-person': person } : {}) },
        body,
      ),
  });
  const evidenceOf = (runId: string): Evidence[] => w.execution.store.listEvidence(runId);
  /** As the agent that took it sees it. */
  const fixOf = (id: string): Fix => {
    const taken = sqlite.prepare('SELECT agent_key_id FROM fix_requests WHERE id = ?').pluck();
    return w.app.studio.fixes.get(id, (taken.get(id) as string | null) ?? '');
  };
  const settled = (id: string): Promise<void> =>
    waitFor(() => ['passed', 'failed', 'unverified'].includes(fixOf(id).state), 5000);
  return {
    ...w,
    sqlite,
    call,
    issue,
    connectClaude,
    quiet,
    conversation,
    run,
    link,
    statusOf,
    send,
    agentOf,
    evidenceOf,
    fixOf,
    settled,
  };
}
export type FixWorld = Awaited<ReturnType<typeof fixWorld>>;
export type { World };
