import type { RunDevice } from '@studio/contracts';
import { useConversationJira } from '../api/jiraQueries';
import { useQuery } from '@tanstack/react-query';
import { queryClient } from '../api/queries';
import { runKeys } from '../api/runQueries';
import { testRunsApi } from '../api/testRuns';
import { isOnline } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { t } from '../i18n';
import { WorkspaceToggle } from '../shell/WorkspaceToggle';

/** What the line above the title may say. Each part is there only when it is known. */
export interface ChatKicker {
  jiraKey: string | null;
  environment: string | null;
  devices: string[];
}

const deviceLabel = (device: RunDevice): string =>
  t('skillMode.device', {
    name: device.name,
    platform: t(`skillMode.platform.${device.platform}`),
  });

/**
 * K-451: the context of a conversation, from what the page already reads: the conversation's
 * Jira focus (else the key its last run carries), and the last run's environment and devices.
 * Nothing is derived or guessed: a conversation without a run has no environment and no device.
 */
export function chatKicker(
  focusKey: string | null | undefined,
  run:
    | {
        jiraKey?: string | null | undefined;
        environment: { name: string };
        devices?: RunDevice[] | undefined;
      }
    | null
    | undefined,
): ChatKicker {
  const environment = run?.environment.name.trim() ?? '';
  return {
    jiraKey: focusKey ?? run?.jiraKey ?? null,
    environment: environment === '' ? null : environment,
    devices: (run?.devices ?? []).map(deviceLabel),
  };
}

export function ChatKickerLine({ kicker }: { kicker: ChatKicker }) {
  return (
    <p className="kicker flex min-w-0 flex-wrap items-center gap-x-1.5" data-testid="chat-kicker">
      {/* A product name: upper-cased as English ("SKILL", not the Turkish "SKİLL"). */}
      <span lang="en">{t('skillMode.kicker')}</span>
      {kicker.jiraKey !== null ? (
        <span
          lang="en"
          data-testid="chat-kicker-jira"
          title={t('skillMode.kickerJira', { key: kicker.jiraKey })}
        >
          <span aria-hidden="true">· </span>
          {kicker.jiraKey}
        </span>
      ) : null}
      {kicker.environment !== null ? (
        // What a person named is written as they wrote it, not upper-cased.
        <span
          className="min-w-0 truncate normal-case"
          data-testid="chat-kicker-environment"
          title={t('skillMode.kickerEnvironment', { name: kicker.environment })}
        >
          <span aria-hidden="true">· </span>
          {kicker.environment}
        </span>
      ) : null}
      {kicker.devices.map((device) => (
        <span
          key={device}
          className="min-w-0 truncate normal-case"
          data-testid="chat-kicker-device"
          title={t('skillMode.kickerDevice', { name: device })}
        >
          <span aria-hidden="true">· </span>
          {device}
        </span>
      ))}
    </p>
  );
}

/**
 * K-451: the head of an open conversation: the mono line of its context, its title as the
 * page's one visible heading, and the workspace button (⌘J) at the right.
 */
export function ChatHeading({ conversationId, title }: { conversationId: string; title: string }) {
  const jira = useConversationJira(conversationId);
  const online = useConnection(isOnline);
  // The conversation's last run (`GET /api/test-runs?conversationId=…&limit=1`), under the key
  // of the run lists so run events keep it fresh. The read is not tied to this heading: leaving
  // the conversation while it is on its way does not cut it off.
  const runs = useQuery(
    {
      queryKey: runKeys.list(conversationId, 1),
      queryFn: () => testRunsApi.list({ conversationId, limit: 1 }),
      enabled: online,
      retry: false,
      staleTime: 0,
    },
    queryClient,
  );
  const kicker = chatKicker(jira.data?.focus?.issueKey, runs.data?.items[0]);
  return (
    <header
      className="mx-auto flex w-full max-w-(--layout-content-w) shrink-0 items-start gap-3 px-4 pt-5 pb-2 @2xl:px-6"
      data-testid="chat-header"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <ChatKickerLine kicker={kicker} />
        <h1
          className="text-lg font-semibold tracking-tight break-words text-fg"
          data-testid="chat-heading"
        >
          {title}
        </h1>
      </div>
      <WorkspaceToggle />
    </header>
  );
}
