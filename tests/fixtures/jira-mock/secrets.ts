import type { JiraSecretStore } from '../../../apps/server/src/jira/credentials.ts';

/**
 * In-memory Jira secret store for tests and the E2E server: they NEVER touch the real keychain.
 * `values` is inspectable so a test can prove where the token went (here, and nowhere else).
 */
export class MemoryJiraSecrets implements JiraSecretStore {
  available = true;
  readonly values = new Map<string, string>();
  failWrites = false;

  async get(account: string): Promise<string | null> {
    return this.values.get(account) ?? null;
  }
  async set(account: string, value: string): Promise<void> {
    if (this.failWrites) throw new Error('write failed');
    this.values.set(account, value);
  }
  async delete(account: string): Promise<void> {
    this.values.delete(account);
  }
}
