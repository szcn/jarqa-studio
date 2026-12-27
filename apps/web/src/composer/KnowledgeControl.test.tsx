import type { KnowledgePrivacyMode } from '@studio/contracts';
import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { t } from '../i18n';
import { apiError, json } from '../test/fetch';
import { knowledgeList, knowledgeSource, SOURCE_ID } from '../test/knowledge';
import { CONV, conversationKnowledge } from '../test/knowledgeContext';
import { bankList, gatewayStatus } from '../test/knowledgeGateway';
import { installFakeServer } from '../workspace/panels/evidence/testing';
import { renderWithRouter } from '../workspace/panels/knowledge/testing';
import { KnowledgeControl } from './KnowledgeControl';

const server = installFakeServer();
const PATH = `/api/knowledge/conversations/${CONV}`;
const STATUS = '/api/knowledge/gateway/status';

/** PUT bodies sent to the conversation route, in order. */
function serveConversation(initial = conversationKnowledge()) {
  const bodies: unknown[] = [];
  let current = initial;
  const writes: Array<(body: Record<string, unknown>) => Response | null> = [];
  let hold: Promise<void> | null = null;
  server.serve({
    [STATUS]: () => json(gatewayStatus()),
    [PATH]: () => json(current),
    '/api/knowledge/sources': () => json(knowledgeList()),
    // K-242: `?privacyMode=` answers for that mode (a preview), else the mode in force.
    '/api/knowledge/gateway/banks': (url) =>
      json({
        ...bankList(),
        privacyMode: url.searchParams.get('privacyMode') ?? current.privacy.mode,
      }),
  });
  // The fake server answers by path only; writes are told apart by method below.
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      bodies.push(body);
      if (hold !== null) await hold;
      const refused = writes[0]?.(body) ?? null;
      if (refused !== null) return refused;
      const mode = body.privacyMode as KnowledgePrivacyMode | undefined;
      current =
        'inherit' in body
          ? conversationKnowledge()
          : conversationKnowledge({
              inherited: false,
              overrides: body,
              settings: { ...current.settings, ...body },
              // The conversation's own choice is the mode in force.
              privacy:
                mode === undefined
                  ? current.privacy
                  : {
                      mode,
                      source: 'conversation',
                      skills: [],
                      codeDerivedActive: mode === 'company_and_code_derived',
                    },
            });
      return json(current);
    }
    return original(input, init);
  }) as typeof fetch;
  return {
    bodies,
    refuseWith: (answer: () => Response) => writes.push(() => answer()),
    /** Holds the next PUTs until the returned release is called. */
    holdWrites: () => {
      let release = () => {};
      hold = new Promise((resolve) => (release = resolve));
      return () => {
        hold = null;
        release();
      };
    },
  };
}

const mount = (conversationId: string | null = CONV) =>
  renderWithRouter((store) => <KnowledgeControl conversationId={conversationId} store={store} />);

describe('Skill Mode knowledge control', () => {
  it('cannot be set before the conversation exists, and reads nothing but the status', async () => {
    server.serve({ [STATUS]: () => json(gatewayStatus()) });
    mount(null);
    const toggle = await screen.findByTestId('knowledge-toggle');
    expect(toggle.getAttribute('aria-disabled')).toBe('true');
    expect(toggle.getAttribute('data-state')).toBe('pending');
    expect(server.requests()).toEqual([STATUS]);
  });

  for (const conversationId of [CONV, null]) {
    it(`is not drawn and asks nothing else when the status says the module is off (${conversationId ?? 'new conversation'})`, async () => {
      server.serve({
        [STATUS]: () => json(gatewayStatus({ enabled: false, available: false, banks: [] })),
        // Would answer if asked: the control must not ask.
        [PATH]: () => json(conversationKnowledge()),
        '/api/knowledge/sources': () => json(knowledgeList()),
        '/api/knowledge/gateway/banks': () => json(bankList()),
      });
      mount(conversationId);
      await waitFor(() => expect(server.requested(STATUS)).toHaveLength(1));
      // Give any follow-up read the chance to start.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(screen.queryByTestId('knowledge-control')).toBeNull();
      expect(server.requests()).toEqual([STATUS]);
      expect(server.requested(PATH)).toEqual([]);
      expect(server.requested('/api/knowledge/gateway/banks')).toEqual([]);
      expect(server.requested('/api/knowledge/sources')).toEqual([]);
    });
  }

  it('draws nothing and reads nothing else until the status is known', async () => {
    let answer: (response: Response) => void = () => undefined;
    server.serve({
      // The fake server passes a pending answer on as it is (fetch resolves with it later).
      [STATUS]: () => new Promise<Response>((resolve) => (answer = resolve)) as unknown as Response,
      [PATH]: () => json(conversationKnowledge()),
    });
    mount();
    await waitFor(() => expect(server.requested(STATUS)).toHaveLength(1));
    expect(screen.queryByTestId('knowledge-control')).toBeNull();
    expect(server.requested(PATH)).toEqual([]);
    answer(json(gatewayStatus()));
    await waitFor(() =>
      expect(screen.getByTestId('knowledge-toggle').getAttribute('data-state')).toBe('on'),
    );
    expect(server.requested(PATH)).toHaveLength(1);
  });

  it('a status that cannot be read does not hide the control (the conversation read tells)', async () => {
    server.serve({
      [STATUS]: () => apiError(503, 'knowledge_unavailable'),
      [PATH]: () => json(conversationKnowledge()),
    });
    mount();
    await waitFor(() =>
      expect(screen.getByTestId('knowledge-toggle').getAttribute('data-state')).toBe('on'),
    );
  });

  it('is still not drawn when the conversation read says the module is off (409)', async () => {
    server.serve({
      [STATUS]: () => json(gatewayStatus()),
      [PATH]: () => apiError(409, 'knowledge_disabled'),
    });
    mount();
    await waitFor(() => expect(server.requested(PATH)).toHaveLength(1));
    await waitFor(() => expect(screen.queryByTestId('knowledge-control')).toBeNull());
  });

  it('turns knowledge off for this conversation and shows the server’s answer', async () => {
    const { bodies } = serveConversation();
    const { user } = mount();
    const toggle = await screen.findByTestId('knowledge-toggle');
    await waitFor(() => expect(toggle.getAttribute('data-state')).toBe('on'));
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('knowledge-code-derived-icon')).not.toBeNull();
    await user.click(toggle);
    expect(bodies).toEqual([{ enabled: false }]);
    await waitFor(() =>
      expect(screen.getByTestId('knowledge-toggle').getAttribute('data-state')).toBe('off'),
    );
    expect(screen.getByTestId('knowledge-toggle').getAttribute('aria-pressed')).toBe('false');
  });

  it('chooses the privacy mode, areas and sources, and goes back to the default', async () => {
    const { bodies } = serveConversation();
    const { user } = mount();
    await user.click(await screen.findByTestId('knowledge-settings'));
    const form = await screen.findByTestId('knowledge-settings-form');

    await user.click(within(form).getByTestId('knowledge-mode-full_local'));
    await waitFor(() => expect(bodies).toEqual([{ privacyMode: 'full_local' }]));
    await waitFor(() =>
      expect(
        (within(form).getByTestId('knowledge-mode-full_local') as HTMLInputElement).checked,
      ).toBe(true),
    );

    const areas = within(form).getByTestId('knowledge-areas');
    await user.click(within(areas).getByRole('button', { name: /İş kuralları/ }));
    await waitFor(() => expect(bodies[1]).toEqual({ areas: ['business_rules'] }));

    const sources = await within(form).findByTestId('knowledge-sources');
    await user.click(
      within(sources).getByRole('button', { name: new RegExp(knowledgeSource().name) }),
    );
    await waitFor(() => expect(bodies[2]).toEqual({ sourceIds: [SOURCE_ID] }));

    await user.click(await within(form).findByTestId('knowledge-inherit'));
    await waitFor(() => expect(bodies[3]).toEqual({ inherit: true }));
    await waitFor(() => expect(within(form).queryByTestId('knowledge-inherit')).toBeNull());
  });

  it('shows a refusal in the server’s own words', async () => {
    const { refuseWith } = serveConversation();
    refuseWith(() =>
      json(
        {
          error: {
            code: 'knowledge_refused',
            message: 'Bu kip doğrulanmış yerel profil ister.',
            requestId: 'r-9',
          },
        },
        409,
      ),
    );
    const { user } = mount();
    await user.click(await screen.findByTestId('knowledge-settings'));
    const form = await screen.findByTestId('knowledge-settings-form');
    await user.click(within(form).getByTestId('knowledge-mode-company_allowed'));
    const error = await within(form).findByTestId('knowledge-settings-error');
    expect(error.textContent).toContain(t('knowledgeContext.control.saveFailed'));
    expect(error.textContent).toContain('Bu kip doğrulanmış yerel profil ister.');
    expect(error.textContent).toContain('knowledge_refused');
    // Nothing changed on screen: the server's state is what is shown.
    expect(
      (within(form).getByTestId('knowledge-mode-company_and_code_derived') as HTMLInputElement)
        .checked,
    ).toBe(true);
  });

  it('offers the banks as agents see them in THIS conversation’s mode, and narrows to one', async () => {
    const { bodies } = serveConversation();
    const { user } = mount();
    await user.click(await screen.findByTestId('knowledge-settings'));
    const form = await screen.findByTestId('knowledge-settings-form');
    const banks = await within(form).findByTestId('knowledge-banks');
    // Read for the conversation, in the mode in force there (named in the read).
    expect(server.requests()).toContain(
      `/api/knowledge/gateway/banks?conversationId=${CONV}&privacyMode=company_and_code_derived`,
    );
    expect(within(form).getByTestId('knowledge-banks-mode').dataset.mode).toBe(
      'company_and_code_derived',
    );
    const first = bankList().items[0]!;
    const chips = within(banks).getAllByRole('button');
    expect(chips.map((chip) => chip.dataset.value)).toEqual(bankList().items.map((b) => b.bank));
    await user.click(chips[0]!);
    await waitFor(() => expect(bodies).toEqual([{ banks: [first.bank] }]));
  });

  it('previews the banks in a mode just chosen while it is saved, then keeps that list (K-242)', async () => {
    const { bodies, holdWrites } = serveConversation();
    const { user } = mount();
    await user.click(await screen.findByTestId('knowledge-settings'));
    const form = await screen.findByTestId('knowledge-settings-form');
    await within(form).findByTestId('knowledge-banks');
    const mode = () => within(form).getByTestId('knowledge-banks-mode');
    expect(mode().dataset.preview).toBe('false');

    const release = holdWrites();
    await user.click(within(form).getByTestId('knowledge-mode-full_local'));
    // The save is on its way: the banks are already read in the chosen mode, as a preview.
    await waitFor(() => expect(mode().dataset.mode).toBe('full_local'));
    expect(mode().dataset.preview).toBe('true');
    expect(mode().textContent).toContain(
      t('knowledgeContext.control.banksPreview', { mode: 'Tam yerel' }),
    );
    expect(server.requests()).toContain(
      `/api/knowledge/gateway/banks?conversationId=${CONV}&privacyMode=full_local`,
    );
    release();
    await waitFor(() => expect(bodies).toEqual([{ privacyMode: 'full_local' }]));
    // Saved: the same list is the one in force (no step back to the old mode in between).
    await waitFor(() => expect(mode().dataset.preview).toBe('false'));
    expect(mode().dataset.mode).toBe('full_local');
  });

  it('drops the preview when the save is refused: the banks are the mode in force again', async () => {
    const { refuseWith } = serveConversation();
    refuseWith(() => apiError(409, 'knowledge_refused'));
    const { user } = mount();
    await user.click(await screen.findByTestId('knowledge-settings'));
    const form = await screen.findByTestId('knowledge-settings-form');
    await within(form).findByTestId('knowledge-banks');
    await user.click(within(form).getByTestId('knowledge-mode-full_local'));
    await within(form).findByTestId('knowledge-settings-error');
    await waitFor(() =>
      expect(within(form).getByTestId('knowledge-banks-mode').dataset.mode).toBe(
        'company_and_code_derived',
      ),
    );
    expect(within(form).getByTestId('knowledge-banks-mode').dataset.preview).toBe('false');
  });

  it('opens the knowledge sources panel on the conversation', async () => {
    serveConversation();
    const { user, panels } = mount();
    await user.click(await screen.findByTestId('knowledge-settings'));
    await user.click(await screen.findByTestId('knowledge-open-panel'));
    expect(panels()).toEqual([{ kind: 'knowledge_sources', target: { conversationId: CONV } }]);
  });
});
