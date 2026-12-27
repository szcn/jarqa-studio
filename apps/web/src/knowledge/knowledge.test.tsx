import {
  KnowledgeDocument,
  KnowledgeHealth,
  KnowledgeSourceListResponse,
  KnowledgeSyncPlan,
  KnowledgeSyncRun,
} from '@studio/contracts';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../api/client';
import { t } from '../i18n';
import { formatDuration } from '../lib/format';
import {
  HASH,
  knowledgeDocument,
  knowledgeHealth,
  knowledgeList,
  knowledgePlan,
  knowledgeRun,
  knowledgeSource,
  noSkips,
  RUN_ID,
  SOURCE_ID,
} from '../test/knowledge';
import { joinPath, pathLocationOf, toCreateInput } from './AddSourceDialog';
import { DocumentPreview, DocumentTable } from './DocumentTable';
import { HindsightBadge, ProfileCard } from './HindsightBadge';
import { ImportPreviewPanel } from './ImportPreviewPanel';
import { KnowledgeScreen } from './KnowledgeScreen';
import { blockedByText, errorCodeText } from './labels';
import { MarkdownImportPanel } from './MarkdownImportPanel';
import { KnowledgeOverview, knowledgeTotals } from './Overview';
import { RunErrors } from './Sections';
import { SyncHistory, SyncProgressPanel } from './SyncProgressPanel';
import { KNOWLEDGE_TABS, knowledgeTabOf, knowledgeTabSearch } from './tabs';

const jiraSource = knowledgeSource({
  id: '33333333-3333-4333-8333-333333333333',
  kind: 'jira',
  name: 'DEMO projesi',
  location: { type: 'dump', path: '/srv/dump/demo' },
  collection: null,
  scope: 'jira-demo',
  bank: 'jqs-jira-demo-local',
  contentPolicy: 'local_only',
  status: 'never_synced',
  documentCount: 0,
  lastSyncAt: null,
});
const markdownSource = knowledgeSource();
const nameOf = (id: string) => (id === SOURCE_ID ? markdownSource.name : null);
const ready = (items = [markdownSource], health = knowledgeHealth()) =>
  ({ kind: 'ready', list: knowledgeList(items), health }) as const;

describe('the fixtures are contract shaped', () => {
  it('parses with the contract schemas, so the components are tested on real shapes', () => {
    expect(
      KnowledgeSourceListResponse.safeParse(knowledgeList([markdownSource, jiraSource])).success,
    ).toBe(true);
    expect(KnowledgeHealth.safeParse(knowledgeHealth()).success).toBe(true);
    expect(KnowledgeSyncPlan.safeParse(knowledgePlan()).success).toBe(true);
    expect(KnowledgeSyncRun.safeParse(knowledgeRun()).success).toBe(true);
    expect(KnowledgeDocument.safeParse(knowledgeDocument()).success).toBe(true);
  });
});

describe('/knowledge screen states (FAZ 7.3)', () => {
  it('shows the loading state and nothing else', () => {
    render(<KnowledgeScreen state={{ kind: 'loading' }} />);
    const loading = screen.getByTestId('knowledge-loading');
    expect(loading.getAttribute('aria-busy')).toBe('true');
    expect(within(loading).getByRole('status').getAttribute('aria-label')).toBe(
      t('knowledge.loading'),
    );
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(t('knowledge.title'));
    expect(screen.queryByTestId('knowledge-empty')).toBeNull();
    expect(screen.queryByTestId('knowledge-source-list')).toBeNull();
    expect(screen.queryByTestId('knowledge-hindsight')).toBeNull();
  });

  it('says the module is off as a state of its own: not an error, not an empty list', () => {
    render(
      <KnowledgeScreen
        state={{ kind: 'disabled' }}
        onAddSource={() => {}}
        healthCard={<div data-testid="card" />}
      >
        <div data-testid="child" />
      </KnowledgeScreen>,
    );
    const off = screen.getByTestId('knowledge-disabled');
    expect(off.getAttribute('role')).toBe('status');
    expect(within(off).getByRole('heading').textContent).toBe(t('knowledge.disabled.title'));
    expect(off.textContent).toContain('STUDIO_KNOWLEDGE_ENABLED');
    expect(screen.getByTestId('knowledge-page').dataset.state).toBe('disabled');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByTestId('knowledge-error')).toBeNull();
    expect(screen.queryByTestId('knowledge-empty')).toBeNull();
    expect(screen.queryByTestId('knowledge-add-source')).toBeNull();
    expect(screen.queryByTestId('card')).toBeNull();
    expect(screen.queryByTestId('child')).toBeNull();
  });

  it('shows the empty state when there is no source, with the add action only when given', async () => {
    const onAddSource = vi.fn();
    const { rerender } = render(<KnowledgeScreen state={ready([])} />);
    const empty = screen.getByTestId('knowledge-empty');
    expect(within(empty).getByRole('heading').textContent).toBe(t('knowledge.emptyTitle'));
    expect(empty.textContent).toContain(t('knowledge.emptyBody'));
    expect(screen.queryByTestId('knowledge-add-source')).toBeNull();
    expect(screen.queryByTestId('knowledge-source-list')).toBeNull();

    rerender(<KnowledgeScreen state={ready([])} onAddSource={onAddSource} />);
    await userEvent.setup().click(screen.getByTestId('knowledge-add-source'));
    expect(onAddSource).toHaveBeenCalledTimes(1);
  });

  it('tells a failed read with the shared failure text: unreachable, server error, refusal', async () => {
    const onRetry = vi.fn();
    const { rerender } = render(
      <KnowledgeScreen
        state={{ kind: 'error', error: new ApiClientError('network', 'fetch failed') }}
        onRetry={onRetry}
      />,
    );
    const alert = within(screen.getByTestId('knowledge-error')).getByRole('alert');
    expect(alert.textContent).toContain(t('knowledge.loadError'));
    expect(alert.textContent).toContain(t('common.failure.unreachable'));
    await userEvent.setup().click(screen.getByTestId('knowledge-retry'));
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(
      <KnowledgeScreen
        state={{
          kind: 'error',
          error: new ApiClientError('api', 'Hindsight yanıt vermedi', {
            status: 503,
            serverCode: 'knowledge_unavailable',
            requestId: 'req-7',
          }),
        }}
      />,
    );
    const failed = screen.getByTestId('knowledge-error');
    expect(failed.textContent).toContain(t('common.failure.server', { status: 503 }));
    expect(failed.textContent).not.toContain(t('common.failure.unreachable'));
    expect(failed.textContent).toContain('Kod: knowledge_unavailable');
    expect(failed.textContent).toContain('İstek: req-7');
    // No retry handler, no retry button.
    expect(screen.queryByTestId('knowledge-retry')).toBeNull();
    expect(screen.queryByTestId('knowledge-empty')).toBeNull();

    rerender(<KnowledgeScreen state={{ kind: 'error', error: new Error('bozuk') }} />);
    expect(screen.getByTestId('knowledge-error').textContent).toContain(
      t('common.failure.unexpected'),
    );
  });

  it('lists the sources with kind, count, last sync, status, scope, bank and content policy', () => {
    const onPreview = vi.fn();
    render(
      <KnowledgeScreen
        tab="sources"
        state={ready([jiraSource, markdownSource])}
        onPreview={onPreview}
      />,
    );
    const list = screen.getByTestId('knowledge-source-list');
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);

    const jira = screen.getByTestId(`knowledge-source-${jiraSource.id}`);
    expect(jira.dataset.kind).toBe('jira');
    expect(jira.dataset.status).toBe('never_synced');
    expect(jira.textContent).toContain(t('knowledge.sources.type.jira'));
    expect(within(jira).getByTestId('knowledge-source-count').textContent).toBe('0 belge');
    expect(within(jira).getByTestId('knowledge-source-synced').textContent).toBe(
      t('knowledge.sources.neverSynced'),
    );
    expect(within(jira).getByTestId('knowledge-source-scope').textContent).toBe('jira-demo');
    expect(within(jira).getByTestId('knowledge-source-bank').textContent).toBe(
      'jqs-jira-demo-local',
    );
    const policy = within(jira).getByTestId('knowledge-source-policy');
    expect(policy.dataset.policy).toBe('local_only');
    expect(policy.textContent).toBe(t('jira.contentPolicy.local_only'));

    const markdown = screen.getByTestId(`knowledge-source-${SOURCE_ID}`);
    expect(within(markdown).getByTestId('knowledge-source-count').textContent).toBe('12 belge');
    expect(within(markdown).getByTestId('knowledge-source-synced').tagName).toBe('TIME');
    expect(within(markdown).getByTestId('knowledge-source-area').textContent).toBe(
      t('knowledge.area.business_rules'),
    );
    expect(within(markdown).getByTestId('knowledge-source-path').textContent).toBe(
      '/srv/kb/favoriler',
    );
    expect(within(markdown).getByTestId('knowledge-source-mask').textContent).toBe(
      t('knowledge.sources.mask.state.off'),
    );
    // No handler, no control.
    expect(screen.queryByTestId('knowledge-source-remove')).toBeNull();
    expect(list.querySelector('input')).toBeNull();
    // Names and paths are text: nothing from a source becomes a link.
    expect(list.querySelector('a')).toBeNull();
  });

  it('says the masking state on the card; the switches are only in the edit dialog (K-187)', () => {
    const withMask = (maskSecrets: boolean, maskPersonalData: boolean) =>
      knowledgeSource({ options: { ...markdownSource.options, maskSecrets, maskPersonalData } });
    const cases = [
      [false, false, 'Kapalı'],
      [true, false, 'Sırlar'],
      [false, true, 'Kişisel veri'],
      [true, true, 'Sırlar, kişisel veri'],
    ] as const;
    for (const [secrets, personal, text] of cases) {
      const { unmount } = render(
        <KnowledgeScreen
          tab="sources"
          state={ready([withMask(secrets, personal)])}
          onEdit={vi.fn()}
          onEnabledChange={vi.fn()}
        />,
      );
      const card = screen.getByTestId(`knowledge-source-${SOURCE_ID}`);
      const mask = within(card).getByTestId('knowledge-source-mask');
      expect(mask.textContent).toBe(text);
      expect(mask.dataset.secrets).toBe(secrets ? 'on' : 'off');
      expect(mask.dataset.personal).toBe(personal ? 'on' : 'off');
      expect(mask.closest('div')?.textContent).toBe(`Maskeleme${text}`);
      // The only switch on the card is "Etkin".
      expect(
        within(card)
          .getAllByRole('checkbox')
          .map((box) => box.dataset.testid),
      ).toEqual(['knowledge-source-enabled']);
      expect(within(card).queryByText(t('knowledge.sources.mask.secrets'))).toBeNull();
      unmount();
    }
  });

  it('removes a source only after the inline confirmation', async () => {
    const onRemove = vi.fn();
    const user = userEvent.setup();
    render(<KnowledgeScreen tab="sources" state={ready()} onRemove={onRemove} />);
    await user.click(screen.getByTestId('knowledge-source-remove'));
    expect(onRemove).not.toHaveBeenCalled();
    expect(screen.getByTestId('knowledge-source-remove-confirm').textContent).toContain(
      markdownSource.name,
    );
    await user.click(screen.getByTestId('knowledge-source-remove-confirm-accept'));
    expect(onRemove).toHaveBeenCalledWith(SOURCE_ID);
  });
});

describe('/knowledge sections (FAZ 7.4 first step)', () => {
  it('reads the section from the address; anything unknown is the overview', () => {
    expect(KNOWLEDGE_TABS).toEqual([
      'overview',
      'sources',
      'documents',
      'history',
      'explorer',
      'settings',
    ]);
    expect(knowledgeTabOf('documents')).toBe('documents');
    expect(knowledgeTabOf(undefined)).toBe('overview');
    expect(knowledgeTabOf('recall')).toBe('overview');
    expect(knowledgeTabOf(3)).toBe('overview');
    expect(knowledgeTabSearch('overview')).toEqual({});
    expect(knowledgeTabSearch('history')).toEqual({ tab: 'history' });
  });

  it('draws the six sections as tabs with Turkish names; arrows move, Enter opens', async () => {
    const onTabChange = vi.fn();
    const user = userEvent.setup();
    render(
      <KnowledgeScreen
        state={ready()}
        onTabChange={onTabChange}
        healthCard={<div data-testid="card" />}
        overview={<div data-testid="overview" />}
        documents={<div data-testid="documents" />}
        history={<div data-testid="history" />}
        explorer={<div data-testid="explorer" />}
        settings={<div data-testid="settings" />}
      >
        <div data-testid="sources-child" />
      </KnowledgeScreen>,
    );
    const list = screen.getByRole('tablist');
    expect(list.getAttribute('aria-label')).toBe(t('knowledge.tabs.label'));
    const tabs = within(list).getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      'Genel bakış',
      'Kaynaklar1',
      'Belgeler',
      'Eşitleme geçmişi',
      'Bilgi gezgini',
      'Ayarlar',
    ]);
    // The overview is first: the health card and the overview's panels, nothing of the others.
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tabpanel').dataset.testid).toBe('knowledge-panel-overview');
    expect(screen.getByTestId('card')).toBeTruthy();
    expect(screen.getByTestId('overview')).toBeTruthy();
    expect(screen.queryByTestId('knowledge-source-list')).toBeNull();
    expect(screen.queryByTestId('sources-child')).toBeNull();

    // Keyboard: the arrow moves the focus only; Enter opens the focused section.
    tabs[0]!.focus();
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(tabs[1]);
    expect(onTabChange).not.toHaveBeenCalled();
    await user.keyboard('{Enter}');
    expect(onTabChange).toHaveBeenLastCalledWith('sources');
    expect(tabs[1]!.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('knowledge-source-list')).toBeTruthy();
    expect(screen.getByTestId('sources-child')).toBeTruthy();
    expect(screen.queryByTestId('card')).toBeNull();

    await user.keyboard('{End}{Enter}');
    expect(onTabChange).toHaveBeenLastCalledWith('settings');
    expect(screen.getByTestId('settings')).toBeTruthy();
    // FAZ 7.4: the 7.4 placeholders are gone; the page hands the sections in.
    expect(screen.queryByTestId('knowledge-settings-privacy-pending')).toBeNull();
    await user.click(screen.getByTestId('knowledge-tab-explorer'));
    expect(onTabChange).toHaveBeenLastCalledWith('explorer');
    expect(screen.getByTestId('explorer')).toBeTruthy();

    await user.click(screen.getByTestId('knowledge-tab-history'));
    expect(onTabChange).toHaveBeenLastCalledWith('history');
    expect(screen.getByTestId('history')).toBeTruthy();
    await user.click(screen.getByTestId('knowledge-tab-documents'));
    expect(screen.getByTestId('documents')).toBeTruthy();
  });

  it('draws only what the page hands to the explorer section (no 7.4 placeholder)', () => {
    render(<KnowledgeScreen tab="explorer" state={ready()} />);
    expect(screen.queryByTestId('knowledge-explorer-pending')).toBeNull();
    const panel = screen.getByTestId('knowledge-panel-explorer');
    expect(panel.querySelector('input, textarea, button, ul, table')).toBeNull();
  });

  it('shows the empty state in the overview and the sources section when there is no source', () => {
    const { rerender } = render(
      <KnowledgeScreen state={ready([])} overview={<div data-testid="overview" />} />,
    );
    expect(screen.getByTestId('knowledge-empty')).toBeTruthy();
    expect(screen.queryByTestId('overview')).toBeNull();
    rerender(<KnowledgeScreen tab="sources" state={ready([])} />);
    expect(screen.getByTestId('knowledge-empty')).toBeTruthy();
    expect(screen.queryByTestId('knowledge-source-list')).toBeNull();
  });
});

describe('knowledge overview', () => {
  const sources = [
    knowledgeSource({ documentCount: 12 }),
    knowledgeSource({
      id: '55555555-5555-4555-8555-555555555555',
      name: 'Favoriler ek notlar',
      collection: 'ek',
      documentCount: 3,
      enabled: false,
      status: 'access_revoked',
    }),
    jiraSource,
    knowledgeSource({
      id: '66666666-6666-4666-8666-666666666666',
      kind: 'confluence',
      name: 'FAV alanı',
      location: { type: 'dump', path: '/srv/inbox/fav' },
      collection: null,
      bank: 'jqs-conf-fav',
      documentCount: 40,
      status: 'error',
      lastRun: { runId: RUN_ID, status: 'failed', finishedAt: '2026-12-20T09:00:00.000Z' },
    }),
  ];

  it('totals the source list by kind and by bank, as the server counted it', () => {
    expect(knowledgeTotals(sources)).toEqual({
      sources: 4,
      enabled: 3,
      documents: 55,
      failing: 1,
      // The contract's kind order; a kind with no source is not listed.
      byKind: [
        { kind: 'jira', sources: 1, documents: 0 },
        { kind: 'confluence', sources: 1, documents: 40 },
        { kind: 'markdown', sources: 2, documents: 15 },
      ],
      byBank: [
        { bank: 'jqs-conf-fav', sources: 1, documents: 40 },
        { bank: 'jqs-jira-demo-local', sources: 1, documents: 0 },
        { bank: 'jqs-kb-favoriler', sources: 2, documents: 15 },
      ],
    });
    expect(knowledgeTotals([])).toEqual({
      sources: 0,
      enabled: 0,
      documents: 0,
      failing: 0,
      byKind: [],
      byBank: [],
    });
  });

  it('draws the totals, the last sync of every source and the run in progress', async () => {
    const onOpenSources = vi.fn();
    const running = knowledgeRun({
      status: 'running',
      progress: { ...knowledgeRun().progress, done: 3, total: 16 },
    });
    const names = (id: string) => sources.find((source) => source.id === id)?.name ?? null;
    const { rerender } = render(
      <KnowledgeOverview
        sources={sources}
        activeRun={running}
        sourceName={names}
        onOpenSources={onOpenSources}
      />,
    );
    expect(screen.getByTestId('knowledge-overview-sources').textContent).toBe('4 kaynak · 3 etkin');
    expect(screen.getByTestId('knowledge-overview-documents').textContent).toBe('55');
    expect(screen.getByTestId('knowledge-overview-failing').textContent).toBe('1');
    const kinds = screen.getByTestId('knowledge-overview-kinds');
    const markdown = kinds.querySelector('[data-kind="markdown"]') as HTMLElement;
    expect(markdown.dataset.sources).toBe('2');
    expect(markdown.dataset.documents).toBe('15');
    expect(markdown.textContent).toContain(t('knowledge.sources.type.markdown'));
    const bank = screen
      .getByTestId('knowledge-overview-banks')
      .querySelector('[data-bank="jqs-conf-fav"]') as HTMLElement;
    expect(bank.dataset.documents).toBe('40');

    const rows = screen.getAllByTestId('knowledge-overview-source');
    expect(rows).toHaveLength(4);
    expect(within(rows[0]!).getByTestId('knowledge-overview-synced').tagName).toBe('TIME');
    expect(within(rows[2]!).getByTestId('knowledge-overview-synced').textContent).toBe(
      t('knowledge.sources.neverSynced'),
    );
    // A last run that did not complete is named; a completed one is the last sync itself.
    expect(within(rows[3]!).getByTestId('knowledge-overview-last-run').dataset.state).toBe(
      'failed',
    );
    expect(within(rows[0]!).queryByTestId('knowledge-overview-last-run')).toBeNull();

    const run = screen.getByTestId('knowledge-overview-run');
    expect(run.dataset.state).toBe('running');
    expect(run.textContent).toContain(sources[0]!.name);
    expect(screen.getByTestId('knowledge-overview-run-progress').dataset.done).toBe('3');
    await userEvent.setup().click(screen.getByTestId('knowledge-overview-follow'));
    expect(onOpenSources).toHaveBeenCalledTimes(1);

    rerender(<KnowledgeOverview sources={sources} activeRun={null} sourceName={names} />);
    expect(screen.getByTestId('knowledge-overview-run').dataset.state).toBe('none');
    expect(screen.getByTestId('knowledge-overview-run-none')).toBeTruthy();
    rerender(<KnowledgeOverview sources={sources} activeRun={undefined} sourceName={names} />);
    expect(screen.getByTestId('knowledge-overview-run').dataset.state).toBe('loading');
    rerender(
      <KnowledgeOverview sources={sources} activeRun={undefined} runsFailed sourceName={names} />,
    );
    expect(screen.getByTestId('knowledge-overview-run-unread')).toBeTruthy();
    // Nothing from a source becomes a link.
    expect(document.querySelector('a')).toBeNull();
  });
});

describe('run errors (sync history)', () => {
  it('lists only runs with errors, newest first and open, worded by code', () => {
    const quiet = knowledgeRun({ id: '77777777-7777-4777-8777-777777777777', status: 'completed' });
    const failed = knowledgeRun({
      status: 'failed',
      failure: 'knowledge_unavailable',
      errors: [
        {
          code: 'knowledge_rejected',
          documentId: 'markdown/favoriler/a.md',
          at: '2026-12-20T08:01:00.000Z',
        },
      ],
    });
    const { rerender } = render(<RunErrors runs={[failed, quiet]} sourceName={nameOf} />);
    const runs = screen.getAllByTestId('knowledge-run-errors-run');
    expect(runs).toHaveLength(1);
    expect(runs[0]!.dataset.runId).toBe(RUN_ID);
    expect(runs[0]!.querySelector('details')!.open).toBe(true);
    expect(screen.getByTestId('knowledge-run-errors-failure').textContent).toContain(
      errorCodeText('knowledge_unavailable'),
    );
    expect(screen.getByTestId('knowledge-sync-error-text').textContent).toBe(
      errorCodeText('knowledge_rejected'),
    );
    rerender(<RunErrors runs={[quiet]} sourceName={nameOf} />);
    expect(screen.getByTestId('knowledge-run-errors-empty')).toBeTruthy();
  });
});

describe('HindsightBadge and ProfileCard', () => {
  it('names the health and the active profile; an unread health is unknown, never healthy', () => {
    const { rerender } = render(<HindsightBadge health={knowledgeHealth()} />);
    const badge = screen.getByTestId('knowledge-hindsight');
    expect(badge.dataset.health).toBe('ok');
    expect(badge.dataset.profile).toBe('local');
    expect(badge.textContent).toContain(t('knowledge.hindsight.profile.local'));
    expect(badge.textContent).toContain('1.3.3');

    rerender(<HindsightBadge health={null} />);
    expect(screen.getByTestId('knowledge-hindsight').dataset.health).toBe('unknown');
    expect(screen.getByTestId('knowledge-hindsight-health').textContent).toContain(
      t('knowledge.hindsight.state.unknown'),
    );
    expect(screen.getByTestId('knowledge-hindsight-profile').textContent).toContain(
      t('knowledge.hindsight.profile.unknown'),
    );
  });

  it('warns on the screen when Hindsight is down', () => {
    render(
      <KnowledgeScreen
        state={ready(
          [markdownSource],
          knowledgeHealth({
            status: 'down',
            reachable: false,
            version: null,
            error: 'knowledge_unavailable',
          }),
        )}
      />,
    );
    expect(screen.getByTestId('knowledge-hindsight-down').textContent).toContain(
      t('knowledge.hindsight.downNote'),
    );
  });

  it('shows declared, observed and whether they agree; a mismatch is said out loud', () => {
    const { rerender } = render(<ProfileCard health={knowledgeHealth()} />);
    const card = screen.getByTestId('knowledge-health');
    expect(card.dataset.status).toBe('ok');
    expect(card.dataset.verified).toBe('true');
    expect(screen.getByTestId('knowledge-profile-declared').dataset.value).toBe('local');
    expect(screen.getByTestId('knowledge-profile-observed').dataset.value).toBe('local');
    expect(screen.getByTestId('knowledge-profile-verified').textContent).toBe(
      t('knowledge.hindsight.verified'),
    );
    expect(screen.queryByTestId('knowledge-profile-mismatch')).toBeNull();
    // No handler: nothing to declare with.
    expect(screen.queryByTestId('knowledge-profile-declare')).toBeNull();

    rerender(
      <ProfileCard
        health={knowledgeHealth({
          status: 'degraded',
          profile: {
            active: 'subscription',
            declared: 'local',
            observed: 'subscription',
            verified: false,
            mismatch: true,
            checkedAt: '2026-12-20T08:00:00.000Z',
          },
        })}
      />,
    );
    expect(screen.getByTestId('knowledge-health').dataset.mismatch).toBe('true');
    expect(screen.getByTestId('knowledge-profile-active').textContent).toBe(
      t('knowledge.hindsight.profile.subscription'),
    );
    expect(screen.getByTestId('knowledge-profile-verified').textContent).toBe(
      t('knowledge.hindsight.mismatch'),
    );
    expect(screen.getByTestId('knowledge-profile-mismatch').getAttribute('role')).toBe('alert');

    rerender(
      <ProfileCard
        health={knowledgeHealth({
          status: 'degraded',
          profile: {
            active: 'unknown',
            declared: null,
            observed: 'unknown',
            verified: false,
            mismatch: false,
            checkedAt: '2026-12-20T08:00:00.000Z',
          },
        })}
      />,
    );
    expect(screen.getByTestId('knowledge-profile-declared').textContent).toBe(
      t('knowledge.hindsight.notDeclared'),
    );
    expect(screen.getByTestId('knowledge-profile-verified').textContent).toBe(
      t('knowledge.hindsight.notVerified'),
    );
  });

  it('declares the chosen profile and shows why a declaration failed', async () => {
    const onDeclare = vi.fn();
    const user = userEvent.setup();
    const { rerender } = render(<ProfileCard health={knowledgeHealth()} onDeclare={onDeclare} />);
    expect(screen.getByTestId<HTMLInputElement>('knowledge-profile-local').checked).toBe(true);
    await user.click(screen.getByTestId('knowledge-profile-subscription'));
    await user.click(screen.getByTestId('knowledge-profile-declare'));
    expect(onDeclare).toHaveBeenCalledWith('subscription');
    expect(screen.getByTestId('knowledge-health').textContent).toContain(
      'Studio Hindsight profilini değiştirmez',
    );
    rerender(
      <ProfileCard health={knowledgeHealth()} onDeclare={onDeclare} declareError="olmadı" />,
    );
    expect(screen.getByTestId('knowledge-profile-error').textContent).toBe('olmadı');
    expect(screen.getByTestId('knowledge-profile-note').textContent).toBe(
      t('knowledge.hindsight.declareNote'),
    );
    // K-317: Git and local_only content are imported on either profile.
    rerender(
      <ProfileCard
        health={knowledgeHealth({
          codePolicy: { external: true, generator: 'claude', model: 'sonnet' },
        })}
        onDeclare={onDeclare}
      />,
    );
    expect(screen.getByTestId('knowledge-profile-note').textContent).toBe(
      t('knowledge.hindsight.declareNoteCodeExternal'),
    );
  });
});

describe('ImportPreviewPanel', () => {
  const panel = (plan = knowledgePlan(), more = {}) => (
    <ImportPreviewPanel
      plan={plan}
      sourceName="Favoriler bilgi bankası"
      onConfirm={() => {}}
      onCancel={() => {}}
      {...more}
    />
  );

  it('renders the server\'s counts and totals, then imports only on "Aktar"', async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const user = userEvent.setup();
    render(panel(knowledgePlan(), { onConfirm, onCancel }));
    const row = screen.getByTestId(`knowledge-preview-source-${SOURCE_ID}`);
    const count = (id: string) => within(row).getByTestId(`knowledge-preview-${id}`).textContent;
    expect([
      count('new'),
      count('changed'),
      count('unchanged'),
      count('deleted'),
      count('deferred'),
      count('deleteHeld'),
      count('skipped'),
    ]).toEqual(['12', '3', '240', '1', '4', '0', '3']);
    expect(within(row).getByTestId('knowledge-preview-bank').textContent).toBe('jqs-kb-favoriler');
    // The totals are the server's; nothing is summed here.
    expect(screen.getByTestId('knowledge-preview-totals').textContent).toBe(
      t('knowledge.preview.totals', { changes: '16', documents: '263', skipped: '3' }),
    );
    // Why documents were skipped, by reason; reasons with nothing are not listed.
    const reasons = screen.getByTestId('knowledge-preview-skip-reasons');
    expect(
      [...reasons.querySelectorAll('li')].map((item) => item.getAttribute('data-reason')),
    ).toEqual(['secret', 'binary']);
    // Found: counts only.
    const found = screen.getByTestId('knowledge-preview-found');
    expect(found.dataset.secrets).toBe('2');
    expect(found.dataset.personal).toBe('5');
    expect(found.textContent).toBe(t('knowledge.preview.found', { secrets: '2', personal: '5' }));
    const mask = screen.getByTestId('knowledge-preview-mask');
    expect(mask.dataset.secrets).toBe('off');
    expect(mask.textContent).toContain('Algılama her zaman sayar, değer gösterilmez.');
    const cost = screen.getByTestId('knowledge-preview-cost');
    expect(cost.textContent).toContain(t('knowledge.preview.costSubscription', { count: '26' }));
    expect(cost.textContent).toContain(t('knowledge.preview.dailyCap', { cap: '300' }));
    expect(screen.getByTestId('knowledge-preview-basis').textContent).toContain('PERFORMANCE.md');
    expect(screen.getByTestId('knowledge-preview-deferred-note').textContent).toBe(
      t('knowledge.preview.deferredNote', { count: '4', max: '50' }),
    );
    expect(screen.getByTestId('knowledge-preview-delete-warning').textContent).toBe(
      t('knowledge.preview.deleteWarning', { count: '1' }),
    );
    expect(screen.getByTestId('knowledge-preview-note').textContent).toBe(
      t('knowledge.preview.note'),
    );
    expect(onConfirm).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('knowledge-preview-confirm'));
    expect(onConfirm).toHaveBeenCalledWith({ allowMassDelete: false });
    await user.click(screen.getByTestId('knowledge-preview-cancel'));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('shows a local estimate as a duration, both estimates when the profile is unknown', () => {
    const { rerender } = render(
      panel(
        knowledgePlan({
          cost: { kind: 'local', durationMs: 5_400_000 },
          estimate: {
            ...knowledgePlan().estimate,
            profile: 'local',
            subscriptionCalls: null,
            subscriptionDailyCap: null,
            localMinutes: 90,
          },
        }),
      ),
    );
    const cost = screen.getByTestId('knowledge-preview-cost');
    expect(cost.textContent).toContain(
      t('knowledge.preview.costLocal', { duration: formatDuration(5_400_000) }),
    );
    expect(cost.querySelector('[data-cost]')!.getAttribute('data-cost')).toBe('local');

    rerender(
      panel(
        knowledgePlan({
          cost: null,
          estimate: {
            ...knowledgePlan().estimate,
            profile: 'unknown',
            subscriptionCalls: 26,
            localMinutes: 16,
          },
        }),
      ),
    );
    expect(screen.getByTestId('knowledge-preview-cost').textContent).toContain(
      t('knowledge.preview.costBoth', { calls: '26', duration: formatDuration(16 * 60_000) }),
    );
  });

  it('turns "Aktar" off only when totals.changes is 0', () => {
    const { rerender } = render(
      panel(
        knowledgePlan({
          counts: { ...knowledgePlan().counts, new: 0, changed: 0, deleted: 0, deferred: 0 },
          totals: { changes: 0, documents: 240, skipped: 0 },
          cost: null,
          estimate: { ...knowledgePlan().estimate, documents: 0, subscriptionCalls: 0 },
        }),
      ),
    );
    expect(screen.getByTestId<HTMLButtonElement>('knowledge-preview-confirm').disabled).toBe(true);
    expect(screen.getByTestId('knowledge-preview-note').textContent).toBe(
      t('knowledge.preview.nothing'),
    );
    expect(screen.getByTestId('knowledge-preview-cost').textContent).toContain(
      t('knowledge.preview.costNone'),
    );
    // One change is enough, whatever the other counts say.
    rerender(
      panel(
        knowledgePlan({
          counts: { ...knowledgePlan().counts, new: 0, changed: 0, deleted: 1 },
          totals: { changes: 1, documents: 240, skipped: 0 },
        }),
      ),
    );
    expect(screen.getByTestId<HTMLButtonElement>('knowledge-preview-confirm').disabled).toBe(false);
  });

  it('turns "Aktar" off and says why when the server blocks the import (blockedBy)', () => {
    render(panel(knowledgePlan({ blockedBy: 'profile_not_local', contentPolicy: 'local_only' })));
    expect(screen.getByTestId('knowledge-preview').dataset.blocked).toBe('profile_not_local');
    expect(screen.getByTestId('knowledge-preview-blocked').textContent).toContain(
      t('knowledge.preview.blocked.profile_not_local'),
    );
    expect(screen.getByTestId<HTMLButtonElement>('knowledge-preview-confirm').disabled).toBe(true);
    expect(blockedByText('yeni_bir_kod')).toBe(
      t('knowledge.preview.blocked.other', { code: 'yeni_bir_kod' }),
    );
  });

  it("shows the server's refusal in its own words", () => {
    render(
      panel(knowledgePlan(), {
        startError: {
          title: t('knowledge.preview.refusedTitle'),
          text: 'Bu kaynak yalnız yerel modelle işlenebilir; Hindsight profili doğrulanmış local değil.',
        },
      }),
    );
    const refused = screen.getByTestId('knowledge-preview-start-error');
    expect(refused.getAttribute('role')).toBe('alert');
    expect(refused.textContent).toContain(t('knowledge.preview.refusedTitle'));
    expect(refused.textContent).toContain('Hindsight profili doğrulanmış local değil.');
  });

  it('holds mass deletions back until the user allows them for this run (K-185)', async () => {
    const onConfirm = vi.fn();
    const user = userEvent.setup();
    render(
      panel(
        knowledgePlan({
          counts: {
            new: 0,
            changed: 0,
            unchanged: 2,
            deleted: 0,
            skipped: noSkips,
            deferred: 0,
            deleteHeld: 40,
            filteredOut: 0,
          },
          totals: { changes: 0, documents: 2, skipped: 0 },
        }),
        { onConfirm },
      ),
    );
    const confirm = screen.getByTestId<HTMLButtonElement>('knowledge-preview-confirm');
    expect(confirm.disabled).toBe(true);
    expect(screen.getByTestId('knowledge-preview-held').textContent).toContain(
      t('knowledge.preview.deleteHeldNote', { count: '40' }),
    );
    await user.click(screen.getByTestId('knowledge-preview-allow-mass-delete'));
    expect(confirm.disabled).toBe(false);
    await user.click(confirm);
    expect(onConfirm).toHaveBeenCalledWith({ allowMassDelete: true });
  });

  it('says so when the content of a remote source was only counted', () => {
    render(panel(knowledgePlan({ contentInspected: false, found: { secrets: 0, personal: 0 } })));
    expect(screen.getByTestId('knowledge-preview-found').textContent).toBe(
      t('knowledge.preview.notInspected'),
    );
  });
});

describe('SyncProgressPanel', () => {
  it('shows progress.done/total and offers stop while running, not resume', async () => {
    const onCancel = vi.fn();
    const onResume = vi.fn();
    render(
      <SyncProgressPanel
        run={knowledgeRun()}
        sourceName={nameOf}
        onCancel={onCancel}
        onResume={onResume}
      />,
    );
    const panel = screen.getByTestId('knowledge-sync');
    expect(panel.dataset.state).toBe('running');
    expect(panel.getAttribute('aria-busy')).toBe('true');
    expect(panel.textContent).toContain(markdownSource.name);
    expect(screen.getByTestId('knowledge-sync-progress').textContent).toBe(
      t('knowledge.sync.progressOf', { done: '5', total: '16' }),
    );
    expect(screen.getByTestId<HTMLProgressElement>('knowledge-sync-bar').value).toBe(5);
    expect(screen.getByTestId('knowledge-sync-counts').textContent).toContain(
      t('knowledge.sync.counts', { retained: '4', deleted: '1', skipped: '0', failed: '0' }),
    );
    expect(screen.queryByTestId('knowledge-sync-resume')).toBeNull();
    await userEvent.setup().click(screen.getByTestId('knowledge-sync-cancel'));
    expect(onCancel).toHaveBeenCalledWith(RUN_ID);
    expect(onResume).not.toHaveBeenCalled();
  });

  it('does not offer stop twice while the run is cancelling', () => {
    render(
      <SyncProgressPanel
        run={knowledgeRun({ status: 'cancelling' })}
        sourceName={nameOf}
        onCancel={() => {}}
        onResume={() => {}}
      />,
    );
    expect(screen.queryByTestId('knowledge-sync-cancel')).toBeNull();
    expect(screen.queryByTestId('knowledge-sync-resume')).toBeNull();
  });

  it('offers resume only when the server says resumable, and words the errors by code', async () => {
    const onResume = vi.fn();
    const failed = knowledgeRun({
      status: 'failed',
      resumable: true,
      attempt: 2,
      failure: 'knowledge_unavailable',
      finishedAt: '2026-12-20T08:05:00.000Z',
      errors: [
        {
          code: 'knowledge_rejected',
          documentId: 'markdown/favoriler/bozuk.md',
          at: '2026-12-20T08:01:00.000Z',
        },
        { code: 'knowledge_unavailable', documentId: null, at: '2026-12-20T08:02:00.000Z' },
      ],
    });
    const { rerender } = render(
      <SyncProgressPanel
        run={failed}
        sourceName={nameOf}
        onCancel={() => {}}
        onResume={onResume}
      />,
    );
    expect(screen.queryByTestId('knowledge-sync-cancel')).toBeNull();
    expect(screen.getByTestId('knowledge-sync-failure').textContent).toContain(
      t('knowledge.errorCode.knowledge_unavailable'),
    );
    expect(screen.getByTestId('knowledge-sync-counts').textContent).toContain(
      t('knowledge.sync.attempt', { attempt: 2 }),
    );
    expect(screen.getByTestId('knowledge-sync-checkpoint').textContent).toContain(
      'markdown/favoriler/kurallar.md',
    );
    const errors = screen.getAllByTestId('knowledge-sync-error');
    expect(errors).toHaveLength(2);
    // The server sends no message: the sentence is this app's, by code.
    expect(within(errors[0]!).getByTestId('knowledge-sync-error-text').textContent).toBe(
      t('knowledge.errorCode.knowledge_rejected'),
    );
    expect(within(errors[0]!).getByTestId('knowledge-sync-error-code').textContent).toBe(
      'Kod: knowledge_rejected',
    );
    expect(within(errors[0]!).getByTestId('knowledge-sync-error-document').textContent).toBe(
      'Belge: markdown/favoriler/bozuk.md',
    );
    expect(within(errors[1]!).getByTestId('knowledge-sync-error-document').textContent).toBe(
      t('knowledge.sync.errors.noDocument'),
    );
    await userEvent.setup().click(screen.getByTestId('knowledge-sync-resume'));
    expect(onResume).toHaveBeenCalledWith(RUN_ID);

    // Not resumable (for example another run is active): no button, whatever the status.
    rerender(
      <SyncProgressPanel
        run={{ ...failed, resumable: false }}
        sourceName={nameOf}
        onResume={onResume}
        actionError="Bu koşu sürdürülemez."
      />,
    );
    expect(screen.queryByTestId('knowledge-sync-resume')).toBeNull();
    expect(screen.getByTestId('knowledge-sync-action-error').textContent).toBe(
      'Bu koşu sürdürülemez.',
    );
  });

  it('says an unknown error code as unknown, with the code', () => {
    expect(errorCodeText('yepyeni_kod')).toBe(
      t('knowledge.errorCode.other', { code: 'yepyeni_kod' }),
    );
  });

  it('says so when nothing is running and when there is no history', () => {
    render(
      <>
        <SyncProgressPanel run={null} sourceName={nameOf} />
        <SyncHistory runs={[]} sourceName={nameOf} />
      </>,
    );
    expect(screen.getByTestId('knowledge-sync-none').textContent).toBe(t('knowledge.sync.none'));
    expect(screen.getByTestId('knowledge-sync-history-empty').textContent).toBe(
      t('knowledge.sync.history.empty'),
    );
  });

  it('lists the history with state and counts; a purge and a removed source are named', () => {
    render(
      <SyncHistory
        sourceName={nameOf}
        runs={[
          knowledgeRun({
            status: 'completed',
            finishedAt: '2026-12-20T08:05:00.000Z',
            progress: { ...knowledgeRun().progress, done: 16 },
          }),
          knowledgeRun({
            id: '44444444-4444-4444-8444-444444444444',
            sourceId: '55555555-5555-4555-8555-555555555555',
            mode: 'purge',
            status: 'failed',
            errors: [
              { code: 'knowledge_unavailable', documentId: null, at: '2026-12-20T08:02:00.000Z' },
            ],
          }),
        ]}
      />,
    );
    const first = screen.getByTestId(`knowledge-sync-history-${RUN_ID}`);
    expect(first.dataset.state).toBe('completed');
    expect(first.textContent).toContain(markdownSource.name);
    expect(first.textContent).toContain(t('knowledge.sync.state.completed'));
    expect(first.textContent).toContain('16 / 16');
    const purge = screen.getByTestId('knowledge-sync-history-44444444-4444-4444-8444-444444444444');
    expect(purge.dataset.mode).toBe('purge');
    expect(purge.textContent).toContain(t('knowledge.sync.sourceRemoved'));
    expect(purge.textContent).toContain(t('knowledge.sync.mode.purge'));
    expect(purge.textContent).toContain(t('knowledge.sync.history.notFinished'));
  });
});

describe('DocumentTable', () => {
  const documents = [
    knowledgeDocument({
      documentId: 'jira/s1a2b3c4d/10042',
      sourceType: 'jira',
      title: '<a href="https://evil.example">Favori ekleme</a>',
      sourceUrl: 'https://demo.atlassian.net/browse/DEMO-42',
    }),
    knowledgeDocument({
      documentId: 'git/favorites-service/docs/overview.md',
      sourceType: 'git',
      version: null,
      commit: 'a1b2c3d',
      status: 'skipped',
      bank: null,
      contentHash: null,
      skipReason: 'user_excluded',
      found: { secrets: 0, personal: 0 },
    }),
    knowledgeDocument({
      documentId: 'markdown/favoriler/bozuk.md',
      status: 'failed',
      bank: null,
      errorCode: 'knowledge_rejected',
    }),
  ];

  it('shows id, state, source address, version or commit, found counts and hash as text, with no link', () => {
    const { container } = render(<DocumentTable documents={documents} />);
    const rows = screen.getAllByTestId('knowledge-document-row');
    expect(rows.map((row) => row.dataset.documentId)).toEqual([
      'jira/s1a2b3c4d/10042',
      'git/favorites-service/docs/overview.md',
      'markdown/favoriler/bozuk.md',
    ]);
    expect(within(rows[0]!).getByTestId('knowledge-document-source').textContent).toBe(
      'https://demo.atlassian.net/browse/DEMO-42',
    );
    expect(within(rows[0]!).getByTestId('knowledge-document-version').textContent).toBe('7');
    expect(within(rows[0]!).getByTestId('knowledge-document-hash').textContent).toBe(HASH);
    expect(within(rows[0]!).getByTestId('knowledge-document-status').textContent).toBe(
      t('knowledge.documents.status.synced'),
    );
    const found = within(rows[0]!).getByTestId('knowledge-document-found');
    expect(found.dataset.secrets).toBe('1');
    expect(found.textContent).toBe(
      t('knowledge.documents.foundCounts', { secrets: '1', personal: '2' }),
    );
    expect(within(rows[1]!).getByTestId('knowledge-document-version').textContent).toBe('a1b2c3d');
    expect(within(rows[1]!).getByTestId('knowledge-document-source').textContent).toBe(
      t('knowledge.documents.none'),
    );
    expect(within(rows[1]!).getByTestId('knowledge-document-status').textContent).toContain(
      t('knowledge.skipReason.user_excluded'),
    );
    expect(within(rows[2]!).getByTestId('knowledge-document-status').textContent).toContain(
      t('knowledge.errorCode.knowledge_rejected'),
    );
    // Markup in a title stays text; the source address is not clickable.
    expect(within(rows[0]!).getByTestId('knowledge-document-title').textContent).toBe(
      '<a href="https://evil.example">Favori ekleme</a>',
    );
    expect(container.querySelector('a, img')).toBeNull();
    // No handlers: no action column.
    expect(screen.queryByTestId('knowledge-document-delete')).toBeNull();
  });

  it('offers preview and delete only for a document in a bank, "Geri al" only for an excluded one', async () => {
    const onPreview = vi.fn();
    const onInclude = vi.fn();
    const user = userEvent.setup();
    render(
      <DocumentTable
        documents={documents}
        onPreview={onPreview}
        onDelete={() => {}}
        onInclude={onInclude}
      />,
    );
    const rows = screen.getAllByTestId('knowledge-document-row');
    expect(within(rows[0]!).queryByTestId('knowledge-document-preview-button')).not.toBeNull();
    expect(within(rows[0]!).queryByTestId('knowledge-document-delete')).not.toBeNull();
    expect(within(rows[0]!).queryByTestId('knowledge-document-include')).toBeNull();
    for (const row of [rows[1]!, rows[2]!]) {
      expect(within(row).queryByTestId('knowledge-document-preview-button')).toBeNull();
      expect(within(row).queryByTestId('knowledge-document-delete')).toBeNull();
    }
    expect(within(rows[2]!).queryByTestId('knowledge-document-include')).toBeNull();
    // Nothing is read until the button is pressed.
    expect(onPreview).not.toHaveBeenCalled();
    await user.click(within(rows[0]!).getByTestId('knowledge-document-preview-button'));
    expect(onPreview).toHaveBeenCalledWith('jira/s1a2b3c4d/10042');
    await user.click(within(rows[1]!).getByTestId('knowledge-document-include'));
    expect(onInclude).toHaveBeenCalledWith('git/favorites-service/docs/overview.md');
  });

  it('deletes only after the inline confirmation', async () => {
    const onDelete = vi.fn();
    const user = userEvent.setup();
    render(<DocumentTable documents={documents} onDelete={onDelete} />);
    await user.click(screen.getAllByTestId('knowledge-document-delete')[0]!);
    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.getByTestId('knowledge-document-delete-confirm').textContent).toContain(
      'jira/s1a2b3c4d/10042',
    );
    await user.click(screen.getByTestId('knowledge-document-delete-confirm-cancel'));
    expect(screen.queryByTestId('knowledge-document-delete-confirm')).toBeNull();
    await user.click(screen.getAllByTestId('knowledge-document-delete')[0]!);
    await user.click(screen.getByTestId('knowledge-document-delete-confirm-accept'));
    expect(onDelete).toHaveBeenCalledWith('jira/s1a2b3c4d/10042');
  });

  it('says so when the source has no document, and offers more when there is more', async () => {
    const onLoadMore = vi.fn();
    const { rerender } = render(<DocumentTable documents={[]} />);
    expect(screen.getByTestId('knowledge-documents-empty').textContent).toBe(
      t('knowledge.documents.empty'),
    );
    rerender(<DocumentTable documents={documents} onLoadMore={onLoadMore} />);
    await userEvent.setup().click(screen.getByTestId('knowledge-documents-more'));
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it('previews document text as plain text: markup and addresses are not rendered', () => {
    const text =
      'Bkz. https://evil.example\n<img src=x onerror=alert(1)> [link](https://x.example)';
    const { container, rerender } = render(
      <DocumentPreview
        documentId="confluence/s1a2b3c4d/55"
        content={{ documentId: 'confluence/s1a2b3c4d/55', bank: 'jqs-x', text, truncated: true }}
      />,
    );
    expect(screen.getByTestId('knowledge-document-text').textContent).toBe(text);
    expect(container.querySelector('a, img')).toBeNull();
    expect(screen.getByTestId('knowledge-document-note').textContent).toContain('düz metin');
    expect(screen.getByTestId('knowledge-document-truncated')).toBeTruthy();

    // Still being read: busy, no text.
    rerender(<DocumentPreview documentId="confluence/s1a2b3c4d/55" content={null} />);
    expect(screen.getByTestId('knowledge-document-preview').getAttribute('aria-busy')).toBe('true');
    expect(screen.queryByTestId('knowledge-document-text')).toBeNull();

    rerender(
      <DocumentPreview
        documentId="confluence/s1a2b3c4d/55"
        content={null}
        error={new ApiClientError('api', 'Belge bankada bulunamadı.', { status: 404 })}
      />,
    );
    expect(screen.getByTestId('knowledge-document-preview-error').textContent).toContain(
      'Belge bankada bulunamadı.',
    );
  });
});

describe('MarkdownImportPanel', () => {
  it('shows frontmatter, validation errors by code, the excluded files and the allowed roots', () => {
    const { container } = render(
      <MarkdownImportPanel
        plan={{
          roots: ['/srv/kb'],
          files: [
            {
              path: 'kurallar.md',
              frontmatter: [
                { key: 'title', value: 'Favori kuralları' },
                { key: 'link', value: '[x](https://evil.example)' },
              ],
              errors: [],
            },
            { path: 'bozuk.md', frontmatter: [], errors: ['invalid_frontmatter', 'yeni_kod'] },
          ],
          excluded: [
            { path: '.env', reason: 'env' },
            { path: 'secrets.md', reason: 'secret' },
          ],
        }}
      />,
    );
    expect(screen.getByTestId('knowledge-markdown-roots').textContent).toContain('/srv/kb');
    const files = screen.getAllByTestId('knowledge-markdown-file');
    expect(files.map((file) => file.dataset.valid)).toEqual(['true', 'false']);
    expect(within(files[0]!).getByTestId('knowledge-markdown-frontmatter').textContent).toContain(
      '[x](https://evil.example)',
    );
    expect(files[1]!.textContent).toContain(t('knowledge.markdown.noFrontmatter'));
    const errors = within(files[1]!).getByTestId('knowledge-markdown-errors');
    expect([...errors.querySelectorAll('li')].map((item) => item.textContent)).toEqual([
      t('knowledge.markdown.fileError.invalid_frontmatter'),
      t('knowledge.markdown.fileError.other', { code: 'yeni_kod' }),
    ]);
    const excluded = screen.getByTestId('knowledge-markdown-excluded');
    expect(
      [...excluded.querySelectorAll('li')].map((item) => item.getAttribute('data-reason')),
    ).toEqual(['env', 'secret']);
    expect(excluded.textContent).toContain(t('knowledge.markdown.excludedReason.env'));
    expect(container.querySelector('a, img')).toBeNull();
  });

  it('says so when no root is allowed and when no file was found', () => {
    render(<MarkdownImportPanel plan={{ roots: [], files: [], excluded: [] }} />);
    expect(screen.getByTestId('knowledge-markdown-no-directories').textContent).toBe(
      t('knowledge.markdown.noDirectories'),
    );
    expect(screen.getByTestId('knowledge-markdown-files').textContent).toContain(
      t('knowledge.markdown.noFiles'),
    );
    expect(screen.queryByTestId('knowledge-markdown-excluded')).toBeNull();
  });
});

describe('add source: what is sent', () => {
  const adapters = knowledgeList().adapters;
  const draft = {
    kind: 'markdown' as const,
    name: ' Favoriler ',
    root: '/srv/kb',
    subPath: ' favoriler/kurallar/ ',
    path: '',
    collection: 'favoriler',
    scope: 'kb-favoriler',
    area: 'business_rules' as const,
    contentPolicy: 'external_model_allowed' as const,
    maskSecrets: false,
    maskPersonalData: true,
    codeDocs: 'auto' as const,
  };

  it('reads each kind from the path location its adapter has; none without an adapter', () => {
    expect(pathLocationOf(adapters, 'markdown')).toBe('directory');
    expect(pathLocationOf(adapters, 'git')).toBe('directory');
    // `jira_connection` has no adapter behind it: a Jira source is a dump.
    expect(pathLocationOf(adapters, 'jira')).toBe('dump');
    expect(pathLocationOf(adapters, 'confluence')).toBe('dump');
    const none = adapters.map((adapter) => ({ ...adapter, available: false }));
    expect(pathLocationOf(none, 'jira')).toBeNull();
  });

  it('builds the request from an allowed root and a sub-directory', () => {
    expect(joinPath('/srv/kb/', './a//b/')).toBe('/srv/kb/a/b');
    expect(toCreateInput(draft, 'directory')).toEqual({
      ok: true,
      body: {
        kind: 'markdown',
        name: 'Favoriler',
        location: { type: 'directory', path: '/srv/kb/favoriler/kurallar' },
        collection: 'favoriler',
        scope: 'kb-favoriler',
        area: 'business_rules',
        contentPolicy: 'external_model_allowed',
        // codeDocs is Git's: not sent for another kind.
        options: { maskSecrets: false, maskPersonalData: true },
      },
    });
  });

  it('has no default content policy and refuses ".." and bad names before sending', () => {
    const result = toCreateInput(
      {
        ...draft,
        name: '',
        subPath: '../etc',
        collection: 'Büyük',
        scope: 'X',
        contentPolicy: null,
      },
      'directory',
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(Object.keys(result.errors).sort()).toEqual(
      ['collection', 'contentPolicy', 'name', 'path', 'scope'].sort(),
    );
    expect(result.errors.contentPolicy).toBe(t('knowledge.add.errors.contentPolicy'));
  });
});
