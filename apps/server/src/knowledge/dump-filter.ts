/**
 * Dump source filter (K-205): which records of a Jira dump a source takes. A record matches when
 * it matches ANY clause; a clause matches when every field it names matches (values within a
 * field are alternatives). A Confluence source applies the filter to the Jira records of the same
 * dump and takes the pages linked from the matching ones.
 */
import type {
  KnowledgeDumpFilter,
  KnowledgeDumpFilterClause,
  KnowledgeLogicalArea,
} from '@studio/contracts';
import { isObject, str, strings } from './dump.ts';
import type { Json } from './dump.ts';

/** The filter as a list of clauses; null = no filter (every record). */
export function filterClauses(
  filter: KnowledgeDumpFilter | undefined,
): KnowledgeDumpFilterClause[] | null {
  if (filter === undefined) return null;
  return Array.isArray(filter) ? filter : [filter];
}

/**
 * Does the Jira record match? `areaOf` is called only when a clause names areas (it converts
 * the description to find acceptance criteria, K-197).
 */
export function jiraRecordMatches(
  record: Json,
  clauses: readonly KnowledgeDumpFilterClause[],
  areaOf: (record: Json) => KnowledgeLogicalArea,
): boolean {
  const reasons = new Set(strings(record.included_by, 500));
  const project = isObject(record.project) ? str(record.project.key, 40) : null;
  let area: KnowledgeLogicalArea | undefined;
  return clauses.some((clause) => {
    if (clause.includedBy && !clause.includedBy.some((reason) => reasons.has(reason))) return false;
    if (clause.projects && (project === null || !clause.projects.includes(project))) return false;
    if (clause.areas) {
      area ??= areaOf(record);
      if (!clause.areas.includes(area)) return false;
    }
    return true;
  });
}
