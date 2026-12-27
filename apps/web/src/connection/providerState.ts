import type { ProviderRemedy, ProviderState, ProviderStatus } from '@studio/contracts';
import type { Tone } from '../ds';
import type { MessageKey } from '../i18n';

export interface ProviderStateInfo {
  tone: Tone;
  /** Short status label, shown next to the status dot. */
  labelKey: MessageKey;
  /** What the state means. */
  bodyKey: MessageKey;
}

/** The single mapping from a provider state to how it is drawn and explained. */
export const providerStateInfo: Record<ProviderState, ProviderStateInfo> = {
  connected: {
    tone: 'success',
    labelKey: 'providers.state.connected.label',
    bodyKey: 'providers.state.connected.body',
  },
  disconnected: {
    tone: 'warning',
    labelKey: 'providers.state.disconnected.label',
    bodyKey: 'providers.state.disconnected.body',
  },
  authentication_required: {
    tone: 'warning',
    labelKey: 'providers.state.authentication_required.label',
    bodyKey: 'providers.state.authentication_required.body',
  },
  not_installed: {
    tone: 'neutral',
    labelKey: 'providers.state.not_installed.label',
    bodyKey: 'providers.state.not_installed.body',
  },
  not_configured: {
    tone: 'neutral',
    labelKey: 'providers.state.not_configured.label',
    bodyKey: 'providers.state.not_configured.body',
  },
  unsupported: {
    tone: 'warning',
    labelKey: 'providers.state.unsupported.label',
    bodyKey: 'providers.state.unsupported.body',
  },
  rate_limited: {
    tone: 'warning',
    labelKey: 'providers.state.rate_limited.label',
    bodyKey: 'providers.state.rate_limited.body',
  },
  error: {
    tone: 'failure',
    labelKey: 'providers.state.error.label',
    bodyKey: 'providers.state.error.body',
  },
};

export interface ProviderRemedyInfo {
  /** What the user should do next. */
  actionKey: MessageKey;
  /**
   * The vendor's own command for the user to run in a terminal (Claude Code only). Studio only
   * displays it: it never runs it and never reads the credentials it produces.
   */
  commandKey?: MessageKey;
}

/** The server picks the remedy (`ProviderStatus.remedy`); this table only supplies its text. */
export const providerRemedyInfo: Record<ProviderRemedy, ProviderRemedyInfo> = {
  install: { actionKey: 'providers.remedy.install', commandKey: 'providers.command.install' },
  login: { actionKey: 'providers.remedy.login', commandKey: 'providers.command.login' },
  update: { actionKey: 'providers.remedy.update', commandKey: 'providers.command.update' },
  add_key: { actionKey: 'providers.remedy.add_key' },
  replace_key: { actionKey: 'providers.remedy.replace_key' },
  retry: { actionKey: 'providers.remedy.retry' },
};

/** States in which the provider can take a model call (a rate limit is temporary). */
export function isProviderUsable(status: Pick<ProviderStatus, 'state'>): boolean {
  return status.state === 'connected' || status.state === 'rate_limited';
}

/** States in which a connection test cannot possibly succeed, so it is not offered. */
export function canTestProvider(status: Pick<ProviderStatus, 'state'>): boolean {
  return (
    status.state !== 'not_installed' &&
    status.state !== 'not_configured' &&
    status.state !== 'unsupported'
  );
}
