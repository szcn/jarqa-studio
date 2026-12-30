import { describe, expect, it } from 'vitest';
import type { ExecutionEvent } from '@studio/contracts';
import { t } from '../i18n';
import { describeEvent } from './activity';

/** K-390 (item 12): the activity line of a finished run uses the run's one name. */
const ended = (extra: object): ExecutionEvent =>
  ({
    type: 'run.state',
    payload: {
      runId: 'run-1',
      conversationId: null,
      state: 'completed',
      pausePending: false,
      result: 'inconclusive',
      agentRunId: null,
      ...extra,
    },
  }) as unknown as ExecutionEvent;

describe('activity: a run that ended', () => {
  it('says "kısmen geçti" for a partial pass and the stored result otherwise', () => {
    expect(JSON.stringify(describeEvent(ended({ partialPass: true })))).toContain(
      t('activity.result.partialPass'),
    );
    const plain = JSON.stringify(describeEvent(ended({})));
    expect(plain).toContain(t('activity.result.inconclusive'));
    expect(plain).not.toContain(t('activity.result.partialPass'));
    expect(t('activity.result.partialPass')).toBe('kısmen geçti');
  });
});
