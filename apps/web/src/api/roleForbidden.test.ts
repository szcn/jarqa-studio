import { ROLE_FORBIDDEN_MESSAGE } from '@studio/contracts';
import { describe, expect, it } from 'vitest';
import { describeFailure as describeAgentFailure } from '../agents/model';
import { questionFailureText } from '../chat/questions/shared';
import { toChatError } from '../chat/store';
import { t } from '../i18n';
import { saveErrors } from '../pages/environments/EnvironmentsPage';
import { describeControlFailure } from '../runs/model';
import { describeFailure as describeSkillFailure } from '../skills/errors';
import { errorText } from '../workspace/panels/parts';
import { type ApiClientError, createApiClient } from './client';
import { readFailureLine, readFailureText } from './readFailure';
import { z } from 'zod';

const GENERAL = 'Bu işlem yalnız yöneticiye açık.';

const answer = (code: string, message: string, status = 403) =>
  (async () =>
    new Response(JSON.stringify({ error: { code, message, requestId: 'r-9' } }), {
      status,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;

async function refused(code: string, message: string): Promise<ApiClientError> {
  const client = createApiClient({ fetch: answer(code, message) });
  try {
    await client.request(z.object({}), '/api/environments', { method: 'POST', body: '{}' });
  } catch (error) {
    return error as ApiClientError;
  }
  throw new Error('the request was not refused');
}

describe('K-429: a role refusal is one sentence, keyed on its code', () => {
  it('the web and the contract say the same sentence', () => {
    expect(t('roles.forbidden')).toBe(GENERAL);
    expect(ROLE_FORBIDDEN_MESSAGE).toBe(GENERAL);
  });

  it('the client reads the code, not the text: a hint after the sentence changes nothing', async () => {
    for (const message of [
      GENERAL,
      `${GENERAL} Yalnız kendi yüklediğin test uygulamasını silebilirsin.`,
      'başka bir metin',
    ]) {
      const error = await refused('role_forbidden', message);
      expect(error.kind).toBe('api');
      expect(error.status).toBe(403);
      expect(error.code).toBe('role_forbidden');
      expect(error.serverCode).toBe('role_forbidden');
      expect(error.isRoleForbidden).toBe(true);
      expect(error.message).toBe(GENERAL);
      expect(error.requestId).toBe('r-9');
    }
  });

  it('another 403 keeps the server’s own words', async () => {
    const error = await refused('forbidden', 'Bu işlem bu kurulumda kapalı.');
    expect(error.isRoleForbidden).toBe(false);
    expect(error.message).toBe('Bu işlem bu kurulumda kapalı.');
    // The same sentence under another code is not a role refusal.
    expect((await refused('forbidden', GENERAL)).isRoleForbidden).toBe(false);
  });

  it('every surface that turns a failure into text shows the sentence and does not throw', async () => {
    const error = await refused('role_forbidden', `${GENERAL} ek ipucu`);
    expect(readFailureText(error)).toEqual({ summary: GENERAL, detail: 'İstek: r-9' });
    expect(readFailureLine(error)).toContain(GENERAL);
    expect(describeAgentFailure(error).message).toBe(GENERAL);
    expect(describeSkillFailure(error).message).toBe(GENERAL);
    expect(errorText(error)).toBe(GENERAL);
    expect(
      describeControlFailure(error).message + (describeControlFailure(error).detail ?? ''),
    ).toContain(GENERAL);
    expect(questionFailureText(error, { failed: 'Olmadı.', unreachable: 'Ulaşılamadı.' })).toBe(
      `Olmadı. ${GENERAL}`,
    );
    expect(saveErrors(error).form).toContain(GENERAL);
    const chat = toChatError(error);
    expect(chat.detail).toBe(GENERAL);
  });
});
