import type {
  AgentSummary,
  PlanScenario,
  SkillSummary,
  TestCase,
  TestPlan,
  TestRun,
} from '@studio/contracts';

/**
 * Requirement → scenario → assigned expert → skill version (FAZ 5 planning context). Rows are
 * built only from what the plan, the library and the run say; a version that is not known is
 * left null and shown as unknown, never guessed.
 */
export interface CoverageSkill {
  name: string;
  /** The skill's own version (`metadata.studio-version`); null when it states none or is unknown. */
  version: string | null;
  revision: number | null;
  /** False: the plan names a skill the library does not have. */
  known: boolean;
}

export interface CoverageAgent {
  id: string;
  name: string | null;
  skills: CoverageSkill[];
}

export interface CoverageRow {
  key: string;
  requirement: { id: string | null; text: string } | null;
  scenario: { id: string | null; title: string } | null;
  agents: CoverageAgent[];
  /** Skills of the plan (or run) that no listed agent carries. */
  skills: CoverageSkill[];
}

/** "login-checks@1.2.0"; without a version the revision stands in ("login-checks@r3"). */
export function skillVersionLabel(skill: CoverageSkill): string {
  if (skill.version !== null && skill.version !== '') return `${skill.name}@${skill.version}`;
  if (skill.revision !== null) return `${skill.name}@r${skill.revision}`;
  return skill.name;
}

/**
 * The plan's coverage. A scenario that names its own expert (`agentId`) or its own skill
 * revision (`skillRef`, FAZ 5) is shown with exactly those. A scenario that names neither
 * carries what the plan assigns as a whole: the plan's agents, each selected skill under the
 * agent that carries it in the library, otherwise beside them.
 */
export function planCoverage(
  plan: TestPlan,
  skills: readonly SkillSummary[] | undefined,
  agents: readonly AgentSummary[] | undefined,
): CoverageRow[] {
  const skillOf = (name: string): CoverageSkill => {
    const found = skills?.find((skill) => skill.name === name);
    return {
      name,
      version: found?.version ?? null,
      revision: found?.revision ?? null,
      known: skills === undefined ? true : found !== undefined,
    };
  };
  const carried = new Set<string>();
  const rowAgents: CoverageAgent[] = plan.selectedAgents.map((id) => {
    const agent = agents?.find((item) => item.id === id);
    const own = plan.selectedSkills.filter((name) => agent?.skills.includes(name) === true);
    for (const name of own) carried.add(name);
    return { id, name: agent?.name ?? null, skills: own.map(skillOf) };
  });
  const loose = plan.selectedSkills.filter((name) => !carried.has(name)).map(skillOf);

  /** The skill a scenario pins: the version is the library's only when the revision is the same. */
  const pinned = (ref: { name: string; revision: number }): CoverageSkill => {
    const found = skills?.find((skill) => skill.name === ref.name);
    return {
      name: ref.name,
      version: found !== undefined && found.revision === ref.revision ? found.version : null,
      revision: ref.revision,
      known: skills === undefined ? true : found !== undefined,
    };
  };
  const assigned = (scenario: PlanScenario): Pick<CoverageRow, 'agents' | 'skills'> => {
    const agentId = scenario.agentId ?? null;
    const skillRef = scenario.skillRef ?? null;
    if (agentId === null && skillRef === null) return { agents: rowAgents, skills: loose };
    if (agentId === null) {
      // The plan's experts, with the scenario's own skill revision beside them.
      return {
        agents: rowAgents.map((agent) => ({ ...agent, skills: [] })),
        skills: [pinned(skillRef!)],
      };
    }
    const agent = agents?.find((item) => item.id === agentId);
    const own =
      skillRef !== null
        ? [pinned(skillRef)]
        : plan.selectedSkills.filter((name) => agent?.skills.includes(name) === true).map(skillOf);
    return { agents: [{ id: agentId, name: agent?.name ?? null, skills: own }], skills: [] };
  };

  const rows: CoverageRow[] = [];
  const requirementIds = new Set(plan.requirements.map((requirement) => requirement.id));
  for (const requirement of plan.requirements) {
    const covering = plan.scenarios.filter((scenario) => scenario.covers.includes(requirement.id));
    if (covering.length === 0) {
      rows.push({
        key: `${requirement.id}:`,
        requirement: { id: requirement.id, text: requirement.text },
        scenario: null,
        agents: [],
        skills: [],
      });
    }
    for (const scenario of covering) {
      rows.push({
        key: `${requirement.id}:${scenario.id}`,
        requirement: { id: requirement.id, text: requirement.text },
        scenario: { id: scenario.id, title: scenario.title },
        ...assigned(scenario),
      });
    }
  }
  // A scenario that names no requirement of the plan still belongs in the table.
  for (const scenario of plan.scenarios) {
    if (scenario.covers.some((id) => requirementIds.has(id))) continue;
    rows.push({
      key: `:${scenario.id}`,
      requirement: null,
      scenario: { id: scenario.id, title: scenario.title },
      ...assigned(scenario),
    });
  }
  return rows;
}

/**
 * The same table for a run, where everything is recorded: the test's requirement, the test,
 * the agent that ran it and the skill revisions that agent was given when the run started.
 */
export function runCoverage(
  run: Pick<TestRun, 'agents' | 'skills'>,
  cases: readonly TestCase[],
): CoverageRow[] {
  const skillOf = (skill: TestRun['skills'][number]): CoverageSkill => ({
    name: skill.name,
    version: skill.version,
    revision: skill.revision,
    known: true,
  });
  const loose = run.skills.filter((skill) => skill.agentId === null).map(skillOf);
  return cases.map((testCase) => {
    const agent = run.agents.find((item) => item.id === testCase.agentId);
    return {
      key: testCase.id,
      requirement: testCase.requirement === null ? null : { id: null, text: testCase.requirement },
      scenario: { id: String(testCase.index + 1), title: testCase.title },
      agents:
        testCase.agentId === null
          ? []
          : [
              {
                id: testCase.agentId,
                name: agent?.name ?? null,
                skills: run.skills
                  .filter((skill) => skill.agentId === testCase.agentId)
                  .map(skillOf),
              },
            ],
      skills: loose,
    };
  });
}
