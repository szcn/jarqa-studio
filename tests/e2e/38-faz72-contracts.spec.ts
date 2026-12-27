import { randomUUID } from 'node:crypto';
import {
  AgentQuestion,
  ConversationDetail,
  messageText,
  SendAccepted,
} from '../../packages/contracts/src/index.ts';
import { postJson, serverSkill } from './helpers/faz3.ts';
import { DRAFT_SKILL_NAME } from './helpers/fixture-library.ts';
import { expect, getJson, test } from './helpers/fixtures.ts';

/**
 * FAZ 7.2 contract gaps, through the real server and the scripted test server's markers (no
 * page): the UI session builds its cards on exactly these answers.
 *  - `[[save-approval]]` (K-179): the approval card's data, the structured decision, the save.
 *  - `[[agent-run:…]]` (K-178): the answer's delegated usage split by agent.
 */
async function idle(baseUrl: string, conversationId: string): Promise<ConversationDetail> {
  let detail: ConversationDetail | undefined;
  await expect
    .poll(async () => {
      const { status, body } = await getJson(`${baseUrl}/api/conversations/${conversationId}`);
      if (status !== 200) return false;
      detail = ConversationDetail.parse(body);
      return detail.conversation.activeMessageId === null;
    })
    .toBe(true);
  return detail!;
}

async function start(baseUrl: string, text: string, agentId: string): Promise<SendAccepted> {
  const { status, body } = await postJson(`${baseUrl}/api/conversations`, {
    text,
    clientRequestId: randomUUID(),
    agentId,
  });
  expect(status).toBe(202);
  return SendAccepted.parse(body);
}

test('K-179 [[save-approval]]: the card carries the revisions and tool names; "Kaydet" stores approve and saves', async ({
  studio,
}) => {
  const accepted = await start(studio.url, '[[skill-draft]] [[save-approval]]', 'skill-architect');
  const detail = await idle(studio.url, accepted.conversation.id);
  const part = detail.messages
    .flatMap((message) => message.parts)
    .find((p) => p.type === 'question');
  expect(part?.type).toBe('question');
  const questionId = part!.type === 'question' ? part!.questionId : '';
  const asked = AgentQuestion.parse(
    (await getJson(`${studio.url}/api/questions/${questionId}`)).body,
  );
  expect(asked.questions).toHaveLength(1);
  expect(asked.questions[0]).toMatchObject({
    options: ['Kaydet', 'Kaydetme'],
    approval: {
      kind: 'skill',
      name: DRAFT_SKILL_NAME,
      iteration: 1,
      targetRevision: 1,
      currentRevision: null,
      skills: [],
    },
  });
  expect(asked.questions[0]!.approval!.decision).toBeUndefined();

  const answered = await postJson(`${studio.url}/api/questions/${questionId}/answer`, {
    answers: [{ id: 'q1', value: 'Kaydet' }],
    clientRequestId: randomUUID(),
  });
  expect(answered.status).toBe(200);
  const after = await idle(studio.url, accepted.conversation.id);
  const decided = AgentQuestion.parse(
    (await getJson(`${studio.url}/api/questions/${questionId}`)).body,
  );
  expect(decided.status).toBe('answered');
  expect(decided.questions[0]!.approval!.decision).toBe('approve');
  expect((await serverSkill(studio.url, DRAFT_SKILL_NAME)).skill.revision).toBe(1);
  expect(messageText(after.messages.at(-1)!)).toBe(`Kaydedildi: "${DRAFT_SKILL_NAME}" revizyon 1.`);
});

test('K-178 [[agent-run:…]]: the answer carries its delegated usage split by agent', async ({
  studio,
}) => {
  const accepted = await start(studio.url, '[[agent-run:ui-test-expert]]', 'qa-orchestrator');
  const detail = await idle(studio.url, accepted.conversation.id);
  const answer = detail.messages.find((message) => message.id === accepted.assistantMessage.id)!;
  expect(answer.usage?.delegated).toMatchObject({
    runs: 1,
    byAgent: [{ agentId: 'ui-test-expert', runs: 1, unreportedRuns: 0 }],
  });
});
