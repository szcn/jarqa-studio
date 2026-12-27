import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import type { JiraDefectDraft, JiraWriteApproval, JiraWritePreview } from '@studio/contracts';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../api/client';
import { jiraApi } from '../api/jira';
import { ToastProvider, TooltipProvider } from '../ds';
import { t } from '../i18n';
import { online, resetRunTests } from '../runs/testing';
import {
  jiraConnection,
  jiraDefectDraft,
  jiraIssue,
  jiraRead,
  jiraWriteApproval,
} from '../test/jira';
import { runLink } from '../workspace/panels/jira/testing';
import { FailureDefectDraft } from './DefectDraft';

beforeEach(online);
afterEach(resetRunTests);

const HASH_1 = '1'.repeat(64);
const HASH_2 = '2'.repeat(64);
const BODY = JSON.stringify({
  body: {
    type: 'doc',
    version: 1,
    content: [
      {
        type: 'paragraph',
        content: [{ type: 'text', text: '[JARQA Studio hata taslağı] Başlık' }],
      },
      { type: 'paragraph', content: [{ type: 'text', text: '<img src=x onerror=alert(1)>' }] },
    ],
  },
});

const refused = (reason: string, message = 'reddedildi', reasons: string[] = [reason]) =>
  new ApiClientError('api', message, {
    status: 409,
    code: 'jira_write_refused',
    serverCode: 'jira_write_refused',
    details: [
      { path: 'reason', message: reason },
      ...reasons.map((item) => ({ path: 'reasons', message: item })),
    ],
  });

/** A small in-memory server: the tests change `state` and the spies answer from it. */
function serve(
  initial: {
    drafts?: JiraDefectDraft[];
    approvals?: JiraWriteApproval[];
    writes?: 'enabled' | 'disabled';
    connections?: number;
    credentialStored?: boolean;
    /** The last check found the secure store empty, while the stored flag still says yes. */
    noCredentialState?: boolean;
    /** The address of the run's linked issue, as Studio read it. */
    issueUrl?: string;
  } = {},
) {
  const state = {
    drafts: initial.drafts ?? [],
    approvals: initial.approvals ?? [],
    writes: initial.writes ?? 'enabled',
  };
  const preview = (draft: JiraDefectDraft): JiraWritePreview => ({
    draftId: draft.id,
    target: {
      connectionId: 'jc-1',
      operation: 'comment',
      issueKey: 'DEMO-1',
      projectKey: null,
      issueType: null,
    },
    siteOrigin: 'http://127.0.0.1:8898',
    method: 'POST',
    path: '/rest/api/3/issue/DEMO-1/comment',
    body: BODY,
    contentHash: draft.contentHash,
    idempotencyKey: 'b'.repeat(16),
    writesEnabled: state.writes === 'enabled',
    blockers: [
      ...(state.writes === 'enabled' ? [] : ['Bu bağlantıda dış yazma kapalı (varsayılan).']),
      ...(initial.credentialStored === false ? ['Bağlantının kayıtlı belirteci yok.'] : []),
    ],
    blockerReasons: [
      ...(state.writes === 'enabled' ? [] : (['writes_disabled'] as const)),
      ...(initial.credentialStored === false ? (['credential_missing'] as const) : []),
    ],
  });
  const spies = {
    connections: vi.spyOn(jiraApi.connections, 'list').mockImplementation(async () => ({
      items:
        initial.connections === 0
          ? []
          : [
              jiraConnection('jc-1', {
                baseUrl: 'http://127.0.0.1:8898',
                writes: state.writes,
                credentialStored: initial.credentialStored ?? true,
                ...(initial.noCredentialState ? { state: 'no_credential' as const } : {}),
              }),
            ],
      secureStoreAvailable: true,
      testMode: true,
    })),
    list: vi
      .spyOn(jiraApi.defectDrafts, 'list')
      .mockImplementation(async () => ({ items: state.drafts })),
    get: vi
      .spyOn(jiraApi.defectDrafts, 'get')
      .mockImplementation(async (id) => state.drafts.find((draft) => draft.id === id)!),
    approvals: vi
      .spyOn(jiraApi.defectDrafts, 'approvals')
      .mockImplementation(async () => ({ items: state.approvals })),
    create: vi.spyOn(jiraApi.defectDrafts, 'create').mockImplementation(async (body) => {
      const draft = jiraDefectDraft('jd-new', { ...body, contentHash: HASH_1 });
      state.drafts = [...state.drafts, draft];
      return draft;
    }),
    update: vi.spyOn(jiraApi.defectDrafts, 'update').mockImplementation(async (id, patch) => {
      // As the server does: the content hash moves on and live approvals are invalidated.
      state.drafts = state.drafts.map((draft) =>
        draft.id === id ? { ...draft, ...patch, contentHash: HASH_2 } : draft,
      );
      state.approvals = state.approvals.map((approval) =>
        approval.status === 'approved'
          ? {
              ...approval,
              status: 'invalidated',
              detail: 'Taslak içeriği değişti; yeni onay gerekir',
            }
          : approval,
      );
      return state.drafts.find((draft) => draft.id === id)!;
    }),
    cancel: vi.spyOn(jiraApi.defectDrafts, 'cancel').mockImplementation(async (id) => {
      state.drafts = state.drafts.map((draft) =>
        draft.id === id ? { ...draft, status: 'cancelled' } : draft,
      );
      return state.drafts.find((draft) => draft.id === id)!;
    }),
    preview: vi
      .spyOn(jiraApi.defectDrafts, 'writePreview')
      .mockImplementation(async (id) => preview(state.drafts.find((draft) => draft.id === id)!)),
    approve: vi.spyOn(jiraApi.defectDrafts, 'approve').mockImplementation(async (id, body) => {
      const approval = jiraWriteApproval(`ja-${state.approvals.length + 1}`, {
        draftId: id,
        siteOrigin: 'http://127.0.0.1:8898',
        contentHash: body.contentHash,
        createdAt: new Date(Date.UTC(2026, 11, 19, 10, 0, state.approvals.length)).toISOString(),
      });
      state.approvals = [...state.approvals, approval];
      return approval;
    }),
    execute: vi.spyOn(jiraApi.approvals, 'execute'),
    link: vi.spyOn(jiraApi.runs, 'link').mockImplementation(async () =>
      runLink(
        jiraRead('jr-1', {
          connectionId: 'jc-1',
          issue: jiraIssue('DEMO-1', {
            url: initial.issueUrl ?? 'http://127.0.0.1:8898/browse/DEMO-1',
          }),
        }),
      ),
    ),
  };
  return { state, spies };
}

type Served = ReturnType<typeof serve>;

/** Execute settles the approval in `state` the way the server would. */
function executeEndsAs(served: Served, status: JiraWriteApproval['status'], error?: Error) {
  served.spies.execute.mockImplementation(async (approvalId) => {
    served.state.approvals = served.state.approvals.map((approval) =>
      approval.id === approvalId
        ? {
            ...approval,
            status,
            detail: status === 'consumed' ? null : 'Jira yazmayı 500 ile yanıtladı',
            remote: status === 'consumed' ? { id: '10001', key: null } : null,
          }
        : approval,
    );
    if (status === 'consumed')
      served.state.drafts = served.state.drafts.map((draft) => ({
        ...draft,
        status: 'published',
        published: {
          operation: 'comment',
          remoteId: '10001',
          remoteKey: null,
          at: '2026-12-19T10:05:00.000Z',
        },
      }));
    if (error) throw error;
    return {
      approval: served.state.approvals.find((approval) => approval.id === approvalId)!,
      outcome: 'created',
    };
  });
}

async function mount(children: ReactNode) {
  const root = createRootRoute({
    component: () => (
      <TooltipProvider>
        <ToastProvider closeLabel={t('common.close')}>
          <div className="@container">{children}</div>
        </ToastProvider>
      </TooltipProvider>
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/' }),
      createRoute({ getParentRoute: () => root, path: '/connections' }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  await act(async () => {
    render(<RouterProvider router={router} />);
  });
  return userEvent.setup();
}

const mountFailure = (eligible = true) =>
  mount(<FailureDefectDraft runId="run-1" caseId="case-1" eligible={eligible} />);

const openDraft = () => jiraDefectDraft('jd-1', { contentHash: HASH_1 });

async function openWrite(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByTestId('defect-write-open'));
  return screen.findByTestId('defect-target');
}

const approvalsShown = () =>
  screen.queryAllByTestId('defect-approval').map((item) => item.getAttribute('data-status'));

describe('local defect draft', () => {
  it('creates a LOCAL draft of a failure with evidence and says nothing was sent', async () => {
    const { spies } = serve();
    const user = await mountFailure();
    const create = await screen.findByTestId('defect-create');
    await waitFor(() => expect((create as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getByTestId('defect-create-note').textContent).toBe(t('jira.defect.create.note'));
    await user.click(create);
    const draft = await screen.findByTestId('defect-draft');
    expect(spies.create).toHaveBeenCalledWith({ runId: 'run-1', caseId: 'case-1' });
    expect(draft.getAttribute('data-status')).toBe('draft');
    expect(within(draft).getByTestId('defect-local-note').textContent).toBe(
      t('jira.defect.localNote'),
    );
    for (const field of ['title', 'environment', 'steps', 'expected', 'actual', 'reproduction'])
      expect(within(draft).getByTestId(`defect-${field}`)).toBeTruthy();
    // Nothing about writing was asked of the server.
    expect(spies.preview).not.toHaveBeenCalled();
    expect(spies.approve).not.toHaveBeenCalled();
    expect(spies.execute).not.toHaveBeenCalled();
  });

  it('keeps the button closed, with the reason, for a failure without evidence', async () => {
    const { spies } = serve();
    const user = await mountFailure(false);
    const create = (await screen.findByTestId('defect-create')) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    expect(screen.getByTestId('defect-create-note').textContent).toBe(
      t('jira.defect.create.notEligible'),
    );
    await user.click(create);
    expect(spies.create).not.toHaveBeenCalled();
  });

  it('shows the server’s reason when it refuses the draft', async () => {
    const { spies } = serve();
    spies.create.mockRejectedValue(
      new ApiClientError('api', 'Testin deterministik kanıtı yok.', {
        status: 409,
        code: 'conflict',
        serverCode: 'conflict',
      }),
    );
    const user = await mountFailure();
    const create = await screen.findByTestId('defect-create');
    await waitFor(() => expect((create as HTMLButtonElement).disabled).toBe(false));
    await user.click(create);
    const failure = await screen.findByTestId('defect-create-failure');
    expect(failure.textContent).toContain(t('jira.defect.create.failed'));
    expect(failure.textContent).toContain('Testin deterministik kanıtı yok.');
    expect(screen.queryByTestId('defect-draft')).toBeNull();
  });

  it('edits the draft: only the changed fields are sent', async () => {
    const { spies } = serve({ drafts: [openDraft()] });
    const user = await mountFailure();
    await user.click(await screen.findByTestId('defect-edit'));
    expect(screen.getByTestId('defect-edit-warning').textContent).toContain(
      t('jira.defect.edit.invalidates'),
    );
    const title = screen.getByTestId('defect-edit-title');
    await user.clear(title);
    expect((screen.getByTestId('defect-edit-save') as HTMLButtonElement).disabled).toBe(true);
    await user.type(title, 'Yeni başlık');
    await user.type(screen.getByTestId('defect-edit-steps'), '\nSepeti aç');
    await user.click(screen.getByTestId('defect-edit-save'));
    await waitFor(() => expect(screen.queryByTestId('defect-editor')).toBeNull());
    expect(spies.update).toHaveBeenCalledWith('jd-1', {
      title: 'Yeni başlık',
      steps: ['Ürün sayfasını aç', 'Sepete ekle', 'Sepeti aç'],
    });
    expect((await screen.findByTestId('defect-title')).textContent).toContain('Yeni başlık');
  });

  it('shows the preconditions and edits them; an empty one says so', async () => {
    const { spies } = serve({
      drafts: [jiraDefectDraft('jd-1', { contentHash: HASH_1, preconditions: '' })],
    });
    const user = await mountFailure();
    expect((await screen.findByTestId('defect-preconditions')).textContent).toContain(
      t('jira.defect.field.preconditionsNone'),
    );
    await user.click(screen.getByTestId('defect-edit'));
    const field = screen.getByTestId('defect-edit-preconditions') as HTMLTextAreaElement;
    expect(field.maxLength).toBe(2000);
    await user.type(field, 'Giriş yapılmış hesap\nSepet boş');
    expect(screen.getByTestId('defect-editor').textContent).toContain('30/2000');
    await user.click(screen.getByTestId('defect-edit-save'));
    await waitFor(() => expect(screen.queryByTestId('defect-editor')).toBeNull());
    expect(spies.update).toHaveBeenCalledWith('jd-1', {
      preconditions: 'Giriş yapılmış hesap\nSepet boş',
    });
    const shown = await screen.findByTestId('defect-preconditions');
    expect(shown.textContent).toContain('Giriş yapılmış hesap');
    expect(shown.querySelector('dd')?.className).toContain('whitespace-pre-line');
    expect(screen.getByTestId('defect-draft').getAttribute('data-hash')).toBe(HASH_2);
  });

  it('changing the preconditions invalidates the approval that was given', async () => {
    serve({
      drafts: [openDraft()],
      approvals: [jiraWriteApproval('ja-1', { draftId: 'jd-1', contentHash: HASH_1 })],
    });
    const user = await mountFailure();
    await screen.findByTestId('defect-execute');
    await user.click(screen.getByTestId('defect-edit'));
    expect(screen.getByTestId('defect-editor').textContent).toContain(
      'Değişirse verilmiş onay geçersiz olur',
    );
    await user.type(screen.getByTestId('defect-edit-preconditions'), 'Stokta ürün var');
    await user.click(screen.getByTestId('defect-edit-save'));
    await waitFor(() => expect(approvalsShown()).toEqual(['invalidated']));
    expect(screen.queryByTestId('defect-execute')).toBeNull();
  });

  it('cancels only after a confirmation, then offers a new draft', async () => {
    const { spies } = serve({ drafts: [openDraft()] });
    const user = await mountFailure();
    await user.click(await screen.findByTestId('defect-cancel'));
    expect(spies.cancel).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('defect-cancel-confirm-cancel'));
    expect(spies.cancel).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('defect-cancel'));
    await user.click(screen.getByTestId('defect-cancel-confirm-accept'));
    await waitFor(() =>
      expect(screen.getByTestId('defect-draft').getAttribute('data-status')).toBe('cancelled'),
    );
    expect(spies.cancel).toHaveBeenCalledWith('jd-1');
    expect(screen.queryByTestId('defect-edit')).toBeNull();
    expect(screen.queryByTestId('defect-write')).toBeNull();
    expect(screen.getByTestId('defect-create').textContent).toBe(t('jira.defect.create.again'));
  });
});

describe('guarded write', () => {
  it('preview shows the whole target and the final content as plain text; nothing is sent', async () => {
    const { spies } = serve({ drafts: [openDraft()] });
    const user = await mountFailure();
    await openWrite(user);
    // No approval before a preview was seen.
    expect((screen.getByTestId('defect-approve') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('defect-approve-note').textContent).toBe(
      t('jira.defect.write.blocked.noPreview'),
    );
    await user.click(screen.getByTestId('defect-preview-button'));
    const preview = await screen.findByTestId('defect-preview');
    expect(spies.preview).toHaveBeenCalledWith('jd-1', {
      connectionId: 'jc-1',
      operation: 'comment',
      issueKey: 'DEMO-1',
    });
    expect(within(preview).getByTestId('defect-preview-site').textContent).toBe(
      'http://127.0.0.1:8898',
    );
    expect(within(preview).getByTestId('defect-preview-operation').textContent).toBe(
      t('jira.defect.write.operation.comment'),
    );
    expect(within(preview).getByTestId('defect-preview-target').textContent).toBe('DEMO-1');
    expect(within(preview).getByTestId('defect-preview-request').textContent).toBe(
      'POST /rest/api/3/issue/DEMO-1/comment',
    );
    const text = within(preview).getByTestId('defect-preview-text');
    expect(text.textContent).toContain('[JARQA Studio hata taslağı] Başlık');
    // Markup in the content is text: no element is made of it.
    expect(text.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(preview.querySelector('img')).toBeNull();
    expect(within(preview).getByTestId('defect-preview-body').textContent).toBe(BODY);
    expect(spies.approve).not.toHaveBeenCalled();
    expect(spies.execute).not.toHaveBeenCalled();
  });

  it('approve binds the previewed hash; execute is a separate step and ends consumed', async () => {
    const served = serve({ drafts: [openDraft()] });
    executeEndsAs(served, 'consumed');
    const user = await mountFailure();
    await openWrite(user);
    await user.click(screen.getByTestId('defect-preview-button'));
    await screen.findByTestId('defect-preview');
    await user.click(screen.getByTestId('defect-approve'));
    await waitFor(() => expect(approvalsShown()).toEqual(['approved']));
    expect(served.spies.approve).toHaveBeenCalledWith('jd-1', {
      connectionId: 'jc-1',
      operation: 'comment',
      issueKey: 'DEMO-1',
      projectKey: null,
      issueType: null,
      contentHash: HASH_1,
    });
    // Approving sent nothing to Jira.
    expect(served.spies.execute).not.toHaveBeenCalled();
    expect(screen.getByTestId('defect-approval-note').textContent).toBe(
      t('jira.defect.approval.note.approved'),
    );

    await user.click(screen.getByTestId('defect-execute'));
    await waitFor(() => expect(approvalsShown()).toEqual(['consumed']));
    expect(served.spies.execute).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('defect-write-result').textContent).toContain(
      t('jira.defect.result.created'),
    );
    expect(screen.getByTestId('defect-draft').getAttribute('data-status')).toBe('published');
    expect(screen.getByTestId('defect-published')).toBeTruthy();
    // A consumed approval and a published draft offer no further write.
    expect(screen.queryByTestId('defect-execute')).toBeNull();
    expect(screen.queryByTestId('defect-approve')).toBeNull();
    expect(screen.queryByTestId('defect-edit')).toBeNull();
  });

  it('editing the content invalidates the approval and says a new one is needed', async () => {
    const served = serve({ drafts: [openDraft()] });
    const user = await mountFailure();
    await openWrite(user);
    await user.click(screen.getByTestId('defect-preview-button'));
    await screen.findByTestId('defect-preview');
    await user.click(screen.getByTestId('defect-approve'));
    await waitFor(() => expect(approvalsShown()).toEqual(['approved']));

    await user.click(screen.getByTestId('defect-edit'));
    await user.type(screen.getByTestId('defect-edit-actual'), ' (düzeltildi)');
    await user.click(screen.getByTestId('defect-edit-save'));

    await waitFor(() => expect(approvalsShown()).toEqual(['invalidated']));
    expect(screen.getByTestId('defect-approval-invalid').textContent).toContain(
      t('jira.defect.approval.invalidNow'),
    );
    expect(screen.getByTestId('defect-approval-detail').textContent).toContain(
      'Taslak içeriği değişti',
    );
    // The invalid approval cannot be executed, and the old preview cannot be approved.
    expect(screen.queryByTestId('defect-execute')).toBeNull();
    expect(screen.getByTestId('defect-preview').getAttribute('data-current')).toBe('false');
    expect(screen.getByTestId('defect-preview-stale')).toBeTruthy();
    expect((screen.getByTestId('defect-approve') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('defect-approve-note').textContent).toBe(
      t('jira.defect.write.blocked.stalePreview'),
    );
    expect(served.spies.execute).not.toHaveBeenCalled();

    // A new preview of the new content, then a new approval with the NEW hash.
    await user.click(screen.getByTestId('defect-preview-button'));
    await waitFor(() =>
      expect(screen.getByTestId('defect-preview').getAttribute('data-current')).toBe('true'),
    );
    await user.click(screen.getByTestId('defect-approve'));
    await waitFor(() => expect(approvalsShown()).toEqual(['approved', 'invalidated']));
    expect(served.spies.approve).toHaveBeenLastCalledWith(
      'jd-1',
      expect.objectContaining({ contentHash: HASH_2 }),
    );
  });

  it('a changed target makes the preview stale as well', async () => {
    serve({ drafts: [openDraft()] });
    const user = await mountFailure();
    await openWrite(user);
    await user.click(screen.getByTestId('defect-preview-button'));
    await screen.findByTestId('defect-preview');
    expect((screen.getByTestId('defect-approve') as HTMLButtonElement).disabled).toBe(false);
    await user.type(screen.getByTestId('defect-issue-key'), '2');
    expect(screen.getByTestId('defect-preview').getAttribute('data-current')).toBe('false');
    expect((screen.getByTestId('defect-approve') as HTMLButtonElement).disabled).toBe(true);
  });

  it('an unclear answer is shown as unclear: pending write, draft locked, never a success', async () => {
    const served = serve({
      drafts: [openDraft()],
      approvals: [jiraWriteApproval('ja-1', { draftId: 'jd-1', contentHash: HASH_1 })],
    });
    executeEndsAs(
      served,
      'ambiguous',
      new ApiClientError('api', 'Jira yazmayı sunucu hatasıyla yanıtladı; belirsiz.', {
        status: 502,
        code: 'jira_unavailable',
        serverCode: 'jira_unavailable',
      }),
    );
    const user = await mountFailure();
    await user.click(await screen.findByTestId('defect-execute'));
    await waitFor(() => expect(approvalsShown()).toEqual(['ambiguous']));
    const note = screen.getByTestId('defect-approval-note');
    expect(note.textContent).toBe(t('jira.defect.approval.note.ambiguous'));
    expect(note.getAttribute('role')).toBe('alert');
    expect(screen.getByTestId('defect-pending-write').textContent).toContain(
      t('jira.defect.pending.ambiguous'),
    );
    expect(screen.getByTestId('defect-write').getAttribute('data-pending')).toBe('true');
    expect(screen.queryByTestId('defect-write-result')).toBeNull();
    expect(screen.getByTestId('defect-write-failure').textContent).toContain('jira_unavailable');
    // Locked until settled: no edit, no cancel, no new approval.
    expect((screen.getByTestId('defect-edit') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('defect-cancel') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('defect-approve') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('defect-approve-note').textContent).toBe(
      t('jira.defect.write.blocked.pending'),
    );
    // The only way on settles it (the server looks the write up before any resend).
    expect(screen.getByTestId('defect-execute').textContent).toBe(t('jira.defect.approval.settle'));
  });

  it('a definite refusal by Jira is shown as not written', async () => {
    const served = serve({
      drafts: [openDraft()],
      approvals: [jiraWriteApproval('ja-1', { draftId: 'jd-1', contentHash: HASH_1 })],
    });
    executeEndsAs(served, 'failed', refused('server', 'Jira yazmayı reddetti (400).'));
    const user = await mountFailure();
    await user.click(await screen.findByTestId('defect-execute'));
    await waitFor(() => expect(approvalsShown()).toEqual(['failed']));
    expect(screen.getByTestId('defect-approval-note').textContent).toBe(
      t('jira.defect.approval.note.failed'),
    );
    expect(screen.queryByTestId('defect-execute')).toBeNull();
    expect(screen.queryByTestId('defect-pending-write')).toBeNull();
    expect(screen.queryByTestId('defect-write-result')).toBeNull();
  });

  it('an `unsettled` refusal names the pending write and why', async () => {
    const served = serve({
      drafts: [openDraft()],
      approvals: [
        jiraWriteApproval('ja-1', { draftId: 'jd-1', status: 'ambiguous', contentHash: HASH_1 }),
      ],
    });
    served.spies.execute.mockRejectedValue(
      refused('unsettled', 'Jira araması henüz tutarlı değil; biraz sonra yeniden deneyin.'),
    );
    const user = await mountFailure();
    await user.click(await screen.findByTestId('defect-execute'));
    const failure = await screen.findByTestId('defect-write-failure');
    expect(failure.textContent).toContain(t('jira.defect.refused.unsettled'));
    expect(failure.textContent).toContain('Jira araması henüz tutarlı değil');
    expect(failure.textContent).toContain(t('jira.defect.pending.refusedBecause'));
    expect(screen.getByTestId('defect-failure-code').textContent).toBe(
      'jira_write_refused · unsettled',
    );
    expect(screen.getByTestId('defect-pending-write')).toBeTruthy();
    expect(approvalsShown()).toEqual(['ambiguous']);
  });

  it('with writes off the write buttons are closed and say why; the preview still works', async () => {
    const { spies } = serve({ drafts: [openDraft()], writes: 'disabled' });
    const user = await mountFailure();
    await openWrite(user);
    expect(screen.getByTestId('defect-write').getAttribute('data-writes')).toBe('disabled');
    expect(screen.getByTestId('defect-writes-disabled').textContent).toContain(
      t('jira.defect.write.writesOffTitle'),
    );
    await user.click(screen.getByTestId('defect-preview-button'));
    await screen.findByTestId('defect-preview');
    expect(screen.getByTestId('defect-blockers').textContent).toContain('dış yazma kapalı');
    const approve = screen.getByTestId('defect-approve') as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    expect(screen.getByTestId('defect-approve-note').textContent).toBe(
      t('jira.defect.write.blocked.writesOff'),
    );
    await user.click(approve);
    expect(spies.approve).not.toHaveBeenCalled();
  });

  it('an approval given earlier cannot be executed once writes were switched off', async () => {
    const { spies } = serve({
      drafts: [openDraft()],
      writes: 'disabled',
      approvals: [jiraWriteApproval('ja-1', { draftId: 'jd-1', contentHash: HASH_1 })],
    });
    const user = await mountFailure();
    const execute = (await screen.findByTestId('defect-execute')) as HTMLButtonElement;
    expect(execute.disabled).toBe(true);
    expect(screen.getByTestId('defect-execute-note').textContent).toBe(
      t('jira.defect.write.blocked.writesOff'),
    );
    await user.click(execute);
    expect(spies.execute).not.toHaveBeenCalled();
  });

  it('a real (non-loopback) site is write-locked: the preview says so and no approval is offered', async () => {
    const { spies } = serve({ drafts: [openDraft()] });
    const base = await spies.preview.getMockImplementation()!('jd-1', {
      connectionId: 'jc-1',
      operation: 'comment',
      issueKey: 'DEMO-1',
    });
    spies.preview.mockResolvedValue({
      ...base,
      siteOrigin: 'https://example.atlassian.net',
      blockers: ["Gerçek Jira'ya yazma kapalı."],
      blockerReasons: ['site_write_locked'],
    });
    const user = await mountFailure();
    await openWrite(user);
    await user.click(screen.getByTestId('defect-preview-button'));
    await screen.findByTestId('defect-preview');
    const blocker = screen.getByTestId('defect-blocker');
    expect(blocker.getAttribute('data-reason')).toBe('site_write_locked');
    expect(blocker.textContent).toContain("Gerçek Jira'ya yazma kapalı");
    const approve = screen.getByTestId('defect-approve') as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    expect(screen.getByTestId('defect-approve-note').textContent).toBe(
      t('jira.defect.write.blocked.reason.site_write_locked'),
    );
    await user.click(approve);
    expect(spies.approve).not.toHaveBeenCalled();
  });

  it('a `site_write_locked` refusal of the execute is named in the app`s words', async () => {
    const served = serve({
      drafts: [openDraft()],
      approvals: [jiraWriteApproval('ja-1', { draftId: 'jd-1', contentHash: HASH_1 })],
    });
    executeEndsAs(
      served,
      'invalidated',
      refused('site_write_locked', "Gerçek Jira'ya yazma kapalı."),
    );
    const user = await mountFailure();
    await user.click(await screen.findByTestId('defect-execute'));
    const failure = await screen.findByTestId('defect-write-failure');
    expect(failure.textContent).toContain(t('jira.defect.refused.site_write_locked'));
    expect(t('jira.defect.refused.site_write_locked')).toContain("Gerçek Jira'ya yazma kapalı");
    expect(screen.getByTestId('defect-failure-code').textContent).toBe(
      'jira_write_refused · site_write_locked',
    );
    await waitFor(() => expect(approvalsShown()).toEqual(['invalidated']));
  });

  it('shows a `jira_write_refused` of the approval with its reason', async () => {
    const { spies } = serve({ drafts: [openDraft()] });
    spies.approve.mockRejectedValue(refused('stale_approval', 'Onaylanan içerik güncel değil.'));
    const user = await mountFailure();
    await openWrite(user);
    await user.click(screen.getByTestId('defect-preview-button'));
    await screen.findByTestId('defect-preview');
    await user.click(screen.getByTestId('defect-approve'));
    const failure = await screen.findByTestId('defect-write-failure');
    expect(failure.textContent).toContain(t('jira.defect.refused.stale_approval'));
    expect(screen.getByTestId('defect-failure-code').textContent).toBe(
      'jira_write_refused · stale_approval',
    );
    expect(approvalsShown()).toEqual([]);
  });

  it('tells every refusal reason apart, in the server`s order, each with its own text', async () => {
    const { spies } = serve({ drafts: [openDraft()] });
    spies.approve.mockRejectedValue(
      refused('draft_closed', 'Taslak kapalı.', [
        'draft_closed',
        'stale_approval',
        'writes_disabled',
        'credential_missing',
      ]),
    );
    const user = await mountFailure();
    await openWrite(user);
    await user.click(screen.getByTestId('defect-preview-button'));
    await screen.findByTestId('defect-preview');
    await user.click(screen.getByTestId('defect-approve'));
    const failure = await screen.findByTestId('defect-write-failure');
    expect(failure.textContent).toContain(t('jira.defect.refused.draft_closed'));
    expect(screen.getByTestId('defect-failure-code').textContent).toBe(
      'jira_write_refused · draft_closed',
    );
    const reasons = [
      ...screen.getByTestId('defect-failure-reasons').querySelectorAll<HTMLElement>('li'),
    ];
    expect(reasons.map((item) => item.dataset.reason)).toEqual([
      'draft_closed',
      'stale_approval',
      'writes_disabled',
      'credential_missing',
    ]);
    expect(reasons.map((item) => item.textContent)).toEqual([
      t('jira.defect.refused.draft_closed'),
      t('jira.defect.refused.stale_approval'),
      t('jira.defect.refused.writes_disabled'),
      t('jira.defect.refused.credential_missing'),
    ]);
    expect(new Set(reasons.map((item) => item.textContent)).size).toBe(4);
  });

  it('a refusal whose reasons include `unsettled` points at the pending write', async () => {
    const served = serve({
      drafts: [openDraft()],
      approvals: [
        jiraWriteApproval('ja-1', { draftId: 'jd-1', status: 'ambiguous', contentHash: HASH_1 }),
      ],
    });
    served.spies.execute.mockRejectedValue(
      refused('unsettled', 'Bekleyen yazma var.', ['unsettled', 'writes_disabled']),
    );
    const user = await mountFailure();
    await user.click(await screen.findByTestId('defect-execute'));
    const failure = await screen.findByTestId('defect-write-failure');
    expect(failure.textContent).toContain(t('jira.defect.refused.unsettled'));
    expect(failure.textContent).toContain(t('jira.defect.refused.writes_disabled'));
    expect(failure.textContent).toContain(t('jira.defect.pending.refusedBecause'));
    expect(screen.getByTestId('defect-pending-write')).toBeTruthy();
  });

  it('names a connection without a stored token as the blocker, by its code', async () => {
    const { spies } = serve({ drafts: [openDraft()], credentialStored: false });
    const user = await mountFailure();
    await openWrite(user);
    await user.click(screen.getByTestId('defect-preview-button'));
    await screen.findByTestId('defect-preview');
    const blockers = screen.getAllByTestId('defect-blocker');
    expect(blockers.map((item) => item.dataset.reason)).toEqual(['credential_missing']);
    expect(blockers[0]?.textContent).toContain(
      t('jira.defect.write.blocked.reason.credential_missing'),
    );
    const approve = screen.getByTestId('defect-approve') as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    expect(screen.getByTestId('defect-approve-note').textContent).toBe(
      t('jira.defect.write.blocked.reason.credential_missing'),
    );
    await user.click(approve);
    expect(spies.approve).not.toHaveBeenCalled();
  });

  it('closes approve and execute for a connection whose token the last check did not find, though the server names no blocker', async () => {
    const { spies } = serve({
      drafts: [openDraft()],
      noCredentialState: true,
      approvals: [jiraWriteApproval('ja-1', { draftId: 'jd-1', contentHash: HASH_1 })],
    });
    const user = await mountFailure();
    const execute = (await screen.findByTestId('defect-execute')) as HTMLButtonElement;
    expect(execute.disabled).toBe(true);
    expect(screen.getByTestId('defect-execute-note').textContent).toBe(
      t('jira.defect.write.blocked.reason.credential_missing'),
    );
    // With an approval the write section is open already.
    expect((await screen.findByTestId('defect-no-token')).textContent).toContain(
      t('jira.defect.write.noTokenTitle'),
    );
    await user.click(screen.getByTestId('defect-preview-button'));
    await screen.findByTestId('defect-preview');
    expect(screen.queryByTestId('defect-blocker')).toBeNull();
    const approve = screen.getByTestId('defect-approve') as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    expect(screen.getByTestId('defect-approve-note').textContent).toBe(
      t('jira.defect.write.blocked.reason.credential_missing'),
    );
    await user.click(approve);
    await user.click(execute);
    expect(spies.approve).not.toHaveBeenCalled();
    expect(spies.execute).not.toHaveBeenCalled();
  });

  it('shows a shareable screenshot reference of the draft as shareable evidence', async () => {
    serve({
      drafts: [
        jiraDefectDraft('jd-1', {
          contentHash: HASH_1,
          evidence: [
            { evidenceId: 'ev-shot', type: 'screenshot', sha256: 'f'.repeat(64), shareable: true },
          ],
        }),
      ],
    });
    await mount(
      <FailureDefectDraft
        runId="run-1"
        caseId="case-1"
        eligible
        evidence={(ids) => <span data-testid="evidence-links">{ids.join(',')}</span>}
      />,
    );
    const refs = await screen.findAllByTestId('defect-evidence-ref');
    expect(refs).toHaveLength(1);
    expect(refs[0]?.dataset.type).toBe('screenshot');
    expect(refs[0]?.dataset.shareable).toBe('true');
    expect(refs[0]?.textContent).toContain(t('evidence.type.screenshot'));
    expect(refs[0]?.textContent).toContain(t('jira.defect.field.evidenceShareable'));
    // The caller's own links (the report's evidence drawer) are still drawn beside it.
    expect(screen.getByTestId('evidence-links').textContent).toBe('ev-shot');
  });

  it('names the related Jira issue and its registered site; the address is a link only there', async () => {
    serve({ drafts: [openDraft()] });
    await mountFailure();
    const issue = await screen.findByTestId('defect-draft-issue');
    expect(issue.querySelector('dt')?.textContent).toBe(t('jira.defect.field.issue'));
    expect(within(issue).getByTestId('defect-draft-issue-key').textContent).toBe('DEMO-1');
    expect((await within(issue).findByTestId('defect-draft-issue-site')).textContent).toBe(
      'Şirket Jira · 127.0.0.1:8898',
    );
    const link = await within(issue).findByTestId('defect-draft-issue-link');
    expect(link.getAttribute('href')).toBe('http://127.0.0.1:8898/browse/DEMO-1');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    // Read-only: the field is not part of the editor.
    expect(within(issue).queryByRole('textbox')).toBeNull();
  });

  it('does not link an issue address that is not on the registered site, and says when there is no issue', async () => {
    const { spies } = serve({
      drafts: [openDraft()],
      issueUrl: 'https://evil.example.test/browse/DEMO-1',
    });
    await mountFailure();
    const issue = await screen.findByTestId('defect-draft-issue');
    await within(issue).findByTestId('defect-draft-issue-site');
    await waitFor(() => expect(spies.link).toHaveBeenCalledWith('run-1', expect.anything()));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(within(issue).queryByTestId('defect-draft-issue-link')).toBeNull();
    expect(issue.querySelector('a')).toBeNull();
  });

  it('says the run has no linked issue when the draft names none', async () => {
    serve({ drafts: [jiraDefectDraft('jd-1', { issueKey: null, connectionId: null })] });
    await mountFailure();
    const issue = await screen.findByTestId('defect-draft-issue');
    expect(issue.querySelector('dd')?.textContent).toBe(t('jira.defect.field.issueNone'));
    expect(issue.querySelector('a')).toBeNull();
  });

  it('says there is no connection to write through', async () => {
    serve({ drafts: [openDraft()], connections: 0 });
    const user = await mountFailure();
    await user.click(await screen.findByTestId('defect-write-open'));
    expect((await screen.findByTestId('defect-no-connection')).textContent).toContain(
      t('jira.defect.write.noConnection'),
    );
    expect(screen.queryByTestId('defect-approve')).toBeNull();
  });
});
