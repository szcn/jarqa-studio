import type { StudioRole } from '@studio/contracts';
import { useQuery } from '@tanstack/react-query';
import { deploymentApi } from '../api/deployment';
import { queryClient } from '../api/queries';
import { isOnline } from '../connection/machine';
import { useConnection } from '../connection/monitor';

/**
 * FAZ 10 (K-342): the deployment facts (`GET /api/me`) read against the shared query cache
 * directly, so it works anywhere — the app frame (`AppShell`, its sidebar) and the pages — without a
 * `ServerFactsProvider` above it, and shares one cache with `useDeployment`. Keyed by `bootId` and
 * read only while online, like the other server facts, so a restarted server (possibly in a
 * different deployment mode) is read again.
 *
 * The error is meaningful: in a pod a request with no identity answers 401 `identity_required`,
 * which the app frame turns into the "sign in" page.
 */
export function useDeploymentFacts() {
  const online = useConnection(isOnline);
  const bootId = useConnection((state) => state.bootId);
  return useQuery(
    {
      queryKey: ['deployment', bootId],
      queryFn: deploymentApi.me,
      enabled: online,
      retry: false,
      staleTime: 0,
    },
    queryClient,
  );
}

/**
 * K-427 (#460): false only when the server says that this person does not write to the
 * environments' vaults (a shared installation with administrators, and they are not one). The
 * server refuses the write anyway; this keeps the page from offering it.
 */
export const useMayWriteVault = (): boolean =>
  useDeploymentFacts().data?.capabilities.vaultWrite !== false;

/**
 * K-429: false only when the server says that this person does not change what the installation
 * shares (environments, connections, the agent and skill library, knowledge sources, the shared
 * device ...): a Test mühendisi. The server refuses those writes anyway (`role_forbidden`); this
 * keeps the pages from offering them. Without roles the field is absent and nothing changes.
 */
export const useMayWriteShared = (): boolean =>
  useDeploymentFacts().data?.capabilities.sharedWrite !== false;

/** K-429: the person's role; undefined while the installation has no roles (and locally). */
export const useStudioRole = (): StudioRole | undefined =>
  useDeploymentFacts().data?.identity.user?.role;
