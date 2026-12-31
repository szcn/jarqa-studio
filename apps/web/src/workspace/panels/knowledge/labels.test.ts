import {
  KnowledgeErrorCode,
  KnowledgeLogicalArea,
  KnowledgePrivacyMode,
  KnowledgeStage,
  KnowledgeStageStatus,
  TaskType,
} from '@studio/contracts';
import { describe, expect, it } from 'vitest';
import { t } from '../../../i18n';
import { STAGE_CODES, stageCodeLabel, stageCountsText, stageLabel, STAGE_STATUS } from './labels';

/** A label is words: not empty, not the message key, not the raw code shown as "Kod: …". */
function isWords(label: string, raw: string): boolean {
  return (
    label.trim() !== '' &&
    !label.startsWith('knowledgeContext.') &&
    !label.startsWith('knowledge.') &&
    !label.startsWith('agents.') &&
    label !== t('knowledgeContext.stageCode.unknown', { code: raw })
  );
}

describe('knowledge stage and activity labels (#394)', () => {
  it('K-394: a bank stage on its way says how many banks are done with; a finished one its counts', () => {
    expect(
      stageCountsText({ facts: 3, documents: 0, filtered: 0, banksDone: 4, banksTotal: 10 }),
    ).toBe('4/10 banka');
    expect(stageCountsText({ facts: 3, documents: 2, filtered: 1 })).toBe(
      t('knowledgeContext.panel.counts', { facts: '3', documents: '2', filtered: '1' }),
    );
  });

  it('names every stage and every stage status of the contract', () => {
    for (const stage of KnowledgeStage.options)
      expect(isWords(stageLabel(stage), stage)).toBe(true);
    for (const status of KnowledgeStageStatus.options)
      expect(isWords(t(STAGE_STATUS[status].labelKey), status)).toBe(true);
  });

  it('names every code a stage can carry: its own codes and every value of the enums behind them', () => {
    const codes = [
      ...STAGE_CODES,
      ...TaskType.options,
      ...KnowledgeLogicalArea.options,
      ...KnowledgePrivacyMode.options,
      ...KnowledgeErrorCode.options,
    ];
    const missing = codes.filter((code) => !isWords(stageCodeLabel(code), code));
    expect(missing).toEqual([]);
  });

  it('shows a code this build does not know as a code, never as if it had words', () => {
    expect(stageCodeLabel('yeni_kod')).toBe(
      t('knowledgeContext.stageCode.unknown', { code: 'yeni_kod' }),
    );
  });
});
