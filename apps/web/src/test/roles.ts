import type { DeploymentFacts } from '@studio/contracts';
import { vi } from 'vitest';
import { deploymentApi } from '../api/deployment';
import { queryClient } from '../api/queries';
import { initialConnectionState } from '../connection/machine';
import { useConnection } from '../connection/monitor';

/**
 * K-429, test helper only. The three kinds of `GET /api/me` a screen meets: a Test mühendisi, an
 * administrator of an installation with roles, and an installation without roles (as before:
 * no `role`, no `sharedWrite`).
 */
export type RoleKind = 'tester' | 'admin' | 'none';
export const ROLE_KINDS: readonly RoleKind[] = ['tester', 'admin', 'none'];
/** The two for whom nothing is held back. */
export const WRITER_KINDS: readonly RoleKind[] = ['admin', 'none'];

const BOOT = 'boot-1';

export function roleFacts(kind: RoleKind, over: Partial<DeploymentFacts> = {}): DeploymentFacts {
  const user =
    kind === 'tester'
      ? { id: 'u-ayse', name: 'ayse', role: 'tester' as const }
      : kind === 'admin'
        ? { id: 'u-sahip', name: 'sahip', admin: true, role: 'admin' as const }
        : { id: 'u-biri', name: 'biri' };
  return {
    mode: 'pod',
    identity: { required: true, present: true, user },
    provider: { tokenRequired: true, tokenPresent: true, account: null },
    capabilities: {
      visibleBrowser: false,
      localMobile: false,
      localPaths: false,
      ...(kind === 'tester' ? { vaultWrite: false, sharedWrite: false } : {}),
    },
    ...over,
  };
}

/**
 * Makes the screen under test that person's: the server is reachable and `GET /api/me` is
 * already answered (so the first render knows the role), and answers the same when asked again.
 */
export function asRole(kind: RoleKind, over: Partial<DeploymentFacts> = {}) {
  const facts = roleFacts(kind, over);
  useConnection.setState({ ...initialConnectionState, health: 'ok', bootId: BOOT });
  queryClient.setQueryData(['deployment', BOOT], facts);
  return vi.spyOn(deploymentApi, 'me').mockResolvedValue(facts);
}

export function resetRole(): void {
  queryClient.clear();
  useConnection.setState(initialConnectionState);
}
