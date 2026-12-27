/**
 * K-332: external MCP connections in SQLite (migration 0023). A row is the connection's
 * definition (`SaveMcpConnectionRequest`, no secret values) as JSON, its name (the MCP server key,
 * unique) and where it came from.
 *
 * A row is read by its STRUCTURE only (`McpConnectionDefinition`): a record accepted under older
 * save rules stays listed, the rules apply at its next save. A row that does not even have the
 * structure (broken JSON, a field of the wrong type) is UNREADABLE: never listed, never served,
 * never handed to an agent, and its name is not taken: `idByName` does not find it, and a save
 * under that name replaces it (`evictUnreadable`). Before, the list skipped such a row while the
 * name lookup still found it: the API answered 409 for a name nobody could see, and the
 * bootstrap file's update of it failed the startup.
 */
import type BetterSqlite3 from 'better-sqlite3';
import { McpConnectionDefinition } from '@studio/contracts';
import type { SaveMcpConnectionRequest } from '@studio/contracts';

export type McpOrigin = 'api' | 'file';

/** A stored connection: its definition plus the record fields (no `secretsSet`: that is the keychain's). */
export type StoredMcpConnection = SaveMcpConnectionRequest & {
  id: string;
  origin: McpOrigin;
  createdAt: string;
  updatedAt: string;
};

type Row = {
  id: string;
  name: string;
  definition_json: string;
  origin: string;
  created_at: string;
  updated_at: string;
};

function toConnection(row: Row): StoredMcpConnection | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.definition_json);
  } catch {
    return null;
  }
  const definition = McpConnectionDefinition.safeParse(parsed);
  if (!definition.success) return null;
  return {
    ...definition.data,
    id: row.id,
    origin: row.origin === 'file' ? 'file' : 'api',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class McpConnectionStore {
  readonly #db: BetterSqlite3.Database;

  constructor(sqlite: BetterSqlite3.Database) {
    this.#db = sqlite;
  }

  list(): StoredMcpConnection[] {
    const rows = this.#db.prepare('SELECT * FROM mcp_connections ORDER BY name').all() as Row[];
    return rows.flatMap((row) => toConnection(row) ?? []);
  }

  get(id: string): StoredMcpConnection | undefined {
    const row = this.#db.prepare('SELECT * FROM mcp_connections WHERE id = ?').get(id) as
      Row | undefined;
    return row ? (toConnection(row) ?? undefined) : undefined;
  }

  /** The readable connection of this name. An unreadable row does not hold its name. */
  idByName(name: string): string | undefined {
    const row = this.#db.prepare('SELECT * FROM mcp_connections WHERE name = ?').get(name) as
      Row | undefined;
    return row && toConnection(row) !== null ? row.id : undefined;
  }

  /** The rows that cannot be read (see the header). Ids and names only. */
  unreadable(): { id: string; name: string }[] {
    const rows = this.#db.prepare('SELECT * FROM mcp_connections ORDER BY name').all() as Row[];
    return rows
      .filter((row) => toConnection(row) === null)
      .map((row) => ({ id: row.id, name: row.name }));
  }

  /**
   * Removes the unreadable row holding `name` (the column is UNIQUE, so a save under the name
   * would fail on it). Returns its id and the secret names its JSON still shows, so the caller
   * can clear the keychain; null when no unreadable row holds the name.
   */
  evictUnreadable(name: string): { id: string; secretNames: string[] } | null {
    const row = this.#db.prepare('SELECT * FROM mcp_connections WHERE name = ?').get(name) as
      Row | undefined;
    if (!row || toConnection(row) !== null) return null;
    let secretNames: string[] = [];
    try {
      const raw = JSON.parse(row.definition_json) as { secretEnv?: unknown };
      if (Array.isArray(raw.secretEnv))
        secretNames = raw.secretEnv.filter(
          (item): item is string => typeof item === 'string' && /^[A-Za-z][\w-]{0,63}$/.test(item),
        );
    } catch {
      // Broken JSON: the names are unknown.
    }
    this.delete(row.id);
    return { id: row.id, secretNames };
  }

  insert(connection: StoredMcpConnection): void {
    const { id, origin, createdAt, updatedAt, ...definition } = connection;
    this.#db
      .prepare(
        `INSERT INTO mcp_connections (id, name, definition_json, origin, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, definition.name, JSON.stringify(definition), origin, createdAt, updatedAt);
  }

  /** False when there is no such row. */
  update(
    id: string,
    definition: SaveMcpConnectionRequest,
    origin: McpOrigin,
    updatedAt: string,
  ): boolean {
    return (
      this.#db
        .prepare(
          `UPDATE mcp_connections SET name = ?, definition_json = ?, origin = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(definition.name, JSON.stringify(definition), origin, updatedAt, id).changes > 0
    );
  }

  delete(id: string): boolean {
    return this.#db.prepare('DELETE FROM mcp_connections WHERE id = ?').run(id).changes > 0;
  }
}
