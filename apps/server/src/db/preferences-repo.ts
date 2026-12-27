import type { Kysely } from 'kysely';
import type { Json, PreferenceScope } from '@studio/contracts';
import type { Database } from './schema.ts';

const WORKSPACE_SCOPE_PREFIX = 'workspace:';

export interface PreferenceRecord {
  scope: PreferenceScope;
  key: string;
  value: Json;
  updatedAt: string;
}

export class PreferencesRepository {
  readonly #db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.#db = db;
  }

  async list(scope: PreferenceScope): Promise<Record<string, Json>> {
    const rows = await this.#db
      .selectFrom('preferences')
      .select(['key', 'value_json'])
      .where('scope', '=', scope)
      .orderBy('key')
      .execute();
    const values: Record<string, Json> = {};
    for (const row of rows) values[row.key] = JSON.parse(row.value_json) as Json;
    return values;
  }

  /** `valueJson` is the already-serialised value, so the size check and the stored bytes agree. */
  async put(scope: PreferenceScope, key: string, valueJson: string): Promise<PreferenceRecord> {
    const updatedAt = new Date().toISOString();
    await this.#db
      .insertInto('preferences')
      .values({ scope, key, value_json: valueJson, updated_at: updatedAt })
      .onConflict((oc) =>
        oc.columns(['scope', 'key']).doUpdateSet({ value_json: valueJson, updated_at: updatedAt }),
      )
      .execute();
    return { scope, key, value: JSON.parse(valueJson) as Json, updatedAt };
  }

  /**
   * FAZ 7.1 (B71-02): the layout record of every conversation that has one
   * (`workspace:<conversation>` / `layout`), oldest scope first.
   */
  async conversationLayouts(): Promise<Array<{ scope: string; value: Json }>> {
    const rows = await this.#db
      .selectFrom('preferences')
      .select(['scope', 'value_json'])
      .where('scope', 'like', `${WORKSPACE_SCOPE_PREFIX}%`)
      .where('key', '=', 'layout')
      .orderBy('scope')
      .execute();
    return rows.map((row) => ({ scope: row.scope, value: JSON.parse(row.value_json) as Json }));
  }

  /**
   * FAZ 7.1 (B71-02): deletes `keys` in every conversation scope and the given global rows, in
   * one transaction. Returns the rows that existed.
   */
  async deleteWorkspaceLayouts(
    keys: readonly string[],
    global: { scope: PreferenceScope; key: string },
  ): Promise<Array<{ scope: PreferenceScope; key: string }>> {
    return this.#db.transaction().execute(async (trx) => {
      const conversations = await trx
        .selectFrom('preferences')
        .select(['scope', 'key'])
        .where('scope', 'like', `${WORKSPACE_SCOPE_PREFIX}%`)
        .where('key', 'in', [...keys])
        .orderBy('scope')
        .orderBy('key')
        .execute();
      const globals = await trx
        .selectFrom('preferences')
        .select(['scope', 'key'])
        .where('scope', '=', global.scope)
        .where('key', '=', global.key)
        .execute();
      await trx
        .deleteFrom('preferences')
        .where('scope', 'like', `${WORKSPACE_SCOPE_PREFIX}%`)
        .where('key', 'in', [...keys])
        .execute();
      await trx
        .deleteFrom('preferences')
        .where('scope', '=', global.scope)
        .where('key', '=', global.key)
        .execute();
      return [...globals, ...conversations] as Array<{ scope: PreferenceScope; key: string }>;
    });
  }

  /** Returns whether a row existed. */
  async delete(scope: PreferenceScope, key: string): Promise<boolean> {
    const result = await this.#db
      .deleteFrom('preferences')
      .where('scope', '=', scope)
      .where('key', '=', key)
      .executeTakeFirst();
    return result.numDeletedRows > 0n;
  }
}
