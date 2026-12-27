import { TaskSelection, TestPlan } from '@studio/contracts';
import { describe, expect, it } from 'vitest';
import {
  agentDefinition,
  agentDetail,
  agentDraft,
  agentQuestion,
  agentRun,
  agentSummary,
  conversationWorkspace,
  planDraft,
  revision,
  selectionDraft,
  skillDetail,
  skillDraft,
  skillSummary,
  taskSelection,
  testPlan,
  toolInfo,
} from './definitions';

describe('definition fixtures', () => {
  it('builds every fixture through its contract schema', () => {
    // Each factory parses with the contract; building them all is the check.
    expect(revision(2).revision).toBe(2);
    expect(skillSummary('a').name).toBe('a');
    expect(skillDetail('a').document.metadata.name).toBe('a');
    expect(agentDefinition('x').id).toBe('x');
    expect(agentSummary('x')).not.toHaveProperty('instructions');
    expect(agentRun('r').status).toBe('running');
    expect(toolInfo('user.ask').id).toBe('user.ask');
    expect(taskSelection().agents).toHaveLength(1);
    expect(testPlan().scenarios).toHaveLength(1);
    expect(agentQuestion().questions).toHaveLength(2);
    expect(conversationWorkspace({ drafts: [skillDraft()] }).drafts).toHaveLength(1);
  });

  it('keeps a detail consistent with what was overridden', () => {
    const skill = skillDetail('a', { skill: { revision: 3, title: 'Başka' } });
    expect(skill.revisions.map((entry) => entry.revision)).toEqual([1, 2, 3]);
    expect(skill.document.metadata.title).toBe('Başka');
    const agent = agentDetail('x', { definition: { skills: ['a'], status: 'disabled' } });
    expect(agent.agent.skills).toEqual(['a']);
    expect(agent.agent.status).toBe('disabled');
    expect(agent.definition.skills).toEqual(['a']);
  });

  it('gives one draft of each kind, with content of that kind', () => {
    expect([skillDraft().kind, agentDraft().kind, planDraft().kind, selectionDraft().kind]).toEqual(
      ['skill', 'agent', 'plan', 'selection'],
    );
    expect(skillDraft().content).toContain('name: ornek-skill');
    expect(TestPlan.safeParse(JSON.parse(planDraft().content)).success).toBe(true);
    const selection = TaskSelection.parse(JSON.parse(selectionDraft('sel-9').content));
    expect(selection.id).toBe('sel-9');
    expect(selection.conversationId).toBe('c1');
  });

  it('refuses an override that breaks the contract', () => {
    expect(() => skillSummary('Not Valid')).toThrow();
    expect(() => agentRun('r', { status: 'passed' as never })).toThrow();
    expect(() => toolInfo('shell.exec' as never)).toThrow();
  });
});
