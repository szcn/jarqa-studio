/**
 * #653: two things a throttled provider must say. (1) While it retries a transient error by
 * itself the turn is alive: the silence watchdog does not end it, and the person is told which
 * attempt is waiting. (2) A refusal because the Claude usage limit is used up names that cause
 * as data, with the reset time when known; a test run it ended records the cause in the
 * engine's own words, and its report says it once at the top.
 */
import { describe, expect, it } from 'vitest';
import { ExecutionEvent, MessageError, RunReport } from '@studio/contracts';
import { readUsageLimit, usageLimitReason } from '../src/execution/usage-limit-reason.ts';
import { noteUsageLimit, withUsageLimit } from '../src/providers/usage-limit.ts';
import { environmentIssueOf } from '../src/reports/environment-issue.ts';
import type { EnvironmentIssueCase } from '../src/reports/environment-issue.ts';
import { formatWhen } from '../src/reports/strings.ts';
import { chat, create, createDone, getMessage, idle, ofType, textOf } from './chat-helpers.ts';
import type { ScriptedProvider } from './fake-provider.ts';
import { get, start, uiCase, world } from './faz6-helpers.ts';

const KIND = 'claude-local';
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const inAnHour = (): string => new Date(Date.now() + 3_600_000).toISOString();
const REFUSED: MessageError = {
  code: 'rate_limited',
  message: 'Kullanım sınırı doldu.',
  retryable: true,
};

describe('#653: the provider retries by itself', () => {
  it('each retry is announced on the answer in progress, with its numbers', async () => {
    const { app, provider, events } = await chat();
    provider.script = async function* (input) {
      yield { type: 'retrying', attempt: 1, maxAttempts: 10, delayMs: 1000, status: 529 };
      yield { type: 'retrying', attempt: 2, maxAttempts: 10, delayMs: 2000.4, status: null };
      yield* provider.echo(input);
    };
    const done = await createDone(app, 'soru');
    const said = ofType(events, 'message.retrying');
    expect(said.map((event) => event.payload)).toEqual([
      {
        conversationId: done.conversation.id,
        messageId: done.assistantMessage.id,
        agentId: null,
        agentRunId: null,
        attempt: 1,
        maxAttempts: 10,
        delayMs: 1000,
        status: 529,
      },
      {
        conversationId: done.conversation.id,
        messageId: done.assistantMessage.id,
        agentId: null,
        agentRunId: null,
        attempt: 2,
        maxAttempts: 10,
        delayMs: 2000,
        status: null,
      },
    ]);
    for (const event of said) expect(ExecutionEvent.safeParse(event).success).toBe(true);
    // The retry leaves nothing in the answer itself.
    const message = await getMessage(app, done.conversation.id, done.assistantMessage.id);
    expect(message.status).toBe('completed');
    expect(textOf(message)).toBe('yanıt: soru');
    expect(message.parts.every((part) => part.type === 'text')).toBe(true);
  });

  it('a retrying provider is not silent: neither watchdog ends the turn', async () => {
    const { app, provider } = await chat({ engineTimeouts: { firstEventMs: 150, idleMs: 150 } });
    provider.script = async function* (input) {
      // 8 x 60 ms: far longer than either limit, never 150 ms without a word.
      for (let attempt = 1; attempt <= 8; attempt += 1) {
        await sleep(60);
        yield { type: 'retrying', attempt, maxAttempts: 10, delayMs: 60, status: 429 };
      }
      yield* provider.echo(input);
    };
    const started = Date.now();
    const first = await create(app, 'soru');
    await idle(app, first.conversation.id);
    expect(Date.now() - started).toBeGreaterThan(400);
    const message = await getMessage(app, first.conversation.id, first.assistantMessage.id);
    expect(message.status).toBe('completed');
    expect(message.error).toBeNull();
  });

  it('the same wait without a word still ends as before (the control)', async () => {
    const { app, provider } = await chat({ engineTimeouts: { firstEventMs: 150, idleMs: 150 } });
    provider.script = async function* (input) {
      await sleep(480);
      yield* provider.echo(input);
    };
    const first = await create(app, 'soru');
    await idle(app, first.conversation.id);
    const message = await getMessage(app, first.conversation.id, first.assistantMessage.id);
    expect(message.error).toMatchObject({
      code: 'timeout',
      message: 'Sağlayıcı zamanında yanıt vermedi.',
    });
  });
});

describe('#653: the usage limit as the cause of a failure', () => {
  const refusedTurn = (provider: ScriptedProvider, resetsAt: string | null): void => {
    provider.script = async function* () {
      yield { type: 'rate_limit', status: 'rejected', limitType: 'five_hour', resetsAt };
      yield { type: 'error', error: REFUSED };
    };
  };

  it('the rule (pure): a rejection this turn saw, else the provider status; else nothing', () => {
    const resetsAt = inAnHour();
    const rejected = { type: 'rate_limit', status: 'rejected', limitType: null, resetsAt } as const;
    expect(noteUsageLimit(null, rejected)).toEqual({ resetsAt });
    // Anything after a rejection lifts it.
    expect(noteUsageLimit({ resetsAt }, { ...rejected, status: 'allowed' })).toBeNull();
    expect(noteUsageLimit({ resetsAt }, { ...rejected, status: 'warning' })).toBeNull();

    expect(withUsageLimit(REFUSED, { resetsAt }, undefined)).toEqual({
      ...REFUSED,
      usageLimit: { resetsAt },
    });
    expect(withUsageLimit(REFUSED, { resetsAt: null }, undefined).usageLimit).toEqual({
      resetsAt: null,
    });
    // A plain 429 with no rejection known stays what it was.
    expect(withUsageLimit(REFUSED, null, undefined)).toBe(REFUSED);
    const status = (state: string, limit: string) =>
      ({
        state,
        rateLimit: { status: limit, type: null, resetsAt, observedAt: resetsAt },
      }) as never;
    expect(withUsageLimit(REFUSED, null, status('rate_limited', 'rejected')).usageLimit).toEqual({
      resetsAt,
    });
    expect(withUsageLimit(REFUSED, null, status('connected', 'warning'))).toBe(REFUSED);
    // Another failure is never this one, whatever was seen.
    const network: MessageError = { code: 'network', message: 'ağ', retryable: true };
    expect(withUsageLimit(network, { resetsAt }, status('rate_limited', 'rejected'))).toBe(network);
    expect(MessageError.parse(withUsageLimit(REFUSED, { resetsAt }, undefined))).toBeTruthy();
  });

  it('a refused turn carries the reset time as data, in the record and in the event', async () => {
    const { app, provider, events } = await chat();
    const resetsAt = inAnHour();
    refusedTurn(provider, resetsAt);
    const turn = await create(app, 'soru');
    await idle(app, turn.conversation.id);
    const failed = await getMessage(app, turn.conversation.id, turn.assistantMessage.id);
    expect(failed.status).toBe('failed');
    expect(failed.error).toEqual({ ...REFUSED, usageLimit: { resetsAt } });
    expect(ofType(events, 'message.failed')[0]!.payload.error).toEqual({
      ...REFUSED,
      usageLimit: { resetsAt },
    });
    // Nothing waits and nothing is refused: the next send is tried for real.
    provider.script = undefined;
    const next = await createDone(app, 'yine');
    expect(textOf(await getMessage(app, next.conversation.id, next.assistantMessage.id))).toBe(
      'yanıt: yine',
    );
  });

  it('an unknown reset time is said as unknown; a plain 429 names no usage limit', async () => {
    const undated = await chat();
    refusedTurn(undated.provider, null);
    const a = await create(undated.app, 'soru');
    await idle(undated.app, a.conversation.id);
    expect((await getMessage(undated.app, a.conversation.id, a.assistantMessage.id)).error).toEqual(
      { ...REFUSED, usageLimit: { resetsAt: null } },
    );

    const plain = await chat();
    plain.provider.script = async function* () {
      yield { type: 'error', error: REFUSED };
    };
    const b = await create(plain.app, 'soru');
    await idle(plain.app, b.conversation.id);
    const error = (await getMessage(plain.app, b.conversation.id, b.assistantMessage.id)).error;
    expect(error).toEqual(REFUSED);
    expect(error).not.toHaveProperty('usageLimit');
  });

  it('a rejection seen on an earlier call is known from the provider status', async () => {
    const { app, provider } = await chat();
    await app.studio.providers.check(KIND);
    const resetsAt = inAnHour();
    app.studio.providers.noteRateLimit(KIND, { status: 'rejected', type: 'seven_day', resetsAt });
    provider.script = async function* () {
      yield { type: 'error', error: REFUSED };
    };
    const turn = await create(app, 'soru');
    await idle(app, turn.conversation.id);
    expect(
      (await getMessage(app, turn.conversation.id, turn.assistantMessage.id)).error?.usageLimit,
    ).toEqual({ resetsAt });
  });
});

describe('#653: the reason and its reading are one constant', () => {
  it('reads back what the engine writes, with and without a reset time; nothing else', () => {
    expect(usageLimitReason(null)).toBe('Claude kullanım sınırına ulaşıldı');
    expect(readUsageLimit(usageLimitReason(null))).toEqual({ resets: null });
    const resetsAt = '2026-12-31T14:00:00.000Z';
    const why = usageLimitReason(resetsAt);
    expect(why).toBe(`Claude kullanım sınırına ulaşıldı · sıfırlanma: ${formatWhen(resetsAt)}`);
    expect(readUsageLimit(why)).toEqual({ resets: formatWhen(resetsAt) });
    // A time that is no time is not written.
    expect(usageLimitReason('yarın')).toBe('Claude kullanım sınırına ulaşıldı');
    for (const other of [
      null,
      undefined,
      '',
      'Ajan çalıştırması başarısız oldu: Kullanım sınırı doldu.',
      'Claude kullanım sınırına ulaşıldığını ajan söyledi',
    ])
      expect(readUsageLimit(other)).toBeNull();
  });

  it('the rule (pure): the line, the tests it closed, and its place after an unreachable site', () => {
    const resetsAt = '2026-12-31T14:00:00.000Z';
    const failed = { state: 'failed', reason: usageLimitReason(resetsAt) };
    const item = (
      id: string,
      result: EnvironmentIssueCase['result'],
      resultReason: string | null = null,
    ): EnvironmentIssueCase => ({ id, result, resultReason }) as EnvironmentIssueCase;
    const closed = `Test kapatılmadı: ${failed.reason}`;
    const line = `Koşu, Claude kullanım sınırına ulaşıldığı için bitti. Sınırın sıfırlanma zamanı: ${formatWhen(resetsAt)}.`;

    expect(environmentIssueOf([], failed)).toEqual({
      code: 'usage_limit',
      caseIds: [],
      text: line,
    });
    expect(environmentIssueOf([], { state: 'failed', reason: usageLimitReason(null) })!.text).toBe(
      'Koşu, Claude kullanım sınırına ulaşıldığı için bitti.',
    );
    const some = [item('a', 'passed'), item('b', 'inconclusive', closed), item('c', null)];
    expect(environmentIssueOf(some, failed)).toEqual({
      code: 'usage_limit',
      caseIds: ['b', 'c'],
      text: `${line} 3 senaryodan 2 tanesi tamamlanmadı.`,
    });
    expect(environmentIssueOf([item('b', 'inconclusive', closed)], failed)!.text).toBe(
      `${line} Hiçbir senaryo tamamlanmadı.`,
    );
    // The source is the run's record: another state, another reason or no run says nothing.
    expect(environmentIssueOf(some, { state: 'completed', reason: failed.reason })).toBeNull();
    expect(
      environmentIssueOf(some, { state: 'failed', reason: 'Ajan çalıştırması başarısız oldu.' }),
    ).toBeNull();
    expect(environmentIssueOf(some)).toBeNull();
  });
});

describe('#653: a live test run whose agent was refused for the usage limit', () => {
  it('ends failed as before; its reason, report, JSON and single file name the cause once', async () => {
    const w = await world({ config: { guards: 'off' } });
    const caller = w.caller();
    const run = await start(w, caller, { title: 'İlan akışı' });
    await uiCase(w, run.id, caller);
    await w.tools.beginCase(
      run.id,
      { title: 'Ödeme', kind: 'ui', technique: 'positive', requirement: null, expected: 'Tamam' },
      caller,
    );
    const resetsAt = inAnHour();
    await w.tools.agentRunEnded(caller.agentRunId!, 'failed', 'Kullanım sınırı doldu.', {
      usageLimit: { resetsAt },
    });

    const reason = usageLimitReason(resetsAt);
    const detail = w.execution.runs.detail(run.id);
    expect(detail.run).toMatchObject({ state: 'failed', stateReason: reason });
    expect(detail.cases[1]).toMatchObject({
      result: 'inconclusive',
      resultReason: `Test kapatılmadı: ${reason}`,
    });

    const line = `Koşu, Claude kullanım sınırına ulaşıldığı için bitti. Sınırın sıfırlanma zamanı: ${formatWhen(resetsAt)}. 2 senaryodan 1 tanesi tamamlanmadı.`;
    const report = RunReport.parse((await get(w, `/api/test-runs/${run.id}/report`)).json());
    expect(report.environmentIssue).toEqual({
      code: 'usage_limit',
      caseIds: [detail.cases[1]!.id],
      text: line,
    });
    expect(report.verdict.reasons.map((r) => r.message)).toEqual([
      `Koşu teknik nedenle bitti: ${reason}.`,
    ]);
    const json = (await get(w, `/api/test-runs/${run.id}/report.json`)).json() as RunReport;
    expect(json.environmentIssue?.text).toBe(line);
    const html = (await get(w, `/api/test-runs/${run.id}/report.html`)).body;
    expect(html.split(line).length - 1).toBe(1);
    expect(html).toContain('<p class="ortam" data-environment-issue="usage_limit">');
    expect(html).not.toContain('Ajan çalıştırması başarısız oldu');
  });

  it('without a known cause the recorded reason is the one it always was', async () => {
    const w = await world({ config: { guards: 'off' } });
    const caller = w.caller();
    const run = await start(w, caller);
    await w.tools.agentRunEnded(caller.agentRunId!, 'failed', 'ağ koptu');
    expect(w.execution.runs.get(run.id)).toMatchObject({
      state: 'failed',
      stateReason: 'Ajan çalıştırması başarısız oldu: ağ koptu',
    });
    const report = RunReport.parse((await get(w, `/api/test-runs/${run.id}/report`)).json());
    expect(report.environmentIssue).toBeNull();
  });
});
