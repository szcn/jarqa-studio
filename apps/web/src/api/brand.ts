import { BrandResponse, type BrandOrganisation } from '@studio/contracts';
import { useQuery } from '@tanstack/react-query';
import { isOnline } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { createApiClient, type ApiClientOptions } from './client';
import { queryClient } from './queries';

/**
 * `GET /api/brand`: the organisation's logo for the report header, as the server checked it at
 * startup (a `data:` picture; the interface never sees a file path). It cannot change while the
 * server runs, so it is read once per server start (`bootId`).
 */
export function createBrandApi(options: ApiClientOptions = {}) {
  const { request } = createApiClient(options);
  return { brand: () => request(BrandResponse, '/api/brand') };
}

export const brandApi = createBrandApi();

/** Null until it is known, when there is none, and when it could not be read: no logo is shown. */
export function useOrganisationBrand(): BrandOrganisation | null {
  const online = useConnection(isOnline);
  const bootId = useConnection((state) => state.bootId);
  const query = useQuery(
    {
      queryKey: ['brand', bootId],
      queryFn: () => brandApi.brand(),
      enabled: online,
      staleTime: Infinity,
      retry: false,
    },
    queryClient,
  );
  return query.data?.organisation ?? null;
}
