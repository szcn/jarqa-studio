import type { WorkspaceDraft, WorkspacePanel } from '@studio/contracts';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterContextProvider,
} from '@tanstack/react-router';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { definitionKeys } from '../../api/definitionQueries';
import { queryClient } from '../../api/queries';
import { questionsApi } from '../../api/questions';
import { runKeys } from '../../api/runQueries';
import { ToastProvider, TooltipProvider } from '../../ds';
import { t } from '../../i18n';
import { assistantMessage, resetChat, seedConversation, userMessage } from '../../test/chat';
import { agentDraft, agentQuestion, skillDraft } from '../../test/definitions';
import { apiError, fakeFetch, json } from '../../test/fetch';
import { asRole, resetRole, WRITER_KINDS, type RoleKind } from '../../test/roles';
import { environment, environmentQuestion } from '../../test/runs';
import AgentEditorPanel from '../../workspace/panels/AgentEditorPanel';
import { panelRegistry } from '../../workspace/registry';
import { createWorkspaceStore, useWorkspace, WorkspaceStoreContext } from '../../workspace/store';
import { MessageItem } from '../MessageItem';
import { QuestionPart } from '../parts/QuestionPart';
import { decisionsFor, EnvironmentApprovalCard, ProxyLaterNote } from './EnvironmentApprovalCard';

const ADDRESS = 'http://127.0.0.1:8896';
const OWNER = { id: 'u-ayse', name: 'ayse' };
const UNREGISTERED = 'Bu adres kayıtlı değil; yöneticiden eklemesini iste.';
const SAVE_NOTE = 'Kaydetmeyi yönetici yapar.';

const approvalQuestion = () =>
  agentQuestion('q-save', {
    questions: [
      {
        id: 'onay',
        text: 'Taslağı kaydedeyim mi?',
        options: ['Kaydet', 'Kaydetme'],
        multiple: false,
        kind: 'text',
        approval: { kind: 'skill', draftId: 'draft-skill', name: 'ornek-skill', iteration: 1 },
      },
    ],
  });

const wrap = (node: React.ReactNode) =>
  render(
    <TooltipProvider>
      <ToastProvider closeLabel="Kapat">{node}</ToastProvider>
    </TooltipProvider>,
  );

const messages = () => [userMessage('u1', 'Merhaba'), assistantMessage('m1', 'Soru')];

beforeEach(() => resetChat());
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetRole();
  useWorkspace.getState().reset();
});

describe('K-429: the environment question by role', () => {
  const ask = () => environmentQuestion('q-env', { baseUrl: ADDRESS, wantsWrites: true });
  const mountCard = (kind: RoleKind, environments: ReturnType<typeof environment>[]) => {
    asRole(kind);
    seedConversation(messages());
    queryClient.setQueryData(runKeys.environments, environments);
    wrap(<EnvironmentApprovalCard question={ask()} />);
  };
  const decisions = () =>
    ['environment-allow', 'environment-allow-read-only', 'environment-deny'].filter(
      (id) => screen.queryByTestId(id) !== null,
    );

  it('a Test mühendisi asked about an unregistered address is told whom to ask and can only refuse', async () => {
    const answer = vi.spyOn(questionsApi, 'answer');
    mountCard('tester', []);
    const note = screen.getByTestId('environment-unregistered');
    expect(note.textContent).toBe(UNREGISTERED);
    expect(note.getAttribute('role')).toBe('status');
    expect(decisions()).toEqual(['environment-deny']);
    expect(screen.queryByTestId('environment-proxy-later')).toBeNull();
    expect(screen.getByTestId('environment-address').textContent).toBe(ADDRESS);
    // Enter grants nothing.
    await userEvent.setup().keyboard('{Enter}');
    expect(answer).not.toHaveBeenCalled();
  });

  it('a Test mühendisi asked about a registered address continues with it, without widening it', () => {
    mountCard('tester', [environment('e1', { baseUrl: ADDRESS, kind: 'staging' })]);
    expect(decisions()).toEqual(['environment-allow-read-only', 'environment-deny']);
    expect(screen.queryByTestId('environment-unregistered')).toBeNull();
  });

  it.each(WRITER_KINDS)('%s: an unregistered address is allowed or refused, as before', (kind) => {
    mountCard(kind, []);
    expect(decisions()).toEqual([
      'environment-allow',
      'environment-allow-read-only',
      'environment-deny',
    ]);
    expect(screen.queryByTestId('environment-unregistered')).toBeNull();
    expect(screen.getByTestId('environment-proxy-later').textContent).toBe(
      t('questions.environment.proxyLater'),
    );
  });

  it('what is offered: the third argument only ever takes away', () => {
    const registered = environment('e1', { baseUrl: ADDRESS });
    for (const option of ['offer', 'production', 'unknown', 'not_asked'] as const) {
      for (const existing of [null, registered]) {
        const all = decisionsFor(option, existing);
        expect(decisionsFor(option, existing, true)).toEqual(all);
        const tester = decisionsFor(option, existing, false);
        expect(tester).not.toContain('allow');
        expect(tester.every((decision) => all.includes(decision))).toBe(true);
        expect(tester.includes('allow_read_only')).toBe(existing !== null);
        expect(tester).toContain('deny');
      }
    }
  });

  it('the note: nothing while unknown or for a registered address, whoever asks', () => {
    const registered = environment('e1', { baseUrl: ADDRESS });
    for (const mayWriteShared of [true, false]) {
      const { container, unmount } = render(
        <>
          <ProxyLaterNote known={false} existing={null} mayWriteShared={mayWriteShared} />
          <ProxyLaterNote known existing={registered} mayWriteShared={mayWriteShared} />
        </>,
      );
      expect(container.textContent).toBe('');
      unmount();
    }
  });
});

describe('K-429: the save approval by role', () => {
  const mountApproval = (kind: RoleKind) => {
    asRole(kind);
    const question = approvalQuestion();
    seedConversation(messages());
    queryClient.setQueryData(definitionKeys.question(question.id), question);
    queryClient.setQueryData(definitionKeys.draft('draft-skill'), skillDraft());
    wrap(<QuestionPart part={{ type: 'question', questionId: question.id }} />);
  };

  it('a Test mühendisi is not asked to approve a save: the note, and "decline" stays', () => {
    mountApproval('tester');
    const card = screen.getByTestId('save-approval');
    expect(within(card).getByTestId('save-by-admin').textContent).toBe(SAVE_NOTE);
    expect(screen.queryByTestId('save-approval-approve')).toBeNull();
    expect(screen.getByTestId('save-approval-decline')).toBeTruthy();
    expect(within(card).getByTestId('save-approval-name').textContent).toBe('ornek-skill');
  });

  it.each(WRITER_KINDS)('%s: approves or declines, no note, as before', (kind) => {
    mountApproval(kind);
    expect(screen.getByTestId('save-approval-approve')).toBeTruthy();
    expect(screen.getByTestId('save-approval-decline')).toBeTruthy();
    expect(screen.queryByTestId('save-by-admin')).toBeNull();
  });
});

describe('K-429: the draft card in the chat by role', () => {
  const part = { type: 'draft_ref', draftId: 'd1', kind: 'skill', iteration: 1 } as const;
  const mountRef = (kind: RoleKind, draft: WorkspaceDraft) => {
    asRole(kind);
    queryClient.setQueryData(definitionKeys.draft(draft.id), draft);
    seedConversation([
      userMessage('u1', 'Merhaba'),
      assistantMessage('a1', 'Taslak hazır', { parts: [part] }),
    ]);
    render(
      <TooltipProvider>
        <ol>
          <MessageItem messageId="a1" isLast />
        </ol>
      </TooltipProvider>,
    );
    return screen.getByTestId('draft-ref');
  };

  it('a Test mühendisi sees who saves an open draft; a saved one needs no note', () => {
    const card = mountRef('tester', skillDraft('d1'));
    expect(within(card).getByTestId('save-by-admin').textContent).toBe(SAVE_NOTE);
    expect(within(card).getByTestId('draft-ref-open')).toBeTruthy();
  });

  it('a Test mühendisi on a saved draft sees no note', () => {
    const card = mountRef('tester', skillDraft('d1', { status: 'saved', savedRevision: 3 }));
    expect(within(card).queryByTestId('save-by-admin')).toBeNull();
  });

  it.each(WRITER_KINDS)('%s: no note, as before', (kind) => {
    const card = mountRef(kind, skillDraft('d1'));
    expect(within(card).queryByTestId('save-by-admin')).toBeNull();
  });
});

describe('K-429: the draft panel by role', () => {
  const ACTIONS = ['draft-save', 'draft-save-as', 'draft-validate', 'draft-discard'];
  const drawn = () => ACTIONS.filter((id) => screen.queryByTestId(id) !== null);

  async function mountDraft(kind: RoleKind, draft: WorkspaceDraft, owner?: typeof OWNER) {
    asRole(kind);
    vi.stubGlobal(
      'fetch',
      fakeFetch((url, init) => {
        const key = `${init?.method ?? 'GET'} ${new URL(url, 'http://studio.test').pathname}`;
        return key === `GET /api/workspace-drafts/${draft.id}`
          ? json(draft)
          : apiError(404, 'not_found');
      }),
    );
    seedConversation(messages(), owner ? { owner } : {});
    const store = createWorkspaceStore();
    const panel: WorkspacePanel = {
      id: 'p1',
      kind: 'agent_editor',
      pinned: false,
      target: { draftId: draft.id },
    };
    const root = createRootRoute();
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: '/c/$conversationId' }),
        createRoute({ getParentRoute: () => root, path: '/skills/$name' }),
        createRoute({ getParentRoute: () => root, path: '/agents/$agentId' }),
      ]),
      history: createMemoryHistory({ initialEntries: ['/c/c1'] }),
    });
    render(
      <RouterContextProvider router={router}>
        <TooltipProvider>
          <WorkspaceStoreContext value={store}>
            <AgentEditorPanel panel={panel} definition={panelRegistry.agent_editor} />
          </WorkspaceStoreContext>
        </TooltipProvider>
      </RouterContextProvider>,
    );
    return screen.findByTestId('draft-editor');
  }

  it('a Test mühendisi works on their draft and saves nothing: the note instead of "Kaydet"', async () => {
    await mountDraft('tester', agentDraft());
    expect(drawn()).toEqual(['draft-validate', 'draft-discard']);
    expect(screen.getByTestId('save-by-admin').textContent).toBe(SAVE_NOTE);
    expect(screen.getByTestId('draft-save-hint').hidden).toBe(true);
  });

  it('an administrator on somebody else’s valid draft has "Kaydet" and changes nothing else', async () => {
    await mountDraft('admin', agentDraft(), OWNER);
    expect(drawn()).toEqual(['draft-save', 'draft-save-as']);
    const save = screen.getByTestId<HTMLButtonElement>('draft-save');
    expect(save.textContent).toBe(t('drafts.actions.save'));
    expect(save.textContent).toBe('Kaydet');
    await waitFor(() => expect(save.disabled).toBe(false));
    expect(screen.queryByTestId('save-by-admin')).toBeNull();
  });

  it('an administrator on somebody else’s draft that is not valid cannot save it', async () => {
    await mountDraft(
      'admin',
      agentDraft('draft-agent', {
        valid: false,
        issues: [{ severity: 'error', code: 'frontmatter.missing_name', message: 'Ad eksik.' }],
      }),
      OWNER,
    );
    expect(screen.getByTestId<HTMLButtonElement>('draft-save').disabled).toBe(true);
  });

  it.each(WRITER_KINDS)('%s: an own draft has every action, as before', async (kind) => {
    await mountDraft(kind, agentDraft());
    expect(drawn()).toEqual(ACTIONS);
    expect(screen.queryByTestId('save-by-admin')).toBeNull();
    expect(screen.getByTestId('draft-save-hint').hidden).toBe(false);
  });

  it('without roles a draft of a conversation that carries an owner is drawn as before', async () => {
    await mountDraft('none', agentDraft(), OWNER);
    expect(drawn()).toEqual(ACTIONS);
  });
});
