import type { AgentDetail } from '@studio/contracts';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { agentsApi } from '../api/agents';
import { useSkills } from '../api/definitionQueries';
import { Badge, Button, Skeleton } from '../ds';
import { t } from '../i18n';
import { CheckList, CheckRow } from './DefinitionTabs';
import { describeFailure, toggleIn, type WriteFailure } from './model';
import { FailureNotice, Notice, Section } from './parts';

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((item) => b.includes(item));

/**
 * Skill assignment. It is its own write (`PUT /api/agents/:id/skills`): the server checks that
 * every skill exists and is valid, and the content of assigned skills is what a run is given.
 */
export function SkillsTab({
  detail,
  readOnly,
  copyHint = true,
  onAssigned,
}: {
  detail: AgentDetail;
  readOnly: boolean;
  /** K-429: false for a Test mühendisi: "assign to a copy" is not theirs to do, so it is not said. */
  copyHint?: boolean;
  /** The agent as saved with the new assignment. */
  onAssigned(detail: AgentDetail): void;
}) {
  const skills = useSkills();
  const assigned = detail.definition.skills;
  const [selected, setSelected] = useState<string[]>(assigned);
  const [seen, setSeen] = useState(assigned);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<WriteFailure | null>(null);
  if (seen !== assigned) {
    // Saved elsewhere (or by this tab): start again from what is saved.
    setSeen(assigned);
    setSelected(assigned);
  }
  const changed = !sameSet(selected, assigned);
  const missing = new Set(detail.agent.missingSkills);

  async function save() {
    setBusy(true);
    setFailure(null);
    try {
      onAssigned(
        await agentsApi.assignSkills(detail.agent.id, {
          skills: selected,
          baseRevision: detail.agent.revision,
        }),
      );
    } catch (error) {
      setFailure(describeFailure(error));
    } finally {
      setBusy(false);
    }
  }

  const known = new Set(skills.data?.items.map((skill) => skill.name));
  // Assigned names the library does not list (deleted, archived): shown so they can be removed.
  const orphans = skills.isSuccess ? selected.filter((name) => !known.has(name)) : [];

  return (
    <div className="flex flex-col gap-4" data-testid="agent-tab-skills">
      <Section
        measure="column"
        title={t('agents.skills.title')}
        description={t('agents.skills.body', { count: assigned.length })}
      >
        {readOnly && copyHint ? (
          <Notice testId="agent-skills-readonly">{t('agents.skills.readOnly')}</Notice>
        ) : null}
        {missing.size > 0 ? (
          <Notice tone="warning" testId="agent-skills-missing">
            {t('agents.skills.missing', { names: [...missing].join(', ') })}
          </Notice>
        ) : null}
        {skills.isPending ? (
          <div className="flex flex-col gap-2" aria-busy="true">
            <Skeleton className="h-4 w-56" />
            <Skeleton className="h-4 w-72 max-w-full" />
          </div>
        ) : skills.isError ? (
          <Notice tone="failure" testId="agent-skills-error">
            {t('agents.skills.loadError')}
          </Notice>
        ) : skills.data.items.length === 0 && orphans.length === 0 ? (
          <Notice testId="agent-skills-empty">{t('agents.skills.empty')}</Notice>
        ) : (
          <CheckList testId="agent-skill-list">
            {orphans.map((name) => (
              <CheckRow
                key={name}
                mono
                label={name}
                description={t('agents.skills.orphan')}
                trailing={<Badge tone="warning">{t('agents.skills.notFound')}</Badge>}
                checked
                disabled={readOnly || busy}
                onChange={(on) => setSelected(toggleIn(selected, name, on))}
                testId={`agent-skill-${name}`}
              />
            ))}
            {skills.data.items.map((skill) => {
              const checked = selected.includes(skill.name);
              return (
                <CheckRow
                  key={skill.name}
                  label={skill.title}
                  description={skill.description}
                  clampDescription
                  trailing={
                    <>
                      {skill.valid ? null : (
                        <Badge tone="failure">{t('agents.skills.invalid')}</Badge>
                      )}
                      <Link
                        to="/skills/$name"
                        params={{ name: skill.name }}
                        className="rounded-xs font-mono text-xs text-fg-secondary underline-offset-2 hover:text-fg hover:underline"
                      >
                        {skill.name}
                      </Link>
                    </>
                  }
                  checked={checked}
                  // An invalid skill cannot be newly assigned (the server refuses it).
                  disabled={readOnly || busy || (!skill.valid && !checked)}
                  onChange={(on) => setSelected(toggleIn(selected, skill.name, on))}
                  testId={`agent-skill-${skill.name}`}
                />
              );
            })}
          </CheckList>
        )}
        {failure ? <FailureNotice failure={failure} testId="agent-skills-save-error" /> : null}
        {readOnly ? null : (
          <div className="flex flex-wrap items-center justify-end gap-2">
            <span className="mr-auto text-sm text-fg-secondary" aria-live="polite">
              {changed ? t('agents.skills.changed', { count: selected.length }) : ''}
            </span>
            <Button
              disabled={!changed || busy}
              onClick={() => setSelected(assigned)}
              data-testid="agent-skills-reset"
            >
              {t('agents.editor.discard')}
            </Button>
            <Button
              variant="primary"
              disabled={!changed}
              loading={busy}
              onClick={() => void save()}
              data-testid="agent-skills-save"
            >
              {t('agents.skills.save')}
            </Button>
          </div>
        )}
      </Section>
    </div>
  );
}
