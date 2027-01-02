import {
  proxyUrl,
  type EnvironmentProxy,
  type TestCase,
  type TestResult,
  type TestRun,
} from '@studio/contracts';
import { useEffect, useState, type ReactNode } from 'react';
import { Badge, StatusIndicator, Tooltip } from '../ds';
import { t } from '../i18n';
import { cx } from '../lib/cx';
import { formatDuration } from '../lib/format';
import { elapsedMs, isLiveState } from './model';
import { caseInfo, resultInfo, runStateInfo } from './status';
import { brandCase } from '../lib/brandCase';

/**
 * Lifecycle of a run: where the work is. Never a result: `completed` is neutral, and a pending
 * pause is named as such instead of pretending the run already paused.
 */
export function RunStateLabel({
  run,
  variant = 'plain',
  still = false,
}: {
  run: Pick<TestRun, 'state' | 'pausePending'>;
  variant?: 'plain' | 'pill';
  /** The state shown may be old (it could not be read again): nothing pulses as if live. */
  still?: boolean;
}) {
  const info = runStateInfo(run);
  return (
    <StatusIndicator
      tone={info.tone}
      label={t(info.labelKey)}
      pulse={info.tone === 'running' && !still}
      variant={variant}
      data-testid="run-state"
      data-state={run.state}
      data-pause-pending={run.pausePending ? 'true' : 'false'}
    />
  );
}

/** What was measured. Without a result it says so; it never falls back to "passed". */
export function ResultLabel({
  result,
  partialPass = false,
}: {
  result: TestResult | null;
  /** K-390: the run is named "Kısmen geçti" (`runPartialPass`); `data-result` stays the record's. */
  partialPass?: boolean;
}) {
  const info = resultInfo(result, partialPass);
  return (
    <span
      data-testid="run-result"
      data-result={result ?? 'none'}
      data-partial-pass={partialPass ? 'true' : undefined}
      className="inline-flex"
    >
      <Badge tone={info.tone}>{t(info.labelKey)}</Badge>
    </span>
  );
}

/**
 * K-330 / #504: where the run's result comes from. `agent`: the agent's own claim (skill mode,
 * `run.finish` or the skill's `sonuc.json`), never verified by the server. `engine`: the server
 * derived it from measured assertions. A run without a result says nothing; an old run without
 * `verdictSource` that has a result was derived by the server (the contract's default).
 */
export function VerdictSourceLabel({ run }: { run: Pick<TestRun, 'result' | 'verdictSource'> }) {
  const source = run.verdictSource === 'agent' ? 'agent' : run.result !== null ? 'engine' : null;
  if (source === null) return null;
  return (
    <Tooltip
      content={t(
        source === 'agent' ? 'run.verdictSource.agentHint' : 'run.verdictSource.engineHint',
      )}
    >
      <span
        tabIndex={0}
        className="inline-flex rounded-xs"
        data-testid="verdict-source"
        data-source={source}
      >
        <StatusIndicator
          tone={source === 'agent' ? 'ai' : 'neutral'}
          label={t(source === 'agent' ? 'run.verdictSource.agent' : 'run.verdictSource.engine')}
        />
      </span>
    </Tooltip>
  );
}

/**
 * The agent's own verdict of a skill-mode run (`agentVerdict`): its value (with `partial`, which
 * the run's result can only show as `inconclusive`), its notes ("Skill kararı: …") and the
 * evidence it named. Nothing for a run whose result the server derived.
 */
export function AgentVerdictNote({
  run,
  partialPass = false,
}: {
  run: Pick<TestRun, 'verdictSource' | 'agentVerdict'>;
  /** K-390: the run is named "Kısmen geçti"; the agent's verdict is worded with the same name. */
  partialPass?: boolean;
}) {
  const verdict = run.agentVerdict;
  if (run.verdictSource !== 'agent' || !verdict) return null;
  return (
    <div
      className="flex flex-col gap-1.5 rounded-sm border border-ai-line bg-ai-soft px-3 py-2.5"
      data-testid="agent-verdict"
      data-verdict={verdict.verdict}
    >
      <p className="text-sm text-fg">
        <span className="font-medium">{t('run.verdictSource.agentVerdict')}: </span>
        {t(partialPass ? 'run.result.partialPass' : `run.verdictSource.value.${verdict.verdict}`)}
      </p>
      {verdict.notes ? (
        <div className="flex flex-col gap-0.5">
          <span className="kicker">{t('run.verdictSource.notes')}</span>
          <p
            className="max-h-60 overflow-auto text-sm whitespace-pre-wrap break-words text-fg-body"
            data-testid="agent-verdict-notes"
          >
            {verdict.notes}
          </p>
        </div>
      ) : null}
      {verdict.evidenceRefs.length > 0 ? (
        <div className="flex flex-col gap-0.5">
          <span className="kicker">{t('run.verdictSource.evidenceRefs')}</span>
          <ul className="flex flex-col gap-0.5" data-testid="agent-verdict-refs">
            {verdict.evidenceRefs.map((ref) => (
              <li key={ref} className="font-mono text-xs break-all text-fg-secondary">
                {ref}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

/**
 * K-316: an environment's network proxy as one short line ("Ağ vekili: socks5://127.0.0.1:1080"),
 * the same on the environment card, the run screens, the report and the comparison. Nothing for
 * a direct connection, nor for a run recorded before proxies (it did not say).
 */
export function ProxyNote({
  proxy,
  testId = 'environment-proxy-line',
  className,
}: {
  proxy: EnvironmentProxy | null | undefined;
  testId?: string;
  className?: string;
}) {
  if (!proxy) return null;
  const address = proxyUrl(proxy);
  return (
    <span
      className={cx('block font-mono text-xs break-all text-fg-secondary', className)}
      data-testid={testId}
      data-proxy={address}
    >
      {t('environments.proxyVia', { address })}
    </span>
  );
}

/** A test: its result once finished, otherwise where it is. */
export function CaseLabel({ testCase }: { testCase: Pick<TestCase, 'state' | 'result'> }) {
  const info = caseInfo(testCase);
  return (
    <span
      data-testid="case-status"
      data-state={testCase.state}
      data-result={testCase.result ?? 'none'}
      className="inline-flex"
    >
      <Badge tone={info.tone}>{t(info.labelKey)}</Badge>
    </span>
  );
}

/** The current time, read again every second while `ticking`. */
export function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}

/**
 * How long the run has taken: the server's duration once it ended, otherwise the time since
 * it started. It only counts while `ticking` (the server is reachable); a run that has not
 * started shows no number.
 */
export function RunDuration({
  run,
  ticking = true,
}: {
  run: Pick<TestRun, 'state' | 'startedAt' | 'finishedAt' | 'durationMs'>;
  ticking?: boolean;
}) {
  const live = isLiveState(run.state) && run.durationMs === null;
  const now = useNow(live && ticking);
  const elapsed = elapsedMs(run, now);
  return (
    <span data-testid="run-duration" className="font-mono text-xs text-fg tabular-nums">
      {elapsed === null ? t('run.status.notStarted') : formatDuration(elapsed)}
    </span>
  );
}

/** A titled block of the run screen. */
export function RunSection({
  title,
  kicker,
  actions,
  testId,
  children,
}: {
  title: string;
  kicker?: ReactNode;
  actions?: ReactNode;
  testId: string;
  children: ReactNode;
}) {
  const id = `${testId}-title`;
  return (
    <section
      aria-labelledby={id}
      data-testid={testId}
      className="min-w-0 rounded-md border border-line bg-panel"
    >
      <header className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 border-b border-line-subtle px-4 py-1.5">
        <div className="flex min-w-0 flex-1 items-baseline gap-2">
          <h2 id={id} className="text-sm font-semibold text-fg">
            {title}
          </h2>
          {kicker ? <span className="kicker">{brandCase(kicker)}</span> : null}
        </div>
        {actions ? <div className="flex shrink-0 items-center gap-1.5">{actions}</div> : null}
      </header>
      <div className="flex flex-col gap-3 p-4">{children}</div>
    </section>
  );
}
