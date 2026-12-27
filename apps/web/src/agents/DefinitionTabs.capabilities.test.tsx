import type { DeploymentFacts } from '@studio/contracts';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deploymentApi } from '../api/deployment';
import { queryClient } from '../api/queries';
import { initialConnectionState } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { agentDefinition } from '../test/definitions';
import { CapabilitiesTab } from './DefinitionTabs';

function facts(overrides: Partial<DeploymentFacts['capabilities']>): DeploymentFacts {
  return {
    mode: 'pod',
    identity: { required: true, present: true, user: { id: 'u1', name: 'Biri' } },
    provider: { tokenRequired: true, tokenPresent: true, account: null },
    capabilities: { visibleBrowser: true, localMobile: true, localPaths: true, ...overrides },
  };
}

function online() {
  useConnection.setState({ ...initialConnectionState, health: 'ok', bootId: 'boot-1' });
}

function tab(capabilities: string[]) {
  const draft = agentDefinition('a', { capabilities: capabilities as never });
  render(<CapabilitiesTab draft={draft} onChange={() => {}} readOnly={false} problems={{}} />);
}

afterEach(() => {
  queryClient.clear();
  vi.restoreAllMocks();
});

describe('CapabilitiesTab — pod kurulum notları', () => {
  it('native mobil koşusu yapamayan podda mobil yeteneği için notu gösterir', async () => {
    online();
    vi.spyOn(deploymentApi, 'me').mockResolvedValue(facts({ localMobile: false }));
    tab(['mobile_testing']);
    expect(await screen.findByTestId('setup-note-localMobile')).toBeTruthy();
  });

  it('podda tarayıcı yalnız headless çalışırken ui_testing yeteneği için notu gösterir', async () => {
    online();
    vi.spyOn(deploymentApi, 'me').mockResolvedValue(facts({ visibleBrowser: false }));
    tab(['ui_testing']);
    expect(await screen.findByTestId('setup-note-visibleBrowser')).toBeTruthy();
  });

  it('yerel kurulumda (yetenekler mevcut) hiçbir not çıkmaz', async () => {
    online();
    const me = vi.spyOn(deploymentApi, 'me').mockResolvedValue(facts({}));
    tab(['mobile_testing', 'ui_testing']);
    await waitFor(() => expect(me).toHaveBeenCalled());
    expect(screen.queryByTestId('setup-note-localMobile')).toBeNull();
    expect(screen.queryByTestId('setup-note-visibleBrowser')).toBeNull();
  });

  it('ajan o işi beyan etmiyorsa not hiç kurulmaz (sunucuya da sorulmaz)', async () => {
    online();
    const me = vi.spyOn(deploymentApi, 'me').mockResolvedValue(facts({ localMobile: false }));
    tab(['api_testing']);
    // mobile_testing/ui_testing yok → SetupNote mount olmaz, /api/me hiç sorulmaz.
    expect(screen.queryByTestId('setup-note-localMobile')).toBeNull();
    expect(screen.queryByTestId('setup-note-visibleBrowser')).toBeNull();
    expect(me).not.toHaveBeenCalled();
  });
});
