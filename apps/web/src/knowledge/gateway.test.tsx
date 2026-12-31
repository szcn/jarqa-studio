import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../api/client';
import { t } from '../i18n';
import { gitSource, knowledgeSource, SOURCE_ID } from '../test/knowledge';
import { activity } from '../test/knowledgeContext';
import {
  attachedBank,
  bankList,
  bankStates,
  citedDocument,
  gatewayDocument,
  gatewayStatus,
  GIT_DOC_ID,
  knowledgeSettings,
  recallResponse,
  reflectResponse,
  skillSetting,
} from '../test/knowledgeGateway';
import {
  defaultReflectBank,
  groupFacts,
  KnowledgeExplorer,
  type KnowledgeExplorerProps,
} from './Explorer';
import { GatewayStatusPanel } from './GatewayStatus';
import { filterReasonText, PRIVACY_MODES } from './labels';
import {
  BankAccessPanel,
  parseDomains,
  PrivacySettingsForm,
  settingsChanges,
  SkillPrivacyPanel,
} from './PrivacySettings';

const termCounts = { facts: 0, documents: 0, filtered: 0, terms: 4 };

const explorer = (over: Partial<KnowledgeExplorerProps> = {}): KnowledgeExplorerProps => ({
  status: gatewayStatus(),
  sources: [knowledgeSource(), gitSource()],
  banks: bankList().items,
  onSearch: vi.fn(),
  result: null,
  onReflect: vi.fn(),
  reflection: null,
  onOpenDocument: vi.fn(),
  openDocument: null,
  document: null,
  onCloseDocument: vi.fn(),
  ...over,
});

describe('Knowledge Explorer', () => {
  it('asks with the question and only the filters chosen (none chosen: every permitted one)', async () => {
    const user = userEvent.setup();
    const onSearch = vi.fn();
    render(<KnowledgeExplorer {...explorer({ onSearch })} />);
    expect(screen.getByTestId('knowledge-explorer-idle')).toBeTruthy();
    const search = screen.getByTestId('knowledge-explorer-search') as HTMLButtonElement;
    // Too short for the contract (min 2): nothing to ask yet.
    await user.type(screen.getByTestId('knowledge-explorer-question'), 'a');
    expect(search.disabled).toBe(true);
    await user.type(screen.getByTestId('knowledge-explorer-question'), 'bc{Enter}');
    expect(onSearch).toHaveBeenLastCalledWith({ question: 'abc' });

    await user.click(
      within(screen.getByTestId('knowledge-explorer-filters')).getByText(
        t('knowledge.explorer.filters'),
      ),
    );
    await user.click(screen.getByTestId('knowledge-explorer-areas-business_rules'));
    await user.click(screen.getByTestId(`knowledge-explorer-sources-${SOURCE_ID}`));
    await user.click(screen.getByTestId('knowledge-explorer-banks-jqs-code-fav-local'));
    await user.click(search);
    expect(onSearch).toHaveBeenLastCalledWith({
      question: 'abc',
      areas: ['business_rules'],
      sourceIds: [SOURCE_ID],
      banks: ['jqs-code-fav-local'],
    });
  });

  it('offers only active banks, and says when the banks could not be read', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <KnowledgeExplorer
        {...explorer({
          banks: bankList([
            ...bankList().items.slice(0, 1),
            { ...bankList().items[1]!, active: false },
          ]).items,
        })}
      />,
    );
    await user.click(screen.getByText(t('knowledge.explorer.filters')));
    expect(screen.getByTestId('knowledge-explorer-banks-jqs-kb-favoriler')).toBeTruthy();
    expect(screen.queryByTestId('knowledge-explorer-banks-jqs-code-fav-local')).toBeNull();
    rerender(<KnowledgeExplorer {...explorer({ banks: null })} />);
    expect(screen.getByTestId('knowledge-explorer-banks-unread')).toBeTruthy();
  });

  it('draws the documents an answer rests on, as plain text, with their facts and recency', () => {
    render(<KnowledgeExplorer {...explorer({ result: recallResponse() })} />);
    const result = screen.getByTestId('knowledge-explorer-result');
    expect(result.dataset.status).toBe('ok');
    expect(screen.getByTestId('knowledge-explorer-summary').textContent).toBe('2 belge · 3 bilgi');
    expect(screen.getByTestId('knowledge-explorer-applied-mode').dataset.value).toBe(
      'company_and_code_derived',
    );
    // Filtered counts by reason; `code_density` is "empty after the code blocks were removed".
    const filtered = screen.getByTestId('knowledge-explorer-filtered');
    expect(within(filtered).getAllByRole('listitem')).toHaveLength(1);
    expect(filtered.textContent).toContain(filterReasonText('code_density'));

    const [first, second] = screen.getAllByTestId('knowledge-explorer-document');
    expect(first!.dataset.label).toBe('K1');
    expect(within(first!).getByTestId('knowledge-explorer-document-title').textContent).toBe(
      'Favori kuralları',
    );
    expect(within(first!).getByTestId('knowledge-explorer-document-id').textContent).toContain(
      'markdown/favoriler/kurallar.md',
    );
    // The source address is text to read and copy: no link anywhere in the result.
    expect(within(first!).getByTestId('knowledge-explorer-source-url').textContent).toBe(
      'https://kb.example.test/favoriler/kurallar',
    );
    expect(screen.getByTestId('knowledge-explorer').querySelector('a')).toBeNull();
    expect(within(first!).getByTestId('knowledge-explorer-version').textContent).toBe('3');
    expect(within(first!).getByTestId('knowledge-explorer-section').textContent).toBe('Sınırlar');
    expect(
      within(first!).getByTestId('knowledge-explorer-updated').querySelector('time'),
    ).toBeTruthy();
    const facts = within(first!).getAllByTestId('knowledge-explorer-fact');
    expect(facts.map((fact) => fact.dataset.factId)).toEqual(['f-1']);
    expect(
      within(facts[0]!).getByTestId('knowledge-explorer-fact-text').hasAttribute('data-jira-text'),
    ).toBe(true);

    // A code-generated document is marked unverified, code-derived and unknown to Studio.
    expect(second!.dataset.verification).toBe('unverified');
    expect(within(second!).getByText(t('knowledge.explorer.codeDerived'))).toBeTruthy();
    expect(within(second!).getByTestId('knowledge-explorer-document-unknown')).toBeTruthy();
    // No address, no section: the lines are not drawn at all (never "yok").
    expect(within(second!).queryByTestId('knowledge-explorer-source-url')).toBeNull();
    expect(within(second!).queryByTestId('knowledge-explorer-section')).toBeNull();
    expect(second!.textContent).not.toContain(t('knowledge.explorer.sourceUrl'));
    expect(second!.textContent).not.toContain(t('knowledge.explorer.section'));
    // A fact with no cited document is shown apart, never as certain.
    const unsupported = screen.getByTestId('knowledge-explorer-unsupported');
    expect(within(unsupported).getAllByTestId('knowledge-explorer-fact')[0]!.dataset.factId).toBe(
      'f-3',
    );
    expect(unsupported.textContent).toContain(t('knowledge.explorer.unsupportedNote'));
  });

  it('does not warn "not in Studio’s table" for a document of an attached bank', () => {
    const unknown = citedDocument({ label: 'K1', bank: 'yedek-banka', known: false });
    const result = recallResponse({
      facts: [],
      documents: [unknown, citedDocument({ label: 'K2', bank: 'jqs-kb-favoriler', known: false })],
    });
    render(
      <KnowledgeExplorer
        {...explorer({ result, banks: [attachedBank('yedek-banka'), ...bankList().items] })}
      />,
    );
    const [attached, own] = screen.getAllByTestId('knowledge-explorer-document');
    // Loaded from a backup: Studio never wrote this bank, so its table has none of its documents.
    expect(attached!.dataset.bank).toBe('yedek-banka');
    expect(within(attached!).queryByTestId('knowledge-explorer-document-unknown')).toBeNull();
    expect(attached!.textContent).not.toContain(t('knowledge.explorer.unknownDocument'));
    // A bank Studio synchronised itself: a document missing from the table is still told.
    expect(within(own!).getByTestId('knowledge-explorer-document-unknown').textContent).toBe(
      'Studio’nun durum tablosunda yok',
    );
  });

  it('tells a time-out and an unreachable service in different words', () => {
    const timedOut = recallResponse({
      status: 'unavailable',
      facts: [],
      documents: [],
      banks: [
        {
          bank: 'jqs-kb-favoriler',
          status: 'timeout',
          code: 'knowledge_unavailable',
          durationMs: 30_000,
          hits: 0,
        },
      ],
    });
    const { rerender } = render(<KnowledgeExplorer {...explorer({ result: timedOut })} />);
    // The single asked bank ran out of time: the service was up.
    const slow = screen.getByTestId('knowledge-explorer-slow');
    expect(slow.dataset.kind).toBe('slow');
    expect(slow.textContent).toContain('tek banka daha çabuk yanıtlanır');
    expect(screen.getByTestId('knowledge-explorer').textContent).not.toContain('ulaşılamadı');
    expect(screen.getByTestId('knowledge-explorer').textContent).not.toContain('ulaşılamıyor');
    expect(screen.getByTestId('knowledge-explorer-status').textContent).toBe(
      t('knowledge.explorer.timedOutStatus'),
    );
    // Not asked at all because the time was up before its turn: slow too, not unreachable.
    rerender(
      <KnowledgeExplorer
        {...explorer({
          result: {
            ...timedOut,
            banks: [{ ...timedOut.banks[0]!, status: 'skipped', code: null }],
          },
        })}
      />,
    );
    expect(screen.getByTestId('knowledge-explorer-slow').dataset.kind).toBe('slow');
    // The bank failed outright (no connection): only now "Hindsight’a ulaşılamadı".
    rerender(
      <KnowledgeExplorer
        {...explorer({
          result: { ...timedOut, banks: [{ ...timedOut.banks[0]!, status: 'failed' }] },
        })}
      />,
    );
    const down = screen.getByTestId('knowledge-explorer-slow');
    expect(down.dataset.kind).toBe('unreachable');
    expect(down.textContent).toContain(t('knowledge.explorer.unreachableBody'));
    expect(down.textContent).not.toContain('tek banka daha çabuk yanıtlanır');
    expect(screen.getByTestId('knowledge-explorer-status').textContent).toContain(
      'Hindsight’a ulaşılamadı',
    );
    // No bank could even be listed: unreachable.
    rerender(<KnowledgeExplorer {...explorer({ result: { ...timedOut, banks: [] } })} />);
    expect(screen.getByTestId('knowledge-explorer-slow').dataset.kind).toBe('unreachable');
    // The client's own deadline on a search: the same time-out words.
    rerender(
      <KnowledgeExplorer {...explorer({ searchError: new ApiClientError('timeout', 'x') })} />,
    );
    expect(screen.getByTestId('knowledge-explorer-slow').textContent).toContain(
      'tek banka daha çabuk yanıtlanır',
    );
  });

  it('groups facts under the labels of cited documents and picks the bank with most hits', () => {
    const { byLabel, unsupported } = groupFacts(recallResponse());
    expect(byLabel.get('K1')!.map((fact) => fact.id)).toEqual(['f-1']);
    expect(byLabel.get('K2')!.map((fact) => fact.id)).toEqual(['f-2']);
    expect(unsupported.map((fact) => fact.id)).toEqual(['f-3']);
    expect(defaultReflectBank(recallResponse())).toBe('jqs-code-fav-local');
    expect(
      defaultReflectBank(
        recallResponse({
          banks: [
            {
              bank: 'jqs-code-fav-local',
              status: 'failed',
              code: 'knowledge_unavailable',
              durationMs: 1,
              hits: 0,
            },
          ],
          applied: { ...recallResponse().applied, banks: ['jqs-kb-favoriler'] },
        }),
      ),
    ).toBe('jqs-kb-favoriler');
  });

  it('says each answer status in words; no synthesis is offered when nothing may be asked', () => {
    const { rerender } = render(
      <KnowledgeExplorer
        {...explorer({ result: recallResponse({ status: 'empty', facts: [], documents: [] }) })}
      />,
    );
    expect(screen.getByTestId('knowledge-explorer-status').textContent).toBe(
      t('knowledge.explorer.status.empty'),
    );
    expect(screen.queryByTestId('knowledge-explorer-documents')).toBeNull();
    for (const status of ['unavailable', 'denied', 'disabled'] as const) {
      rerender(
        <KnowledgeExplorer
          {...explorer({
            // No bank was asked (an unreachable service has no bank to list).
            result: recallResponse({ status, facts: [], documents: [], banks: [] }),
          })}
        />,
      );
      expect(screen.getByTestId('knowledge-explorer-status').textContent).toBe(
        t(`knowledge.explorer.status.${status}`),
      );
      expect(screen.queryByTestId('knowledge-explorer-synthesis')).toBeNull();
    }
    rerender(
      <KnowledgeExplorer
        {...explorer({
          result: recallResponse({
            status: 'partial',
            banks: [
              { bank: 'jqs-kb-favoriler', status: 'ok', code: null, durationMs: 1, hits: 1 },
              {
                bank: 'jqs-code-fav-local',
                status: 'timeout',
                code: null,
                durationMs: 10_000,
                hits: 0,
              },
            ],
          }),
        })}
      />,
    );
    expect(screen.getByTestId('knowledge-explorer-failed-banks').textContent).toContain(
      'jqs-code-fav-local',
    );
  });

  it('opens a document on the click only, and draws its text as plain text', async () => {
    const user = userEvent.setup();
    const onOpenDocument = vi.fn();
    const { rerender } = render(
      <KnowledgeExplorer {...explorer({ result: recallResponse(), onOpenDocument })} />,
    );
    expect(screen.queryByTestId('knowledge-document-preview')).toBeNull();
    await user.click(screen.getAllByTestId('knowledge-explorer-open')[1]!);
    expect(onOpenDocument).toHaveBeenCalledWith({
      bank: 'jqs-code-fav-local',
      documentId: GIT_DOC_ID,
    });

    const ref = { bank: 'jqs-kb-favoriler', documentId: citedDocument().documentId };
    rerender(
      <KnowledgeExplorer
        {...explorer({ result: recallResponse(), openDocument: ref, document: null })}
      />,
    );
    expect(screen.getByTestId('knowledge-document-preview').getAttribute('aria-busy')).toBe('true');
    rerender(
      <KnowledgeExplorer
        {...explorer({ result: recallResponse(), openDocument: ref, document: gatewayDocument() })}
      />,
    );
    const text = screen.getByTestId('knowledge-document-text');
    expect(text.textContent).toBe('parola: hunter2\n# Favori kuralları');
    expect(text.querySelector('h1')).toBeNull();
    rerender(
      <KnowledgeExplorer
        {...explorer({
          result: recallResponse(),
          openDocument: ref,
          documentError: new ApiClientError('api', 'yok', { status: 404, code: 'not_found' }),
        })}
      />,
    );
    expect(screen.getByTestId('knowledge-document-preview-error').textContent).toContain(
      t('knowledge.documents.previewError'),
    );
  });

  it('asks before a synthesis, then draws it as derived with its documents', async () => {
    const user = userEvent.setup();
    const onReflect = vi.fn();
    const { rerender } = render(
      <KnowledgeExplorer {...explorer({ result: recallResponse(), onReflect })} />,
    );
    await user.click(screen.getByTestId('knowledge-explorer-synth'));
    expect(onReflect).not.toHaveBeenCalled();
    const confirm = screen.getByTestId('knowledge-explorer-synth-confirm');
    expect(confirm.textContent).toContain('jqs-code-fav-local');
    await user.click(
      within(confirm).getByRole('button', { name: t('knowledge.explorer.synthConfirm') }),
    );
    expect(onReflect).toHaveBeenCalledWith('jqs-code-fav-local');

    rerender(
      <KnowledgeExplorer
        {...explorer({ result: recallResponse(), onReflect, reflection: reflectResponse() })}
      />,
    );
    const synth = screen.getByTestId('knowledge-explorer-synth-result');
    expect(within(synth).getByTestId('knowledge-explorer-synth-text').textContent).toContain('500');
    expect(synth.textContent).toContain(t('knowledge.explorer.verification.derived'));
    expect(synth.textContent).toContain(t('knowledge.explorer.synthNote'));
    rerender(
      <KnowledgeExplorer
        {...explorer({
          result: recallResponse(),
          reflection: reflectResponse({ status: 'refused', text: null, documents: [] }),
        })}
      />,
    );
    expect(screen.getByTestId('knowledge-explorer-synthesis').dataset.state).toBe('refused');
    expect(screen.queryByTestId('knowledge-explorer-synth-text')).toBeNull();
  });

  it('tells loading, a failed search, Company Knowledge off and Hindsight down apart', () => {
    const { rerender } = render(<KnowledgeExplorer {...explorer({ searching: true })} />);
    expect(screen.getByTestId('knowledge-explorer-loading')).toBeTruthy();
    rerender(
      <KnowledgeExplorer
        {...explorer({
          searchError: new ApiClientError('api', 'Soru çok kısa', {
            status: 400,
            code: 'bad_request',
            serverCode: 'bad_request',
          }),
        })}
      />,
    );
    expect(screen.getByTestId('knowledge-explorer-error-text').textContent).toContain(
      'Soru çok kısa',
    );
    rerender(
      <KnowledgeExplorer
        {...explorer({ status: gatewayStatus({ available: false, health: 'down' }) })}
      />,
    );
    expect(screen.getByTestId('knowledge-explorer-unavailable')).toBeTruthy();
    expect(screen.getByTestId('knowledge-explorer-form')).toBeTruthy();

    const onOpenSettings = vi.fn();
    rerender(<KnowledgeExplorer {...explorer({ knowledgeOff: true, onOpenSettings })} />);
    expect(screen.getByTestId('knowledge-explorer-off').textContent).toContain(
      t('knowledge.explorer.disabledTitle'),
    );
    expect(screen.queryByTestId('knowledge-explorer-form')).toBeNull();
    screen.getByTestId('knowledge-explorer-open-settings').click();
    expect(onOpenSettings).toHaveBeenCalled();

    rerender(<KnowledgeExplorer {...explorer({ disabled: true })} />);
    expect(
      (screen.getByTestId('knowledge-explorer-question') as HTMLTextAreaElement).disabled,
    ).toBe(true);
    expect((screen.getByTestId('knowledge-explorer-search') as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
});

describe('Knowledge Explorer: a slow recall (real median 20–30 s)', () => {
  it('shows the time passed against the server’s limit, and Cancel stops it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const onCancelSearch = vi.fn();
      const startedAt = Date.now();
      render(
        <KnowledgeExplorer
          {...explorer({
            searching: true,
            searchStartedAt: startedAt,
            onCancelSearch,
            recallLimitMs: 30_000,
          })}
        />,
      );
      const progress = screen.getByTestId('knowledge-explorer-progress');
      expect(progress.getAttribute('role')).toBe('status');
      expect(screen.getByTestId('knowledge-explorer-progress-elapsed').textContent).toBe(
        '0 / 30 sn',
      );
      expect(progress.textContent).toContain('30 sn bekler');
      await vi.advanceTimersByTimeAsync(12_000);
      expect(screen.getByTestId('knowledge-explorer-progress-elapsed').textContent).toBe(
        '12 / 30 sn',
      );
      await vi.advanceTimersByTimeAsync(20_000);
      // Past the limit the counter stops at the limit and says the server's answer is awaited.
      expect(screen.getByTestId('knowledge-explorer-progress-elapsed').textContent).toBe(
        '30 / 30 sn',
      );
      expect(progress.textContent).toContain(t('knowledge.explorer.overLimit'));
      screen.getByTestId('knowledge-explorer-progress-cancel').click();
      expect(onCancelSearch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the query’s real stages next to the time passed; none until one arrives', () => {
    const props = explorer({ searching: true, searchStartedAt: Date.now(), recallLimitMs: 30_000 });
    const { rerender } = render(<KnowledgeExplorer {...props} />);
    // No stage yet: the time passed alone (nothing is invented).
    expect(screen.getByTestId('knowledge-explorer-progress-elapsed')).toBeTruthy();
    expect(screen.queryByTestId('knowledge-explorer-progress-stages')).toBeNull();
    rerender(
      <KnowledgeExplorer
        {...props}
        searchStages={[
          activity({
            stage: 'permission_filtering',
            status: 'completed',
            code: 'banks',
            counts: { facts: 0, documents: 1, filtered: 0 },
          }),
          activity({ stage: 'domain_identification', status: 'completed', counts: termCounts }),
          activity({ stage: 'technical_docs', status: 'started', code: null, counts: null }),
        ]}
      />,
    );
    const items = within(screen.getByTestId('knowledge-explorer-progress-stages')).getAllByTestId(
      'knowledge-explorer-progress-stages-item',
    );
    expect(items.map((item) => [item.dataset.stage, item.dataset.status])).toEqual([
      ['permission_filtering', 'completed'],
      ['domain_identification', 'completed'],
      ['technical_docs', 'started'],
    ]);
    expect(items[0]!.textContent).toContain(t('knowledgeContext.stage.permission_filtering'));
    // `domain_identification` counts terms (its documents are 0): "terim N".
    expect(items[1]!.textContent).toContain('terim 4');
    expect(items[1]!.textContent).not.toContain('belge 0');
    expect(items[2]!.textContent).toContain(t('knowledgeContext.stageStatus.started'));
    expect(screen.getByTestId('knowledge-explorer-progress-elapsed')).toBeTruthy();
  });

  it('says a cancelled search, and "slow or unreachable" on a timeout, a 503 or a dead recall', async () => {
    const user = userEvent.setup();
    const onRetrySearch = vi.fn();
    const { rerender } = render(
      <KnowledgeExplorer
        {...explorer({
          searchCancelled: true,
          searchStages: [
            activity({ stage: 'technical_docs', status: 'skipped', code: 'cancelled' }),
          ],
        })}
      />,
    );
    expect(screen.getByTestId('knowledge-explorer-cancelled').textContent).toContain(
      t('knowledge.explorer.cancelled'),
    );
    // The stage the server gave up on is "cancelled", never "unavailable".
    const stopped = screen.getByTestId('knowledge-explorer-cancelled-stages-item');
    expect(stopped.dataset.code).toBe('cancelled');
    expect(stopped.textContent).toContain(t('knowledgeContext.stageStatus.cancelled'));
    expect(screen.queryByTestId('knowledge-explorer-slow')).toBeNull();
    expect(screen.queryByTestId('knowledge-explorer-result')).toBeNull();
    rerender(
      <KnowledgeExplorer
        {...explorer({ searchError: new ApiClientError('timeout', 'x'), onRetrySearch })}
      />,
    );
    const slow = screen.getByTestId('knowledge-explorer-slow');
    expect(slow.dataset.kind).toBe('slow');
    expect(slow.textContent).toContain(t('knowledge.explorer.searchSlowTitle'));
    expect(screen.queryByTestId('knowledge-explorer-error')).toBeNull();
    await user.click(screen.getByTestId('knowledge-explorer-slow-retry'));
    expect(onRetrySearch).toHaveBeenCalledTimes(1);
    rerender(
      <KnowledgeExplorer
        {...explorer({
          searchError: new ApiClientError('api', 'ulaşılamadı', {
            status: 503,
            serverCode: 'knowledge_unavailable',
          }),
        })}
      />,
    );
    expect(screen.getByTestId('knowledge-explorer-slow').dataset.kind).toBe('unreachable');
    // A recall whose every bank ran out of time: the answer is drawn with the notice above it.
    const timedOut = recallResponse({
      status: 'unavailable',
      facts: [],
      documents: [],
      banks: [
        { bank: 'jqs-kb-favoriler', status: 'timeout', code: null, durationMs: 30_000, hits: 0 },
      ],
    });
    rerender(<KnowledgeExplorer {...explorer({ result: timedOut })} />);
    expect(screen.getByTestId('knowledge-explorer-slow').dataset.kind).toBe('slow');
    expect(screen.getByTestId('knowledge-explorer-result').dataset.status).toBe('unavailable');
    rerender(
      <KnowledgeExplorer
        {...explorer({
          result: { ...timedOut, banks: [{ ...timedOut.banks[0]!, status: 'failed' }] },
        })}
      />,
    );
    expect(screen.getByTestId('knowledge-explorer-slow').dataset.kind).toBe('unreachable');
  });

  it('K-423: shows what the banks that answered found while the others are still searched', () => {
    const whole = recallResponse();
    const soFar = recallResponse({
      status: 'partial',
      banks: whole.banks.slice(0, 1),
      applied: { ...whole.applied, banks: ['a', 'b', 'c'] },
    });
    const props = explorer({ searching: true, searchStartedAt: Date.now(), result: soFar });
    const { rerender } = render(<KnowledgeExplorer {...props} />);
    // The counter goes on; under it, the parts that came, with no end of their own yet.
    expect(screen.getByTestId('knowledge-explorer-progress')).toBeTruthy();
    const panel = screen.getByTestId('knowledge-explorer-so-far');
    expect(within(panel).getByTestId('knowledge-explorer-status').textContent).toContain(
      '1 / 3 banka yanıt verdi, kalanlar aranıyor',
    );
    expect(screen.getAllByTestId('knowledge-explorer-document').length).toBeGreaterThan(0);
    expect(screen.queryByTestId('knowledge-explorer-result')).toBeNull();
    expect(screen.queryByTestId('knowledge-explorer-ask-rest')).toBeNull();
    expect(screen.queryByTestId('knowledge-explorer-synth')).toBeNull();
    // Nothing yet: the counter alone.
    rerender(<KnowledgeExplorer {...props} result={null} />);
    expect(screen.queryByTestId('knowledge-explorer-so-far')).toBeNull();
    // The whole answer: the usual panel, no count of banks when all of them answered.
    rerender(<KnowledgeExplorer {...explorer({ result: whole })} />);
    expect(screen.getByTestId('knowledge-explorer-result')).toBeTruthy();
    expect(screen.queryByTestId('knowledge-explorer-answered')).toBeNull();
  });

  it('K-423: at the time limit says how many banks answered, which were not asked, and asks only those', async () => {
    const user = userEvent.setup();
    const onRetrySearch = vi.fn();
    const whole = recallResponse();
    const row = whole.banks[0]!;
    const partial = recallResponse({
      status: 'partial',
      applied: { ...whole.applied, banks: ['a', 'b', 'c', 'd'] },
      banks: [
        { ...row, bank: 'a', status: 'ok' },
        { ...row, bank: 'b', status: 'cached' },
        { ...row, bank: 'c', status: 'timeout', code: 'knowledge_unavailable', hits: 0 },
        { ...row, bank: 'd', status: 'skipped', code: null, hits: 0 },
      ],
    });
    const { rerender } = render(
      <KnowledgeExplorer {...explorer({ result: partial, onRetrySearch })} />,
    );
    expect(screen.getByTestId('knowledge-explorer-answered').textContent).toBe(
      '2 / 4 banka yanıt verdi',
    );
    expect(screen.getByTestId('knowledge-explorer-failed-banks').textContent).toContain('c');
    expect(screen.getByTestId('knowledge-explorer-unasked-banks').textContent).toBe(
      'Süre yetmediği için sorulmayan bankalar: d',
    );
    // An answer that brought something is no "slow" notice.
    expect(screen.queryByTestId('knowledge-explorer-slow')).toBeNull();
    await user.click(screen.getByTestId('knowledge-explorer-ask-rest'));
    expect(onRetrySearch).toHaveBeenCalledTimes(1);

    // Stopped by the person, or broken off: what was found stays under the notice.
    rerender(
      <KnowledgeExplorer
        {...explorer({ searchCancelled: true, result: partial, onRetrySearch })}
      />,
    );
    expect(screen.getByTestId('knowledge-explorer-cancelled')).toBeTruthy();
    expect(screen.getAllByTestId('knowledge-explorer-document').length).toBeGreaterThan(0);
    expect(screen.getByTestId('knowledge-explorer-ask-rest')).toBeTruthy();
    rerender(
      <KnowledgeExplorer
        {...explorer({
          searchError: new ApiClientError('network', 'x'),
          result: partial,
          onRetrySearch,
        })}
      />,
    );
    expect(screen.getByTestId('knowledge-explorer-slow').dataset.kind).toBe('unreachable');
    expect(screen.getAllByTestId('knowledge-explorer-document').length).toBeGreaterThan(0);
    // One way to ask again on screen, not two.
    expect(screen.getByTestId('knowledge-explorer-slow-retry')).toBeTruthy();
    expect(screen.queryByTestId('knowledge-explorer-ask-rest')).toBeNull();
  });

  it('gives a synthesis the same progress, Cancel, and slow state', async () => {
    const user = userEvent.setup();
    const onCancelReflect = vi.fn();
    const onReflect = vi.fn();
    const { rerender } = render(
      <KnowledgeExplorer
        {...explorer({
          result: recallResponse(),
          onReflect,
          reflecting: true,
          reflectStartedAt: Date.now(),
          reflectLimitMs: 120_000,
          onCancelReflect,
        })}
      />,
    );
    expect(screen.getByTestId('knowledge-explorer-synth-loading-elapsed').textContent).toBe(
      '0 / 120 sn',
    );
    await user.click(screen.getByTestId('knowledge-explorer-synth-loading-cancel'));
    expect(onCancelReflect).toHaveBeenCalled();
    rerender(
      <KnowledgeExplorer
        {...explorer({ result: recallResponse(), onReflect, reflectCancelled: true })}
      />,
    );
    expect(screen.getByTestId('knowledge-explorer-synth-cancelled')).toBeTruthy();
    // Asked once (confirmed), then timed out: "slow", and Retry asks the same bank again.
    await user.click(screen.getByTestId('knowledge-explorer-synth'));
    await user.click(
      within(screen.getByTestId('knowledge-explorer-synth-confirm')).getByRole('button', {
        name: t('knowledge.explorer.synthConfirm'),
      }),
    );
    expect(onReflect).toHaveBeenCalledTimes(1);
    rerender(
      <KnowledgeExplorer
        {...explorer({
          result: recallResponse(),
          onReflect,
          reflectError: new ApiClientError('timeout', 'x'),
        })}
      />,
    );
    expect(screen.getByTestId('knowledge-explorer-synth-slow').dataset.kind).toBe('slow');
    await user.click(screen.getByTestId('knowledge-explorer-synth-slow-retry'));
    expect(onReflect).toHaveBeenCalledTimes(2);
    expect(onReflect.mock.calls[1]).toEqual(onReflect.mock.calls[0]);
    rerender(
      <KnowledgeExplorer
        {...explorer({
          result: recallResponse(),
          onReflect,
          reflection: reflectResponse({ status: 'llm_busy', text: null, documents: [] }),
        })}
      />,
    );
    expect(screen.getByTestId('knowledge-explorer-synth-slow').dataset.kind).toBe('slow');
  });

  it('K-376: an installation without a language model says so; it is not shown as an outage', () => {
    const { container } = render(
      <KnowledgeExplorer
        {...explorer({
          result: recallResponse(),
          reflection: reflectResponse({ status: 'no_llm', text: null, documents: [] }),
        })}
      />,
    );
    expect(container.textContent).toContain(t('knowledge.explorer.synthStatus.no_llm'));
    expect(screen.queryByTestId('knowledge-explorer-synth-slow')).toBeNull();
  });
});

describe('knowledge settings (FAZ 7.4)', () => {
  const settings = knowledgeSettings();

  it('sends only what changed; parses the domains', () => {
    expect(settingsChanges(settings, settings)).toEqual({});
    expect(
      settingsChanges(settings, {
        ...settings,
        privacyMode: 'full_local',
        banks: ['jqs-kb-favoriler'],
      }),
    ).toEqual({ privacyMode: 'full_local', banks: ['jqs-kb-favoriler'] });
    // Order does not make a change.
    const two = { ...settings, areas: ['architecture', 'business_rules'] as const };
    expect(
      settingsChanges(
        { ...two, areas: [...two.areas] },
        { ...two, areas: ['business_rules', 'architecture'] },
      ),
    ).toEqual({});
    expect(parseDomains(' favorites, ilan ,, favorites ')).toEqual(['favorites', 'ilan']);
  });

  it('offers the three modes with descriptions, the default marked, and saves the change', async () => {
    const user = userEvent.setup();
    const onDraftChange = vi.fn();
    const onSave = vi.fn();
    const { rerender } = render(
      <PrivacySettingsForm
        settings={settings}
        draft={settings}
        onDraftChange={onDraftChange}
        onSave={onSave}
        onReset={vi.fn()}
        sources={[knowledgeSource()]}
        bankIds={['jqs-kb-favoriler']}
      />,
    );
    const privacy = screen.getByTestId('knowledge-settings-privacy');
    expect(privacy.dataset.value).toBe('company_and_code_derived');
    for (const mode of PRIVACY_MODES) {
      const radio = screen.getByTestId(`knowledge-settings-mode-${mode}`) as HTMLInputElement;
      expect(radio.checked).toBe(mode === 'company_and_code_derived');
      expect(radio.closest('label')!.textContent).toContain(
        t(`knowledge.settings.privacyModeBody.${mode}`),
      );
    }
    expect(
      screen.getByTestId('knowledge-settings-mode-company_and_code_derived').closest('label')!
        .textContent,
    ).toContain(t('knowledge.settings.privacyDefault'));
    // The code-derived mark and the code block note.
    expect(screen.getByTestId('knowledge-code-derived-active')).toBeTruthy();
    expect(screen.getByTestId('knowledge-settings-strip-note')).toBeTruthy();
    expect((screen.getByTestId('knowledge-settings-save') as HTMLButtonElement).disabled).toBe(
      true,
    );

    await user.click(screen.getByTestId('knowledge-settings-mode-full_local'));
    expect(onDraftChange).toHaveBeenLastCalledWith({ ...settings, privacyMode: 'full_local' });
    const draft = { ...settings, privacyMode: 'full_local' as const, sourceIds: [SOURCE_ID] };
    rerender(
      <PrivacySettingsForm
        settings={settings}
        draft={draft}
        onDraftChange={onDraftChange}
        onSave={onSave}
        onReset={vi.fn()}
        sources={[knowledgeSource()]}
        bankIds={['jqs-kb-favoriler']}
        saveError={'Bilgi ayarı kaydedilemedi\nİstek reddedildi'}
      />,
    );
    expect(screen.queryByTestId('knowledge-code-derived-active')).toBeNull();
    expect(screen.getByTestId('knowledge-settings-save-error').textContent).toContain('reddedildi');
    await user.click(screen.getByTestId('knowledge-settings-save'));
    expect(onSave).toHaveBeenCalledWith({ privacyMode: 'full_local', sourceIds: [SOURCE_ID] });
  });

  it('refuses more than 20 domains before sending', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    function Harness() {
      return (
        <PrivacySettingsForm
          settings={settings}
          draft={{ ...settings, enabled: false }}
          onDraftChange={vi.fn()}
          onSave={onSave}
          onReset={vi.fn()}
          sources={[]}
          bankIds={[]}
        />
      );
    }
    render(<Harness />);
    const input = screen.getByTestId('knowledge-settings-domains');
    await user.type(input, Array.from({ length: 21 }, (_, index) => `d${index}`).join(','));
    expect(screen.getByText(t('knowledge.settings.domainsTooMany'))).toBeTruthy();
    expect((screen.getByTestId('knowledge-settings-save') as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it('shows each bank’s access to agents in the chosen mode, as the server says it', () => {
    const { rerender } = render(
      <BankAccessPanel
        mode="company_and_code_derived"
        savedMode="company_and_code_derived"
        list={bankList()}
      />,
    );
    const panel = screen.getByTestId('knowledge-settings-bank-access');
    expect(panel.dataset.preview).toBe('false');
    expect(screen.queryByTestId('knowledge-settings-banks-preview')).toBeNull();
    const rows = screen.getAllByTestId('knowledge-settings-bank');
    expect(rows.map((row) => [row.dataset.bank, row.dataset.access])).toEqual([
      ['jqs-kb-favoriler', 'allowed'],
      ['jqs-code-fav-local', 'code_derived_only'],
    ]);
    expect(rows[1]!.textContent).toContain(t('knowledge.settings.access.code_derived_only'));
    // A mode chosen, not saved: the table is that mode's preview, and says so.
    rerender(
      <BankAccessPanel
        mode="full_local"
        savedMode="company_and_code_derived"
        list={bankList(
          [
            {
              ...bankList().items[0]!,
              origin: 'attached',
              documentCount: null,
              agentAccess: 'denied',
              active: true,
            },
          ],
          { attachedPatterns: ['other-*'], privacyMode: 'full_local' },
        )}
      />,
    );
    expect(panel.dataset.mode).toBe('full_local');
    expect(panel.dataset.preview).toBe('true');
    expect(screen.getByTestId('knowledge-settings-banks-preview').textContent).toContain(
      t('knowledge.settings.privacyMode.full_local'),
    );
    expect(screen.getByTestId('knowledge-settings-bank').dataset.access).toBe('denied');
    expect(screen.getByTestId('knowledge-settings-bank').textContent).toContain(
      t('knowledge.settings.unknownCount'),
    );
    expect(screen.getByTestId('knowledge-settings-attached').textContent).toContain('other-*');
    rerender(
      <BankAccessPanel
        mode="full_local"
        savedMode="full_local"
        list={undefined}
        error={new ApiClientError('http', 'Not Found', { status: 404 })}
      />,
    );
    expect(screen.getByTestId('knowledge-settings-banks-error')).toBeTruthy();
  });

  it('changes a skill’s mode, and tells a refusal', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const { rerender } = render(
      <SkillPrivacyPanel
        items={[skillSetting(), skillSetting({ skill: 'kod-testi', privacyMode: 'full_local' })]}
        onChange={onChange}
      />,
    );
    const rows = screen.getAllByTestId('knowledge-settings-skill');
    expect(rows.map((row) => row.dataset.mode)).toEqual(['none', 'full_local']);
    await user.click(within(rows[0]!).getByRole('combobox'));
    await user.click(
      await screen.findByRole('option', { name: t('knowledge.settings.privacyMode.full_local') }),
    );
    expect(onChange).toHaveBeenCalledWith('favori-testi', 'full_local');
    rerender(
      <SkillPrivacyPanel items={[]} onChange={onChange} actionError="Skill kipi kaydedilemedi" />,
    );
    expect(screen.getByTestId('knowledge-settings-skills-empty')).toBeTruthy();
    expect(screen.getByTestId('knowledge-settings-skill-error')).toBeTruthy();
  });

  it('lists every skill the server names, those that chose no mode as "none" (K-243)', () => {
    render(
      <SkillPrivacyPanel
        items={[
          skillSetting({ skill: 'form-validation', privacyMode: 'full_local' }),
          skillSetting({ skill: 'api-contract', privacyMode: null, updatedAt: null }),
        ]}
        onChange={vi.fn()}
      />,
    );
    const rows = screen.getAllByTestId('knowledge-settings-skill');
    expect(rows.map((row) => [row.dataset.skill, row.dataset.mode])).toEqual([
      ['api-contract', 'none'],
      ['form-validation', 'full_local'],
    ]);
    // A skill that never chose has no "updated" time.
    expect(within(rows[0]!).queryByRole('time')).toBeNull();
    expect(rows[1]!.querySelector('time')).not.toBeNull();
  });
});

describe('gateway status in the overview (FAZ 7.4)', () => {
  it('shows availability, the local model, processing, banks, default mode and limits', () => {
    // "Kullanılabilir" needs the keyed check's answer (B2); see `overviewTruth.test.tsx`.
    render(<GatewayStatusPanel status={gatewayStatus()} bankStates={bankStates()} />);
    expect(screen.getByTestId('knowledge-gateway').dataset.state).toBe('available');
    expect(screen.getByTestId('knowledge-gateway-local').textContent).toContain(
      t('knowledge.overview.localVerified'),
    );
    const processing = screen.getByTestId('knowledge-gateway-processing');
    expect(processing.textContent).toContain('2 kaynak · 2 etkin');
    expect(processing.querySelector('[data-failed="1"]')).toBeTruthy();
    expect(screen.getByTestId('knowledge-gateway-banks').textContent).toBe('2');
    expect(screen.getByTestId('knowledge-gateway-mode').textContent).toBe(
      t('knowledge.settings.privacyMode.company_and_code_derived'),
    );
    expect(screen.getByTestId('knowledge-gateway-limits').textContent).toContain('8');
  });

  it('K-317: says code documents are written by Claude when code may go to Claude', () => {
    const { rerender } = render(<GatewayStatusPanel status={gatewayStatus()} />);
    expect(screen.getByTestId('knowledge-gateway-local-note').textContent).toBe(
      t('knowledge.overview.localNote'),
    );
    rerender(
      <GatewayStatusPanel
        status={gatewayStatus({
          profile: 'subscription',
          profileVerifiedLocal: false,
          codePolicy: { external: true, generator: 'claude', model: 'sonnet' },
        })}
      />,
    );
    expect(screen.getByTestId('knowledge-gateway-local').textContent).toContain(
      t('knowledge.overview.localNotVerified'),
    );
    const note = screen.getByTestId('knowledge-gateway-local-note').textContent ?? '';
    expect(note).toBe(t('knowledge.overview.codeExternalNote.claude'));
    expect(note).toContain('Kod belgeleri Claude ile üretiliyor (sahibi kararı K-317)');
    rerender(
      <GatewayStatusPanel
        status={gatewayStatus({
          codePolicy: { external: true, generator: 'ollama', model: 'gemma3:12b' },
        })}
      />,
    );
    expect(screen.getByTestId('knowledge-gateway-local-note').textContent).toBe(
      t('knowledge.overview.codeExternalNote.ollama'),
    );
  });

  it('says knowledge is unavailable, off, or not read', () => {
    const { rerender } = render(
      <GatewayStatusPanel
        status={gatewayStatus({
          available: false,
          health: 'down',
          error: 'knowledge_unavailable',
          profileVerifiedLocal: false,
        })}
      />,
    );
    expect(screen.getByTestId('knowledge-gateway').dataset.state).toBe('unavailable');
    expect(screen.getByTestId('knowledge-gateway-unavailable')).toBeTruthy();
    expect(screen.getByTestId('knowledge-gateway-local').textContent).toContain(
      t('knowledge.overview.localNotVerified'),
    );
    rerender(<GatewayStatusPanel status={gatewayStatus({ enabled: false })} />);
    expect(screen.getByTestId('knowledge-gateway').dataset.state).toBe('off');
    rerender(<GatewayStatusPanel status={undefined} />);
    expect(screen.getByTestId('knowledge-gateway').dataset.state).toBe('loading');
    const onRetry = vi.fn();
    rerender(
      <GatewayStatusPanel
        status={undefined}
        error={new ApiClientError('http', 'Not Found', { status: 404 })}
        onRetry={onRetry}
      />,
    );
    expect(screen.getByTestId('knowledge-gateway-error').textContent).toContain(
      t('knowledge.overview.gatewayError'),
    );
    screen.getByTestId('knowledge-gateway-recheck').click();
    expect(onRetry).toHaveBeenCalled();
  });
});
