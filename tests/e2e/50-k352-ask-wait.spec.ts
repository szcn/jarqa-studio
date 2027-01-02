import { assistantMessages, conversationId, expectReply, userMessages } from './helpers/chat.ts';
import { serverWorkspace } from './helpers/faz3.ts';
import { expect, gotoConnected, putJson, test, waitConnected } from './helpers/fixtures.ts';

/**
 * K-352 (#570): in skill mode a question's tool call waits for the answer. The card answers it
 * while the turn is still running; the answer goes to the waiting run and is no chat message.
 * Scripted model, real server (`STUDIO_GUARDS=off`, `STUDIO_ASK_WAIT_CHAT=1`).
 */
test.describe('skill mode: a question waits for its answer inside the call', () => {
  test.use({ studioEnv: { STUDIO_GUARDS: 'off', STUDIO_ASK_WAIT_CHAT: '1' } });

  test('K352-1 the card answers while the turn runs; the same reply goes on; no message is added', async ({
    page,
    studio,
    issues,
  }) => {
    await gotoConnected(page, '/');
    await page.getByTestId('composer-input').fill('Önce bana sor [[ask]]');
    await page.getByTestId('composer-input').press('Enter');
    const conversation = await conversationId(page);
    const question = page.getByTestId('question');
    await expect(question.getByTestId('question-status')).toHaveText('yanıt bekliyor');
    // The turn has not ended (the agent waits in its tool call), and the card is not held back.
    await expect(question.getByTestId('question-waiting-note')).toBeVisible();
    await expect(question.getByTestId('question-busy')).toHaveCount(0);
    const stored = (await serverWorkspace(studio.url, conversation)).questions[0]!;
    expect(stored).toMatchObject({ status: 'open', waiting: true });
    await page.screenshot({ path: test.info().outputPath('k352-waiting-question.png') });

    await question.getByRole('radio', { name: 'Hazırlık' }).check();
    await question.getByRole('textbox').fill('Kayıt akışı kapsam dışı');
    await question.getByTestId('question-answer').click();
    await expect(question.getByTestId('question-status')).toHaveText('yanıtlandı');
    // The same reply finishes; the answer did not become a message.
    await expectReply(page, 1);
    await expect(userMessages(page)).toHaveCount(1);
    await expect(assistantMessages(page)).toHaveCount(1);
    await expect(question).toContainText('Sohbete ileti eklenmedi');
    const after = (await serverWorkspace(studio.url, conversation)).questions[0]!;
    expect(after.status).toBe('answered');
    expect(after.answerMessageId).toBeNull();
    await page.screenshot({ path: test.info().outputPath('k352-answered.png') });

    await page.reload();
    await waitConnected(page);
    await expect(page.getByTestId('question').getByTestId('question-status')).toHaveText(
      'yanıtlandı',
    );
    await expect(userMessages(page)).toHaveCount(1);
    expect(issues.all()).toEqual([]);
  });

  test('K352-2 the workspace panel answers the waiting question the same way', async ({
    page,
    studio,
    issues,
  }) => {
    // K-451: in the chat the question stands above the composer and the workspace no longer
    // opens its panel by itself. A tab of it the person has open themselves (here: from before
    // the conversation began) still shows the conversation's open question and answers it.
    expect(
      await putJson(`${studio.url}/api/preferences/workspace/layout`, {
        value: {
          version: 1,
          mode: 'split',
          chatSize: 42,
          workspaceCollapsed: false,
          fullscreenPanelId: null,
          activePanelId: 'user-input-request',
          panels: [{ id: 'user-input-request', kind: 'user_input_request' }],
        },
      }),
    ).toBe(200);
    await gotoConnected(page, '/');
    await page.getByTestId('composer-input').fill('Önce bana sor [[ask]]');
    await page.getByTestId('composer-input').press('Enter');
    const conversation = await conversationId(page);
    await expect(page.getByTestId('question-dock').getByTestId('question')).toBeVisible();
    const panel = page
      .getByRole('form', { name: /./ })
      .or(page.locator('form'))
      .filter({
        has: page.getByRole('button', { name: 'Yanıtı gönder' }),
      });
    await expect(panel).toBeVisible();
    await panel.getByRole('radio', { name: 'Test' }).check();
    await panel.getByRole('textbox').last().fill('Yok');
    await panel.getByRole('button', { name: 'Yanıtı gönder' }).click();
    await expectReply(page, 1);
    await expect(userMessages(page)).toHaveCount(1);
    await expect(page.getByText('Sohbete ileti eklenmedi').first()).toBeVisible();
    const after = (await serverWorkspace(studio.url, conversation)).questions[0]!;
    expect(after).toMatchObject({ status: 'answered', answerMessageId: null });
    await page.screenshot({ path: test.info().outputPath('k352-panel-answered.png') });
    expect(issues.all()).toEqual([]);
  });
});
