import type { ConflictKind as ContractConflictKind } from '@studio/contracts';
import { ApiClientError } from './client';

/**
 * Why a write was refused with 409 `conflict`. The server names the reason in
 * `error.details` as `{ path: 'kind', message: <kind> }`:
 * - stale_revision: `baseRevision` is no longer the newest (someone, or an agent, saved first)
 * - name_conflict: a definition with that name already exists
 * - version_conflict: same name and same version (import)
 * - builtin_read_only: a built-in without a user copy cannot be changed that way (delete)
 * - run_limit: a run could not start, the ceiling of concurrent runs is reached
 * - agent_unusable: the agent cannot run (missing, invalid, disabled, archived, or the
 *   provider cannot give it its tools)
 * - stale_iteration: a workspace draft moved on past the `baseIteration` a write was based on
 *   (an agent or another tab wrote it meanwhile); nothing was written (FAZ 8, K-248)
 * - graph_started: a task graph (or the task) has started or ended: it cannot be started
 *   again, and a task's agent can no longer be changed (FAZ 8, paket A)
 * - review_round_limit: the run already had the most review rounds it may have (FAZ 8, paket F)
 */
export const CONFLICT_KINDS = [
  'stale_revision',
  'name_conflict',
  'version_conflict',
  'builtin_read_only',
  'run_limit',
  'agent_unusable',
  'stale_iteration',
  'graph_started',
  'review_round_limit',
] as const satisfies readonly ContractConflictKind[];
export type ConflictKind = (typeof CONFLICT_KINDS)[number];

const isConflictKind = (value: string): value is ConflictKind =>
  (CONFLICT_KINDS as readonly string[]).includes(value);

/** True for a 409 answered with the contract code `conflict` (not `conversation_busy`). */
export function isConflict(error: unknown): error is ApiClientError {
  return error instanceof ApiClientError && error.kind === 'api' && error.code === 'conflict';
}

/**
 * The reason of a conflict: one of `ConflictKind`, `'other'` for a conflict whose reason this
 * build does not know (or that carries none), and null when `error` is not a conflict at all.
 */
export function conflictKind(error: unknown): ConflictKind | 'other' | null {
  if (!isConflict(error)) return null;
  const kind = error.details?.find((detail) => detail.path === 'kind')?.message;
  return kind !== undefined && isConflictKind(kind) ? kind : 'other';
}

/**
 * A number the conflict names besides its reason, such as `currentRevision` of a
 * `stale_revision` or `currentIteration` of a `stale_iteration`; null when it does not carry it.
 */
export function conflictNumber(error: unknown, path: string): number | null {
  if (!isConflict(error)) return null;
  const value = Number(error.details?.find((detail) => detail.path === path)?.message);
  return Number.isInteger(value) && value > 0 ? value : null;
}
