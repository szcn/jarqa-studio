/**
 * K-332 (FAZ 9 B): external MCP connections. The user (or `STUDIO_MCP_CONNECTIONS_FILE`, or a
 * script through the API) registers any MCP server (the company's `sqlreader` first); with
 * guards off (`STUDIO_GUARDS=off`) every enabled connection in a run's scope is handed to the
 * Agent SDK next to Playwright MCP and Studio's tools, its secrets read from the keychain at
 * launch. With guards on, only with `STUDIO_MCP_WITH_GUARDS=1`.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { SaveMcpConnectionRequest } from '@studio/contracts';
import type { McpConnection, McpConnectionListResponse } from '@studio/contracts';
import { ConflictError, NotFoundError, ValidationError } from '../errors.ts';
import type { EventBus } from '../events/bus.ts';
import type { SecretStore } from '../execution/environment-secrets.ts';
import type { Logger } from '../logger.ts';
import type { ExternalMcpProfile, ExternalMcpServer } from '../providers/types.ts';
import { McpSecrets } from './secrets.ts';
import { secretMasker, serverConfig, toolAllowed } from './launch.ts';
import { probeConnection } from './probe.ts';
import { McpConnectionStore } from './store.ts';
import type { McpOrigin, StoredMcpConnection } from './store.ts';
import type BetterSqlite3 from 'better-sqlite3';

/** Most connections one server keeps. */
export const MCP_CONNECTIONS_MAX = 50;

/**
 * Which kind of agent run asks: `executor` (it runs tests: `run.case`, `browser.*`, `http.*`,
 * `test.*`), `orchestrator` (it delegates: `agent.run`), anything else `other`.
 */
export type McpRunRole = 'executor' | 'orchestrator' | 'other';

/** What the agent runtime gets for one run (null from `forRun`: nothing attached). */
export interface RunExternalMcp {
  profile: ExternalMcpProfile;
  /** The lines the run's system prompt gets (server names and one-line descriptions). */
  prompt: string;
}

/** The runtime's view of this service (`AgentRuntime.useExternalMcp`). */
export interface ExternalMcpPort {
  forRun(input: { agentId: string; role: McpRunRole }): RunExternalMcp | null;
}

export interface McpServiceOptions {
  sqlite: BetterSqlite3.Database;
  bus: EventBus;
  logger: Logger;
  secretStore: SecretStore;
  /** `STUDIO_GUARDS`, read on every decision. */
  guards: () => 'off' | 'on';
  /** `STUDIO_MCP_WITH_GUARDS=1`: attach the connections with guards on as well. */
  withGuards: boolean;
  /** The environment a stdio server starts with in the test endpoint (Claude Code's). */
  processEnv: () => Record<string, string>;
  /** Working directory of a tested stdio server without its own `cwd`. */
  testDir: string;
  version: string;
  testTimeoutMs?: number;
}

/** The bootstrap file: a list of connections, or `{ connections: [...] }`. No secrets. */
const BootstrapFile = z.union([
  z.array(z.unknown()).max(MCP_CONNECTIONS_MAX),
  z.strictObject({ connections: z.array(z.unknown()).max(MCP_CONNECTIONS_MAX) }),
]);

/** Keys that would carry secret values; the file is refused when an entry has one. */
const SECRET_VALUE_KEYS = /^(secrets?|secretValues|secretEnvValues|password|token|apiKey)$/i;

export function inScope(
  scope: StoredMcpConnection['scope'],
  agentId: string,
  role: McpRunRole,
): boolean {
  if (role === 'orchestrator' && scope.orchestrator) return true;
  if (scope.agents === 'executors') return role === 'executor';
  return scope.agents.includes(agentId);
}

/** The prompt lines that name a run's external MCP servers. */
export function externalMcpPrompt(
  connections: ReadonlyArray<
    Pick<StoredMcpConnection, 'name' | 'title' | 'description'> & {
      vaultInputTools?: readonly string[] | undefined;
    }
  >,
): string {
  return [
    '- Dış MCP bağlantıları (araçları `mcp__<ad>__<araç>`; izin sorusu ve sınır yok, her çağrı kaydedilir; gizli değerleri bağlantı kendisi taşır, sorma):',
    // #534: Studio resolves `{{secret:…}}` in its own tools. K-341: in an external tool's input
    // only for the tools the connection lists (`vaultInputTools`); elsewhere the call is refused.
    '  - Dış MCP aracının girdisine `{{secret:AD}}` YAZMA: bu başvuru Studio\'nun kendi araçlarında (tarayıcı, HTTP) çözülür; dış araçta yalnız aşağıda "kasa değeri alabilen araçlar" diye adı geçenlerde çözülür, başka dış araçta çağrı reddedilir. Gizli olmayan bilgiyi (kullanıcı adı, kayıt kimliği) düz yaz; gizli değer başka bir dış araca gerekiyorsa bunu raporda söyle.',
    ...connections.map(
      (c) =>
        `  - \`${c.name}\` (${c.title})${c.description !== '' ? `: ${c.description.replace(/\s+/g, ' ')}` : ''}${
          (c.vaultInputTools ?? []).length > 0
            ? ` · KASA DEĞERİ ALABİLEN ARAÇLAR (yalnız bunlar): ${(c.vaultInputTools ?? []).map((tool) => `\`${tool}\``).join(', ')}. Bu araçlara parolayı \`{{secret:AD}}\` olarak yaz (ad: \`hesaplar.md\` ya da \`account.acquire\` sonucu); Studio değeri çağrı giderken yerine koyar. Değerin kendisini hiçbir araca, dosyaya ya da yanıta yazma.`
            : ''
        }`,
    ),
  ].join('\n');
}

export class McpService {
  readonly store: McpConnectionStore;
  readonly secrets: McpSecrets;
  readonly #bus: EventBus;
  readonly #logger: Logger;
  readonly #options: McpServiceOptions;

  constructor(options: McpServiceOptions) {
    this.#options = options;
    this.store = new McpConnectionStore(options.sqlite);
    this.secrets = new McpSecrets(options.secretStore);
    this.#bus = options.bus;
    this.#logger = options.logger;
    // Not silent: a row that cannot be read is named in the log at startup (ids and names only).
    for (const row of this.store.unreadable())
      this.#logger.warn(
        { connectionId: row.id, name: row.name },
        'unreadable mcp connection row: not listed, not attached; a save under its name replaces it',
      );
  }

  /** Whether connections reach agents under the policy in force. */
  policy(): McpConnectionListResponse['policy'] {
    const guards = this.#options.guards();
    const withGuards = this.#options.withGuards;
    return { attached: guards === 'off' || withGuards, guards, withGuards };
  }

  async #view(connection: StoredMcpConnection): Promise<McpConnection> {
    let secretsSet: string[];
    try {
      secretsSet = await this.secrets.present(connection.id, connection.secretEnv);
    } catch {
      secretsSet = [];
    }
    return { ...connection, secretsSet } as McpConnection;
  }

  async list(): Promise<McpConnection[]> {
    const out: McpConnection[] = [];
    for (const connection of this.store.list()) out.push(await this.#view(connection));
    return out;
  }

  #stored(id: string): StoredMcpConnection {
    const connection = this.store.get(id);
    if (!connection) throw new NotFoundError('MCP bağlantısı bulunamadı');
    return connection;
  }

  async get(id: string): Promise<McpConnection> {
    return this.#view(this.#stored(id));
  }

  #publish(connectionId: string, deleted: boolean): void {
    try {
      this.#bus.publish({ type: 'mcp.connection.changed', payload: { connectionId, deleted } });
    } catch (err) {
      this.#logger.warn({ err: err instanceof Error ? err.name : 'unknown' }, 'mcp event failed');
    }
  }

  /**
   * Refuses a name another connection holds. An unreadable row under the name (`store.ts`) is
   * not a connection: it is removed here, with the keychain values its JSON still names, so the
   * save that follows takes its place. Logged, never silent.
   */
  async #nameFree(name: string, id: string | null): Promise<void> {
    const holder = this.store.idByName(name);
    if (holder !== undefined && holder !== id)
      throw new ConflictError(`"${name}" adlı bir MCP bağlantısı zaten var`);
    const evicted = this.store.evictUnreadable(name);
    if (evicted === null) return;
    this.#logger.warn(
      { connectionId: evicted.id, name },
      'unreadable mcp connection row replaced by a save under its name',
    );
    try {
      await this.secrets.removeAll(evicted.id, evicted.secretNames);
    } catch (err) {
      this.#logger.warn(
        { connectionId: evicted.id, err: err instanceof Error ? err.name : 'unknown' },
        'keychain values of the replaced mcp row could not be removed',
      );
    }
    this.secrets.forget(evicted.id);
  }

  async create(input: SaveMcpConnectionRequest, origin: McpOrigin = 'api'): Promise<McpConnection> {
    await this.#nameFree(input.name, null);
    if (this.store.list().length >= MCP_CONNECTIONS_MAX)
      throw new ConflictError(`En çok ${MCP_CONNECTIONS_MAX} MCP bağlantısı olabilir`);
    const now = new Date().toISOString();
    const connection: StoredMcpConnection = {
      ...input,
      id: randomUUID(),
      origin,
      createdAt: now,
      updatedAt: now,
    };
    this.store.insert(connection);
    this.#publish(connection.id, false);
    return this.#view(connection);
  }

  /** The whole record is replaced; secrets of names it no longer lists are removed. */
  async update(
    id: string,
    input: SaveMcpConnectionRequest,
    origin?: McpOrigin,
  ): Promise<McpConnection> {
    const before = this.#stored(id);
    await this.#nameFree(input.name, id);
    // Keychain first: when it fails the record still lists the name, so the value can be removed
    // again. The other order left a value no record names (nothing could delete it).
    const dropped = before.secretEnv.filter((name) => !input.secretEnv.includes(name));
    if (dropped.length > 0) await this.secrets.removeAll(id, dropped);
    // K-341: a client that does not know the field (it sends none) must not clear the list.
    const next =
      input.vaultInputTools === undefined && before.vaultInputTools !== undefined
        ? { ...input, vaultInputTools: before.vaultInputTools }
        : input;
    this.store.update(id, next, origin ?? before.origin, new Date().toISOString());
    this.#publish(id, false);
    return this.get(id);
  }

  /**
   * Keychain first, then the row: when the keychain fails the connection stays (the error
   * reaches the caller, deleting again works). The other order answered 500 with the row gone
   * and its values left in the keychain.
   */
  async delete(id: string): Promise<void> {
    const before = this.#stored(id);
    await this.secrets.removeAll(id, before.secretEnv);
    this.store.delete(id);
    this.secrets.forget(id);
    this.#publish(id, true);
  }

  #secretName(connection: StoredMcpConnection, name: string): void {
    if (!connection.secretEnv.includes(name))
      throw new ValidationError(
        [{ path: 'params.name', message: 'secretEnv içinde yok' }],
        `"${name}" bu bağlantının gizli girdileri (secretEnv) arasında yok; önce kayda ekleyin`,
      );
  }

  async setSecret(id: string, name: string, value: string): Promise<void> {
    const connection = this.#stored(id);
    this.#secretName(connection, name);
    await this.secrets.set(id, name, value);
    this.#publish(id, false);
  }

  async deleteSecret(id: string, name: string): Promise<void> {
    const connection = this.#stored(id);
    this.#secretName(connection, name);
    if (!(await this.secrets.delete(id, name))) throw new NotFoundError('Gizli girdi bulunamadı');
    this.#publish(id, false);
  }

  /** `POST /api/mcp-connections/:id/test`. */
  async test(id: string) {
    const connection = this.#stored(id);
    const values = await this.secrets.values(id, connection.secretEnv);
    const missing = connection.secretEnv.filter((name) => !values.has(name));
    mkdirSync(this.#options.testDir, { recursive: true, mode: 0o700 });
    return probeConnection(connection, values, missing, {
      env: this.#options.processEnv(),
      defaultCwd: this.#options.testDir,
      clientVersion: this.#options.version,
      ...(this.#options.testTimeoutMs !== undefined
        ? { timeoutMs: this.#options.testTimeoutMs }
        : {}),
    });
  }

  /**
   * `STUDIO_MCP_CONNECTIONS_FILE`: every entry is upserted by name (`origin: 'file'`). Secret
   * values are refused (a key like `secrets`, or a secret-looking env/header value: those go
   * through the API or `scripts/mcp-secret.ts`). Any invalid entry refuses the whole file.
   */
  async loadFile(file: string): Promise<{ created: string[]; updated: string[] }> {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'));
    } catch (err) {
      throw new Error(
        `STUDIO_MCP_CONNECTIONS_FILE okunamadı (${err instanceof Error ? err.name : 'hata'})`,
        { cause: err },
      );
    }
    const parsed = BootstrapFile.safeParse(raw);
    if (!parsed.success)
      throw new Error(
        'STUDIO_MCP_CONNECTIONS_FILE: bir dizi ya da { "connections": [...] } olmalı',
      );
    const entries = Array.isArray(parsed.data) ? parsed.data : parsed.data.connections;
    const valid: SaveMcpConnectionRequest[] = [];
    for (const [index, entry] of entries.entries()) {
      if (entry && typeof entry === 'object')
        for (const key of Object.keys(entry))
          if (SECRET_VALUE_KEYS.test(key))
            throw new Error(
              `STUDIO_MCP_CONNECTIONS_FILE[${index}]: "${key}" alanı yok sayılmaz; dosyada gizli değer olamaz (adı secretEnv'e yazın, değeri API ya da scripts/mcp-secret.ts ile verin)`,
            );
      const result = SaveMcpConnectionRequest.safeParse(entry);
      if (!result.success)
        throw new Error(
          `STUDIO_MCP_CONNECTIONS_FILE[${index}]: ${result.error.issues
            .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
            .join('; ')
            .slice(0, 500)}`,
        );
      valid.push(result.data);
    }
    const created: string[] = [];
    const updated: string[] = [];
    for (const definition of valid) {
      const id = this.store.idByName(definition.name);
      if (id === undefined) {
        await this.create(definition, 'file');
        created.push(definition.name);
      } else {
        await this.update(id, definition, 'file');
        updated.push(definition.name);
      }
    }
    return { created, updated };
  }

  /**
   * K-333: one connection by name as the server itself would start it (secrets from the
   * keychain in place), for the account acquisition's test-DB reader. Never handed to an agent;
   * null when there is no such connection.
   */
  async resolved(name: string): Promise<{
    enabled: boolean;
    transport: string;
    cwd: string | null;
    args: string[];
    env: Record<string, string>;
    server: ExternalMcpServer | null;
  } | null> {
    const id = this.store.idByName(name);
    const connection = id === undefined ? undefined : this.store.get(id);
    if (!connection) return null;
    if (connection.transport !== 'stdio')
      return {
        enabled: connection.enabled,
        transport: connection.transport,
        cwd: null,
        args: [],
        env: {},
        server: null,
      };
    let values: Map<string, string>;
    try {
      values = await this.secrets.values(connection.id, connection.secretEnv);
    } catch {
      values = new Map();
    }
    const server = serverConfig(connection, values);
    return {
      enabled: connection.enabled,
      transport: connection.transport,
      cwd: connection.cwd,
      args: connection.args,
      env: server.type === 'stdio' ? server.env : {},
      server,
    };
  }

  /**
   * The external MCP servers of one agent run, or null (policy off, nothing in scope). The
   * launch reads the secrets from the keychain when the provider starts the turn.
   */
  forRun(input: { agentId: string; role: McpRunRole }): RunExternalMcp | null {
    if (!this.policy().attached) return null;
    const connections = this.store
      .list()
      .filter((c) => c.enabled && inScope(c.scope, input.agentId, input.role));
    if (connections.length === 0) return null;
    const byName = new Map(connections.map((c) => [c.name, c]));
    const maskValues = new Set<string>();
    for (const c of connections) for (const v of this.secrets.knownValues(c.id)) maskValues.add(v);
    let masker = secretMasker(maskValues);
    const logger = this.#logger;
    const secrets = this.secrets;
    const profile: ExternalMcpProfile = {
      names: connections.map((c) => c.name),
      async launch() {
        const out: Record<string, ExternalMcpServer> = {};
        for (const connection of connections) {
          let values = new Map<string, string>();
          try {
            values = await secrets.values(connection.id, connection.secretEnv);
          } catch {
            values = new Map();
          }
          const missing = connection.secretEnv.filter((name) => !values.has(name));
          if (missing.length > 0)
            logger.warn(
              { connection: connection.name, missing },
              'external MCP secret has no value in the keychain; the server starts without it',
            );
          for (const value of values.values()) maskValues.add(value);
          out[connection.name] = serverConfig(connection, values);
        }
        masker = secretMasker(maskValues);
        return out;
      },
      allows(server, tool) {
        const connection = byName.get(server);
        return connection !== undefined && toolAllowed(connection.toolsAllow, tool);
      },
      mask: (text) => masker(text),
      vaultInput(server, tool) {
        const patterns = byName.get(server)?.vaultInputTools ?? [];
        return patterns.length > 0 && toolAllowed(patterns, tool);
      },
    };
    return { profile, prompt: externalMcpPrompt(connections) };
  }
}
