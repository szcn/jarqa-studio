import {
  ConversationJiraContext,
  JiraIssueRead,
  type JiraCriterion,
  type JiraRunLink,
} from '@studio/contracts';

/** Test helpers only: contract-shaped Jira reads for the panel's tests. */

export const AC1 = 'AC-0000000001';
export const AC2 = 'AC-0000000002';
export const AC_AI = 'AC-00000000a1';
export const AC_ASSUMED = 'AC-00000000b1';

export function criterion(id = AC1, over: Partial<JiraCriterion> = {}): JiraCriterion {
  return {
    id,
    issueKey: 'DEMO-1',
    kind: 'explicit',
    sourceField: 'description',
    sourceLabel: 'Açıklama',
    text: `Kriter ${id}`,
    order: 0,
    rationale: null,
    ...over,
  };
}

export function jiraRead(id = 'read-1', over: Partial<JiraIssueRead> = {}): JiraIssueRead {
  const { issue, ...rest } = over;
  return JiraIssueRead.parse({
    id,
    connectionId: 'conn-1',
    issueKey: 'DEMO-1',
    conversationId: null,
    readAt: '2026-12-19T10:00:00.000Z',
    jiraUpdated: '2026-12-18T09:30:00.000+0300',
    contentHash: 'a'.repeat(64),
    issue: {
      connectionId: 'conn-1',
      key: 'DEMO-1',
      projectKey: 'DEMO',
      url: 'https://ornek.atlassian.net/browse/DEMO-1',
      summary: 'Giriş formu doğrulaması',
      description: 'Kullanıcı e-posta ve parola ile giriş yapar.',
      descriptionFormat: 'adf',
      status: 'In Progress',
      issueType: 'Story',
      priority: 'High',
      labels: [],
      components: [],
      fixVersions: [],
      created: '2026-12-01T08:00:00.000+0000',
      updated: '2026-12-18T09:30:00.000+0300',
      attachments: [],
      counts: { subtasks: 0, links: 0, attachments: 0 },
      redactions: 0,
      truncated: false,
      ...issue,
    },
    criteria: [criterion(AC1), criterion(AC2, { order: 1 })],
    questions: [],
    environment: { status: 'not_requested', requested: null, environmentId: null, candidates: [] },
    previousReadId: null,
    changedSincePrevious: false,
    focusChangedFrom: null,
    ...rest,
  });
}

export function conversationContext(
  read: JiraIssueRead,
  over: Partial<ConversationJiraContext> = {},
): ConversationJiraContext {
  return ConversationJiraContext.parse({
    conversationId: 'conv-1',
    focus: {
      connectionId: read.connectionId,
      issueKey: read.issueKey,
      readId: read.id,
      setAt: read.readAt,
    },
    read,
    proposals: [],
    questions: read.questions,
    runs: [],
    ...over,
  });
}

export function runLink(read: JiraIssueRead, over: Partial<JiraRunLink> = {}): JiraRunLink {
  return {
    runId: 'run-1',
    connectionId: read.connectionId,
    issueKey: read.issueKey,
    linkedAt: '2026-12-19T10:05:00.000Z',
    snapshot: read,
    criteria: read.criteria,
    latest: null,
    diff: null,
    traceability: [],
    ...over,
  };
}
