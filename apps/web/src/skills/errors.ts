import { ApiClientError } from '../api/client';
import { conflictKind } from '../api/conflict';
import { t } from '../i18n';

export interface Failure {
  /** One sentence for the user. */
  message: string;
  /** What exactly was wrong (the server's per-field or per-issue findings), if anything. */
  details: string[];
}

/**
 * A failed skill request in words the user can act on. Conflicts get their own sentence per
 * reason; everything else shows the server's message and findings (the server writes them in
 * Turkish); an unreachable server is said to be unreachable.
 */
export function describeFailure(error: unknown): Failure {
  const kind = conflictKind(error);
  const details =
    error instanceof ApiClientError
      ? (error.details ?? [])
          .filter((detail) => detail.path !== 'kind' && detail.path !== 'currentRevision')
          .map((detail) => detail.message)
      : [];
  // `run_limit` and `agent_unusable` belong to starting a run, `graph_started` to a task graph
  // and `review_round_limit` to a review (FAZ 8); a skill write never answers them, and if one
  // did the server's own sentence below is the honest text.
  if (
    kind !== null &&
    kind !== 'other' &&
    kind !== 'run_limit' &&
    kind !== 'agent_unusable' &&
    kind !== 'graph_started' &&
    kind !== 'review_round_limit'
  )
    return { message: t(`skills.conflict.${kind}`), details };
  if (error instanceof ApiClientError) {
    if (error.isUnreachable) return { message: t('skills.errors.unreachable'), details: [] };
    if (error.kind === 'api') return { message: error.message, details };
    return { message: t('skills.errors.unexpected'), details: [error.message] };
  }
  return {
    message: t('skills.errors.unexpected'),
    details: error instanceof Error ? [error.message] : [],
  };
}
