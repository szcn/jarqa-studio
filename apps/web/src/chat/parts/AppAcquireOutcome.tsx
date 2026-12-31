import {
  APP_ACQUIRE_QUESTION_TEXT,
  APP_ACQUIRE_TEXT,
  APP_PHONE_REASON_TEXT,
  AppAcquireCode,
  type AppBuildCandidate,
} from '@studio/contracts';
import { Smartphone } from 'lucide-react';
import { useAgentRun } from '../../api/definitionQueries';
import { AppBuildFacts, AppBuildWarnings, Fact, Facts, OriginFacts } from '../../appBuilds/parts';
import { Button } from '../../ds';
import { t } from '../../i18n';

/** The contract's words of an `app.acquire` code; null for a code of another tool. */
export function appAcquireCodeText(code: string): string | null {
  const known = AppAcquireCode.safeParse(code);
  return known.success ? APP_ACQUIRE_TEXT[known.data] : null;
}

/** By the code, not by the call's status: what waits for the user is neither done nor broken. */
function codeTone(code: AppAcquireCode): string {
  if (code === 'kuruldu' || code === 'indirildi') return 'text-success';
  return code === 'secim_gerekli' || code === 'telefonda_islem_gerekli'
    ? 'text-warning'
    : 'text-failure';
}

function Candidate({ candidate }: { candidate: AppBuildCandidate }) {
  const { buildNumber, versionName, status, origin, issueKey, installable } = candidate;
  return (
    <li
      className="flex min-w-0 flex-col gap-1 border-t border-line-subtle pt-1.5"
      data-testid="app-build-candidate"
      data-installable={installable ? 'true' : 'false'}
    >
      <p className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="font-medium text-fg">
          {buildNumber === null ? t('appBuilds.card.candidateMissing') : `#${buildNumber}`}
        </span>
        <span className={installable ? 'text-success' : 'text-fg-muted'}>
          {t(installable ? 'appBuilds.card.installable' : 'appBuilds.card.notInstallable')}
        </span>
      </p>
      <Facts>
        {/* There is no build behind the link: only where the link was is known. */}
        {buildNumber === null ? null : (
          <>
            <Fact label={t('appBuilds.facts.status')}>{t(`appBuilds.status.${status}`)}</Fact>
            <Fact label={t('appBuilds.facts.version')} mono={versionName !== null}>
              {versionName ?? t('common.notAvailable')}
            </Fact>
            <OriginFacts {...candidate} />
          </>
        )}
        <Fact label={t('appBuilds.facts.source')}>
          {t(`appBuilds.origin.${origin}`)}
          {issueKey === null ? '' : ` · ${issueKey}`}
        </Fact>
      </Facts>
    </li>
  );
}

/**
 * What an `app.acquire` call did, read from the reply's agent run (`toolCalls[].outcome`): the
 * code, the build that was found, its warnings, what has to be done on the phone, and for
 * `secim_gerekli` the reason and the candidates. It only shows; the user chooses by answering in the conversation. A run that could
 * not be read is said to be so, with a retry: it is not a call without a result.
 */
export function AppAcquireOutcome({
  runId,
  toolUseId,
}: {
  runId: string | null;
  toolUseId: string;
}) {
  const { data: run, errorUpdateCount, isFetching, refetch } = useAgentRun(runId);
  // The count outlives the error, which is cleared while the run is being read again.
  if (run === undefined && errorUpdateCount > 0)
    return (
      <div
        className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md border border-line-subtle bg-panel px-2.5 py-2 text-xs"
        data-testid="app-acquire-read-error"
      >
        <p role="status" className="min-w-0 flex-1 basis-48 text-pretty break-words text-fg-body">
          {t('appBuilds.card.readError')}
        </p>
        <Button
          size="sm"
          loading={isFetching}
          onClick={() => void refetch()}
          data-testid="app-acquire-read-retry"
        >
          {t('common.retry')}
        </Button>
      </div>
    );
  const outcome = run?.toolCalls.find((call) => call.id === toolUseId)?.outcome;
  if (outcome?.kind !== 'app_build') return null;
  const { code, build, source, warnings, candidates, questionReason, phoneReason, message } =
    outcome;
  return (
    <div
      className="flex min-w-0 flex-col gap-2 rounded-md border border-line-subtle bg-panel px-2.5 py-2 text-xs"
      data-testid="app-acquire-outcome"
      data-code={code}
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <p className="flex items-center gap-1.5 font-medium text-fg">
          <Smartphone className="size-3.5 shrink-0" aria-hidden="true" />
          {t('appBuilds.card.heading')}
        </p>
        <p className={`text-pretty break-words ${codeTone(code)}`} data-testid="app-acquire-code">
          {APP_ACQUIRE_TEXT[code]}
        </p>
        {/* K-413: the device bridge's own sentence, the one the mobile tools give too. */}
        {message === undefined ? null : (
          <p className="text-pretty break-words text-fg-body" data-testid="app-acquire-message">
            {message}
          </p>
        )}
        {questionReason === null ? null : (
          <p className="text-pretty break-words text-fg-body" data-testid="app-acquire-question">
            {APP_ACQUIRE_QUESTION_TEXT[questionReason]}
          </p>
        )}
        {/* The bridge's sentence above says the same, with the device's name. */}
        {phoneReason && message === undefined ? (
          <p
            className="text-pretty break-words text-fg-body"
            data-testid="app-acquire-phone-reason"
          >
            {APP_PHONE_REASON_TEXT[phoneReason]}
          </p>
        ) : null}
      </div>
      {build === null ? null : <AppBuildFacts build={build} source={source} />}
      <AppBuildWarnings warnings={warnings} />
      {code === 'secim_gerekli' ? (
        <div className="flex min-w-0 flex-col gap-1.5">
          {candidates.length > 0 ? (
            <>
              <p className="font-medium text-fg">{t('appBuilds.card.candidates')}</p>
              <ul className="flex min-w-0 flex-col gap-1.5">
                {candidates.map((candidate, index) => (
                  <Candidate key={`${candidate.buildNumber}-${index}`} candidate={candidate} />
                ))}
              </ul>
            </>
          ) : null}
          <p className="text-fg-muted">{t('appBuilds.card.candidatesNote')}</p>
        </div>
      ) : null}
    </div>
  );
}
