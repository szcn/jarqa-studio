/**
 * #227: a Jira site that is deleted and added again gets its old conversations back.
 *
 * A re-added site is a NEW connection (new id). Rows that still carry the deleted connection's id
 * are orphans: the conversation's Jira panel answers 404 for them. This module re-points such
 * rows to the one existing connection whose site is EXACTLY the site the row's record was read
 * from: same origin (scheme + host + port) and same context path.
 *
 * Where the site of a row comes from:
 * - `jira_issue_reads`: its own stored record address (`read_json.issue.url`, built at read time
 *   as `<baseUrl>/browse/<KEY>`).
 * - `jira_run_links`: its own stored copy (`snapshot_json.issue.url`).
 * - `jira_conversation_focus`: no address of its own; the address of the read it points to
 *   (`read_id`).
 * - `jira_proposals`, `jira_question_answers`: no address and no read id; the reads of the same
 *   conversation, same (old) connection and same issue key, which must all name ONE site;
 *   otherwise the conversation's focus read for that connection and key. No such read: left alone.
 *
 * Never touched: `jira_defect_drafts` and `jira_write_approvals` (an approval is bound to the
 * exact connection it was given for), rows whose connection still exists, rows whose site matches
 * no connection or more than one (logged, not guessed).
 *
 * One transaction per run; a failure is logged and never thrown (start-up must go on). The log
 * carries ids and counts only: no credential, no issue text, no address.
 */
import type BetterSqlite3 from 'better-sqlite3';
import type { Logger } from '../logger.ts';

export interface RelinkCounts {
  reads: number;
  focus: number;
  runLinks: number;
  proposals: number;
  questionAnswers: number;
}

export interface RelinkResult {
  /** One entry per deleted connection whose rows moved. */
  relinked: Array<{ from: string; to: string; counts: RelinkCounts }>;
  /** Deleted connection ids with rows whose site more than one connection matches. */
  ambiguous: string[];
  /** False when the run failed (already logged). */
  ok: boolean;
}

type Row = Record<string, unknown>;

/**
 * Origin + context path without a trailing slash, as `normalizeSite` stores it; null when the
 * text is not a plain site address. The host is compared as URLs compare it (case-insensitive,
 * default port dropped); the path is compared exactly.
 */
export function siteOfBaseUrl(baseUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '')
    return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/** The site of a stored record address `<site>/browse/<KEY>`; null when it is not one. */
export function siteOfIssueUrl(issueUrl: unknown): string | null {
  if (typeof issueUrl !== 'string') return null;
  let url: URL;
  try {
    url = new URL(issueUrl);
  } catch {
    return null;
  }
  const match = /^(.*)\/browse\/[^/]+\/?$/.exec(url.pathname);
  if (!match) return null;
  return siteOfBaseUrl(`${url.origin}${match[1]}`);
}

interface StoredRead {
  site: string | null;
  /** The JSON with the connection id replaced; null when the stored JSON cannot be read. */
  rewritten: (to: string) => string | null;
}

/** A stored read / run copy: its site, and its JSON re-pointed (the copy names the connection). */
function storedRead(json: unknown, from: string): StoredRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(json));
  } catch {
    return { site: null, rewritten: () => null };
  }
  if (typeof parsed !== 'object' || parsed === null) return { site: null, rewritten: () => null };
  const read = parsed as { connectionId?: unknown; issue?: unknown };
  const issue =
    typeof read.issue === 'object' && read.issue !== null
      ? (read.issue as { connectionId?: unknown; url?: unknown })
      : null;
  return {
    site: siteOfIssueUrl(issue?.url),
    rewritten: (to) => {
      if (read.connectionId === from) read.connectionId = to;
      if (issue && issue.connectionId === from) issue.connectionId = to;
      return JSON.stringify(read);
    },
  };
}

const ORPHANS = `
  SELECT connection_id AS id FROM jira_issue_reads
  UNION SELECT connection_id FROM jira_conversation_focus
  UNION SELECT connection_id FROM jira_run_links
  UNION SELECT connection_id FROM jira_proposals
  UNION SELECT connection_id FROM jira_question_answers`;

function relink(sqlite: BetterSqlite3.Database): Omit<RelinkResult, 'ok'> {
  const all = (sql: string, ...params: string[]): Row[] =>
    sqlite.prepare(sql).all(...params) as Row[];
  const run = (sql: string, ...params: string[]): number =>
    sqlite.prepare(sql).run(...params).changes;

  const bySite = new Map<string, string[]>();
  const existing = new Set<string>();
  for (const row of all('SELECT id, base_url FROM jira_connections ORDER BY created_at, id')) {
    existing.add(String(row.id));
    const site = siteOfBaseUrl(String(row.base_url));
    if (site !== null) bySite.set(site, [...(bySite.get(site) ?? []), String(row.id)]);
  }
  const result: Omit<RelinkResult, 'ok'> = { relinked: [], ambiguous: [] };
  if (existing.size === 0) return result;

  const orphans = all(ORPHANS)
    .map((row) => String(row.id))
    .filter((id) => !existing.has(id))
    .sort();
  for (const from of orphans) {
    let ambiguous = false;
    /** The one connection of a site; null when none or (noted) more than one. */
    const targetOf = (site: string | null): string | null => {
      if (site === null) return null;
      const ids = bySite.get(site) ?? [];
      if (ids.length > 1) ambiguous = true;
      return ids.length === 1 ? ids[0]! : null;
    };
    const moved = new Map<string, RelinkCounts>();
    const count = (to: string, table: keyof RelinkCounts, changes: number): void => {
      if (changes === 0) return;
      const counts = moved.get(to) ?? {
        reads: 0,
        focus: 0,
        runLinks: 0,
        proposals: 0,
        questionAnswers: 0,
      };
      counts[table] += changes;
      moved.set(to, counts);
    };

    // Everything is decided from the rows as they are now, before any of them is changed.
    const reads = all(
      'SELECT id, conversation_id, issue_key, read_json FROM jira_issue_reads WHERE connection_id = ?',
      from,
    ).map((row) => ({ row, stored: storedRead(row.read_json, from) }));
    /** conversation + issue key → the sites its reads name. */
    const sitesOf = new Map<string, Set<string | null>>();
    for (const { row, stored } of reads) {
      if (typeof row.conversation_id !== 'string') continue;
      const key = `${row.conversation_id}\n${String(row.issue_key)}`;
      sitesOf.set(key, (sitesOf.get(key) ?? new Set()).add(stored.site));
    }
    const focusRows = all(
      `SELECT f.conversation_id, f.issue_key, r.read_json
         FROM jira_conversation_focus f LEFT JOIN jira_issue_reads r ON r.id = f.read_id
        WHERE f.connection_id = ?`,
      from,
    ).map((row) => ({
      row,
      site: typeof row.read_json !== 'string' ? null : storedRead(row.read_json, from).site,
    }));
    for (const { row, site } of focusRows) {
      const key = `${String(row.conversation_id)}\n${String(row.issue_key)}`;
      if (!sitesOf.has(key)) sitesOf.set(key, new Set([site]));
    }
    /** A row without an address: the single site its conversation's reads of that issue name. */
    const targetOfConversation = (conversationId: unknown, issueKey: unknown): string | null => {
      const sites = sitesOf.get(`${String(conversationId)}\n${String(issueKey)}`);
      if (!sites || sites.size !== 1) return null;
      return targetOf([...sites][0] ?? null);
    };
    const links = all(
      'SELECT run_id, snapshot_json FROM jira_run_links WHERE connection_id = ?',
      from,
    ).map((row) => ({ row, stored: storedRead(row.snapshot_json, from) }));
    const proposals = all(
      'SELECT DISTINCT conversation_id, issue_key FROM jira_proposals WHERE connection_id = ?',
      from,
    ).map((row) => ({ row, to: targetOfConversation(row.conversation_id, row.issue_key) }));
    const answers = all(
      'SELECT DISTINCT conversation_id, issue_key FROM jira_question_answers WHERE connection_id = ?',
      from,
    ).map((row) => ({ row, to: targetOfConversation(row.conversation_id, row.issue_key) }));

    for (const { row, stored } of reads) {
      const to = targetOf(stored.site);
      const json = to === null ? null : stored.rewritten(to);
      if (to === null || json === null) continue;
      count(
        to,
        'reads',
        run(
          'UPDATE jira_issue_reads SET connection_id = ?, read_json = ? WHERE id = ? AND connection_id = ?',
          to,
          json,
          String(row.id),
          from,
        ),
      );
    }
    for (const { row, stored } of links) {
      const to = targetOf(stored.site);
      const json = to === null ? null : stored.rewritten(to);
      if (to === null || json === null) continue;
      count(
        to,
        'runLinks',
        run(
          'UPDATE jira_run_links SET connection_id = ?, snapshot_json = ? WHERE run_id = ? AND connection_id = ?',
          to,
          json,
          String(row.run_id),
          from,
        ),
      );
    }
    for (const { row, site } of focusRows) {
      const to = targetOf(site);
      if (to === null) continue;
      count(
        to,
        'focus',
        run(
          'UPDATE jira_conversation_focus SET connection_id = ? WHERE conversation_id = ? AND connection_id = ?',
          to,
          String(row.conversation_id),
          from,
        ),
      );
    }
    for (const { row, to } of proposals) {
      if (to === null) continue;
      count(
        to,
        'proposals',
        run(
          'UPDATE jira_proposals SET connection_id = ? WHERE conversation_id = ? AND connection_id = ? AND issue_key = ?',
          to,
          String(row.conversation_id),
          from,
          String(row.issue_key),
        ),
      );
    }
    for (const { row, to } of answers) {
      if (to === null) continue;
      // OR IGNORE: a question answered again under the new connection keeps that answer (the
      // partial unique index of 0013); the old row then stays where it is.
      count(
        to,
        'questionAnswers',
        run(
          'UPDATE OR IGNORE jira_question_answers SET connection_id = ? WHERE conversation_id = ? AND connection_id = ? AND issue_key = ?',
          to,
          String(row.conversation_id),
          from,
          String(row.issue_key),
        ),
      );
    }
    for (const [to, counts] of moved) result.relinked.push({ from, to, counts });
    if (ambiguous) result.ambiguous.push(from);
  }
  return result;
}

/**
 * #227: re-points the rows of deleted connections to the connection that now holds the same
 * site. Run when a connection is added and once at server start; a second run finds nothing.
 */
export function relinkOrphanedRows(
  sqlite: BetterSqlite3.Database,
  logger: Logger,
  trigger: 'startup' | 'connection_added',
): RelinkResult {
  try {
    const result = sqlite.transaction(() => relink(sqlite))();
    for (const { from, to, counts } of result.relinked)
      logger.info(
        { trigger, connectionId: to, deletedConnectionId: from, ...counts },
        'jira rows of a deleted connection relinked to the re-added site (#227)',
      );
    for (const from of result.ambiguous)
      logger.warn(
        { trigger, deletedConnectionId: from },
        'jira rows of a deleted connection left alone: more than one connection has their site (#227)',
      );
    return { ...result, ok: true };
  } catch (err) {
    const error =
      err instanceof Error ? { name: err.name, code: (err as { code?: unknown }).code } : {};
    logger.error(
      { trigger, error },
      'jira relink of deleted connections failed; rows left as they were (#227)',
    );
    return { relinked: [], ambiguous: [], ok: false };
  }
}
