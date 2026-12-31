import type { KnowledgePrivacyMode } from '@studio/contracts';
import { useId, useState } from 'react';
import { isKnowledgeDisabled } from '../api/knowledge';
import { saveSkillKnowledgeMode } from '../api/knowledgeContext';
import { useKnowledgeModuleOn, useKnowledgeSkillSettings } from '../api/knowledgeGateway';
import { readFailureText, type ReadFailureText } from '../api/readFailure';
import { useMayWriteShared } from '../deploy/useDeploymentFacts';
import { t } from '../i18n';
import { formatDateTime } from '../lib/format';
import {
  PRIVACY_MODES,
  privacyModeBody,
  privacyModeLabel,
} from '../workspace/panels/knowledge/labels';
import { ViewBlock } from './parts';

/** The radio value of "the skill chooses no mode" (modes are never empty). */
const NONE = '';

/**
 * K-222: a skill's company knowledge privacy mode (`/api/knowledge/skills`). It is not in the
 * skill file: the server keeps it, and it applies when the skill is given to a run whose
 * conversation did not choose a mode itself. With the module off there is nothing to choose and
 * the block is not drawn.
 */
export function SkillKnowledge({ skill }: { skill: string }) {
  // The module's status first: with it off (or not known yet) nothing else is asked.
  const on = useKnowledgeModuleOn();
  const settings = useKnowledgeSkillSettings(on);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<ReadFailureText | null>(null);
  const name = useId();
  // K-429: the mode is the installation's setting; a Test mühendisi reads it.
  const mayWrite = useMayWriteShared();

  if (!on || isKnowledgeDisabled(settings.error)) return null;
  const row = settings.data?.items.find((item) => item.skill === skill);
  const current = row?.privacyMode ?? null;

  const choose = async (mode: KnowledgePrivacyMode | null) => {
    if (saving || mode === current) return;
    setSaving(true);
    setFailure(null);
    try {
      await saveSkillKnowledgeMode(skill, mode);
    } catch (error) {
      setFailure(readFailureText(error));
    } finally {
      setSaving(false);
    }
  };

  const options: { value: KnowledgePrivacyMode | null; label: string; body: string }[] = [
    {
      value: null,
      label: t('knowledgeContext.skill.none'),
      body: t('knowledgeContext.skill.noneBody'),
    },
    ...PRIVACY_MODES.map((mode) => ({
      value: mode,
      label: privacyModeLabel(mode),
      body: privacyModeBody(mode),
    })),
  ];

  return (
    <ViewBlock
      title={t('knowledgeContext.skill.title')}
      description={t('knowledgeContext.skill.body')}
      testId="skill-knowledge"
    >
      {settings.data === undefined ? (
        <p className="text-sm text-fg-muted" data-testid="skill-knowledge-state" role="status">
          {settings.isError
            ? `${t('knowledgeContext.skill.loadError')} ${readFailureText(settings.error).summary}`
            : t('knowledgeContext.skill.loading')}
        </p>
      ) : !mayWrite ? (
        <p className="flex flex-col text-sm" data-testid="skill-knowledge-current">
          <span className="text-fg">
            {options.find((option) => option.value === current)?.label}
          </span>
          <span className="text-xs text-fg-muted">
            {options.find((option) => option.value === current)?.body}
          </span>
        </p>
      ) : (
        <fieldset className="flex flex-col gap-1.5" disabled={saving}>
          <legend className="sr-only">{t('knowledgeContext.skill.title')}</legend>
          {options.map((option) => (
            <label key={option.value ?? NONE} className="flex items-start gap-2 text-sm">
              <input
                type="radio"
                name={name}
                value={option.value ?? NONE}
                checked={current === option.value}
                data-testid={`skill-knowledge-${option.value ?? 'none'}`}
                onChange={() => void choose(option.value)}
                className="mt-0.5"
              />
              <span className="flex min-w-0 flex-col">
                <span className="text-fg">{option.label}</span>
                <span className="text-xs text-fg-muted">{option.body}</span>
              </span>
            </label>
          ))}
          {row === undefined || row.updatedAt === null ? null : (
            <p className="text-xs text-fg-muted" data-testid="skill-knowledge-updated">
              {t('knowledgeContext.skill.updatedAt', { at: formatDateTime(row.updatedAt) })}
            </p>
          )}
        </fieldset>
      )}
      {failure === null ? null : (
        <div
          role="alert"
          data-testid="skill-knowledge-error"
          className="flex flex-col gap-1 rounded-sm border border-line bg-failure-soft px-2.5 py-1.5 text-sm"
        >
          <span className="font-medium text-fg">
            {t('knowledgeContext.control.saveFailed')} {failure.summary}
          </span>
          {failure.detail === null ? null : (
            <span className="text-xs break-words whitespace-pre-wrap text-fg-secondary">
              {failure.detail}
            </span>
          )}
        </div>
      )}
    </ViewBlock>
  );
}
