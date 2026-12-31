import { t } from '../i18n';
import { ApiClientError } from './client';

/** A failed read in words: one sentence, and the technical text under it. */
export interface ReadFailureText {
  summary: string;
  /** The server's message, its fields, code and request id; null when there is nothing more. */
  detail: string | null;
}

/**
 * B71-08 (K-175): one way to tell a failed read on every screen, the way the Jira screens do it
 * (#152). Three cases are kept apart: Studio could not be reached (no answer, a timeout, the
 * dev proxy's 5xx), Studio answered with an error of its own (5xx: "the server failed", never
 * "no answer"), and Studio refused the request (4xx, the server's own words).
 */
export function readFailureText(error: unknown): ReadFailureText {
  if (!(error instanceof ApiClientError)) {
    return {
      summary: t('common.failure.unexpected'),
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  if (error.isUnreachable)
    return { summary: t('common.failure.unreachable'), detail: error.message || null };
  // K-429: a role's refusal is one sentence everywhere; only the request id is worth adding.
  if (error.isRoleForbidden)
    return {
      summary: t('roles.forbidden'),
      detail: error.requestId ? t('common.failure.request', { id: error.requestId }) : null,
    };
  const status = error.status ?? null;
  const lines = [
    error.message,
    ...(error.details ?? [])
      .filter((entry) => entry.path !== 'kind')
      .map((entry) => `${entry.path}: ${entry.message}`),
    error.serverCode ? t('common.failure.code', { code: error.serverCode }) : null,
    error.requestId ? t('common.failure.request', { id: error.requestId }) : null,
  ].filter((line): line is string => line !== null && line !== '');
  const summary =
    status !== null && status >= 500
      ? t('common.failure.server', { status })
      : error.kind === 'invalid_response'
        ? t('common.failure.invalidResponse')
        : t('common.failure.refused', { status: status ?? 400 });
  return { summary, detail: lines.length === 0 ? null : lines.join('\n') };
}

/** The same as one line, for places that show a single text. */
export function readFailureLine(error: unknown): string {
  const { summary, detail } = readFailureText(error);
  return detail === null ? summary : `${summary}\n${detail}`;
}
