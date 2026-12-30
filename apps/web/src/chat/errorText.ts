import { t } from '../i18n';
import type { ChatError } from './store';

/**
 * The line a person reads for a failed chat action. K-379: when the device bridge is why a
 * mobile test could not start, the server's sentence is shown as it is; it says what to do.
 */
export function chatErrorText(error: ChatError): string {
  if (error.deviceBridge !== undefined && error.detail) return error.detail;
  return t(error.key, error.params);
}

/** The bridge notices whose sentence sends the person to the "MCP anahtarım" screen. */
const POINTS_AT_MCP_KEY = new Set(['not_connected', 'disconnected', 'bridge_outdated']);

export const pointsAtMcpKey = (error: ChatError): boolean =>
  error.deviceBridge !== undefined && POINTS_AT_MCP_KEY.has(error.deviceBridge);
