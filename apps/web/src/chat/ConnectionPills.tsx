import type { AppBuildsOverview, DeviceBridgeView, JiraConnection } from '@studio/contracts';
import { Link } from '@tanstack/react-router';
import { useQuery, type QueryKey } from '@tanstack/react-query';
import { appBuildsApi } from '../api/appBuilds';
import { appBuildKeys } from '../api/appBuildsQueries';
import { deviceBridgeApi } from '../api/deviceBridge';
import { isJiraConnected, jiraApi } from '../api/jira';
import { jiraKeys } from '../api/jiraQueries';
import { queryClient } from '../api/queries';
import { isOnline } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { useDeploymentFacts, useMayWriteShared } from '../deploy/useDeploymentFacts';
import { StatusIndicator, type Tone } from '../ds';
import { t } from '../i18n';

/**
 * K-452: what the new-chat screen says about the things a test leans on. Each pill states only
 * what an existing read answered; a read that has not answered, or failed, draws no pill.
 */
export interface ConnectionPill {
  id: 'jira' | 'bridge' | 'bitrise';
  state: string;
  tone: Tone;
  label: string;
  /** The page where this is set up; null: a status with nowhere to go. */
  to: '/connections' | '/settings' | null;
}

/**
 * Jira (`GET /api/jira/connections`): "connected" is what the server's last check of a saved
 * connection said (`isJiraConnected`), and nothing else.
 */
export function jiraPill(items: readonly JiraConnection[] | undefined): ConnectionPill | null {
  if (items === undefined) return null;
  const state =
    items.length === 0 ? 'none' : items.some(isJiraConnected) ? 'connected' : 'notConnected';
  return {
    id: 'jira',
    state,
    tone: state === 'connected' ? 'success' : state === 'none' ? 'neutral' : 'warning',
    label: t(`skillMode.connections.jira.${state}`),
    to: '/connections',
  };
}

/**
 * The person's computers on the device bridge (`GET /api/device-bridge`). An installation
 * without the bridge has no pill. The settings page draws its section only for a signed-in
 * person, so only then is there somewhere to go.
 */
export function bridgePill(
  view: DeviceBridgeView | undefined,
  signedIn: boolean,
): ConnectionPill | null {
  if (view === undefined || !view.available) return null;
  const connected = view.computers.filter((computer) => computer.connected);
  const count = connected.reduce((sum, computer) => sum + computer.devices.length, 0);
  return {
    id: 'bridge',
    state: connected.length > 0 ? 'connected' : 'none',
    tone: connected.length > 0 ? 'success' : 'warning',
    label:
      connected.length > 0
        ? t('skillMode.connections.bridge.connected', { count })
        : t('skillMode.connections.bridge.none'),
    to: signedIn ? '/settings' : null,
  };
}

/**
 * Bitrise (`GET /api/app-builds`). What the server knows is whether the feature is set up and
 * whether a token is stored; it does not say the token works, so the pill does not say
 * "connected" either.
 */
export function bitrisePill(overview: AppBuildsOverview | undefined): ConnectionPill | null {
  if (overview === undefined) return null;
  const state = !overview.enabled ? 'off' : overview.tokenStored ? 'stored' : 'missing';
  return {
    id: 'bitrise',
    state,
    tone: state === 'missing' ? 'warning' : 'neutral',
    label: t(`skillMode.connections.bitrise.${state}`),
    to: '/connections',
  };
}

const PAGE = { '/connections': 'nav.connections', '/settings': 'nav.settings' } as const;

function Pill({ pill }: { pill: ConnectionPill }) {
  const indicator = <StatusIndicator tone={pill.tone} variant="pill" label={pill.label} />;
  return (
    <li data-testid={`connection-pill-${pill.id}`} data-state={pill.state} className="flex">
      {pill.to === null ? (
        indicator
      ) : (
        <Link
          to={pill.to}
          data-testid={`connection-pill-link-${pill.id}`}
          aria-label={t('skillMode.connections.open', {
            label: pill.label,
            page: t(PAGE[pill.to]),
          })}
          className="inline-flex items-center rounded-full transition-opacity motion-fast hover:opacity-80 pointer-coarse:min-h-10"
        >
          {indicator}
        </Link>
      )}
    </li>
  );
}

/**
 * The three reads, under the keys of the existing queries (`useJiraConnections`,
 * `useAppBuilds`), so their caches and their live updates are shared. They are not tied to this
 * screen's life the way those hooks are: sending the first message (or the development build's
 * double mount) would otherwise cut a read that is on its way, and the answer is still wanted.
 */
function usePillRead<T>(queryKey: QueryKey, queryFn: () => Promise<T>) {
  const online = useConnection(isOnline);
  return useQuery({ queryKey, queryFn, enabled: online, retry: false, staleTime: 0 }, queryClient);
}

export function ConnectionPills() {
  const facts = useDeploymentFacts().data;
  // K-429: a Test mühendisi has no Connections page; for them those pills are a status only.
  const mayOpenConnections = useMayWriteShared();
  const jira = usePillRead(jiraKeys.connectionList, () => jiraApi.connections.list());
  const builds = usePillRead(appBuildKeys.overview, () => appBuildsApi.overview());
  const bridge = usePillRead(['device-bridge', 'view'], () => deviceBridgeApi.deviceBridge());
  const pills = [
    jiraPill(jira.isError ? undefined : jira.data?.items),
    bridgePill(bridge.isError ? undefined : bridge.data, facts?.identity.present === true),
    bitrisePill(builds.isError ? undefined : builds.data),
  ]
    .filter((pill) => pill !== null)
    .map((pill) =>
      pill.to === '/connections' && !mayOpenConnections ? { ...pill, to: null } : pill,
    );
  if (pills.length === 0) return null;
  return (
    <section
      aria-labelledby="connection-pills-heading"
      className="mx-auto w-full max-w-(--layout-content-w) px-4 pt-6 @2xl:px-6"
      data-testid="connection-pills"
    >
      <h2 id="connection-pills-heading" className="kicker mb-2 px-1">
        {t('skillMode.connections.heading')}
      </h2>
      <ul className="flex flex-wrap gap-2">
        {pills.map((pill) => (
          <Pill key={pill.id} pill={pill} />
        ))}
      </ul>
    </section>
  );
}
