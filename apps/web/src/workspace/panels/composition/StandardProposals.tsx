import type { ComposedSkill, StandardProposalResponse } from '@studio/contracts';
import { useId, useState } from 'react';
import { compositionsApi, type CompositionsApi } from '../../../api/compositions';
import { useSkills } from '../../../api/definitionQueries';
import { readFailureText } from '../../../api/readFailure';
import { Button, Textarea } from '../../../ds';
import { t } from '../../../i18n';
import { openDraftPanel } from '../../draftsStore';
import { usePanelWorkspace } from '../../store';
import { Section } from '../parts';

/*
 * FAZ 8 §8 (#374): "make these checks the recommended standard of all our QA skills". For the
 * skills the user picks, the server opens ONE separate skill draft each
 * (`POST /api/skills/standard-proposals`, 202), with this composition's rules as the source.
 * Nothing in the library changes here: each draft is saved on its own, with approval (K-146).
 */
export function StandardProposals({
  composition,
  api = compositionsApi,
}: {
  composition: Pick<ComposedSkill, 'id' | 'conversationId'>;
  api?: Pick<CompositionsApi, 'standardProposals'>;
}) {
  const instructionId = useId();
  const store = usePanelWorkspace();
  const skills = useSkills();
  const [chosen, setChosen] = useState<string[]>([]);
  const [instruction, setInstruction] = useState(() =>
    t('composition.standard.defaultInstruction'),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<StandardProposalResponse | null>(null);
  const offered = (skills.data?.items ?? []).filter((skill) => !skill.archived && skill.valid);

  async function submit() {
    if (chosen.length === 0) return setError(t('composition.standard.noSkills'));
    setBusy(true);
    setError(null);
    try {
      setResult(
        await api.standardProposals({
          conversationId: composition.conversationId,
          skills: chosen,
          instruction: instruction.trim(),
          compositionId: composition.id,
        }),
      );
    } catch (cause) {
      const { summary, detail } = readFailureText(cause);
      setError([t('composition.standard.failed'), summary, detail].filter(Boolean).join(' '));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section title={t('composition.standard.heading')}>
      <div className="flex min-w-0 flex-col gap-2" data-testid="standard-proposals">
        <p className="text-xs text-fg-secondary">{t('composition.standard.intro')}</p>
        <fieldset className="flex flex-col gap-1" disabled={busy}>
          <legend className="mb-1 text-xs font-medium text-fg-secondary">
            {t('composition.standard.skills')}
          </legend>
          {offered.map((skill) => (
            <label key={skill.name} className="flex items-center gap-2 text-sm text-fg-body">
              <input
                type="checkbox"
                checked={chosen.includes(skill.name)}
                onChange={() =>
                  setChosen((current) =>
                    current.includes(skill.name)
                      ? current.filter((name) => name !== skill.name)
                      : [...current, skill.name],
                  )
                }
                data-testid="standard-proposal-skill"
                data-skill={skill.name}
              />
              <span>{skill.title}</span>
              <span className="font-mono text-xs text-fg-muted">{skill.name}</span>
            </label>
          ))}
        </fieldset>
        <Textarea
          id={instructionId}
          label={t('composition.standard.instruction')}
          value={instruction}
          onChange={(event) => setInstruction(event.target.value)}
          rows={2}
          maxLength={4000}
          disabled={busy}
        />
        <div>
          <Button
            size="sm"
            loading={busy}
            disabled={busy || instruction.trim() === ''}
            onClick={() => void submit()}
            data-testid="standard-proposal-submit"
          >
            {t('composition.standard.submit')}
          </Button>
        </div>
        {error === null ? null : (
          <p role="alert" className="text-sm text-failure" data-testid="standard-proposal-error">
            {error}
          </p>
        )}
        {result === null ? null : (
          <ul className="flex flex-col gap-1" data-testid="standard-proposal-results">
            {result.items.map((item) => (
              <li
                key={item.skill}
                className="flex flex-wrap items-center gap-2 text-sm text-fg-body"
                data-skill={item.skill}
                data-draft-id={item.draftId ?? undefined}
              >
                {item.draftId === null ? (
                  <span className="text-warning">
                    {t(`composition.standard.reason.${item.reason ?? 'missing'}`, {
                      skill: item.skill,
                    })}
                  </span>
                ) : (
                  <>
                    <span>{t('composition.standard.opened', { skill: item.skill })}</span>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        openDraftPanel(
                          {
                            id: item.draftId!,
                            kind: 'skill',
                            conversationId: composition.conversationId,
                          },
                          { store },
                        )
                      }
                    >
                      {t('composition.standard.open')}
                    </Button>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Section>
  );
}
