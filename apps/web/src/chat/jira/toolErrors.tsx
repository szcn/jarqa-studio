import { deviceBridgeText, parseDeviceWaitCode, type JiraErrorCode } from '@studio/contracts';
import { useAgentRun } from '../../api/definitionQueries';
import { t, type MessageKey } from '../../i18n';
import { accountCodeText } from '../parts/AccountAcquireOutcome';

/**
 * Machine-readable reasons a tool call failed with (`ToolCallRecord.code`, the `code` of
 * `tool.failed`), in words. The code is the tool's own (`[a-z][a-z0-9_]*`, never outside text);
 * one this build has no words for is shown as it is, beside a general text.
 */
const KNOWN_JIRA: Record<JiraErrorCode, MessageKey> = {
  jira_not_configured: 'jira.chat.toolError.jira_not_configured',
  jira_site_not_allowed: 'jira.chat.toolError.jira_site_not_allowed',
  jira_site_ambiguous: 'jira.chat.toolError.jira_site_ambiguous',
  jira_issue_not_found: 'jira.chat.toolError.jira_issue_not_found',
  jira_forbidden: 'jira.chat.toolError.jira_forbidden',
  jira_auth_invalid: 'jira.chat.toolError.jira_auth_invalid',
  jira_rate_limited: 'jira.chat.toolError.jira_rate_limited',
  jira_unavailable: 'jira.chat.toolError.jira_unavailable',
  jira_bad_response: 'jira.chat.toolError.jira_bad_response',
  jira_write_refused: 'jira.chat.toolError.jira_write_refused',
  jira_scope_missing: 'jira.chat.toolError.jira_scope_missing',
  jira_cloud_id_unresolved: 'jira.chat.toolError.jira_cloud_id_unresolved',
  jira_issue_not_read: 'jira.chat.toolError.jira_issue_not_read',
};
const KNOWN: Partial<Record<string, MessageKey>> = KNOWN_JIRA;

export function toolErrorText(code: string): string {
  // K-333: an account acquisition's refusal code has its own words.
  const account = accountCodeText(code);
  if (account !== null) return account;
  // Düzeltme 8: a hand-over the device bridge refused says the bridge's own sentence.
  const bridge = parseDeviceWaitCode(code);
  if (bridge !== null) return deviceBridgeText(bridge.code);
  const key = KNOWN[code];
  return key === undefined ? t('jira.chat.toolError.unknown', { code }) : t(key);
}

/**
 * Why a failed tool call of a reply failed, when the tool said: read from the reply's agent
 * run, whose `toolCalls` carry the code (the message part does not). Nothing is shown for a
 * call without a code, or while the run has not been read.
 */
export function ToolFailureReason({
  runId,
  toolUseId,
}: {
  runId: string | null;
  toolUseId: string;
}) {
  const { data: run } = useAgentRun(runId);
  const code = run?.toolCalls.find((call) => call.id === toolUseId)?.code;
  if (code === undefined) return null;
  return (
    <span
      className="basis-full pb-2 pl-5 break-words whitespace-normal text-failure"
      data-testid="tool-error"
      data-code={code}
    >
      {toolErrorText(code)}
    </span>
  );
}
