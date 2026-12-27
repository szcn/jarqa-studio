import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { t } from '../../../i18n';
import { CONV, planSource } from '../../../test/knowledgeContext';
import { installFakeServer } from '../evidence/testing';
import { PlanKnowledgeSources } from './PlanKnowledge';
import { stageCodeLabel } from './labels';
import {
  KnowledgeBriefingSummary,
  KnowledgeUncertainties,
  RecordStatusBadge,
  sortByRole,
} from './roles';
import { renderWithRouter } from './testing';

installFakeServer();

describe('knowledge roles (FAZ 8 §9)', () => {
  it('orders sources by the role priority, keeps the server order within a role, no role last', () => {
    const items = [
      { id: 'a', role: 'ai_suggestion' as const },
      { id: 'b' },
      { id: 'c', role: 'historical_defect' as const },
      { id: 'd', role: 'acceptance_criteria' as const },
      { id: 'e', role: 'historical_defect' as const },
    ];
    expect(sortByRole(items).map((item) => item.id)).toEqual(['d', 'c', 'e', 'a', 'b']);
  });

  it('shows each source role on the plan, strongest first, and a source without role plainly', () => {
    renderWithRouter(() => (
      <PlanKnowledgeSources
        conversationId={CONV}
        sources={[
          planSource({ label: 'K1', documentId: 'doc-1', role: 'historical_defect' }),
          planSource({ label: 'K2', documentId: 'doc-2', role: 'business_rule' }),
          planSource({ label: 'K3', documentId: 'doc-3' }),
        ]}
      />
    ));
    const list = screen.getByTestId('plan-knowledge-sources');
    expect(
      within(list)
        .getAllByTestId('plan-knowledge-chip')
        .map((chip) => chip.dataset.label),
    ).toEqual(['K2', 'K1', 'K3']);
    const roles = within(list).getAllByTestId('knowledge-role');
    expect(roles.map((role) => role.dataset.role)).toEqual(['business_rule', 'historical_defect']);
    // A historical defect is not a defect that is still open.
    expect(roles[1]!.getAttribute('title')).toBe(t('knowledgeRoles.hint.historical_defect'));
    expect(screen.getByText(t('knowledgeRoles.priorityNote'))).toBeTruthy();
  });

  it('says nothing about roles for a plan written before FAZ 8', () => {
    renderWithRouter(() => <PlanKnowledgeSources conversationId={CONV} sources={[planSource()]} />);
    expect(screen.queryByTestId('knowledge-role')).toBeNull();
    expect(screen.queryByText(t('knowledgeRoles.priorityNote'))).toBeNull();
  });

  it('lists the uncertainties between sources with their labels and note', () => {
    render(
      <KnowledgeUncertainties
        items={[
          { kind: 'conflict', labels: ['K1', 'K2'], note: 'Limit 10 mu 20 mi?' },
          { kind: 'code_only', labels: ['K3'], note: null },
        ]}
      />,
    );
    const items = screen.getAllByTestId('knowledge-uncertainty');
    expect(items.map((item) => item.dataset.kind)).toEqual(['conflict', 'code_only']);
    expect(within(items[0]!).getByText('K1, K2')).toBeTruthy();
    expect(within(items[0]!).getByText('Limit 10 mu 20 mi?')).toBeTruthy();
    expect(
      within(items[1]!).getByText(t('knowledgeRoles.uncertainties.kind.code_only')),
    ).toBeTruthy();
  });

  it('marks a code ↔ business rule conflict apart (paket D)', () => {
    render(
      <KnowledgeUncertainties
        items={[
          { kind: 'conflict', labels: ['K1', 'K3'], note: 'Kod ↔ iş kuralı: kod 100, kural 500.' },
          { kind: 'conflict', labels: ['K2', 'K4'], note: 'İki kural farklı değer veriyor.' },
        ]}
      />,
    );
    const [code, rules] = screen.getAllByTestId('knowledge-uncertainty');
    expect(code!.dataset.codeVsRule).toBe('true');
    expect(within(code!).getByText(t('knowledgeRoles.uncertainties.codeVsRule'))).toBeTruthy();
    expect(rules!.dataset.codeVsRule).toBeUndefined();
    expect(within(rules!).queryByText(t('knowledgeRoles.uncertainties.codeVsRule'))).toBeNull();
  });

  it('shows a record’s state at its source, and nothing when unknown (K-255)', () => {
    const { container } = render(
      <>
        <RecordStatusBadge status="obsolete" />
        <RecordStatusBadge status={null} />
        <RecordStatusBadge status={undefined} />
      </>,
    );
    const badges = screen.getAllByTestId('knowledge-record-status');
    expect(badges).toHaveLength(1);
    expect(badges[0]!.dataset.recordStatus).toBe('obsolete');
    expect(container.textContent).toBe(t('knowledgeRoles.recordStatus.obsolete'));
  });

  it('names the graph briefing stage codes and keeps an unknown code as it is', () => {
    expect(stageCodeLabel('graph_briefing')).toBe(t('knowledgeContext.stageCode.graph_briefing'));
    expect(stageCodeLabel('graph_not_requested')).toBe(
      t('knowledgeContext.stageCode.graph_not_requested'),
    );
    expect(stageCodeLabel('bilinmeyen_kod')).toBe(
      t('knowledgeContext.stageCode.unknown', { code: 'bilinmeyen_kod' }),
    );
  });

  it('draws nothing when there is no uncertainty', () => {
    const { container } = render(<KnowledgeUncertainties items={[]} />);
    expect(container.textContent).toBe('');
  });

  it('summarises the graph briefing with documents per role (numbers only)', () => {
    render(
      <KnowledgeBriefingSummary
        briefing={{
          status: 'partial',
          queries: 1,
          documents: 5,
          byRole: { acceptance_criteria: 2, historical_defect: 3 },
          uncertainties: 1,
          reusedByTasks: 4,
        }}
      />,
    );
    const briefing = screen.getByTestId('knowledge-briefing');
    expect(briefing.dataset.status).toBe('partial');
    expect(
      [...briefing.querySelectorAll('li[data-role]')].map((item) => item.getAttribute('data-role')),
    ).toEqual(['acceptance_criteria', 'historical_defect']);
    expect(briefing.textContent).toContain(
      t('knowledgeRoles.briefing.counts', {
        queries: 1,
        documents: 5,
        uncertainties: 1,
        reused: 4,
      }),
    );
  });
});
