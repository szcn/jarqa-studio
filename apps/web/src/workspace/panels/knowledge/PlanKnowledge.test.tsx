import type { PlanScenario } from '@studio/contracts';
import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { t } from '../../../i18n';
import { json } from '../../../test/fetch';
import {
  BANK,
  CONV,
  DOC_ID,
  DRAFT,
  planSource,
  scenarioTrace,
} from '../../../test/knowledgeContext';
import { installFakeServer } from '../evidence/testing';
import { sourceByLabel } from './parts';
import { PlanKnowledgeSources, ScenarioKnowledge } from './PlanKnowledge';
import { renderWithRouter } from './testing';

const server = installFakeServer();

function scenario(over: Partial<PlanScenario> = {}): PlanScenario {
  return {
    id: 'S1',
    title: 'Favoriye ekleme',
    type: 'positive',
    priority: 'high',
    covers: [],
    preconditions: [],
    steps: ['Ekle'],
    expectedResult: 'Eklenir',
    state: 'designed',
    stateReason: null,
    agentId: null,
    skillRef: null,
    knowledgeRefs: ['K1', 'K7'],
    knowledgeBasis: 'source',
    ...over,
  };
}

const context = { draftId: DRAFT, conversationId: CONV, sources: sourceByLabel([planSource()]) };

describe('plan knowledge', () => {
  it('draws nothing for a scenario without knowledge', () => {
    renderWithRouter(() => (
      <ScenarioKnowledge
        scenario={scenario({ knowledgeRefs: undefined, knowledgeBasis: undefined })}
        context={context}
      />
    ));
    expect(screen.queryByTestId('scenario-knowledge')).toBeNull();
  });

  it('shows the basis and a chip per source; an unresolved label stays text', async () => {
    const { user, panels } = renderWithRouter(() => (
      <ScenarioKnowledge scenario={scenario()} context={context} />
    ));
    expect(screen.getByTestId('knowledge-basis').getAttribute('data-basis')).toBe('source');
    const chip = screen.getByTestId('plan-knowledge-chip');
    expect(chip.getAttribute('data-label')).toBe('K1');
    expect(chip.textContent).toContain('Favori kuralları');
    expect(screen.getByTestId('plan-knowledge-unresolved').textContent).toBe(
      t('knowledgeContext.plan.unresolved', { label: 'K7' }),
    );
    await user.click(chip);
    expect(panels()).toEqual([
      {
        kind: 'knowledge_sources',
        target: { conversationId: CONV, knowledgeDocumentId: DOC_ID, knowledgeBank: BANK },
      },
    ]);
  });

  it('marks a scenario that rests on code only', () => {
    renderWithRouter(() => (
      <ScenarioKnowledge
        scenario={scenario({ knowledgeBasis: 'code_only', knowledgeRefs: [] })}
        context={context}
      />
    ));
    expect(screen.getByTestId('knowledge-basis').textContent).toBe(
      t('knowledgeContext.basis.code_only'),
    );
  });

  it('reads the scenario’s documents only when asked', async () => {
    server.serve({ '/api/knowledge/trace/scenario': () => json(scenarioTrace()) });
    const { user } = renderWithRouter(() => (
      <ScenarioKnowledge scenario={scenario()} context={context} />
    ));
    expect(server.requests()).toEqual([]);
    await user.click(screen.getByTestId('scenario-trace-toggle'));
    const trace = await screen.findByTestId('scenario-trace');
    expect(server.requested('/api/knowledge/trace/scenario')).toEqual([
      `/api/knowledge/trace/scenario?draftId=${DRAFT}&scenarioId=S1`,
    ]);
    expect(within(trace).getAllByTestId('scenario-trace-document')).toHaveLength(1);
    expect(within(trace).getByTestId('knowledge-documents-link').getAttribute('href')).toBe(
      '/knowledge?tab=documents',
    );
  });

  it('lists the plan’s sources', () => {
    renderWithRouter(() => (
      <PlanKnowledgeSources
        sources={[
          planSource(),
          planSource({
            label: 'K2',
            documentId: 'git/web-app/README.md',
            docKind: 'code_direct',
            codeDerived: true,
          }),
        ]}
        conversationId={CONV}
      />
    ));
    expect(
      within(screen.getByTestId('plan-knowledge-sources')).getAllByTestId('plan-knowledge-chip'),
    ).toHaveLength(2);
  });
});
