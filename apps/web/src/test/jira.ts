import {
  JiraConnection,
  JiraDefectDraft,
  JiraIssue,
  JiraIssueRead,
  type JiraConnectionState,
  type JiraCriterion,
  type JiraWriteApproval,
} from '@studio/contracts';

/**
 * Test fixtures only (FAZ 7): contract-valid Jira objects. J2–J4 bunu kullanır; eksik bir
 * kalıp gerekiyorsa buraya küçük bir ek yazılır. Nothing here is a real site, account or token.
 */

const T0 = '2026-12-19T10:00:00.000Z';
export const JIRA_HASH = 'a'.repeat(64);

export function jiraConnection(
  id = 'jc-1',
  over: Partial<Omit<JiraConnection, 'status'>> & {
    state?: JiraConnectionState;
    status?: Partial<JiraConnection['status']>;
  } = {},
): JiraConnection {
  const { state = 'connected', status, ...rest } = over;
  // Parsed, so fields the contract defaults need not be repeated here.
  return JiraConnection.parse({
    id,
    baseUrl: 'https://ornek.atlassian.net',
    deployment: 'cloud',
    authMethod: 'api_token',
    apiVersion: '3',
    accountLabel: 'Şirket Jira',
    credentialStored: true,
    writes: 'disabled',
    criteriaFields: [],
    createdAt: T0,
    updatedAt: T0,
    ...rest,
    status: {
      state,
      checkedAt: state === 'not_checked' ? null : T0,
      detail: null,
      httpStatus: state === 'connected' ? 200 : null,
      retryAfterSec: null,
      lastConnectedAt: state === 'connected' ? T0 : null,
      remoteDisplayName: state === 'connected' ? 'QA Bot' : null,
      ...status,
    },
  });
}

export function jiraIssue(key = 'DEMO-1', over: Partial<JiraIssue> = {}): JiraIssue {
  // Parsed, so fields the contract defaults need not be repeated here.
  return JiraIssue.parse({
    connectionId: 'jc-1',
    key,
    projectKey: key.split('-')[0] ?? 'DEMO',
    url: `https://ornek.atlassian.net/browse/${key}`,
    summary: 'Sepete ürün ekleme',
    description: 'Kullanıcı sepete ürün ekleyebilmeli.',
    descriptionFormat: 'adf',
    status: 'In Progress',
    issueType: 'Story',
    priority: 'High',
    labels: [],
    components: [],
    fixVersions: [],
    created: T0,
    updated: T0,
    attachments: [],
    counts: { subtasks: 0, links: 0, attachments: 0 },
    redactions: 0,
    truncated: false,
    ...over,
  });
}

export function jiraCriterion(index = 1, over: Partial<JiraCriterion> = {}): JiraCriterion {
  return {
    id: `AC-${String(index).padStart(10, '0')}`,
    issueKey: 'DEMO-1',
    kind: 'explicit',
    sourceField: 'customfield_10050',
    sourceLabel: 'Kabul Kriterleri (customfield_10050)',
    text: `Kriter ${index}`,
    order: index - 1,
    rationale: null,
    ...over,
  };
}

export function jiraRead(id = 'jr-1', over: Partial<JiraIssueRead> = {}): JiraIssueRead {
  const issue = over.issue ?? jiraIssue(over.issueKey ?? 'DEMO-1');
  // Parsed, so fields the contract defaults need not be repeated here.
  return JiraIssueRead.parse({
    id,
    connectionId: issue.connectionId,
    issueKey: issue.key,
    conversationId: null,
    readAt: T0,
    jiraUpdated: issue.updated,
    contentHash: JIRA_HASH,
    issue,
    criteria: [jiraCriterion(1, { issueKey: issue.key })],
    questions: [],
    environment: { status: 'not_requested', requested: null, environmentId: null, candidates: [] },
    previousReadId: null,
    changedSincePrevious: false,
    focusChangedFrom: null,
    ...over,
  });
}

export function jiraDefectDraft(id = 'jd-1', over: Partial<JiraDefectDraft> = {}): JiraDefectDraft {
  // Parsed, so fields the contract defaults need not be repeated here.
  return JiraDefectDraft.parse({
    id,
    runId: 'run-1',
    caseId: 'case-1',
    connectionId: 'jc-1',
    issueKey: 'DEMO-1',
    title: 'Sepete eklenen ürün görünmüyor',
    environment: 'Test',
    steps: ['Ürün sayfasını aç', 'Sepete ekle'],
    expected: 'Sepette 1 ürün',
    actual: 'Sepet boş',
    reproduction: 'yeniden doğrulanmadı',
    evidence: [],
    status: 'draft',
    contentHash: JIRA_HASH,
    published: null,
    createdAt: T0,
    updatedAt: T0,
    ...over,
  });
}

export function jiraWriteApproval(
  id = 'ja-1',
  over: Partial<JiraWriteApproval> = {},
): JiraWriteApproval {
  return {
    id,
    draftId: 'jd-1',
    connectionId: 'jc-1',
    siteOrigin: 'https://ornek.atlassian.net',
    operation: 'comment',
    issueKey: 'DEMO-1',
    projectKey: null,
    issueType: null,
    contentHash: JIRA_HASH,
    idempotencyKey: 'b'.repeat(16),
    status: 'approved',
    remote: null,
    detail: null,
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
}
