import { ToolListResponse } from '@studio/contracts';
import { createApiClient, type ApiClientOptions } from './client';

export type ToolsApi = ReturnType<typeof createToolsApi>;

/** The closed Studio tool catalogue; `available: false` marks a tool a later phase delivers. */
export function createToolsApi(options: ApiClientOptions = {}) {
  const { request } = createApiClient(options);
  return {
    list: () => request(ToolListResponse, '/api/tools'),
  };
}

export const toolsApi = createToolsApi();
