import type { SkillDocument } from '@studio/contracts';
import type { ReactNode } from 'react';
import { useAgents, useTools } from '../api/definitionQueries';
import type { SkillEditOpInput } from '../api/skills';
import { Badge, ErrorState, Skeleton } from '../ds';
import { t } from '../i18n';
import { ToggleChips, ValueChips, ViewBlock } from './parts';

type Apply = (ops: SkillEditOpInput[]) => Promise<boolean>;

const Loading = () => (
  <div className="flex flex-col gap-2" aria-busy="true" aria-label={t('common.loading')}>
    <Skeleton className="h-5 w-2/3" />
    <Skeleton className="h-5 w-1/2" />
  </div>
);

/**
 * Agents view: the agents this skill is assigned to (read from the agent definitions), and the
 * agents the skill itself names as its intended users (`studio-supported-agents`).
 */
export function AgentsView({
  definition,
  skillName,
  apply,
  pending,
  linkAgent,
}: {
  definition: SkillDocument;
  /** The saved skill's name; null for a draft that has no saved skill yet. */
  skillName: string | null;
  apply?: Apply;
  pending: boolean;
  linkAgent?: (agentId: string, label: ReactNode) => ReactNode;
}) {
  const agents = useAgents();
  const items = agents.data?.items ?? [];
  const using = skillName === null ? [] : items.filter((agent) => agent.skills.includes(skillName));
  const supported = definition.metadata.supportedAgents;

  return (
    // Two short blocks: side by side from a workspace width of 56rem.
    <div className="grid grid-cols-1 gap-4 @4xl:grid-cols-2" data-testid="skill-view-agents">
      <ViewBlock
        title={t('skills.agents.usingTitle')}
        description={t('skills.agents.usingBody')}
        testId="agents-using"
      >
        {skillName === null ? (
          <p className="text-sm text-fg-muted">{t('skills.agents.usingDraft')}</p>
        ) : agents.isPending ? (
          <Loading />
        ) : agents.isError ? (
          <ErrorState compact title={t('skills.agents.loadFailed')} />
        ) : using.length === 0 ? (
          <p className="text-sm text-fg-muted">{t('skills.agents.usingNone')}</p>
        ) : (
          <ul className="flex flex-col divide-y divide-line-subtle rounded-sm border border-line-subtle">
            {using.map((agent) => (
              <li key={agent.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-fg">
                    {linkAgent ? linkAgent(agent.id, agent.name) : agent.name}
                  </div>
                  <div className="truncate text-xs text-fg-secondary">{agent.role}</div>
                </div>
                <span className="font-mono text-xs text-fg-muted">{agent.id}</span>
              </li>
            ))}
          </ul>
        )}
      </ViewBlock>

      <ViewBlock
        title={t('skills.agents.supportedTitle')}
        description={t('skills.agents.supportedBody')}
        testId="agents-supported"
      >
        {apply ? (
          <ToggleChips
            label={t('skills.agents.supportedTitle')}
            options={items.map((agent) => agent.id)}
            selected={supported}
            disabled={pending}
            onChange={(value) =>
              void apply([{ op: 'set_metadata', field: 'supportedAgents', value }])
            }
          />
        ) : supported.length === 0 ? (
          <p className="text-sm text-fg-muted">{t('skills.agents.supportedNone')}</p>
        ) : (
          <ValueChips values={supported} mono />
        )}
      </ViewBlock>
    </div>
  );
}

/**
 * Tools view: the Studio tool catalogue (`GET /api/tools`), with the tools this skill declares
 * in `allowed-tools`. Declaring a tool grants nothing; the agent's own tool list is the limit.
 */
export function ToolsView({
  definition,
  apply,
  pending,
}: {
  definition: SkillDocument;
  apply?: Apply;
  pending: boolean;
}) {
  const tools = useTools();
  const declared = definition.metadata.allowedTools;
  const catalogue = tools.data?.items ?? [];
  const unknown = declared.filter((id) => !catalogue.some((tool) => tool.id === id));
  const toggle = (id: string, on: boolean) =>
    apply?.([
      {
        op: 'set_metadata',
        field: 'allowedTools',
        value: on ? [...declared, id] : declared.filter((item) => item !== id),
      },
    ]);

  return (
    <div className="flex flex-col gap-4" data-testid="skill-view-tools">
      <ViewBlock
        title={t('skills.tools.title')}
        description={t('skills.tools.body')}
        testId="tools-catalogue"
      >
        {tools.isPending ? (
          <Loading />
        ) : tools.isError ? (
          <ErrorState compact title={t('skills.tools.loadFailed')} />
        ) : (
          <ul className="flex flex-col divide-y divide-line-subtle rounded-sm border border-line-subtle">
            {catalogue.map((tool) => {
              const on = declared.includes(tool.id);
              const inputId = `skill-tool-${tool.id}`;
              return (
                <li key={tool.id} className="flex items-start gap-3 px-3 py-2" data-tool={tool.id}>
                  <input
                    id={inputId}
                    type="checkbox"
                    className="mt-1"
                    checked={on}
                    disabled={!apply || pending}
                    onChange={(event) => void toggle(tool.id, event.target.checked)}
                  />
                  {/* From a workspace width of 56rem a tool is one table row: its name in a
                      column of its own, what it does beside it. */}
                  <div className="min-w-0 flex-1 @4xl:grid @4xl:grid-cols-[minmax(0,22rem)_minmax(0,1fr)] @4xl:items-baseline @4xl:gap-x-6">
                    <label
                      htmlFor={inputId}
                      className="flex flex-wrap items-center gap-x-2 gap-y-1"
                    >
                      <span className="font-mono text-xs text-fg">{tool.id}</span>
                      <span className="text-sm text-fg-body">{tool.title}</span>
                      {tool.mutating ? (
                        <Badge tone="warning">{t('skills.tools.mutating')}</Badge>
                      ) : null}
                    </label>
                    <p className="text-xs text-pretty text-fg-secondary">{tool.description}</p>
                    {tool.available ? null : (
                      <p className="mt-0.5 text-xs text-fg-muted @4xl:col-start-2">
                        {tool.turnedOff
                          ? t('skills.tools.turnedOff')
                          : tool.plannedPhase === null
                            ? t('skills.tools.unavailable')
                            : t('skills.tools.planned', { n: tool.plannedPhase })}
                      </p>
                    )}
                  </div>
                  <span className="shrink-0 text-xs text-fg-secondary">
                    {on ? t('skills.tools.declared') : t('skills.tools.notDeclared')}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </ViewBlock>
      {unknown.length > 0 ? (
        <ViewBlock
          title={t('skills.tools.unknownTitle')}
          description={t('skills.tools.unknownBody')}
          testId="tools-unknown"
        >
          <ValueChips values={unknown} mono />
        </ViewBlock>
      ) : null}
    </div>
  );
}
