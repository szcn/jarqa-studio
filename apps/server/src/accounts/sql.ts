/**
 * K-333: the READ queries of an acquisition, built by the server from the definition file (the
 * administrator's SQL fragments) - never from the model. The model names a role and condition
 * from the definition's own keys; the only values that reach a query are the checked allow list
 * of e-mail domains and the candidate's numeric user id. Every built statement is checked once
 * more: one SELECT (or WITH … SELECT), no write or DDL keyword, no second statement, no comment.
 */
import type { AccountAcquisitionDefinition } from '@studio/contracts';
import { sqlDomains } from './domains.ts';

/** Candidates one query returns (the first that pass the filters are tried). */
export const CANDIDATES_TOP = 10;

const SELECT = /^\s*(select|with)\b/i;
const WRITE =
  /\b(insert|update|delete|merge|drop|alter|create|truncate|exec|execute|grant|revoke|deny|backup|restore|dbcc|shutdown|kill|openrowset|opendatasource|openquery|into|waitfor|sp_\w+|xp_\w+)\b/i;

/** Why a statement is not one plain read ('' when it is). */
export function readOnlyProblem(sql: string): string {
  const text = sql.trim();
  if (!SELECT.test(text)) return 'not_select';
  if (text.includes(';')) return 'second_statement';
  if (text.includes('--') || text.includes('/*')) return 'comment';
  // String literals are left out of the keyword check ('2026-01-01' never names a keyword).
  const outside = text.replace(/'(?:[^']|'')*'/g, "''");
  if (WRITE.test(outside)) return 'write_keyword';
  return '';
}

export interface BuiltQuery {
  sql: string;
}

/**
 * The candidates' query of a role: the definition's always-on filter,
 * the role's condition, the asked extra conditions and the e-mail allow list over the e-mail
 * column; columns `user_id`, `username`. Null when the role or a condition is not defined or the
 * result is not one plain read.
 */
export function candidateQuery(
  definition: AccountAcquisitionDefinition,
  role: string,
  conditions: readonly string[],
  domains: readonly string[],
): BuiltQuery | null {
  const roles = definition.roles;
  const defined = Object.hasOwn(roles.defined, role) ? roles.defined[role] : undefined;
  if (!defined) return null;
  const where: string[] = [];
  if (roles.base !== undefined) where.push(`(${roles.base})`);
  where.push(`(${defined.where})`);
  for (const name of conditions) {
    const condition = Object.hasOwn(roles.conditions, name) ? roles.conditions[name] : undefined;
    if (!condition) return null;
    where.push(`(${condition.where})`);
  }
  const mail = roles.email ?? roles.username;
  where.push(`RIGHT(${mail}, LEN(${mail}) - CHARINDEX('@', ${mail})) IN ${sqlDomains(domains)}`);
  const sql =
    `SELECT TOP (${CANDIDATES_TOP}) ${roles.userId} AS user_id, ${roles.username} AS username ` +
    `FROM ${roles.source} WHERE ${where.join(' AND ')} ORDER BY ${roles.userId}`;
  return readOnlyProblem(sql) === '' ? { sql } : null;
}

/** The token query of one candidate: `{user_id}` takes the number and nothing else. */
export function tokenQuery(
  definition: AccountAcquisitionDefinition,
  userId: string,
): BuiltQuery | null {
  if (!/^\d{1,18}$/.test(userId)) return null;
  const sql = definition.token.sql.split('{user_id}').join(userId);
  return readOnlyProblem(sql) === '' && !sql.includes('{') ? { sql } : null;
}

/** Every query a definition can build is a plain read (checked when the file is loaded). */
export function definitionProblem(definition: AccountAcquisitionDefinition): string {
  for (const role of Object.keys(definition.roles.defined)) {
    if (candidateQuery(definition, role, [], ['example.com']) === null)
      return `rol "${role}": aday sorgusu tek bir SELECT değil`;
    for (const condition of Object.keys(definition.roles.conditions))
      if (candidateQuery(definition, role, [condition], ['example.com']) === null)
        return `rol "${role}", koşul "${condition}": aday sorgusu tek bir SELECT değil`;
  }
  if (tokenQuery(definition, '1') === null) return 'belirteç sorgusu tek bir SELECT değil';
  return '';
}
