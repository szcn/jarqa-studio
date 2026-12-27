import type { Kysely } from 'kysely';
import type { Draft } from '@studio/contracts';
import type { Database } from './schema.ts';

export class DraftsRepository {
  readonly #db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.#db = db;
  }

  async get(id: string): Promise<Draft | undefined> {
    const row = await this.#db
      .selectFrom('composer_drafts')
      .select(['id', 'text', 'updated_at'])
      .where('id', '=', id)
      .executeTakeFirst();
    return row ? { id: row.id, text: row.text, updatedAt: row.updated_at } : undefined;
  }

  async put(id: string, text: string): Promise<Draft> {
    const updatedAt = new Date().toISOString();
    await this.#db
      .insertInto('composer_drafts')
      .values({ id, text, updated_at: updatedAt })
      .onConflict((oc) => oc.column('id').doUpdateSet({ text, updated_at: updatedAt }))
      .execute();
    return { id, text, updatedAt };
  }

  /** Returns whether a row existed. */
  async delete(id: string): Promise<boolean> {
    const result = await this.#db
      .deleteFrom('composer_drafts')
      .where('id', '=', id)
      .executeTakeFirst();
    return result.numDeletedRows > 0n;
  }
}
