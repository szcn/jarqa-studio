/**
 * K-332 — what the MCP connection form holds, what a save sends and how a refusal is told.
 * Everything the server checks it checks again with the same contract
 * (`SaveMcpConnectionRequest`); the form only catches what can be said before sending.
 * Secret-looking plain values (`env` / `headers`) and credentials written inside a value (`args`,
 * `url`, a connection string; #528) are the server's to refuse: its answer is shown on the
 * field, with the way out (`secretEnv`, `{{secret:AD}}`).
 */
import {
  DefinitionName,
  McpConnectionName,
  McpSecretName,
  McpToolPattern,
  McpVariableName,
  MCP_RESERVED_NAMES,
  MCP_PLAIN_CREDENTIAL,
  MCP_SECRETISH_KEY,
  type McpConnection,
  type McpTransport,
  type SaveMcpConnectionInput,
} from '@studio/contracts';
import { ApiClientError } from '../../api/client';
import { readFailureLine } from '../../api/readFailure';
import { t } from '../../i18n';

export const MCP_TRANSPORTS: readonly McpTransport[] = ['stdio', 'http', 'sse'];

export interface McpDraft {
  transport: McpTransport;
  name: string;
  title: string;
  description: string;
  enabled: boolean;
  /** stdio */
  command: string;
  /** One argument per line. */
  args: string;
  cwd: string;
  /** `KEY=value`, one per line. */
  env: string;
  /** http / sse */
  url: string;
  /** `Name: value`, one per line. */
  headers: string;
  /** Names only, one per line (or separated by commas or spaces). */
  secretEnv: string;
  scopeMode: 'executors' | 'list';
  /** Agent ids, separated by commas, spaces or lines. */
  scopeAgents: string;
  orchestrator: boolean;
  toolsMode: 'all' | 'list';
  /** Tool names or `prefix*`, one per line. */
  toolsAllow: string;
}

export type McpField =
  | 'name'
  | 'title'
  | 'description'
  | 'command'
  | 'args'
  | 'cwd'
  | 'env'
  | 'url'
  | 'headers'
  | 'secretEnv'
  | 'scope'
  | 'toolsAllow'
  | 'form';

export type McpFieldErrors = Partial<Record<McpField, string>>;

const lines = (text: string): string[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');

/** Names separated by commas, spaces or lines. */
const words = (text: string): string[] => text.split(/[\s,]+/).filter((word) => word !== '');

export function draftOf(connection: McpConnection | null): McpDraft {
  const empty: McpDraft = {
    transport: 'stdio',
    name: '',
    title: '',
    description: '',
    enabled: true,
    command: '',
    args: '',
    cwd: '',
    env: '',
    url: '',
    headers: '',
    secretEnv: '',
    scopeMode: 'executors',
    scopeAgents: '',
    orchestrator: false,
    toolsMode: 'all',
    toolsAllow: '',
  };
  if (connection === null) return empty;
  const agents = connection.scope.agents;
  const common: McpDraft = {
    ...empty,
    transport: connection.transport,
    name: connection.name,
    title: connection.title,
    description: connection.description,
    enabled: connection.enabled,
    secretEnv: connection.secretEnv.join('\n'),
    scopeMode: agents === 'executors' ? 'executors' : 'list',
    scopeAgents: agents === 'executors' ? '' : agents.join(', '),
    orchestrator: connection.scope.orchestrator,
    toolsMode: connection.toolsAllow === null ? 'all' : 'list',
    toolsAllow: (connection.toolsAllow ?? []).join('\n'),
  };
  if (connection.transport === 'stdio')
    return {
      ...common,
      command: connection.command,
      args: connection.args.join('\n'),
      cwd: connection.cwd ?? '',
      env: Object.entries(connection.env)
        .map(([key, value]) => `${key}=${value}`)
        .join('\n'),
    };
  return {
    ...common,
    url: connection.url,
    headers: Object.entries(connection.headers)
      .map(([key, value]) => `${key}: ${value}`)
      .join('\n'),
  };
}

/** `KEY=value` (env) or `Name: value` (headers) lines; the first bad line is named. */
function pairs(
  text: string,
  separator: '=' | ':',
): { ok: true; value: Record<string, string> } | { ok: false; line: string } {
  const value: Record<string, string> = {};
  for (const line of lines(text)) {
    const at = line.indexOf(separator);
    const key = at < 0 ? '' : line.slice(0, at).trim();
    if (at < 0 || !McpVariableName.safeParse(key).success) return { ok: false, line };
    value[key] = line.slice(at + 1).trim();
  }
  return { ok: true, value };
}

const isHttpUrl = (text: string): boolean => {
  try {
    const url = new URL(text);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
};

/** The reason a name cannot be used, or null. */
export function nameProblem(name: string): string | null {
  if (name === '') return t('mcp.errors.nameRequired');
  if (McpConnectionName.safeParse(name).success) return null;
  const reserved =
    (MCP_RESERVED_NAMES as readonly string[]).includes(name) || name.startsWith('playwright');
  return t(reserved ? 'mcp.errors.nameReserved' : 'mcp.errors.nameFormat');
}

/** What a save sends, or the errors that keep it from being sent. */
export function toSaveInput(
  draft: McpDraft,
): { ok: true; body: SaveMcpConnectionInput } | { ok: false; errors: McpFieldErrors } {
  const errors: McpFieldErrors = {};
  const name = draft.name.trim();
  const problem = nameProblem(name);
  if (problem !== null) errors.name = problem;
  const title = draft.title.trim();
  if (title === '') errors.title = t('mcp.errors.titleRequired');
  // One line: the description goes into the executor's prompt as one line.
  const description = draft.description.replace(/\s*\n\s*/g, ' ').trim();

  const secretEnv = words(draft.secretEnv);
  const badSecret = secretEnv.find((entry) => !McpSecretName.safeParse(entry).success);
  if (badSecret !== undefined) errors.secretEnv = t('mcp.errors.secretName', { name: badSecret });
  else if (new Set(secretEnv).size !== secretEnv.length)
    errors.secretEnv = t('mcp.errors.secretDuplicate');

  const agents = words(draft.scopeAgents);
  if (draft.scopeMode === 'list') {
    const badAgent = agents.find((entry) => !DefinitionName.safeParse(entry).success);
    if (agents.length === 0) errors.scope = t('mcp.errors.scopeEmpty');
    else if (badAgent !== undefined) errors.scope = t('mcp.errors.agentName', { name: badAgent });
  }
  const tools = lines(draft.toolsAllow);
  if (draft.toolsMode === 'list') {
    const badTool = tools.find((entry) => !McpToolPattern.safeParse(entry).success);
    if (tools.length === 0) errors.toolsAllow = t('mcp.errors.toolsEmpty');
    else if (badTool !== undefined)
      errors.toolsAllow = t('mcp.errors.toolPattern', { name: badTool });
  }

  const common = {
    name,
    title,
    description,
    enabled: draft.enabled,
    secretEnv,
    scope: {
      agents: draft.scopeMode === 'executors' ? ('executors' as const) : agents,
      orchestrator: draft.orchestrator,
    },
    toolsAllow: draft.toolsMode === 'all' ? null : tools,
  };

  if (draft.transport === 'stdio') {
    const command = draft.command.trim();
    if (command === '') errors.command = t('mcp.errors.commandRequired');
    const env = pairs(draft.env, '=');
    if (!env.ok) errors.env = t('mcp.errors.envLine', { line: env.line });
    const cwd = draft.cwd.trim();
    if (Object.keys(errors).length > 0 || !env.ok) return { ok: false, errors };
    return {
      ok: true,
      body: {
        transport: 'stdio',
        ...common,
        command,
        args: lines(draft.args),
        cwd: cwd === '' ? null : cwd,
        env: env.value,
      },
    };
  }
  const url = draft.url.trim();
  if (!isHttpUrl(url)) errors.url = t('mcp.errors.urlInvalid');
  const headers = pairs(draft.headers, ':');
  if (!headers.ok) errors.headers = t('mcp.errors.headerLine', { line: headers.line });
  if (Object.keys(errors).length > 0 || !headers.ok) return { ok: false, errors };
  return { ok: true, body: { transport: draft.transport, ...common, url, headers: headers.value } };
}

const FIELDS: readonly McpField[] = [
  'name',
  'title',
  'description',
  'command',
  'args',
  'cwd',
  'env',
  'url',
  'headers',
  'secretEnv',
  'scope',
  'toolsAllow',
];

/**
 * Why a save was refused, on the field it is about. 400 `validation_failed` names the field in
 * `details[].path` (`body.env.DB_PASSWORD`, `body.args.1`, `body.url`); a secret-looking plain
 * value, or a credential written inside a value, also says where the value belongs instead
 * (`secretEnv`, `{{secret:AD}}`). 409: the name is taken (or the connection limit).
 */
export function saveErrors(cause: unknown, name: string): McpFieldErrors {
  const told: McpFieldErrors = {
    form: `${t('mcp.errors.saveFailed')}\n${readFailureLine(cause)}`,
  };
  if (!(cause instanceof ApiClientError) || cause.isUnreachable || cause.kind !== 'api')
    return told;
  if (cause.status === 409)
    return cause.message.includes(`"${name}"`)
      ? { name: t('mcp.errors.nameTaken', { name }) }
      : { form: `${t('mcp.errors.saveFailed')} ${cause.message}` };
  if (cause.status === 404) return { form: t('mcp.errors.notFound') };
  if (cause.code !== 'validation_failed') return told;
  const errors: McpFieldErrors = {};
  for (const detail of cause.details ?? []) {
    const parts = detail.path.replace(/^body\.?/, '').split('.');
    const head = parts[0] ?? '';
    // `scope.agents`, `toolsAllow.0`, … belong to their field; the rest (`transport`) to the form.
    const field: McpField = (FIELDS as readonly string[]).includes(head)
      ? (head as McpField)
      : 'form';
    const key = parts[1];
    let text = key !== undefined && (field === 'env' || field === 'headers') ? `${key}: ` : '';
    // `args.1`: the form shows one argument per line, counted from 1.
    if (field === 'args' && key !== undefined && /^\d+$/.test(key))
      text = t('mcp.errors.argLine', { line: Number(key) + 1 });
    text += detail.message;
    if (detail.message.startsWith(MCP_PLAIN_CREDENTIAL))
      // #528: a credential inside the value (whatever the field is called): use a reference.
      text = `${text.replace(/[.\s]*$/, '')}. ${t('mcp.errors.useSecretRef')}`;
    else if (
      (field === 'env' || field === 'headers') &&
      key !== undefined &&
      MCP_SECRETISH_KEY.test(key)
    )
      text = `${text.replace(/[.\s]*$/, '')}. ${t('mcp.errors.useSecretEnv', { name: key })}`;
    errors[field] = errors[field] === undefined ? text : `${errors[field]}\n${text}`;
  }
  return Object.keys(errors).length > 0
    ? errors
    : { form: [t('mcp.errors.invalid'), cause.message].filter(Boolean).join(' ') };
}

/** "Test yürüten ajanlar" or the listed agents, and whether the orchestrator gets it too. */
export function scopeText(connection: Pick<McpConnection, 'scope'>): string {
  const { agents, orchestrator } = connection.scope;
  const who =
    agents === 'executors'
      ? t('mcp.scope.executors')
      : t('mcp.scope.only', { agents: agents.join(', ') });
  return `${who} · ${t(orchestrator ? 'mcp.scope.orchestratorYes' : 'mcp.scope.orchestratorNo')}`;
}

export function toolsText(connection: Pick<McpConnection, 'toolsAllow'>): string {
  return connection.toolsAllow === null
    ? t('mcp.tools.all')
    : t('mcp.tools.only', { tools: connection.toolsAllow.join(', ') });
}

/** The secret names that still have no value in the keychain. */
export const missingSecrets = (connection: Pick<McpConnection, 'secretEnv' | 'secretsSet'>) =>
  connection.secretEnv.filter((name) => !connection.secretsSet.includes(name));

/** Where the server runs: the command line, or the address. */
export function targetText(connection: McpConnection): string {
  return connection.transport === 'stdio'
    ? [connection.command, ...connection.args].join(' ')
    : connection.url;
}
