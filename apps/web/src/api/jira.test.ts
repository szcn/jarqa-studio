import { describe, expect, it } from 'vitest';
import { apiError, call, json, withFetch } from '../test/fetch';
import {
  JIRA_HASH,
  jiraConnection,
  jiraDefectDraft,
  jiraRead,
  jiraWriteApproval,
} from '../test/jira';
import { ApiClientError } from './client';
import {
  createJiraApi,
  describeJiraFailure,
  isJiraConnected,
  isJiraError,
  isJiraUnsettled,
  jiraErrorCode,
  jiraErrorReason,
  jiraErrors,
  jiraRetryAfterSec,
} from './jira';

const apiWith = withFetch(createJiraApi);
const TOKEN = 'unit-test-token-0123456789';
const empty = () => new Response(null, { status: 204 });
const caught = async (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (e: unknown) => e,
  );

describe('jira api: connections', () => {
  it('lists with the store and test-mode facts', async () => {
    const answer = { items: [jiraConnection()], secureStoreAvailable: true, testMode: false };
    const { api, fetch } = apiWith(() => json(answer));
    await expect(api.connections.list()).resolves.toEqual(answer);
    expect(call(fetch)).toMatchObject({ url: '/api/jira/connections', method: 'GET' });
  });

  it('sends the token only in the body of create and putCredential', async () => {
    const body = {
      baseUrl: 'https://ornek.atlassian.net',
      deployment: 'cloud',
      authMethod: 'api_token',
      accountLabel: 'Şirket Jira',
      email: 'qa-bot@example.test',
      token: TOKEN,
    } as const;
    const created = apiWith(() => json(jiraConnection(), 201));
    const connection = await created.api.connections.create(body);
    expect(call(created.fetch)).toEqual({ url: '/api/jira/connections', method: 'POST', body });
    expect(String(created.fetch.mock.calls[0]?.[0])).not.toContain(TOKEN);
    expect(JSON.stringify(connection)).not.toContain(TOKEN);

    const put = apiWith(() => json(jiraConnection('j 1')));
    await put.api.connections.putCredential('j 1', { token: TOKEN });
    expect(call(put.fetch)).toEqual({
      url: '/api/jira/connections/j%201/credential',
      method: 'PUT',
      body: { token: TOKEN },
    });
  });

  it('does not put the token into a failure', async () => {
    const { api } = apiWith(() => apiError(400, 'validation_failed'));
    const error = await caught(api.connections.putCredential('jc-1', { token: TOKEN }));
    expect(error).toBeInstanceOf(ApiClientError);
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(TOKEN);
  });

  it('gets, patches, checks, reads fields and reads, and deletes', async () => {
    const one = apiWith(() => json(jiraConnection()));
    await one.api.connections.get('jc-1');
    expect(call(one.fetch)).toMatchObject({ url: '/api/jira/connections/jc-1', method: 'GET' });

    const patched = apiWith(() => json(jiraConnection('jc-1', { writes: 'enabled' })));
    await expect(
      patched.api.connections.update('jc-1', { writesEnabled: true }),
    ).resolves.toMatchObject({ writes: 'enabled' });
    expect(call(patched.fetch)).toEqual({
      url: '/api/jira/connections/jc-1',
      method: 'PATCH',
      body: { writesEnabled: true },
    });

    const checked = apiWith(() => json(jiraConnection('jc-1', { state: 'forbidden' })));
    await expect(checked.api.connections.check('jc-1')).resolves.toMatchObject({
      status: { state: 'forbidden' },
    });
    expect(call(checked.fetch)).toEqual({
      url: '/api/jira/connections/jc-1/check',
      method: 'POST',
      body: undefined,
    });

    const fields = apiWith(() =>
      json({
        items: [{ id: 'customfield_10050', name: 'Kabul', custom: true, schemaType: 'string' }],
      }),
    );
    await expect(fields.api.connections.fields('jc-1')).resolves.toMatchObject({
      items: [{ id: 'customfield_10050' }],
    });
    expect(call(fields.fetch).url).toBe('/api/jira/connections/jc-1/fields');

    const projects = apiWith(() =>
      json({ items: [{ key: 'DEMO', id: '10000', name: 'Demo' }], truncated: true }),
    );
    await expect(projects.api.connections.projects('jc-1')).resolves.toEqual({
      items: [{ key: 'DEMO', id: '10000', name: 'Demo' }],
      truncated: true,
    });
    expect(call(projects.fetch)).toMatchObject({
      url: '/api/jira/connections/jc-1/projects',
      method: 'GET',
    });

    const policy = apiWith(() =>
      json(jiraConnection('jc-1', { contentPolicy: 'local_only', extraFields: ['customfield_7'] })),
    );
    await expect(
      policy.api.connections.update('jc-1', {
        contentPolicy: 'local_only',
        extraFields: ['customfield_7'],
      }),
    ).resolves.toMatchObject({ contentPolicy: 'local_only', extraFields: ['customfield_7'] });
    expect(call(policy.fetch)).toEqual({
      url: '/api/jira/connections/jc-1',
      method: 'PATCH',
      body: { contentPolicy: 'local_only', extraFields: ['customfield_7'] },
    });

    const reads = apiWith(() => json({ items: [jiraRead()] }));
    await reads.api.connections.issueReads('jc-1', 'DEMO-1');
    expect(call(reads.fetch).url).toBe('/api/jira/connections/jc-1/issues/DEMO-1/reads');

    const removed = apiWith(empty);
    await expect(removed.api.connections.remove('jc-1')).resolves.toBeUndefined();
    expect(call(removed.fetch)).toMatchObject({
      url: '/api/jira/connections/jc-1',
      method: 'DELETE',
    });
  });

  it('rejects a connection that does not match the contract', async () => {
    const bad = { ...jiraConnection(), status: { ...jiraConnection().status, state: 'bagli' } };
    const { api } = apiWith(() => json(bad));
    await expect(api.connections.check('jc-1')).rejects.toMatchObject({
      kind: 'invalid_response',
    });
  });
});

describe('jira api: reading', () => {
  it('resolves a text, reads an issue and its related items', async () => {
    const resolved = apiWith(() => json({ mentions: [], rejected: [] }));
    await resolved.api.resolve('DEMO-1 bak');
    expect(call(resolved.fetch)).toEqual({
      url: '/api/jira/resolve',
      method: 'POST',
      body: { text: 'DEMO-1 bak' },
    });

    const body = { ref: 'DEMO-1', connectionId: 'jc-1', conversationId: 'c1' };
    const read = apiWith(() => json(jiraRead(), 201));
    await expect(read.api.issues.read(body)).resolves.toMatchObject({ issueKey: 'DEMO-1' });
    expect(call(read.fetch)).toEqual({ url: '/api/jira/issues/read', method: 'POST', body });

    const related = apiWith(() =>
      json({
        connectionId: 'jc-1',
        issueKey: 'DEMO-1',
        comments: [],
        commentsTotal: 0,
        subtasks: [],
        links: [],
        truncated: { comments: false, subtasks: false, links: false },
        questions: [],
        redactions: 0,
      }),
    );
    const ask = { connectionId: 'jc-1', issueKey: 'DEMO-1', kinds: ['comments' as const] };
    await related.api.issues.related(ask);
    expect(call(related.fetch)).toEqual({
      url: '/api/jira/issues/related',
      method: 'POST',
      body: ask,
    });
  });

  it('defaults focusChangedFrom to null for a read written before the field existed', async () => {
    const { focusChangedFrom: _dropped, ...old } = jiraRead();
    const { api } = apiWith(() => json(old));
    await expect(api.reads.get('jr-1')).resolves.toMatchObject({ focusChangedFrom: null });
  });

  it('reads a stored read and its diff, with and without `against`', async () => {
    const diff = {
      fromReadId: 'jr-0',
      toReadId: 'jr-1',
      fromUpdated: 'a',
      toUpdated: 'b',
      changed: false,
      fields: [],
      criteria: { added: [], removed: [], unchangedIds: [] },
    };
    const plain = apiWith(() => json(diff));
    await plain.api.reads.diff('jr-1');
    expect(call(plain.fetch).url).toBe('/api/jira/reads/jr-1/diff');
    const against = apiWith(() => json(diff));
    await against.api.reads.diff('jr-1', 'jr 0');
    expect(call(against.fetch).url).toBe('/api/jira/reads/jr-1/diff?against=jr+0');
  });

  it('reads the conversation context, clears the focus, reads and rechecks a run link', async () => {
    const context = {
      conversationId: 'c1',
      focus: null,
      read: null,
      proposals: [],
      questions: [],
      runs: [],
      analysis: null,
      regressionCandidates: [],
    };
    const got = apiWith(() => json(context));
    // The FAZ 7.1 fields are additive: an older answer without them reads as empty.
    await expect(got.api.conversation.context('c1')).resolves.toEqual({
      ...context,
      answers: [],
      agentQuestionsAt: null,
      reads: [],
    });
    expect(call(got.fetch).url).toBe('/api/conversations/c1/jira');

    const cleared = apiWith(empty);
    await cleared.api.conversation.clearFocus('c1');
    expect(call(cleared.fetch)).toMatchObject({
      url: '/api/conversations/c1/jira/focus',
      method: 'DELETE',
    });

    const none = apiWith(() => apiError(404, 'not_found'));
    await expect(none.api.runs.link('run-1')).rejects.toMatchObject({ status: 404 });
    expect(call(none.fetch).url).toBe('/api/test-runs/run-1/jira');

    const recheck = apiWith(() => apiError(502, 'jira_unavailable'));
    await expect(recheck.api.runs.recheck('run-1')).rejects.toMatchObject({ status: 502 });
    expect(call(recheck.fetch)).toMatchObject({
      url: '/api/test-runs/run-1/jira/recheck',
      method: 'POST',
    });
  });
});

describe('jira api: defect drafts and the guarded write', () => {
  it('lists, creates, reads, patches and cancels a draft', async () => {
    const listed = apiWith(() => json({ items: [jiraDefectDraft()] }));
    await listed.api.defectDrafts.list({ runId: 'run-1' });
    expect(call(listed.fetch).url).toBe('/api/jira/defect-drafts?runId=run-1');
    const all = apiWith(() => json({ items: [] }));
    await all.api.defectDrafts.list();
    expect(call(all.fetch).url).toBe('/api/jira/defect-drafts');

    const created = apiWith(() => json(jiraDefectDraft(), 201));
    await created.api.defectDrafts.create({ runId: 'run-1', caseId: 'case-1' });
    expect(call(created.fetch)).toEqual({
      url: '/api/jira/defect-drafts',
      method: 'POST',
      body: { runId: 'run-1', caseId: 'case-1' },
    });

    const got = apiWith(() => json(jiraDefectDraft()));
    await got.api.defectDrafts.get('jd-1');
    expect(call(got.fetch)).toMatchObject({ url: '/api/jira/defect-drafts/jd-1', method: 'GET' });

    const patched = apiWith(() => json(jiraDefectDraft('jd-1', { title: 'Yeni' })));
    await patched.api.defectDrafts.update('jd-1', { title: 'Yeni' });
    expect(call(patched.fetch)).toEqual({
      url: '/api/jira/defect-drafts/jd-1',
      method: 'PATCH',
      body: { title: 'Yeni' },
    });

    const cancelled = apiWith(() => json(jiraDefectDraft('jd-1', { status: 'cancelled' })));
    await expect(cancelled.api.defectDrafts.cancel('jd-1')).resolves.toMatchObject({
      status: 'cancelled',
    });
    expect(call(cancelled.fetch)).toMatchObject({
      url: '/api/jira/defect-drafts/jd-1/cancel',
      method: 'POST',
    });
  });

  it('previews, approves with the content hash, lists approvals and executes', async () => {
    const target = { connectionId: 'jc-1', operation: 'comment' as const, issueKey: 'DEMO-1' };
    const preview = {
      draftId: 'jd-1',
      target: { ...target, projectKey: null, issueType: null },
      siteOrigin: 'https://ornek.atlassian.net',
      method: 'POST',
      path: '/rest/api/3/issue/DEMO-1/comment',
      body: '{}',
      contentHash: JIRA_HASH,
      idempotencyKey: 'b'.repeat(16),
      writesEnabled: true,
      blockers: [],
      blockerReasons: [],
    };
    const previewed = apiWith(() => json(preview));
    await expect(previewed.api.defectDrafts.writePreview('jd-1', target)).resolves.toEqual(preview);
    expect(call(previewed.fetch)).toEqual({
      url: '/api/jira/defect-drafts/jd-1/write-preview',
      method: 'POST',
      body: target,
    });

    const approved = apiWith(() => json(jiraWriteApproval(), 201));
    await approved.api.defectDrafts.approve('jd-1', { ...target, contentHash: JIRA_HASH });
    expect(call(approved.fetch)).toEqual({
      url: '/api/jira/defect-drafts/jd-1/approvals',
      method: 'POST',
      body: { ...target, contentHash: JIRA_HASH },
    });

    const listed = apiWith(() => json({ items: [jiraWriteApproval()] }));
    await listed.api.defectDrafts.approvals('jd-1');
    expect(call(listed.fetch)).toMatchObject({
      url: '/api/jira/defect-drafts/jd-1/approvals',
      method: 'GET',
    });

    const ambiguous = { approval: jiraWriteApproval('ja-1', { status: 'ambiguous' }) };
    const executed = apiWith(() => json({ ...ambiguous, outcome: 'created' }));
    await expect(executed.api.approvals.execute('ja-1')).resolves.toMatchObject({
      approval: { status: 'ambiguous' },
    });
    expect(call(executed.fetch)).toMatchObject({
      url: '/api/jira/approvals/ja-1/execute',
      method: 'POST',
    });
  });
});

describe('jira error helpers', () => {
  const fail = async (
    status: number,
    code: string,
    details?: { path: string; message: string }[],
  ) => {
    const { api } = apiWith(() => apiError(status, code, details));
    return caught(api.connections.get('jc-1'));
  };

  it.each([
    [409, 'jira_not_configured', 'notConfigured'],
    [409, 'jira_site_ambiguous', 'siteAmbiguous'],
    [409, 'jira_write_refused', 'writeRefused'],
    [400, 'jira_site_not_allowed', 'siteNotAllowed'],
    [404, 'jira_issue_not_found', 'issueNotFound'],
    [429, 'jira_rate_limited', 'rateLimited'],
    [502, 'jira_forbidden', 'forbidden'],
    [502, 'jira_auth_invalid', 'authInvalid'],
    [502, 'jira_unavailable', 'unavailable'],
    [502, 'jira_bad_response', 'badResponse'],
  ] as const)('tells %i %s apart', async (status, code, name) => {
    const error = await fail(status, code);
    expect(jiraErrorCode(error)).toBe(code);
    expect(isJiraError(error)).toBe(true);
    expect(isJiraError(error, code)).toBe(true);
    for (const [other, test] of Object.entries(jiraErrors)) {
      if (other === 'unsettled') continue;
      expect(test(error)).toBe(other === name);
    }
  });

  it('reads retryAfterSec and the reason from the details', async () => {
    const limited = await fail(429, 'jira_rate_limited', [
      { path: 'retryAfterSec', message: '30' },
    ]);
    expect(jiraRetryAfterSec(limited)).toBe(30);
    expect(describeJiraFailure(limited)).toMatchObject({
      code: 'jira_rate_limited',
      retryAfterSec: 30,
      retryable: true,
      unsettled: false,
      requestId: 'r-1',
    });
    expect(jiraRetryAfterSec(await fail(429, 'jira_rate_limited'))).toBeNull();
    const odd = await fail(429, 'jira_rate_limited', [{ path: 'retryAfterSec', message: '-1' }]);
    expect(jiraRetryAfterSec(odd)).toBeNull();

    const down = await fail(502, 'jira_unavailable', [{ path: 'reason', message: 'timeout' }]);
    expect(jiraErrorReason(down)).toBe('timeout');
    expect(describeJiraFailure(down).retryable).toBe(true);
    expect(describeJiraFailure(await fail(502, 'jira_forbidden')).retryable).toBe(false);
  });

  it('recognises an unsettled refusal, and only that', async () => {
    const unsettled = await fail(409, 'jira_write_refused', [
      { path: 'reason', message: 'unsettled' },
    ]);
    expect(isJiraUnsettled(unsettled)).toBe(true);
    expect(jiraErrors.unsettled(unsettled)).toBe(true);
    expect(describeJiraFailure(unsettled)).toMatchObject({
      code: 'jira_write_refused',
      reason: 'unsettled',
      unsettled: true,
      retryable: false,
    });
    const disabled = await fail(409, 'jira_write_refused', [
      { path: 'reason', message: 'writes_disabled' },
    ]);
    expect(isJiraUnsettled(disabled)).toBe(false);
  });

  it('keeps a jira_* code this build does not know, as the server sent it', async () => {
    const unknown = await fail(502, 'jira_future_code');
    expect(jiraErrorCode(unknown)).toBeNull();
    expect(describeJiraFailure(unknown)).toMatchObject({
      code: null,
      serverCode: 'jira_future_code',
      retryable: false,
    });
    expect(describeJiraFailure(await fail(502, 'jira_forbidden')).serverCode).toBe(
      'jira_forbidden',
    );
    expect(describeJiraFailure(await fail(404, 'not_found')).serverCode).toBeNull();
  });

  it('is not a Jira failure for other errors', async () => {
    const other = await fail(404, 'not_found');
    expect(jiraErrorCode(other)).toBeNull();
    expect(isJiraError(other)).toBe(false);
    expect(jiraErrorCode(new Error('x'))).toBeNull();
    expect(isJiraUnsettled(new Error('x'))).toBe(false);
    expect(describeJiraFailure(new ApiClientError('network', 'yok'))).toMatchObject({
      code: null,
      retryable: true,
      message: 'yok',
    });
  });

  it('says "connected" for exactly one state', () => {
    const states = [
      'not_checked',
      'connected',
      'invalid_credentials',
      'forbidden',
      'unreachable',
      'rate_limited',
      'site_not_allowed',
      'no_credential',
      'error',
    ] as const;
    expect(states.filter((state) => isJiraConnected(jiraConnection('j', { state })))).toEqual([
      'connected',
    ]);
  });
});
