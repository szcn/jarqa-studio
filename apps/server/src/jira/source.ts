/**
 * Revision and source document of a Jira read (K-114, K-118). Pure: no network, no storage.
 *
 *  - `contentHashOf`: the read's content hash, version `JIRA_CONTENT_HASH_VERSION` — only fields
 *    that come from Jira and describe the issue (not the reader, not Studio's derived views such as
 *    the URL, the Markdown, the redaction counter).
 *  - `contentChanged`: two reads are compared by hash only when their hashes have the same
 *    version; otherwise (a read saved before this version) Jira's own `updated` stamp decides, so
 *    re-reading an unchanged issue never reports a change because Studio's hash changed.
 *  - `toSourceDocument`: the connector-independent document a future knowledge store (Hindsight)
 *    would take. Built on demand; this phase never stores or sends it anywhere.
 *  - `jiraSourceRef`: the read as a shared `SourceRef` (FAZ 7.1 §6, K-160).
 */
import { createHash } from 'node:crypto';
import { JIRA_CONTENT_HASH_VERSION, JiraSourceDocument, SourceRef } from '@studio/contracts';
import type {
  JiraConnection,
  JiraCriterion,
  JiraIssue,
  JiraIssueRead,
  JiraRelated,
} from '@studio/contracts';
import { ConflictError } from '../errors.ts';
import { cutMarkdown, escapeMarkdown, textToMarkdown } from './markdown.ts';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** The content hash of a read (version `JIRA_CONTENT_HASH_VERSION`). */
export function contentHashOf(issue: JiraIssue, criteria: readonly JiraCriterion[]): string {
  return sha256(
    JSON.stringify({
      v: JIRA_CONTENT_HASH_VERSION,
      issue: {
        key: issue.key,
        projectKey: issue.projectKey,
        summary: issue.summary,
        description: issue.description,
        descriptionFormat: issue.descriptionFormat,
        status: issue.status,
        issueType: issue.issueType,
        priority: issue.priority,
        labels: issue.labels,
        components: issue.components,
        fixVersions: issue.fixVersions,
        created: issue.created,
        attachments: issue.attachments.map((a) => [a.id, a.filename, a.mimeType, a.sizeBytes]),
        counts: issue.counts,
        resolution: issue.resolution?.name ?? null,
        resolutionDate: issue.resolutionDate,
        parent: issue.parent ? [issue.parent.key, issue.parent.isEpic] : null,
        customFields: issue.customFields.map((field) => [field.id, field.text]),
      },
      criteria: criteria.map((c) => [c.id, c.sourceField, c.text]),
    }),
  );
}

const versionOf = (read: JiraIssueRead): number => read.revision?.hashVersion ?? 1;

/** Did the content change from `from` to `to` (two reads of one issue)? */
export function contentChanged(from: JiraIssueRead, to: JiraIssueRead): boolean {
  if (versionOf(from) === versionOf(to)) return from.contentHash !== to.contentHash;
  // Not comparable: the hashes cover different field sets. Re-baseline on Jira's own stamp.
  return from.jiraUpdated !== to.jiraUpdated;
}

/** Does the read carry the fields a source document needs (made after K-114 was implemented)? */
export function hasSourceIdentity(read: JiraIssueRead): boolean {
  const issue = read.issue;
  return (
    issue.issueId !== null &&
    issue.sourceId !== null &&
    issue.project !== null &&
    issue.accessScope !== null
  );
}

const SOURCE_REF_TITLE_MAX = 300;

/**
 * A read → shared `SourceRef` (K-160): `id` is the stable `JiraSourceId` (it names the site, so
 * it stays local and is never put into a model's context), `revision` the read's content hash,
 * `uri` the issue's address on the registered site (the read's URL is built from the connection's
 * own base address, never from Jira text). Null for a read made before the source fields existed.
 */
export function jiraSourceRef(read: JiraIssueRead): SourceRef | null {
  const issue = read.issue;
  if (issue.sourceId === null) return null;
  const title = `${issue.key} · ${issue.summary.replace(/\s+/g, ' ').trim()}`;
  let uri: string | undefined;
  try {
    const url = new URL(issue.url);
    if (url.protocol === 'https:' || url.protocol === 'http:') uri = url.href;
  } catch {
    uri = undefined;
  }
  return SourceRef.parse({
    kind: 'jira',
    id: issue.sourceId,
    title:
      title.length > SOURCE_REF_TITLE_MAX ? `${title.slice(0, SOURCE_REF_TITLE_MAX - 1)}…` : title,
    ...(uri !== undefined && uri.length <= 2000 ? { uri } : {}),
    revision: read.contentHash,
    retrievedAt: read.readAt,
  });
}

const SOURCE_MARKDOWN_MAX = 60_000;
const SOURCE_LINKS_MAX = 100;
const SOURCE_CRITERIA_MAX = 200;

/**
 * A read → `JiraSourceDocument`. `related` (optional, of the same issue) adds subtask and link
 * keys and says whether restricted comments were filtered. A read made before the source fields
 * existed has no stable identity: refused (`ConflictError`), the issue must be read again.
 */
export function toSourceDocument(
  read: JiraIssueRead,
  connection: Pick<JiraConnection, 'id' | 'contentPolicy'>,
  related?: JiraRelated,
): JiraSourceDocument {
  const issue = read.issue;
  if (!hasSourceIdentity(read) || connection.id !== read.connectionId)
    throw new ConflictError(
      'Bu okuma kaynak kimliği (issueId, sourceId, proje, erişim kapsamı) taşımıyor; kaydı yeniden okuyun.',
    );
  const own = related !== undefined && related.issueKey === read.issueKey ? related : undefined;
  const revision = read.revision ?? {
    jiraUpdated: read.jiraUpdated,
    contentHash: read.contentHash,
    readId: read.id,
    previousReadId: read.previousReadId,
    hashVersion: 1,
  };
  const accessScope = {
    ...issue.accessScope!,
    commentVisibilityFiltered:
      issue.accessScope!.commentVisibilityFiltered || (own?.restrictedCommentsHidden ?? 0) > 0,
  };
  const criteria = read.criteria.slice(0, SOURCE_CRITERIA_MAX);
  const ref = jiraSourceRef(read);

  const field = (label: string, value: string | null): string =>
    value === null || value === '' ? '' : `- ${label}: ${escapeMarkdown(value)}`;
  const parent = issue.parent
    ? `${issue.parent.key}${issue.parent.isEpic ? ' (epic)' : ''}${issue.parent.summary ? ` · ${issue.parent.summary}` : ''}`
    : null;
  const sections = [
    `# ${escapeMarkdown(issue.key)} · ${escapeMarkdown(issue.summary.replace(/\s+/g, ' '))}`,
    [
      field('Proje', `${issue.project!.name} (${issue.project!.key})`),
      field('Tür', issue.issueType),
      field('Durum', issue.status),
      field('Öncelik', issue.priority),
      field('Çözüm', issue.resolution?.name ?? null),
      field('Çözüm tarihi', issue.resolutionDate),
      field('Üst kayıt', parent),
      field('Etiketler', issue.labels.join(', ')),
      field('Bileşenler', issue.components.join(', ')),
      field('Sürümler', issue.fixVersions.join(', ')),
      field('Güncellendi', issue.updated),
      field('Kaynak', issue.url),
    ]
      .filter((line) => line !== '')
      .join('\n'),
    issue.descriptionMarkdown !== ''
      ? `## Açıklama\n\n${issue.descriptionMarkdown}`
      : issue.description !== ''
        ? `## Açıklama\n\n${textToMarkdown(issue.description)}`
        : '',
    criteria.length > 0
      ? `## Kabul kriterleri\n\n${criteria
          .map(
            (c, i) =>
              `${i + 1}. ${escapeMarkdown(c.text.replace(/\s+/g, ' '))} (${c.id}, ${c.kind})`,
          )
          .join('\n')}`
      : '',
    issue.customFields.length > 0
      ? `## Özel alanlar\n\n${issue.customFields
          .map(
            (f) =>
              `- **${escapeMarkdown(f.name)}:** ${escapeMarkdown(f.text.replace(/\s+/g, ' '))}`,
          )
          .join('\n')}`
      : '',
  ].filter((section) => section !== '');

  return JiraSourceDocument.parse({
    sourceId: issue.sourceId,
    system: 'jira',
    issueId: issue.issueId,
    key: issue.key,
    project: issue.project,
    url: issue.url,
    title: issue.summary,
    updatedAt: issue.updated,
    revision,
    accessScope,
    markdown: cutMarkdown(sections.join('\n\n'), SOURCE_MARKDOWN_MAX),
    fields: {
      type: issue.issueType,
      status: issue.status,
      priority: issue.priority,
      labels: issue.labels,
      components: issue.components,
      resolution: issue.resolution,
      parent: issue.parent,
    },
    acceptanceCriteria: criteria.map((c) => ({ id: c.id, text: c.text, origin: c.kind })),
    links: {
      subtasks: (own?.subtasks ?? [])
        .slice(0, SOURCE_LINKS_MAX)
        .map((ref) => ({ key: ref.key, relation: 'subtask', direction: 'subtask' as const })),
      related: (own?.links ?? [])
        .slice(0, SOURCE_LINKS_MAX)
        .map((ref) => ({ key: ref.key, relation: ref.relation, direction: ref.direction })),
    },
    contentPolicy: connection.contentPolicy,
    // Always present here: `hasSourceIdentity` above guarantees the `sourceId`.
    ...(ref !== null ? { ref } : {}),
  });
}
