import type { WorkspacePanel } from '@studio/contracts';
import { act, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { applyKnowledgeActivity, knowledgeContextKeys } from '../../../api/knowledgeContext';
import { queryClient } from '../../../api/queries';
import { t } from '../../../i18n';
import { apiError, json } from '../../../test/fetch';
import {
  activity,
  AGENT_RUN,
  BANK,
  CONV,
  conversationKnowledge,
  DOC_ID,
  DOC_URL,
  documentInfo,
  documentTrace,
  DRAFT,
  usedSource,
} from '../../../test/knowledgeContext';
import type { PanelDefinition } from '../../registry';
import { installFakeServer } from '../evidence/testing';
import KnowledgeSourcesPanel, { EXCERPT_CHARS } from './KnowledgeSourcesPanel';
import { renderWithRouter } from './testing';

const server = installFakeServer();
const CONV_PATH = `/api/knowledge/conversations/${CONV}`;
const text = (element: Element | null | undefined) =>
  (element?.textContent ?? '').replace(/\s+/g, ' ');

function mount(target: WorkspacePanel['target']) {
  const panel: WorkspacePanel = { id: 'p1', kind: 'knowledge_sources', pinned: false, target };
  return renderWithRouter(() => (
    <KnowledgeSourcesPanel
      panel={panel}
      definition={{ kind: 'knowledge_sources' } as PanelDefinition}
    />
  ));
}

describe('knowledge sources panel', () => {
  it('says so when it is bound to nothing, and reads nothing', () => {
    mount({});
    expect(screen.getByTestId('knowledge-panel-unbound')).not.toBeNull();
    expect(server.requests()).toEqual([]);
  });

  it('says the module is off as a state, not as an error', async () => {
    server.serve({ [CONV_PATH]: () => apiError(409, 'knowledge_disabled') });
    mount({ conversationId: CONV });
    expect(await screen.findByTestId('knowledge-panel-disabled')).not.toBeNull();
  });

  it('shows each used source with its id, plain-text address, version and recency', async () => {
    server.serve({ [CONV_PATH]: () => json(conversationKnowledge()) });
    mount({ conversationId: CONV });
    const source = await screen.findByTestId('knowledge-source');
    expect(source.getAttribute('data-label')).toBe('K1');
    expect(text(source)).toContain('Favori kuralları');
    expect(text(within(source).getByTestId('knowledge-document-id'))).toBe(DOC_ID);
    // The address is data from the source: shown as text, never a link.
    const url = within(source).getByTestId('knowledge-source-url');
    expect(url.textContent).toBe(DOC_URL);
    expect(url.closest('a')).toBeNull();
    expect(source.querySelector(`a[href="${DOC_URL}"]`)).toBeNull();
    expect(text(source)).toContain('v3');
    expect(within(source).getByTestId('knowledge-updated-at').getAttribute('datetime')).toBe(
      '2026-12-18T09:30:00.000Z',
    );
    // The mode in force and the K-222 mark.
    expect(screen.getByTestId('knowledge-privacy').getAttribute('data-mode')).toBe(
      'company_and_code_derived',
    );
    expect(screen.getByTestId('knowledge-code-derived')).not.toBeNull();
    // The Bilgi screen's documents section is one click away.
    expect(screen.getByTestId('knowledge-documents-link').getAttribute('href')).toBe(
      '/knowledge?tab=documents',
    );
  });

  it('moves the stages as activity arrives, and says when knowledge was unavailable', async () => {
    server.serve({
      [CONV_PATH]: () =>
        json(conversationKnowledge({ activity: [activity({ id: 'a1', status: 'started' })] })),
    });
    mount({ conversationId: CONV });
    const stages = await screen.findByTestId('knowledge-stages');
    expect(stages.querySelector('[data-stage="jira_records"]')?.getAttribute('data-status')).toBe(
      'started',
    );
    act(() => {
      applyKnowledgeActivity(
        activity({ id: 'a2', status: 'completed', at: '2026-12-20T08:00:05.000Z' }),
        queryClient,
      );
      applyKnowledgeActivity(
        activity({
          id: 'a3',
          stage: 'business_rules',
          status: 'failed',
          code: 'knowledge_unavailable',
          at: '2026-12-20T08:00:06.000Z',
        }),
        queryClient,
      );
    });
    await waitFor(() =>
      expect(stages.querySelector('[data-stage="jira_records"]')?.getAttribute('data-status')).toBe(
        'completed',
      ),
    );
    expect(stages.querySelector('[data-stage="business_rules"]')?.getAttribute('data-status')).toBe(
      'failed',
    );
    expect(text(screen.getByTestId('knowledge-unavailable'))).toBe(
      t('knowledgeContext.panel.unavailable'),
    );
  });

  it('says the terms of domain identification ("terim N"), and a cancelled stage as cancelled', async () => {
    server.serve({
      [CONV_PATH]: () =>
        json(
          conversationKnowledge({
            activity: [
              activity({
                id: 'a1',
                stage: 'domain_identification',
                status: 'completed',
                code: 'favorites',
                // #344: terms counted, documents 0 there.
                counts: { facts: 0, documents: 0, filtered: 0, terms: 3 },
              }),
              activity({
                id: 'a2',
                stage: 'jira_records',
                status: 'completed',
                counts: { facts: 2, documents: 1, filtered: 0 },
                at: '2026-12-20T08:00:01.000Z',
              }),
              activity({
                id: 'a3',
                stage: 'technical_docs',
                status: 'skipped',
                code: 'cancelled',
                at: '2026-12-20T08:00:02.000Z',
              }),
            ],
          }),
        ),
    });
    mount({ conversationId: CONV });
    const stages = await screen.findByTestId('knowledge-stages');
    const row = (stage: string) => stages.querySelector(`[data-stage="${stage}"]`)!;
    expect(
      text(row('domain_identification').querySelector('[data-testid="knowledge-stage-counts"]')!),
    ).toBe('terim 3');
    expect(text(row('jira_records').querySelector('[data-testid="knowledge-stage-counts"]')!)).toBe(
      t('knowledgeContext.panel.counts', { facts: '2', documents: '1', filtered: '0' }),
    );
    expect(row('technical_docs').textContent).toContain(
      t('knowledgeContext.stageStatus.cancelled'),
    );
    expect(screen.queryByTestId('knowledge-unavailable')).toBeNull();
  });

  it('shows the tests a document reached and opens them', async () => {
    server.serve({
      [CONV_PATH]: () => json(conversationKnowledge()),
      '/api/knowledge/trace/document': () => json(documentTrace()),
    });
    const { user, panels } = mount({ conversationId: CONV });
    await user.click(await screen.findByTestId('knowledge-source-trace'));
    const focus = await screen.findByTestId('knowledge-document-focus');
    expect(focus.getAttribute('data-document')).toBe(DOC_ID);
    await screen.findByTestId('knowledge-document-trace');
    expect(server.requested('/api/knowledge/trace/document')).toEqual([
      `/api/knowledge/trace/document?documentId=${encodeURIComponent(DOC_ID)}&bank=${BANK}`,
    ]);
    const scenario = screen.getByTestId('knowledge-trace-scenario');
    expect(text(scenario)).toContain('S1');
    expect(text(scenario)).toContain('Favoriye ekleme');
    expect(
      screen.getByTestId('knowledge-trace-test-run').querySelector('a')?.getAttribute('href'),
    ).toBe('/runs/run-9');
    await user.click(within(scenario).getByRole('button'));
    expect(panels()).toContainEqual({
      kind: 'test_plan',
      target: { draftId: DRAFT, conversationId: CONV },
    });
  });

  it('opens on a document from its target, and opens an agent run’s own sources', async () => {
    server.serve({
      [CONV_PATH]: () => json(conversationKnowledge()),
      '/api/knowledge/trace/document': () => json(documentTrace()),
    });
    const { user, panels } = mount({
      conversationId: CONV,
      knowledgeDocumentId: DOC_ID,
      knowledgeBank: BANK,
    });
    const run = await screen.findByTestId('knowledge-trace-agent-run');
    await user.click(within(run).getByRole('button'));
    expect(panels()).toEqual([
      { kind: 'knowledge_sources', target: { runId: AGENT_RUN, conversationId: CONV } },
    ]);
  });

  it('lists only what one agent run used', async () => {
    const other = usedSource({
      label: 'K2',
      document: documentInfo({ documentId: 'git/web-app/README.md', docKind: 'code_direct' }),
    });
    server.serve({
      [CONV_PATH]: () => json(conversationKnowledge()),
      '/api/knowledge/usage': () =>
        json({ items: [other], localDocumentIds: [other.document.documentId] }),
    });
    mount({ conversationId: CONV, runId: AGENT_RUN });
    await waitFor(() => expect(screen.getAllByTestId('knowledge-source')).toHaveLength(1));
    expect(screen.getByTestId('knowledge-source').getAttribute('data-label')).toBe('K2');
    expect(server.requested('/api/knowledge/usage')).toEqual([
      `/api/knowledge/usage?agentRunId=${AGENT_RUN}`,
    ]);
    expect(screen.getByTestId('knowledge-local-documents')).not.toBeNull();
  });

  it('reads an excerpt only on request, as plain text, and forgets it on close', async () => {
    const body = `# Başlık\n[bağlantı](https://kötü.test) ${'x'.repeat(EXCERPT_CHARS + 50)}`;
    server.serve({
      [CONV_PATH]: () => json(conversationKnowledge()),
      '/api/knowledge/trace/document': () => json(documentTrace()),
      '/api/knowledge/gateway/document': () =>
        json({ document: documentInfo(), text: body, truncated: false }),
    });
    const { user } = mount({
      conversationId: CONV,
      knowledgeDocumentId: DOC_ID,
      knowledgeBank: BANK,
    });
    await screen.findByTestId('knowledge-document-trace');
    expect(server.requested('/api/knowledge/gateway/document')).toEqual([]);
    await user.click(screen.getByTestId('knowledge-excerpt-toggle'));
    const excerpt = await screen.findByTestId('knowledge-excerpt-text');
    expect(excerpt.querySelector('a')).toBeNull();
    expect(excerpt.textContent).toContain('[bağlantı](https://kötü.test)');
    expect(excerpt.textContent).toContain(t('knowledgeContext.excerpt.clipped'));
    await user.click(screen.getByTestId('knowledge-excerpt-toggle'));
    await waitFor(() =>
      expect(
        queryClient.getQueryCache().findAll({
          queryKey: knowledgeContextKeys.documentText({ bank: BANK, documentId: DOC_ID }),
        }),
      ).toEqual([]),
    );
  });

  it('shows a failed read with the server’s words and a retry', async () => {
    server.serve({ [CONV_PATH]: () => apiError(500, 'internal_error') });
    mount({ conversationId: CONV });
    const failure = await screen.findByTestId('knowledge-panel-failure');
    expect(within(failure).getByRole('button', { name: t('common.retry') })).not.toBeNull();
  });
});
