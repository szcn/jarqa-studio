import type { ProviderStatus, ProvidersResponse } from '@studio/contracts';

/** Test fixtures only. Model names here are deliberately not real model ids. */
export function providerStatus(overrides: Partial<ProviderStatus> = {}): ProviderStatus {
  return {
    kind: 'claude-local',
    state: 'connected',
    installed: true,
    authenticated: true,
    runtimeReachable: true,
    remedy: null,
    version: '9.9.9',
    authMethod: 'subscription',
    subscriptionType: 'max',
    credentialStored: false,
    models: [
      { id: 'alpha', displayName: 'Alpha', resolvedModel: 'test-alpha-1' },
      { id: 'beta', displayName: 'Beta' },
      { id: 'gamma', displayName: 'Gamma' },
    ],
    defaultModel: 'alpha',
    capabilities: {
      streaming: true,
      nativeResume: true,
      cancel: true,
      modelSelection: true,
      toolUse: false,
    },
    rateLimit: null,
    detail: null,
    checkedAt: '2026-12-19T08:00:00.000Z',
    lastConnectedAt: '2026-12-19T07:30:00.000Z',
    ...overrides,
  };
}

export function providersResponse(
  local: Partial<ProviderStatus> = {},
  remote: Partial<ProviderStatus> = {},
): ProvidersResponse {
  return {
    defaultKind: 'claude-local',
    providers: [
      providerStatus(local),
      providerStatus({
        kind: 'anthropic-api',
        state: 'not_configured',
        installed: true,
        authenticated: null,
        runtimeReachable: null,
        remedy: 'add_key',
        version: null,
        authMethod: 'none',
        subscriptionType: null,
        models: [],
        defaultModel: null,
        checkedAt: null,
        lastConnectedAt: null,
        ...remote,
      }),
    ],
  };
}
