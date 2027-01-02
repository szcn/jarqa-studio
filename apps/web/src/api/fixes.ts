import { isFixFinal, RunFix, RunFixStatus, type SendFixRequest } from '@studio/contracts';
import { useMutation, useQuery } from '@tanstack/react-query';
import { isOnline } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { createApiClient, type ApiClientOptions, type ReadOptions } from './client';
import { queryClient } from './queries';
import { seg, write } from './request';

/**
 * K-446: a finished run's findings at the company's development agent
 * (`GET | POST /api/test-runs/:id/fix`, `POST …/fix/cancel`).
 */

/**
 * No event announces the agent's word, nor that the last run of a test has ended: an unfinished
 * request, or one that cannot be made yet, is read again this often.
 */
export const FIX_POLL_MS = import.meta.env.MODE === 'test' ? 20 : 10_000;

export function createFixApi(options: ApiClientOptions = {}) {
  const { request } = createApiClient(options);
  const path = (runId: string) => `/api/test-runs/${seg(runId)}/fix`;
  return {
    status: (runId: string, read: ReadOptions = {}) => request(RunFixStatus, path(runId), read),
    send: (runId: string, body: SendFixRequest) =>
      request(RunFix, path(runId), write('POST', body)),
    cancel: (runId: string) => request(RunFix, `${path(runId)}/cancel`, write('POST')),
  };
}

export const fixApi = createFixApi();

export const fixKey = (runId: string) => ['runs', 'fix', runId] as const;

export function useRunFix(runId: string, enabled: boolean) {
  const online = useConnection(isOnline);
  return useQuery(
    {
      queryKey: fixKey(runId),
      queryFn: ({ signal }) => fixApi.status(runId, { signal }),
      enabled: online && enabled,
      retry: false,
      staleTime: 0,
      refetchInterval: (query) => {
        const { fix, retestOf, blocker } = query.state.data ?? {};
        const open = [fix, retestOf].some((one) => one && !isFixFinal(one.state));
        return open || blocker === 'request_not_finished' ? FIX_POLL_MS : false;
      },
    },
    queryClient,
  );
}

/** What the server says afterwards replaces what is shown, also after a refusal. */
const readAgain = (runId: string) =>
  queryClient.invalidateQueries({ queryKey: fixKey(runId), exact: true });

export function useSendFix(runId: string) {
  return useMutation(
    {
      mutationFn: (body: SendFixRequest) => fixApi.send(runId, body),
      onSettled: () => readAgain(runId),
    },
    queryClient,
  );
}

export function useCancelFix(runId: string) {
  return useMutation(
    { mutationFn: () => fixApi.cancel(runId), onSettled: () => readAgain(runId) },
    queryClient,
  );
}
