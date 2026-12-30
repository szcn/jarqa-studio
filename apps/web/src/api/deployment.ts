import {
  AdminKeyIssued,
  AdminKeyListResponse,
  ClaudeAccountStatus,
  type CreateAdminKeyRequest,
  DeploymentFacts,
  McpKeyIssued,
  McpKeyStatus,
  type SaveClaudeAccountRequest,
} from '@studio/contracts';
import { createApiClient, type ApiClientOptions } from './client';

/**
 * FAZ 10 (K-342): the deployment facts and the viewer's own Claude account.
 *
 * `GET /api/me` tells the UI whether it runs locally or in a pod, who is signed in, whether a
 * personal token is required, and which local-only capabilities exist. The token itself is never
 * read back — only its status. In the `local` deployment the three account endpoints answer 404
 * (there is no personal account); the UI hides that section when `provider.tokenRequired` is false.
 */
export type DeploymentApi = ReturnType<typeof createDeploymentApi>;

const ACCOUNT_PATH = '/api/me/claude-account';
const MCP_KEY_PATH = '/api/me/mcp-key';
const ADMIN_KEYS_PATH = '/api/me/admin-keys';

export function createDeploymentApi(options: ApiClientOptions = {}) {
  const request = createApiClient(options).request;
  const requestEmpty = createApiClient(options).requestEmpty;

  return {
    /** The install and the signed-in person. In a pod, an unauthenticated request answers 401. */
    me: () => request(DeploymentFacts, '/api/me'),

    /** The viewer's Claude account status (never the token). */
    claudeAccount: () => request(ClaudeAccountStatus, ACCOUNT_PATH),

    /**
     * Saves (or replaces) the `claude setup-token` token. The token is validated for shape only,
     * not sent to Claude. A rejected shape answers 400 `validation_failed` with
     * `details[0] = { path: 'body.token' | 'body.expiresAt', message: 'api_key' | 'malformed' | 'expired' }`.
     */
    saveClaudeAccount: (body: SaveClaudeAccountRequest) =>
      request(ClaudeAccountStatus, ACCOUNT_PATH, {
        method: 'PUT',
        body: JSON.stringify(body),
      }),

    /** Removes the saved token. 204. */
    removeClaudeAccount: () => requestEmpty(ACCOUNT_PATH, { method: 'DELETE' }),

    /** K-371: whether the viewer can issue their own MCP key here, and whether they have one. */
    mcpKey: () => request(McpKeyStatus, MCP_KEY_PATH),

    /** K-371: a new key (the earlier one stops working). The key is in this answer only. */
    issueMcpKey: () => request(McpKeyIssued, MCP_KEY_PATH, { method: 'POST' }),

    /** K-371: removes the viewer's key. 204. */
    removeMcpKey: () => requestEmpty(MCP_KEY_PATH, { method: 'DELETE' }),

    /** K-375: an administrator's own keys (never the key itself). */
    adminKeys: () => request(AdminKeyListResponse, ADMIN_KEYS_PATH),

    /** K-375: a new key; it is in this answer only. */
    issueAdminKey: (body: CreateAdminKeyRequest) =>
      request(AdminKeyIssued, ADMIN_KEYS_PATH, { method: 'POST', body: JSON.stringify(body) }),

    /** K-375: the key stops working at once. 204. */
    revokeAdminKey: (id: string) =>
      requestEmpty(`${ADMIN_KEYS_PATH}/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  };
}

export const deploymentApi = createDeploymentApi();
