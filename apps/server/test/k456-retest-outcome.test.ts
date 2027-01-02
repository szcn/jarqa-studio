/**
 * K-456 and K-453 together: a fix's retest is a request of its own in the conversation, and Studio
 * says what it came to when the request is closed. Whoever asks for the conversation's result
 * (an outside application, the conversation list) hears the same. Synthetic data only.
 */
import { describe, expect, it } from 'vitest';
import type { ConversationOutcome, TestRun } from '@studio/contracts';
import { rid } from './chat-helpers.ts';
import { AYSE, FAILED, fixWorld, KEY, web } from './fix-helpers.ts';
import type { FixWorld } from './fix-helpers.ts';
import { waitFor } from './helpers.ts';

const OTHER = 'Açıklama kısa kalınca uyarı çıkar';
const RETEST = `${KEY} için bir düzeltme`;
const DAY = 86_400_000;

/** Two failed tests, sent and deployed; `answer`: what the retest does. */
async function retested(w: FixWorld, answer: (conversationId: string) => Promise<unknown>) {
  await w.connectClaude(AYSE);
  const conversationId = await w.conversation(AYSE);
  const agent = w.agentOf(await w.issue());
  await agent.list();
  const run = await w.run(conversationId, { failed: [FAILED, OTHER] });
  const { id } = (await w.send(run.id)).json() as { id: string };
  w.provider.script = async function* (input) {
    if (input.prompt.startsWith(RETEST)) await answer(conversationId);
    yield { type: 'text', text: 'tamam' };
    yield { type: 'done', stopReason: 'end_turn', usage: null };
  };
  expect((await agent.say(id, { state: 'deployed' })).statusCode).toBe(200);
  /** As an outside application would hear it a minute from now. */
  const outcome = (): Omit<ConversationOutcome, 'queue'> =>
    w.app.studio.reports.outcome(conversationId, new Date(Date.now() + 60_000));
  /** The person writes, and the answer is over. */
  const ask = async (text: string): Promise<void> => {
    const path = `/api/conversations/${conversationId}/messages`;
    const sent = await w.call('POST', path, web(AYSE), { text, clientRequestId: rid() });
    expect(sent.statusCode, sent.body).toBe(202);
    await w.quiet(conversationId);
  };
  return { conversationId, run, id, outcome, ask };
}

describe('the conversation’s result after a fix', () => {
  it('only some of the failed tests were run again and passed: not passed, and it says which are left', async () => {
    const w = await fixWorld();
    let retest!: TestRun;
    const f = await retested(w, async (id) => {
      retest = await w.run(id, { failing: false, passed: [FAILED] });
    });
    await w.settled(f.id);
    expect(w.fixOf(f.id).state).toBe('unverified');
    const expected = { settled: true, verdict: 'inconclusive', decidingRunId: retest.id };
    expect(f.outcome()).toMatchObject(expected);
    expect(f.outcome().verdictReason).toBe(w.fixOf(f.id).message);
    expect(f.outcome().verdictReason).toContain(OTHER);

    // Asking about it opens no run and does not turn it into a pass.
    await f.ask('Ne oldu?');
    expect(f.outcome()).toMatchObject(expected);
  });

  it('all of them were run again and passed: passed', async () => {
    const w = await fixWorld();
    const f = await retested(w, (id) => w.run(id, { failing: false, passed: [FAILED, OTHER] }));
    await w.settled(f.id);
    expect(f.outcome()).toMatchObject({ settled: true, verdict: 'passed' });
  });

  it('is open until Studio has closed the request', async () => {
    // The follower looks once, when the agent says deployed, and then not for a day.
    const w = await fixWorld({ fixTickMs: DAY });
    let done = false;
    const f = await retested(w, async (id) => {
      await w.run(id, { failing: false, passed: [FAILED, OTHER] });
      done = true;
    });
    await waitFor(() => done);
    await w.quiet(f.conversationId);
    expect(w.fixOf(f.id).state).toBe('retesting');
    expect(f.outcome()).toMatchObject({ settled: false, verdict: null });
    expect(f.outcome().runs).toHaveLength(1);
    // Nor does a question in between make it over.
    await f.ask('Ne oldu?');
    expect(w.fixOf(f.id).state).toBe('retesting');
    expect(f.outcome()).toMatchObject({ settled: false, verdict: null });
  });

  it('a retest that opened no run leaves what had failed', async () => {
    const w = await fixWorld();
    const f = await retested(w, async () => {});
    await w.settled(f.id);
    expect(f.outcome()).toMatchObject({
      settled: true,
      verdict: 'failed',
      decidingRunId: f.run.id,
    });
  });

  it('nor does one whose answer died before it could open any', async () => {
    const w = await fixWorld();
    const f = await retested(w, async () => {
      throw new Error('beklenmeyen');
    });
    await w.settled(f.id);
    expect(w.fixOf(f.id)).toMatchObject({
      state: 'unverified',
      message: 'Yeniden test koşu açmadan bitti; ayrıntı sohbette.',
    });
    expect(f.outcome()).toMatchObject({ verdict: 'failed', decidingRunId: f.run.id });
  });

  it('the retest’s answer was cut: the fix is not shown to work, whatever had passed by then', async () => {
    const w = await fixWorld();
    const f = await retested(w, async (id) => {
      await w.run(id, { failing: false, passed: [FAILED, OTHER] });
      throw new Error('beklenmeyen');
    });
    await w.settled(f.id);
    expect(w.fixOf(f.id)).toMatchObject({ state: 'unverified' });
    expect(w.fixOf(f.id).message).toMatch(
      /^Yeniden test karara bağlanamadı: Belirsiz\. Ajanın yanıtı/,
    );
    expect(f.outcome()).toMatchObject({ settled: true, verdict: 'inconclusive' });
  });
});

describe('the retest’s own run', () => {
  it('tells which request it tested again, and may be sent when it failed', async () => {
    const w = await fixWorld();
    let retest!: TestRun;
    const f = await retested(w, async (id) => {
      retest = await w.run(id, { failed: [OTHER], passed: [FAILED] });
    });
    await w.settled(f.id);
    expect(await w.statusOf(retest.id)).toMatchObject({
      blocker: null,
      failed: [OTHER],
      fix: null,
      retestOf: { id: f.id, state: 'failed', runId: f.run.id },
    });
    expect(await w.statusOf(f.run.id)).toMatchObject({ fix: { id: f.id }, retestOf: null });
    const again = (await w.send(retest.id)).json() as { id: string };
    expect(await w.statusOf(retest.id)).toMatchObject({
      fix: { id: again.id },
      retestOf: { id: f.id },
    });
  });

  it('a run the person opens afterwards belongs to no request', async () => {
    const w = await fixWorld();
    const f = await retested(w, (id) => w.run(id, { failing: false, passed: [FAILED, OTHER] }));
    await w.settled(f.id);
    const own = await w.run(f.conversationId, { title: 'Başka bir iş' });
    expect(await w.statusOf(own.id)).toMatchObject({ fix: null, retestOf: null });
  });
});
