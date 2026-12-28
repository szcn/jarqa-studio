/**
 * Skill mode (`STUDIO_GUARDS=off`): where a skill-mode executor's test accounts come from.
 *
 * - #514: the vault its browsers (Playwright MCP) start with when no test run is live yet is the
 *   vault of the environment the WORK targets: the user's request and, when it names a Jira
 *   issue, that issue (read GET-only through Studio). Never the skill's own text (a skill that
 *   mentions two products would hand both vaults to every job).
 * - K-331 (#513): the accounts (name → user name, password by reference) are told in the prompt
 *   and in the workspace's `hesaplar.md`; no credential file is read.
 * - #509: once the agent opens its test run, the run's vault may differ (e.g. the agent asked
 *   which environment); the pipes get the new vault and the browser servers are restarted.
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { isPublicEntry, PUBLIC_ENTRY_SUFFIX } from '../execution/environment-secrets.ts';
import type { JiraToolPort } from '../jira/tools.ts';
import type { SkillSessionControl, ToolSpec } from '../providers/types.ts';
import type { SecretsPipe } from './skill-workspace.ts';

/** The vault a skill-mode run's browsers get, and what the prompt says about it. */
export interface SkillVaultPlan {
  /** `run`: the live test run's; `environment`: the targeted environments'; `none`. */
  source: 'run' | 'environment' | 'none';
  /** The environments it came from (empty for `none`). */
  environments: Array<{ name: string; baseUrl: string }>;
  /** Name → value. Server memory only: the values go to the pipes, nowhere else. */
  entries: Array<[string, string]>;
}

/** One test account: `name_user` holds the user name (K-327), `name` the password. */
export interface SkillAccount {
  name: string;
  user: string;
  password: string | null;
}

const ISSUE_KEY = /(?<![A-Za-z0-9-])([A-Z][A-Z0-9]{1,9}-\d{1,7})(?![A-Za-z0-9-])/;

/** Waits for `promise` at most `ms`; null when it takes longer or fails. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
        timer.unref?.();
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * #514: the text of the Jira issue a request names (summary, description, components, labels),
 * used only by the server to find the target environment; it does not go to the model. Empty
 * when the request names no issue, Jira is not connected or the read fails.
 */
export async function requestIssueText(
  jira: JiraToolPort | null,
  request: string,
  conversationId: string | null,
  signal?: AbortSignal,
): Promise<string> {
  const key = ISSUE_KEY.exec(request)?.[1];
  if (key === undefined || jira === null) return '';
  const read = await within(
    jira.readIssue({
      ref: key,
      ...(conversationId !== null ? { conversationId } : {}),
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(20_000)])
        : AbortSignal.timeout(20_000),
    }),
    25_000,
  );
  if (read === null) return '';
  const issue = read.issue;
  return [issue.summary, issue.description, ...issue.components, ...issue.labels].join('\n');
}

/** K-331: the accounts of a vault (user names are not secret, K-327; passwords by name only). */
export function vaultAccounts(entries: ReadonlyArray<readonly [string, string]>): {
  accounts: SkillAccount[];
  others: string[];
} {
  const names = new Set(entries.map(([name]) => name));
  const accounts: SkillAccount[] = [];
  const paired = new Set<string>();
  for (const [name, value] of entries) {
    if (!isPublicEntry(name)) continue;
    const base = name.slice(0, -PUBLIC_ENTRY_SUFFIX.length);
    const password = names.has(base) ? base : null;
    if (password !== null) paired.add(password);
    paired.add(name);
    accounts.push({ name: base, user: value, password });
  }
  accounts.sort((a, b) => a.name.localeCompare(b.name));
  const others = [...names].filter((name) => !paired.has(name)).sort();
  return { accounts, others };
}

/**
 * K-331: `hesaplar.md` in the workspace: where the accounts come from, without a password. A
 * skill that wants an account list reads this file, never a test-data file.
 */
export function writeAccountsFile(
  workspace: string,
  plan: SkillVaultPlan,
  registered: ReadonlyArray<{ name: string; baseUrl: string }>,
): void {
  const { accounts, others } = vaultAccounts(plan.entries);
  const lines = [
    '# Test hesapları (Studio kasası)',
    '',
    'Parolalar Studio kasasındadır; bu dosyada ve çalışma dizininde parola yoktur. Kimlik dosyası (test verisi dosyası, `.env`) okunmaz, Studio bu erişimi reddeder.',
    '',
    '- Tarayıcıda (Playwright MCP) alana değer yerine ADI yaz; Playwright kasadan doldurur ve çıktısında maskeler.',
    '- Studio araçlarında parola `{{secret:AD}}` olarak geçer.',
    '- Raporda hesabı ADIYLA ya da rolüyle an; kullanıcı adını ve parolayı yazma.',
    '',
  ];
  if (plan.environments.length > 0)
    lines.push(`Ortam: ${plan.environments.map((e) => `${e.name} (${e.baseUrl})`).join(', ')}`, '');
  if (accounts.length > 0) {
    lines.push(
      '| Hesap | Kullanıcı adı | Tarayıcıda kullanıcı alanına | Tarayıcıda parola alanına |',
      '| ----- | ------------- | ---------------------------- | ------------------------- |',
      ...accounts.map(
        (a) =>
          `| ${a.name} | ${a.user} | \`${a.name}${PUBLIC_ENTRY_SUFFIX}\` | ${a.password !== null ? `\`${a.password}\`` : '—'} |`,
      ),
      '',
    );
  }
  if (others.length > 0)
    lines.push(`Diğer gizli girdiler: ${others.map((n) => `\`${n}\``).join(', ')}`, '');
  if (plan.source === 'none')
    lines.push(
      'Hedef ortam iletiden ya da iş kaydından belirlenemedi; tarayıcıya kasa verilmedi.',
      `Kayıtlı ortamlar: ${registered.map((e) => `${e.name} (${e.baseUrl})`).join(', ') || 'yok'}.`,
      'Giriş gerekiyorsa hangi ortam olduğunu kullanıcıya sor; sonra `run.start` ile o ortamın adresinden koşu aç: Studio tarayıcıları o ortamın kasasıyla yeniden başlatır.',
      '',
    );
  writeFileSync(path.join(workspace, 'hesaplar.md'), lines.join('\n'), {
    encoding: 'utf8',
    mode: 0o600,
  });
}

/** What a restart of the skill-mode browser servers needs. */
export interface BrowserVaultRestart {
  pipes: readonly SecretsPipe[];
  servers: readonly string[];
  /** The names the browsers already have (updated after a restart). */
  served: { names: readonly string[] };
  control: () => SkillSessionControl | null;
  onRestart?: ((info: { servers: number; failed: number; names: number }) => void) | undefined;
}

/**
 * #509: the pipes get `entries` and the browser servers are restarted (each reads its pipe
 * again). Returns what the agent is told: the names it can type, or that a restart failed
 * (never hidden). Null when the session cannot restart a server yet (nothing was changed).
 * `vault`: how the note names the vault ("bu koşunun kasasıyla").
 */
export async function restartBrowsersWithVault(
  input: BrowserVaultRestart,
  entries: Array<[string, string]>,
  vault: string,
): Promise<string | null> {
  const control = input.control();
  if (control === null) return null;
  let names: string[] = [];
  for (const pipe of input.pipes) names = pipe.update(entries);
  input.served.names = names;
  const outcomes = await Promise.all(
    input.servers.map(
      async (server) =>
        (await within(
          control.restartMcpServer(server).then(() => true),
          60_000,
        )) === true,
    ),
  );
  const failed = outcomes.filter((ok) => !ok).length;
  input.onRestart?.({ servers: input.servers.length, failed, names: names.length });
  const { accounts, others } = vaultAccounts(entries);
  const list = [
    ...accounts.map(
      (a) =>
        `${a.name}: kullanıcı adı \`${a.user}\` (alana \`${a.name}${PUBLIC_ENTRY_SUFFIX}\`)${a.password !== null ? `, parola alanına \`${a.password}\`` : ''}`,
    ),
    ...others.map((name) => `\`${name}\``),
  ].join('; ');
  return failed === 0
    ? `Tarayıcı sunucuları (${input.servers.map((s) => `\`${s}\``).join(', ')}) ${vault} yeniden başlatıldı; açık sayfalar kapandı. Tarayıcıda alana değer yerine ADI yaz: ${list}.`
    : `Tarayıcı sunucuları ${vault} yeniden başlatılamadı (${failed}/${input.servers.length}); tarayıcıda adla giriş çalışmayabilir. Gizli girdi adları: ${list}.`;
}

/**
 * #509 + #514: `run.start` of a skill-mode executor. When the run it opened holds secrets the
 * browsers did not get (no target environment at the start, or another one), the pipes get the
 * run's vault and the browser servers are restarted (each reads its pipe again). The tool result
 * tells the agent the names it can type. Restart failures are said, never hidden.
 */
export function withVaultRestart(
  spec: ToolSpec,
  input: BrowserVaultRestart & {
    /** The live test run's vault, after `run.start` opened it. */
    runVault: () => Array<[string, string]>;
  },
): ToolSpec {
  return {
    ...spec,
    run: async (args) => {
      const result = await spec.run(args);
      if (result.isError === true || input.pipes.length === 0) return result;
      if (input.control() === null) return result;
      let entries: Array<[string, string]>;
      try {
        entries = input.runVault();
      } catch {
        return result;
      }
      const have = new Set(input.served.names);
      if (entries.length === 0 || entries.every(([name]) => have.has(name))) return result;
      const note = await restartBrowsersWithVault(input, entries, 'bu koşunun kasasıyla');
      return note === null ? result : { ...result, text: `${result.text}\n\n${note}` };
    },
  };
}
