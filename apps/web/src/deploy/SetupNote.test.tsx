import type { DeploymentFacts } from '@studio/contracts';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deploymentApi } from '../api/deployment';
import { queryClient } from '../api/queries';
import { initialConnectionState } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { SetupNote } from './SetupNote';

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

afterEach(() => {
  queryClient.clear();
  vi.restoreAllMocks();
});

describe('SetupNote', () => {
  it('shows the note when the capability is absent in this deployment', async () => {
    online();
    vi.spyOn(deploymentApi, 'me').mockResolvedValue(facts({ localPaths: false }));
    render(<SetupNote capability="localPaths" messageKey="mcp.field.podPathNote" />);
    expect(await screen.findByTestId('setup-note-localPaths')).toBeTruthy();
  });

  it('shows nothing when the capability is present (the local install)', async () => {
    online();
    const me = vi.spyOn(deploymentApi, 'me').mockResolvedValue(facts({ localPaths: true }));
    render(<SetupNote capability="localPaths" messageKey="mcp.field.podPathNote" />);
    await waitFor(() => expect(me).toHaveBeenCalled());
    expect(screen.queryByTestId('setup-note-localPaths')).toBeNull();
  });

  it('reads the capability it is asked about, not another', async () => {
    online();
    vi.spyOn(deploymentApi, 'me').mockResolvedValue(facts({ localMobile: false }));
    render(<SetupNote capability="localPaths" messageKey="mcp.field.podPathNote" />);
    // localPaths is true here, so the localPaths note stays hidden even though localMobile is off.
    await waitFor(() => expect(deploymentApi.me).toHaveBeenCalled());
    expect(screen.queryByTestId('setup-note-localPaths')).toBeNull();
  });
});
