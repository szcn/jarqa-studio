import {
  FIX_NOTE_MAX,
  isFixFinal,
  type FixState,
  type RunFix,
  type RunFixStatus,
  type RunReport,
} from '@studio/contracts';
import { Link } from '@tanstack/react-router';
import { Wrench } from 'lucide-react';
import { useState } from 'react';
import { Notice, restoreFocus } from '../../agents/parts';
import { fixKey, useCancelFix, useRunFix, useSendFix } from '../../api/fixes';
import { queryClient } from '../../api/queries';
import { Button, buttonClass, Dialog, Textarea } from '../../ds';
import { t } from '../../i18n';
import { formatDateTime } from '../../lib/format';
import { describeControlFailure } from '../../runs/model';
import { reportLink } from '../parts';

/** Taken back: the report is as if it had never been sent. */
type ShownState = Exclude<FixState, 'cancelled'>;
const shown = (fix: RunFix | null): fix is RunFix & { state: ShownState } =>
  fix !== null && fix.state !== 'cancelled';

/**
 * K-446: the findings of a finished run at the company's development agent. Asked for only when
 * the run can have any (it belongs to a Jira issue); without an agent on this installation
 * nothing of it is drawn. The report never waits for it and is complete without it.
 */
export function useReportFix(report: RunReport): RunFixStatus | null {
  const { run, technical } = report;
  return useRunFix(run.id, technical.final && run.jiraKey !== null).data ?? null;
}

/** A refusal in the server's own words; anything else as every failed request is told. */
function Failure({ error }: { error: unknown }) {
  const { message, detail } = describeControlFailure(error);
  return (
    <>
      <p>{message}</p>
      {detail !== null ? <p className="text-xs whitespace-pre-line">{detail}</p> : null}
    </>
  );
}

function SendDialog({
  runId,
  jiraKey,
  status,
  onClose,
}: {
  runId: string;
  jiraKey: string;
  status: RunFixStatus;
  onClose(): void;
}) {
  const send = useSendFix(runId);
  const [note, setNote] = useState('');
  const submit = () =>
    send.mutate(note.trim() === '' ? {} : { note: note.trim() }, {
      onSuccess: (fix) => {
        queryClient.setQueryData<RunFixStatus>(fixKey(runId), {
          ...status,
          blocker: 'already_open',
          failed: [],
          runIds: [],
          fix,
        });
        onClose();
        // The button that opened this is gone: the reader goes on at what became of it.
        restoreFocus(null, 'report-fix');
      },
    });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !send.isPending) onClose();
      }}
      title={t('report.fix.dialog.title')}
      description={t('report.fix.dialog.body', { key: jiraKey })}
      closeLabel={t('common.close')}
      footer={
        <>
          <Button onClick={onClose} disabled={send.isPending}>
            {t('common.cancel')}
          </Button>
          <Button
            variant="primary"
            loading={send.isPending}
            onClick={submit}
            data-testid="report-fix-confirm"
          >
            {t('report.fix.dialog.confirm')}
          </Button>
        </>
      }
    >
      <div className="flex min-w-0 flex-col gap-4" data-testid="report-fix-dialog">
        <div className="flex min-w-0 flex-col gap-1.5">
          <h3 className="kicker">{t('report.fix.dialog.goes', { count: status.failed.length })}</h3>
          <ul
            className="flex max-h-48 min-w-0 list-disc flex-col gap-1 overflow-y-auto pl-4 text-fg"
            tabIndex={0}
            aria-label={t('report.fix.dialog.goes', { count: status.failed.length })}
            data-testid="report-fix-tests"
          >
            {status.failed.map((title, index) => (
              <li key={index} className="break-words">
                {title}
              </li>
            ))}
          </ul>
          <p className="text-xs text-pretty text-fg-secondary" data-testid="report-fix-goes">
            {status.runIds.length > 1
              ? `${t('report.fix.dialog.runs', { count: status.runIds.length })} `
              : ''}
            {t('report.fix.dialog.goesNote')}
          </p>
        </div>
        <Textarea
          label={t('report.fix.dialog.note')}
          value={note}
          maxLength={FIX_NOTE_MAX}
          onChange={(event) => setNote(event.target.value)}
          data-testid="report-fix-note"
        />
        {status.agent.state === 'silent' && status.agent.seenAt !== null ? (
          <Notice tone="warning" testId="report-fix-silent">
            <p>{t('report.fix.dialog.silent', { at: formatDateTime(status.agent.seenAt) })}</p>
          </Notice>
        ) : null}
        {send.isError ? (
          <Notice tone="failure" testId="report-fix-error">
            <Failure error={send.error} />
          </Notice>
        ) : null}
      </div>
    </Dialog>
  );
}

/**
 * K-469: a request that closed without a verdict ("unverified") is sent again from its first
 * report, as a declined one: its retest mostly has no run, or a run without a failed test, so no
 * other report offers the button and the person would have no way on the web (#682 (4)).
 */
const AGAIN: ReadonlySet<FixState> = new Set(['declined', 'unverified']);

/**
 * The button among the report's own (copy, download). A fix that passed or failed is not sent
 * again from here: what is left is in the retest's own report, which has this button too.
 */
export function SendFixButton({
  report,
  status,
}: {
  report: RunReport;
  status: RunFixStatus | null;
}) {
  const [open, setOpen] = useState(false);
  const { id, jiraKey } = report.run;
  if (status === null || status.blocker !== null || jiraKey === null) return null;
  if (shown(status.fix) && !AGAIN.has(status.fix.state)) return null;
  return (
    <>
      <Button
        icon={<Wrench className="size-3.5" aria-hidden="true" />}
        onClick={() => setOpen(true)}
        data-testid="report-fix-send"
      >
        {t(shown(status.fix) ? 'report.fix.again' : 'report.fix.send')}
      </Button>
      {open ? (
        <SendDialog runId={id} jiraKey={jiraKey} status={status} onClose={() => setOpen(false)} />
      ) : null}
    </>
  );
}

const WARNS: ReadonlySet<FixState> = new Set(['failed', 'unverified', 'declined']);
/** Where the person may have to answer or look: the retest runs in the run's conversation. */
const IN_CHAT: ReadonlySet<FixState> = new Set(['deployed', 'retesting', 'unverified']);

function hintOf(fix: RunFix, status: RunFixStatus): string | null {
  if (fix.message !== null) return fix.message;
  if (fix.state === 'waiting')
    return t(
      status.agent.state === 'connected'
        ? 'report.fix.hint.waiting'
        : 'report.fix.hint.waitingSilent',
    );
  if (fix.state === 'ready' || fix.state === 'deployed') return t(`report.fix.hint.${fix.state}`);
  return null;
}

/**
 * K-456: this run is the retest of a fix. Its own tests may all have passed and the fix still not
 * be shown to work (not all that had failed was run again): that is said here too.
 */
function RetestStatus({ fix }: { fix: RunFix & { state: ShownState } }) {
  return (
    <div data-testid="report-retest" data-state={fix.state}>
      <Notice
        tone={WARNS.has(fix.state) ? 'warning' : 'info'}
        title={t(`report.fix.state.${fix.state}`)}
        actions={
          <Link
            to="/runs/$runId/report"
            params={{ runId: fix.runId }}
            className={buttonClass('secondary', 'sm')}
            data-testid="report-retest-first"
          >
            {t('report.fix.openFirst')}
          </Link>
        }
      >
        <p className="break-words">
          {fix.message ?? t('report.fix.retestOf', { key: fix.jiraKey })}
        </p>
      </Notice>
    </div>
  );
}

/** Above the report: how far the fix of this run's findings is, in one line. */
export function FixStatus({ report, status }: { report: RunReport; status: RunFixStatus | null }) {
  const { id, conversationId } = report.run;
  const cancel = useCancelFix(id);
  if (status === null) return null;
  const { fix, blocker, retestOf } = status;
  const elsewhere =
    blocker === 'already_open' &&
    (fix === null || isFixFinal(fix.state)) &&
    (retestOf === null || isFixFinal(retestOf.state));
  if (!shown(fix))
    return (
      <>
        {shown(retestOf) ? <RetestStatus fix={retestOf} /> : null}
        {elsewhere ? (
          <Notice testId="report-fix-elsewhere">
            <p>{t('report.fix.elsewhere')}</p>
          </Notice>
        ) : null}
      </>
    );
  const hint = hintOf(fix, status);
  const retestRun = fix.retest?.runId ?? null;
  return (
    <div data-testid="report-fix" data-state={fix.state} tabIndex={-1} className="rounded-sm">
      <Notice
        tone={WARNS.has(fix.state) ? 'warning' : 'info'}
        title={t(`report.fix.state.${fix.state}`)}
        actions={
          <>
            {fix.state === 'waiting' && blocker !== 'not_owner' ? (
              <Button
                size="sm"
                loading={cancel.isPending}
                onClick={() => cancel.mutate()}
                data-testid="report-fix-cancel"
              >
                {t('report.fix.cancel')}
              </Button>
            ) : null}
            {IN_CHAT.has(fix.state) && conversationId !== null ? (
              <Link
                to="/c/$conversationId"
                params={{ conversationId }}
                className={buttonClass('secondary', 'sm')}
                data-testid="report-fix-chat"
              >
                {t('report.fix.openChat')}
              </Link>
            ) : null}
            {retestRun !== null ? (
              <Link
                to="/runs/$runId/report"
                params={{ runId: retestRun }}
                className={buttonClass('primary', 'sm')}
                data-testid="report-fix-retest"
              >
                {t('report.fix.openRetest')}
              </Link>
            ) : null}
          </>
        }
      >
        {hint !== null ? (
          <p className="break-words" data-testid="report-fix-hint">
            {hint}
          </p>
        ) : null}
        {fix.pullRequests.length > 0 ? (
          <ul aria-label={t('report.fix.pullRequests')} className="flex min-w-0 flex-col gap-0.5">
            {fix.pullRequests.map((url) => (
              <li key={url} className="min-w-0">
                <a
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={`${reportLink} break-all`}
                >
                  {url.replace(/^https:\/\//, '')}
                </a>
              </li>
            ))}
          </ul>
        ) : null}
        {cancel.isError ? (
          <div className="text-failure" data-testid="report-fix-cancel-error">
            <Failure error={cancel.error} />
          </div>
        ) : null}
      </Notice>
    </div>
  );
}
