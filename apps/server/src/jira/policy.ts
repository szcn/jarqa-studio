/**
 * Content policy enforcement (K-115, K-120). Under `local_only` a Claude-backed agent sees a Jira
 * issue only as a `JiraAgentEnvelope`: keys, ids, source field ids, counts, question kinds and the
 * environment the user registered in Studio. Summary, description, criterion text, comments,
 * field values, attachment names and person tokens never leave Studio.
 *
 * The envelope is built from the read field by field and then validated with the contract's
 * STRICT schema: an unknown key (leaked content) fails the parse, and the tool answers with an
 * error rather than with content.
 */
import { JiraAgentEnvelope, jiraAgentSourceRef } from '@studio/contracts';
import type { JiraContentPolicy, JiraIssueAnalysis, JiraIssueRead } from '@studio/contracts';
import { riskScore } from './analysis.ts';

/** `local_only` unless the policy says otherwise: an unknown value never lets content out. */
export function allowsExternalModel(policy: JiraContentPolicy | null | undefined): boolean {
  return policy === 'external_model_allowed';
}

const ENVELOPE_FIELD = /^(description|environment|agent|customfield_\d{1,12})$/;

/** The content-free envelope of a read. Throws (zod) when the result would not be strict-valid. */
export function agentEnvelope(
  read: JiraIssueRead,
  extra: { comments?: number | null } = {},
): JiraAgentEnvelope {
  return JiraAgentEnvelope.parse({
    key: read.issueKey,
    readId: read.id,
    // Never the site's host or cloudId (#140): a connection-local alias and the issue id.
    sourceRef:
      read.issue.issueId !== null && read.issue.issueId !== undefined
        ? jiraAgentSourceRef(read.connectionId, read.issue.issueId)
        : null,
    criteria: read.criteria.map((criterion) => ({
      id: criterion.id,
      origin: criterion.kind,
      // A source field of an unknown shape fails the strict parse below (fail closed).
      field: ENVELOPE_FIELD.test(criterion.sourceField) ? criterion.sourceField : '!',
    })),
    counts: {
      criteria: read.criteria.length,
      comments: extra.comments ?? null,
      subtasks: read.issue.counts.subtasks,
      links: read.issue.counts.links,
      attachments: read.issue.counts.attachments,
    },
    questions: read.questions.map((question) => ({
      id: question.id,
      kind: question.kind,
      criterionId: question.criterionId,
    })),
    environment: read.environment,
    contentWithheld: true,
    policy: 'local_only',
  });
}

/**
 * One line of the deterministic analysis for the agent: level, score, factor codes and weights,
 * counts. Only Studio's own values (no Jira text), so it is the same under both policies.
 */
export function analysisLine(analysis: JiraIssueAnalysis): string {
  const { risk, scope } = analysis;
  const factors = risk.factors.map((factor) => `${factor.code} ${factor.weight}`).join(', ');
  const criteria = scope.inScope.filter((item) => item.source === 'criterion').length;
  const components = scope.inScope.filter((item) => item.source === 'component').length;
  return `Kural tabanlı analiz (model değil): risk ${risk.level} (puan ${riskScore(risk)}${factors ? `: ${factors}` : ''}); kapsamda ${criteria} kriter, ${components} bileşen; kapsam dışı ${scope.outOfScope.length}.`;
}
