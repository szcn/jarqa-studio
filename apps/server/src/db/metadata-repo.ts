import { randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { Database } from './schema.ts';

export interface InstallInfo {
  installId: string;
  installedAt: string;
}

export class MetadataRepository {
  readonly #db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.#db = db;
  }

  async get(key: string): Promise<string | undefined> {
    const row = await this.#db
      .selectFrom('app_metadata')
      .select('value')
      .where('key', '=', key)
      .executeTakeFirst();
    return row?.value;
  }

  /** Creates install_id / installed_at on first start; later starts keep the stored values. */
  async ensureInstall(): Promise<InstallInfo> {
    await this.#db
      .insertInto('app_metadata')
      .values([
        { key: 'install_id', value: randomUUID() },
        { key: 'installed_at', value: new Date().toISOString() },
      ])
      .onConflict((oc) => oc.column('key').doNothing())
      .execute();
    return this.getInstall();
  }

  async getInstall(): Promise<InstallInfo> {
    const rows = await this.#db
      .selectFrom('app_metadata')
      .select(['key', 'value'])
      .where('key', 'in', ['install_id', 'installed_at'])
      .execute();
    const map = new Map(rows.map((r) => [r.key, r.value]));
    const installId = map.get('install_id');
    const installedAt = map.get('installed_at');
    if (!installId || !installedAt) throw new Error('app_metadata is missing install information');
    return { installId, installedAt };
  }
}
