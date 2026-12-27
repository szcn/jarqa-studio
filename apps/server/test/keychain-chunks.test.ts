/**
 * #496 (FAZ 8 S11): the keychain store accepts at most 500 characters of `[A-Za-z0-9_-]` per
 * entry. The environment vault's name index passed that at ~16 names (the dev Studio refused
 * the 17th secret with a 500), and a value near the contract's 500 characters could not be
 * stored at all. Long values are now split over numbered entries. A fake keychain with the same
 * pattern stands in for macOS `security`; synthetic values only.
 */
import { describe, expect, it } from 'vitest';
import { KeychainJiraSecrets, type RawKeychainEntry } from '../src/jira/credentials.ts';
import { API_KEY_PATTERN } from '../src/providers/keychain.ts';

function fakeKeychain() {
  const entries = new Map<string, string>();
  const entry = (account: string): RawKeychainEntry => ({
    available: true,
    get: async () => entries.get(account) ?? null,
    has: async () => entries.has(account),
    set: async (secret) => {
      if (!API_KEY_PATTERN.test(secret)) throw new Error('credential has an unexpected format');
      entries.set(account, secret);
    },
    delete: async () => void entries.delete(account),
  });
  return { entries, store: new KeychainJiraSecrets(entry) };
}

describe('#496: long keychain values are split over entries', () => {
  it('a short value keeps the single v1 entry', async () => {
    const { entries, store } = fakeKeychain();
    await store.set('env-e1-s-a', 'Synth-Short-1');
    expect([...entries.keys()]).toEqual(['env-e1-s-a']);
    expect(await store.get('env-e1-s-a')).toBe('Synth-Short-1');
  });

  it('a 20-name index and a 500-character value round-trip; a shorter rewrite leaves no parts', async () => {
    const { entries, store } = fakeKeychain();
    const index = JSON.stringify(
      Array.from({ length: 20 }, (_, i) => `portal_role_number_${i}_user`),
    );
    await store.set('env-e1-index', index);
    expect(entries.size).toBeGreaterThan(1);
    expect(await store.get('env-e1-index')).toBe(index);

    const long = 'Ş'.repeat(250) + 'x'.repeat(250);
    await store.set('env-e1-s-token', long);
    expect(await store.get('env-e1-s-token')).toBe(long);

    await store.set('env-e1-index', '["a"]');
    expect(await store.get('env-e1-index')).toBe('["a"]');
    expect([...entries.keys()].filter((k) => k.startsWith('env-e1-index'))).toEqual([
      'env-e1-index',
    ]);

    await store.delete('env-e1-s-token');
    expect([...entries.keys()].filter((k) => k.startsWith('env-e1-s-token'))).toEqual([]);
  });

  it('a missing part reads as absent, never as a truncated value', async () => {
    const { entries, store } = fakeKeychain();
    await store.set('acc', 'y'.repeat(900));
    entries.delete('acc.p1');
    expect(await store.get('acc')).toBeNull();
  });
});
