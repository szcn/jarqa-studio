/**
 * K-369: a durable secret answered on a question card is also written to the vault of the
 * environment the asking run works against (default: saved; an entry of that name is overwritten).
 * A one-time code is never saved; a restricted user's answer reaches the run only; a secret the
 * vault holds can be asked again when the stored value was rejected. Synthetic values only.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { MemoryJiraSecrets } from '../../../tests/fixtures/jira-mock/secrets.ts';
import { withVaultFirst } from '../src/agents/vault-first.ts';
import { runAs } from '../src/identity/actor.ts';
import type { ToolSpec } from '../src/providers/types.ts';
import { byAgent } from './agent-helpers.ts';
import { createDone, idle, post } from './chat-helpers.ts';
import type { InputReceipt } from '../src/execution/engine-api.ts';
import { button, CASE, rig } from './execution-fakes.ts';
import type { Rig } from './execution-fakes.ts';
import { agentRig, ask, lastQuestion, RUN_BASE, START } from './faz5-helpers.ts';

const resume = async (
  r: Rig,
  questionId: string,
  answers: Parameters<Rig['tools']['resumeAfterInput']>[1],
): Promise<InputReceipt> => (await r.tools.resumeAfterInput(questionId, answers)) as InputReceipt;

/** Waits until an asynchronous condition holds (the vault is put back off the call). */
async function eventually(check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 10));
  }
  throw new Error('koşul sağlanmadı');
}

const OLD = 'Eski-Synth-Parola-11';
const NEW = 'Yeni-Synth-Parola-22';

function conversation(app: FastifyInstance): string {
  const id = randomUUID();
  const now = new Date().toISOString();
  app.studio.database.sqlite
    .prepare(
      `INSERT INTO conversations (id, title, title_source, provider_kind, created_at, updated_at)
       VALUES (?, 'Konuşma', 'auto', 'claude-local', ?, ?)`,
    )
    .run(id, now, now);
  return id;
}

function question(app: FastifyInstance, conversationId: string, testRunId: string | null): string {
  const id = randomUUID();
  app.studio.database.sqlite
    .prepare(
      `INSERT INTO agent_questions (id, conversation_id, message_id, agent_id, questions_json, status, test_run_id, created_at)
       VALUES (?, ?, ?, 'ui-test-expert', ?, 'open', ?, ?)`,
    )
    .run(
      id,
      conversationId,
      randomUUID(),
      JSON.stringify([{ id: 'q1', kind: 'secret', text: 'Parola', secretName: 'HESAP_A' }]),
      testRunId,
      new Date().toISOString(),
    );
  return id;
}

async function live() {
  const store = new MemoryJiraSecrets();
  const r = await rig({ environmentSecrets: store });
  const env = r.execution.environments.list()[0]!;
  const secrets = r.execution.secrets!;
  const conversationId = conversation(r.app);
  const caller = r.caller({ conversationId });
  const start = async () => {
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    const asked = question(r.app, conversationId, runId);
    r.tools.waitForInput(runId, asked);
    return { runId, asked };
  };
  const type = async (runId: string, name: string): Promise<string | undefined> => {
    await r.tools.act(
      runId,
      { action: 'fill', target: button('x'), value: `{{secret:${name}}}` },
      caller,
    );
    return r.browser.sessions.at(-1)?.typed.at(-1);
  };
  const answer = (value: string, saveTo?: string) => ({
    id: 'q1',
    kind: 'secret' as const,
    value,
    secretName: 'HESAP_A',
    ...(saveTo !== undefined ? { saveTo } : {}),
  });
  return { r, env, secrets, start, type, answer };
}

describe('K-369: where an answered secret would be stored', () => {
  it('the environment of the asking run; the entry is the lower-case name, or the one that exists', async () => {
    const { r, env, secrets, start } = await live();
    const { runId } = await start();
    expect(await r.tools.vaultTarget!({ runId }, 'HESAP_A')).toEqual({
      environmentId: env.id,
      environmentName: env.name,
      entry: 'hesap_a',
      overwrites: false,
    });
    await secrets.set(env.id, 'Hesap_A', OLD);
    expect(await r.tools.vaultTarget!({ runId }, 'HESAP_A')).toMatchObject({
      entry: 'Hesap_A',
      overwrites: true,
    });
    // No run, no environment: nowhere to store.
    expect(await r.tools.vaultTarget!({ runId: randomUUID() }, 'HESAP_A')).toBeNull();
  });
});

describe('K-369: the answer is written to the environment vault', () => {
  it('a new name is stored in lower case and the run can use it under both names', async () => {
    const { r, env, secrets, start, type, answer } = await live();
    const { runId, asked } = await start();
    const receipt = await resume(r, asked, [answer(NEW, env.id)]);
    expect(receipt.saved).toEqual([
      {
        id: 'q1',
        environmentId: env.id,
        environmentName: env.name,
        entry: 'hesap_a',
        overwrote: false,
      },
    ]);
    expect((await secrets.values(env.id)).get('hesap_a')).toBe(NEW);
    expect(await secrets.names(env.id)).toEqual(['hesap_a']);
    expect(await type(runId, 'HESAP_A')).toBe(NEW);
    expect(await type(runId, 'hesap_a')).toBe(NEW);
    // The value is in no event.
    expect(JSON.stringify(r.events)).not.toContain(NEW);
  });

  it('an entry of that name is overwritten: the run that started with the old value types the new one', async () => {
    const { r, env, secrets, start, type, answer } = await live();
    await secrets.set(env.id, 'hesap_a', OLD);
    const { runId, asked } = await start();
    expect(await type(runId, 'hesap_a')).toBe(OLD);
    r.tools.waitForInput(runId, asked);
    const receipt = await resume(r, asked, [answer(NEW, env.id)]);
    expect(receipt.saved).toMatchObject([{ entry: 'hesap_a', overwrote: true }]);
    expect((await secrets.values(env.id)).get('hesap_a')).toBe(NEW);
    expect(await secrets.names(env.id)).toEqual(['hesap_a']);
    expect(await type(runId, 'hesap_a')).toBe(NEW);
    // The next run starts with the new value.
    await r.tools.finish(runId, { summary: '' }, r.caller());
    const next = await start();
    expect(await type(next.runId, 'hesap_a')).toBe(NEW);
  });

  it('taking the answer back puts the vault back', async () => {
    const { r, env, secrets, start, answer } = await live();
    await secrets.set(env.id, 'hesap_a', OLD);
    const first = await start();
    const taken = await resume(r, first.asked, [answer(NEW, env.id)]);
    expect((await secrets.values(env.id)).get('hesap_a')).toBe(NEW);
    taken.rollback();
    await eventually(async () => (await secrets.values(env.id)).get('hesap_a') === OLD);
    await secrets.delete(env.id, 'hesap_a');
    const asked = question(r.app, r.caller().conversationId ?? conversation(r.app), null);
    const parked = await resume(r, asked, [answer(NEW, env.id)]);
    expect(await secrets.names(env.id)).toEqual(['hesap_a']);
    parked.rollback();
    await eventually(async () => (await secrets.names(env.id)).length === 0);
  });

  it('not asked to save, an unknown environment: the vault stays as it was, the run still gets the answer', async () => {
    const { r, env, secrets, start, type, answer } = await live();
    const { runId, asked } = await start();
    const receipt = await resume(r, asked, [answer(NEW)]);
    expect(receipt.saved ?? []).toEqual([]);
    expect(await secrets.names(env.id)).toEqual([]);
    expect(await type(runId, 'HESAP_A')).toBe(NEW);
    r.tools.waitForInput(runId, asked);
    const other = await resume(r, asked, [answer(OLD, randomUUID())]);
    expect(other.saved ?? []).toEqual([]);
    expect(await secrets.names(env.id)).toEqual([]);
    expect(await type(runId, 'HESAP_A')).toBe(OLD);
  });
});

describe('K-369: the question card and the answer', () => {
  const TARGET = {
    environmentId: 'env-1',
    environmentName: 'Mağaza test',
    entry: 'hesap_a',
    overwrites: true,
  };
  async function waiting(questions: unknown[]) {
    const built = await agentRig();
    built.fake.vaultTargets.set('HESAP_A', TARGET);
    built.provider.script = byAgent(built.provider, {
      'ui-test-expert': (input) =>
        input.prompt.includes('başla')
          ? [START, ask(questions), { text: 'Yanıtınızı bekliyorum.' }]
          : [{ text: 'sürdürdüm' }],
    });
    const first = await createDone(built.app, 'başla', { agentId: 'ui-test-expert' });
    const conversationId = first.conversation.id;
    return { ...built, conversationId, question: await lastQuestion(built.app, conversationId) };
  }
  /** The text of every message of the conversation. */
  const messages = (app: FastifyInstance, conversationId: string): string =>
    (
      app.studio.database.sqlite
        .prepare('SELECT parts_json FROM messages WHERE conversation_id = ?')
        .all(conversationId) as Array<{ parts_json: string }>
    )
      .flatMap((row) => JSON.parse(row.parts_json) as Array<{ text?: string }>)
      .map((part) => part.text ?? '')
      .join('\n');

  it('the item says where the value will be stored; the answer is saved there and the message says so', async () => {
    const built = await waiting([
      { text: 'Parola', kind: 'secret', secretName: 'HESAP_A', rejected: true },
      { text: 'E-posta kodu', kind: 'secret', secretName: 'EPOSTA_KODU', oneTime: true },
    ]);
    const { app, fake, question, conversationId } = built;
    expect(question.questions[0]).toMatchObject({
      secretName: 'HESAP_A',
      rejected: true,
      vault: TARGET,
    });
    // A one-time code has no vault target, whatever the vault says.
    expect(question.questions[1]).toMatchObject({ secretName: 'EPOSTA_KODU', oneTime: true });
    expect(question.questions[1]).not.toHaveProperty('vault');
    const res = await post(app, `/api/questions/${question.id}/answer`, {
      answers: [
        { id: 'q1', value: NEW },
        { id: 'q2', value: '482913' },
      ],
    });
    expect(res.statusCode, res.body).toBe(200);
    await idle(app, conversationId);
    expect(fake.resumed.at(-1)!.answers).toEqual([
      { id: 'q1', kind: 'secret', value: NEW, secretName: 'HESAP_A', saveTo: 'env-1' },
      { id: 'q2', kind: 'secret', value: '482913', secretName: 'EPOSTA_KODU' },
    ]);
    const text = messages(app, conversationId);
    expect(text).toContain(
      'Gizli girdi verildi: HESAP_A ("Mağaza test" kasasında `hesap_a` güncellendi)',
    );
    expect(text).toContain('Tek kullanımlık kod verildi: EPOSTA_KODU (kasaya kaydedilmez)');
    expect(text).not.toContain(NEW);
    expect(text).not.toContain('482913');
    expect(JSON.stringify(built.events)).not.toContain(NEW);
  });

  it('the user does not have it: nothing is sent to be stored, the message says it was not given', async () => {
    const built = await waiting([
      { text: 'Parola', kind: 'secret', secretName: 'HESAP_A', rejected: true },
      { text: 'E-posta kodu', kind: 'secret', secretName: 'EPOSTA_KODU', oneTime: true },
    ]);
    const { app, fake, question, conversationId } = built;
    expect(question.questions[0]).toMatchObject({ vault: TARGET });
    const res = await post(app, `/api/questions/${question.id}/answer`, {
      answers: [
        { id: 'q1', declined: true },
        { id: 'q2', value: '482913' },
      ],
    });
    expect(res.statusCode, res.body).toBe(200);
    await idle(app, conversationId);
    expect(fake.resumed.at(-1)!.answers).toEqual([
      { id: 'q2', kind: 'secret', value: '482913', secretName: 'EPOSTA_KODU' },
    ]);
    const text = messages(app, conversationId);
    expect(text).toContain('Gizli girdi verilmedi: HESAP_A');
    expect(text).toContain('Tek kullanımlık kod verildi: EPOSTA_KODU (kasaya kaydedilmez)');
    expect(text).not.toContain('kasasında');
  });

  it('a restricted user (MCP) does not write to the shared vault: the answer reaches the run only', async () => {
    const built = await waiting([{ text: 'Parola', kind: 'secret', secretName: 'HESAP_A' }]);
    const { app, fake, question, conversationId } = built;
    expect(question.questions[0]).toMatchObject({ vault: TARGET });
    await runAs({ id: 'u-1', name: 'Kullanıcı', restricted: true }, () =>
      app.studio.agents.runtime.answerQuestionDirect(question.id, [{ id: 'q1', value: NEW }]),
    );
    await idle(app, conversationId);
    expect(fake.resumed.at(-1)!.answers).toEqual([
      { id: 'q1', kind: 'secret', value: NEW, secretName: 'HESAP_A' },
    ]);
    expect(messages(app, conversationId)).toContain(
      'Gizli girdi verildi: HESAP_A (kasaya kaydedilmedi: yalnız bu koşuda kullanılır)',
    );
    expect(RUN_BASE).toBeTruthy();
  });

  it('K-427: nor does a person who is not an administrator, where there are some', async () => {
    const built = await waiting([{ text: 'Parola', kind: 'secret', secretName: 'HESAP_A' }]);
    const { app, fake, question, conversationId } = built;
    await runAs({ id: 'u-2', name: 'Kullanıcı', vaultReadOnly: true }, () =>
      app.studio.agents.runtime.answerQuestionDirect(question.id, [{ id: 'q1', value: NEW }]),
    );
    await idle(app, conversationId);
    // The run gets the value; no vault is named.
    expect(fake.resumed.at(-1)!.answers).toEqual([
      { id: 'q1', kind: 'secret', value: NEW, secretName: 'HESAP_A' },
    ]);
    expect(messages(app, conversationId)).toContain(
      'Gizli girdi verildi: HESAP_A (kasaya kaydedilmedi: yalnız bu koşuda kullanılır)',
    );
  });
});

describe('K-369: the stored value was rejected', () => {
  const asking = () => {
    const calls: Array<Record<string, unknown>> = [];
    const spec: ToolSpec = {
      id: 'user.ask',
      description: '',
      input: {},
      summarize: () => 'soru',
      run: async (args) => {
        calls.push(args);
        return { text: 'SORULDU' };
      },
    };
    return { spec, calls };
  };

  it('K-361 does not hold back an item that says so, nor a one-time code', async () => {
    const { spec, calls } = asking();
    const tool = withVaultFirst(spec, { names: async () => ['hesap_a', 'eposta_kodu', 'baska'] });
    const rejected = { text: 'Parola', kind: 'secret', secretName: 'HESAP_A', rejected: true };
    const code = { text: 'Kod', kind: 'secret', secretName: 'EPOSTA_KODU', oneTime: true };
    const held = { text: 'Başka', kind: 'secret', secretName: 'BASKA' };
    const result = await tool.run({ questions: [rejected, code, held] });
    expect(calls).toEqual([{ questions: [rejected, code] }]);
    expect(result.text).toContain('sorulmadı, kasada var: `{{secret:baska}}`');
    // All of them asked again: the call is passed on as it was.
    const again = asking();
    await withVaultFirst(again.spec, { names: async () => ['hesap_a'] }).run({
      questions: [rejected],
    });
    expect(again.calls).toEqual([{ questions: [rejected] }]);
  });
});
