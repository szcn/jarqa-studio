import { useQuery } from '@tanstack/react-query';
import { deploymentApi } from '../api/deployment';
import { queryClient } from '../api/queries';
import { isOnline } from '../connection/machine';
import { useConnection } from '../connection/monitor';

/**
 * FAZ 10 (K-342): the deployment facts (`GET /api/me`) read against the shared query cache
 * directly, so it works anywhere — the app frame (`AppShell`, `TopBar`) and the pages — without a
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
