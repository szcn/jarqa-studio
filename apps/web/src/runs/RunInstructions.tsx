import type { RunInstruction, TestRun } from '@studio/contracts';
import { Send } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Notice } from '../agents/parts';
import { queryClient } from '../api/queries';
import { readFailureText } from '../api/readFailure';
import { runKeys, useRunInstructions } from '../api/runQueries';
import { testRunsApi } from '../api/testRuns';
import { Badge, Button, Skeleton, Textarea, type Tone } from '../ds';
import { t } from '../i18n';
import { formatDateTime } from '../lib/format';
import { describeControlFailure, type ControlFailure } from './model';
import { RunSection } from './parts';
import { runControls } from './status';

const STATUS_TONE: Record<RunInstruction['status'], Tone> = {
  queued: 'running',
  delivered: 'neutral',
  expired: 'warning',
};

/** `RunInstructionRequest.text` limit of the contract. */
const MAX_TEXT = 2000;

/**
 * Instructions to a running run, and what became of each one (queued, delivered, expired).
 * The interface promises nothing about the effect: the agent reads the instruction with its
 * next tool result. What cannot be changed while a run is live is said up front.
 */
export function RunInstructions({ run, online }: { run: TestRun; online: boolean }) {
  const instructions = useRunInstructions(run.id);
  const can = runControls(run).instruct;
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ControlFailure | null>(null);
  const trimmed = text.trim();

  async function send(event?: FormEvent) {
    event?.preventDefault();
    if (trimmed === '' || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      await testRunsApi.instruct(run.id, trimmed);
      setText('');
      await queryClient.invalidateQueries({ queryKey: runKeys.instructions(run.id) });
    } catch (error) {
      const described = describeControlFailure(error);
      setFailure(
        described.refused ? described : { ...described, message: t('run.instructions.failed') },
      );
      void queryClient.invalidateQueries({ queryKey: runKeys.detail(run.id) });
    } finally {
      setBusy(false);
    }
  }

  const items = instructions.data ?? [];

  return (
    <RunSection title={t('run.instructions.title')} testId="run-instructions">
      {can ? (
        <form className="flex flex-col gap-2" onSubmit={(event) => void send(event)}>
          <Textarea
            label={t('run.instructions.label')}
            hint={t('run.instructions.hint')}
            placeholder={t('run.instructions.placeholder')}
            value={text}
            maxLength={MAX_TEXT}
            rows={2}
            disabled={!online || busy}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) void send();
            }}
            data-testid="run-instruction-input"
          />
          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="submit"
              variant="primary"
              size="sm"
              icon={<Send className="size-3.5" aria-hidden="true" />}
              loading={busy}
              disabled={!online || trimmed === ''}
              data-testid="run-instruction-send"
            >
              {t('run.instructions.send')}
            </Button>
          </div>
          <p
            className="text-xs text-pretty text-fg-secondary"
            data-testid="run-instruction-unsupported"
          >
            {t('run.instructions.unsupported')}
          </p>
        </form>
      ) : run.mode === 'replay' && runControls(run).stop ? (
        // A live replay run: the reason stands where the form would be.
        <Notice tone="warning" testId="run-instruction-replay">
          {t('run.instructions.replay')}
        </Notice>
      ) : (
        <p className="text-sm text-fg-secondary" data-testid="run-instruction-ended">
          {t('run.instructions.ended')}
        </p>
      )}

      {failure ? (
        <div data-testid="run-instruction-error" data-refused={failure.refused ? 'true' : 'false'}>
          <Notice tone={failure.refused ? 'warning' : 'failure'} title={failure.message}>
            {failure.detail ? (
              <pre className="max-h-32 overflow-auto font-mono text-xs whitespace-pre-wrap">
                {failure.detail}
              </pre>
            ) : null}
          </Notice>
        </div>
      ) : null}

      <div className="flex flex-col gap-2">
        <h3 className="kicker">{t('run.instructions.history')}</h3>
        {instructions.isPending && online ? (
          <Skeleton className="h-3 w-56" />
        ) : instructions.isError ? (
          <p role="alert" className="text-sm text-fg-body" data-testid="run-instructions-error">
            {t('run.instructions.loadError')} {readFailureText(instructions.error).summary}
          </p>
        ) : items.length === 0 ? (
          <p className="text-sm text-fg-muted" data-testid="run-instructions-empty">
            {t('run.instructions.empty')}
          </p>
        ) : (
          <ol className="flex flex-col" data-testid="run-instruction-list">
            {items.map((item) => (
              <li
                key={item.id}
                data-testid={`run-instruction-${item.id}`}
                data-status={item.status}
                className="flex flex-col gap-1 border-b border-line-subtle py-2 first:pt-0 last:border-b-0 last:pb-0"
              >
                <p className="text-sm text-pretty whitespace-pre-line text-fg">{item.text}</p>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <Badge tone={STATUS_TONE[item.status]}>
                    {t(`run.instructions.status.${item.status}`)}
                  </Badge>
                  <time dateTime={item.createdAt} className="text-xs text-fg-muted">
                    {formatDateTime(item.createdAt)}
                  </time>
                  {item.status === 'expired' ? (
                    <span className="text-xs text-fg-secondary">
                      {t('run.instructions.expiredHint')}
                    </span>
                  ) : null}
                </div>
              </li>
            ))}
          </ol>
        )}
      </div>
    </RunSection>
  );
}
