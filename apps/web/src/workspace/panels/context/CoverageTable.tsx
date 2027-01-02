import { Badge } from '../../../ds';
import { t } from '../../../i18n';
import { skillVersionLabel, type CoverageRow, type CoverageSkill } from './coverage';

const cell = 'px-2.5 py-2 align-top';

/**
 * B71-14: an identifier breaks only where a reader would (after `-`, before `@`), never in the
 * middle of a word or a version number. A table column is at least as wide as its longest
 * piece; the table scrolls sideways in its own box when the panel is narrower.
 */
function Identifier({ text }: { text: string }) {
  const at = text.indexOf('@');
  if (at <= 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <wbr />
      {text.slice(at)}
    </>
  );
}
const head = 'kicker px-2.5 py-2 font-normal whitespace-nowrap';

function Skill({ skill }: { skill: CoverageSkill }) {
  return (
    <li className="flex min-w-0 flex-wrap items-center gap-1.5">
      <span
        className="font-mono text-xs break-words text-fg"
        data-testid="coverage-skill"
        lang="en"
      >
        <Identifier text={skillVersionLabel(skill)} />
      </span>
      {skill.known ? null : <Badge tone="warning">{t('context.coverage.unknownSkill')}</Badge>}
      {skill.known && skill.version === null && skill.revision === null ? (
        <span className="text-xs text-fg-muted">{t('context.coverage.versionUnknown')}</span>
      ) : null}
    </li>
  );
}

/**
 * Requirement | scenario | assigned expert | skill version. A real table: the columns are the
 * point. In a narrow panel it scrolls sideways inside its own box, never the page.
 */
export function CoverageTable({
  rows,
  label,
  scenarioHeading,
}: {
  rows: readonly CoverageRow[];
  label: string;
  scenarioHeading: string;
}) {
  return (
    <div
      className="overflow-x-auto rounded-md border border-line"
      data-testid="coverage-table"
      tabIndex={0}
      role="group"
      aria-label={label}
    >
      <table className="w-full min-w-[34rem] border-collapse text-left text-sm">
        <caption className="sr-only">{label}</caption>
        <thead>
          <tr className="border-b border-line bg-panel">
            <th scope="col" className={head}>
              {t('context.coverage.requirement')}
            </th>
            <th scope="col" className={head}>
              {scenarioHeading}
            </th>
            <th scope="col" className={head}>
              {t('context.coverage.agent')}
            </th>
            <th scope="col" className={head}>
              {t('context.coverage.skillVersion')}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const skills = [...row.agents.flatMap((agent) => agent.skills), ...row.skills];
            return (
              <tr
                key={row.key}
                data-coverage-row={row.key}
                className="border-b border-line-subtle transition-colors motion-fast last:border-b-0 hover:bg-hover"
              >
                <td className={cell}>
                  {row.requirement === null ? (
                    <span className="text-fg-muted">{t('context.coverage.noRequirement')}</span>
                  ) : (
                    <span className="break-words text-fg-body">
                      {row.requirement.id === null ? null : (
                        <span className="font-mono text-xs text-fg-muted">
                          {row.requirement.id}{' '}
                        </span>
                      )}
                      {row.requirement.text}
                    </span>
                  )}
                </td>
                <td className={cell}>
                  {row.scenario === null ? (
                    <Badge tone="warning">{t('context.coverage.noScenario')}</Badge>
                  ) : (
                    <span className="break-words text-fg">
                      {row.scenario.id === null ? null : (
                        <span className="font-mono text-xs text-fg-muted">{row.scenario.id} </span>
                      )}
                      {row.scenario.title}
                    </span>
                  )}
                </td>
                <td className={cell}>
                  {row.agents.length === 0 ? (
                    <span className="text-fg-muted">{t('context.coverage.noAgent')}</span>
                  ) : (
                    <ul className="flex flex-col gap-1">
                      {row.agents.map((agent) => (
                        <li key={agent.id} className="min-w-0" data-testid="coverage-agent">
                          {agent.name === null ? null : (
                            <span className="break-words text-fg-body">{agent.name} </span>
                          )}
                          <span
                            className="font-mono text-xs break-words text-fg-secondary"
                            lang="en"
                          >
                            <Identifier text={agent.id} />
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </td>
                <td className={cell}>
                  {skills.length === 0 ? (
                    <span className="text-fg-muted">{t('context.coverage.noSkill')}</span>
                  ) : (
                    <ul className="flex flex-col gap-1">
                      {skills.map((skill) => (
                        <Skill key={skill.name} skill={skill} />
                      ))}
                    </ul>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
