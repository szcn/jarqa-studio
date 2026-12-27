import type { TestCase, TestRun } from '@studio/contracts';
import { useId, useState, type FormEvent } from 'react';
import { queryClient } from '../api/queries';
import { runKeys } from '../api/runQueries';
import { testRunsApi } from '../api/testRuns';
import { Button, Textarea } from '../ds';
import { t } from '../i18n';
import { describeControlFailure, type ControlFailure } from './model';

/** `RetractCaseRequest.reason` limits of the contract (after trimming). */
export const RETRACT_MIN = 20;
export const RETRACT_MAX = 1000;

/** The server withdraws the failure of a finished, failed test only (and only once). */
export const canRetract = (testCase: Pick<TestCase, 'state' | 'result'>) =>
  testCase.state === 'finished' && testCase.result === 'failed';

/**
 * "Testi geri çek": the user says the test itself was wrong, with a reason the server records.
 * Asked in place, with what it does and does not do; the result shown afterwards is the
 * server's (`inconclusive`, "Geri çekildi: …"), read again, not assumed. A refusal (409: not a
 * finished failed test any more, or already withdrawn) is shown with the server's reason.
 */
export function RunCaseRetract({
  run,
  testCase,
  online,
  onClose,
}: {
  run: TestRun;
  testCase: TestCase;
  online: boolean;
  onClose(): void;
}) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ControlFailure | null>(null);
  const noteId = useId();
  const length = reason.trim().length;
  const valid = length >= RETRACT_MIN && length <= RETRACT_MAX;

  async function retract(event: FormEvent) {
    event.preventDefault();
    if (!valid || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      await testRunsApi.retract(run.id, testCase.id, reason.trim());
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: runKeys.detail(run.id) }),
        queryClient.invalidateQueries({ queryKey: runKeys.lists }),
      ]);
      onClose();
    } catch (error) {
      const described = describeControlFailure(error);
      setFailure(
        described.refused ? described : { ...described, message: t('run.cases.retractFailed') },
      );
      // The refusal means the test is no longer what the page shows: read it again.
      void queryClient.invalidateQueries({ queryKey: runKeys.detail(run.id) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="flex min-w-0 flex-col gap-2 rounded-sm border border-line bg-panel px-3 py-3"
      onSubmit={(event) => void retract(event)}
      data-testid="run-case-retract-form"
    >
      <p className="text-sm font-medium text-fg">{t('run.cases.retractTitle')}</p>
      <p
        className="text-sm text-pretty text-fg-body"
        id={noteId}
        data-testid="run-case-retract-note"
      >
        {t('run.cases.retractBody')}
      </p>
      <Textarea
        label={t('run.cases.retractReason')}
        value={reason}
        placeholder={t('run.cases.retractReasonPlaceholder')}
        rows={3}
        maxHeight={200}
        maxLength={RETRACT_MAX}
        disabled={busy}
        aria-describedby={noteId}
        onChange={(event) => {
          setReason(event.target.value);
          setFailure(null);
        }}
        data-testid="run-case-retract-reason"
      />
      <p
        className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-fg-secondary"
        aria-live="polite"
      >
        <span data-testid="run-case-retract-hint">
          {length < RETRACT_MIN
            ? t('run.cases.retractTooShort', { min: RETRACT_MIN, left: RETRACT_MIN - length })
            : null}
        </span>
        <span className="font-mono" data-testid="run-case-retract-count">
          {t('run.cases.retractCount', { count: length, max: RETRACT_MAX })}
        </span>
      </p>
      {failure ? (
        <p className="text-sm text-failure" role="alert" data-testid="run-case-retract-error">
          {failure.message}
          {failure.detail ? ` ${failure.detail}` : null}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="submit"
          size="sm"
          variant="danger"
          loading={busy}
          disabled={!valid || !online}
          data-testid="run-case-retract-confirm"
        >
          {t('run.cases.retractConfirm')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={onClose}
          data-testid="run-case-retract-cancel"
        >
          {t('common.cancel')}
        </Button>
      </div>
    </form>
  );
}
