import type { DefinitionIssue } from '@studio/contracts';
import { AppError } from '../errors.ts';
import type { ErrorDetail } from '../errors.ts';

/**
 * Why a definition write was refused with a 409. The contract's `ErrorCode` has a single
 * `conflict`; the kind travels in `details` as `{ path: 'kind', message: <kind> }`.
 */
export type DefinitionConflictKind =
  'stale_revision' | 'name_conflict' | 'version_conflict' | 'builtin_read_only';

export class DefinitionConflictError extends AppError {
  override name = 'DefinitionConflictError';
  readonly kind: DefinitionConflictKind;

  constructor(kind: DefinitionConflictKind, message: string, extra: ErrorDetail[] = []) {
    super('conflict', 409, message, [{ path: 'kind', message: kind }, ...extra]);
    this.kind = kind;
  }
}

/**
 * The definition text has error-level issues: 400 `validation_failed`, nothing is written.
 * Each error-level issue becomes a detail: `path` is the issue code, `message` its text.
 */
export class DefinitionInvalidError extends AppError {
  override name = 'DefinitionInvalidError';
  readonly issues: DefinitionIssue[];

  constructor(issues: DefinitionIssue[], message = 'Tanım geçersiz; kaydedilmedi') {
    super(
      'validation_failed',
      400,
      message,
      issues
        .filter((issue) => issue.severity === 'error')
        .slice(0, 50)
        .map((issue) => ({
          path: issue.code,
          message:
            issue.line !== undefined ? `${issue.message} (satır ${issue.line})` : issue.message,
        })),
    );
    this.issues = issues;
  }
}

/** An unsafe or malformed relative path (traversal, absolute, control characters, symlink). */
export class DefinitionPathError extends AppError {
  override name = 'DefinitionPathError';

  constructor(relPath: string, reason: string) {
    super('validation_failed', 400, 'Geçersiz dosya yolu', [
      { path: 'path', message: `${reason}: ${JSON.stringify(relPath.slice(0, 120))}` },
    ]);
  }
}
