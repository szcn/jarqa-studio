import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { CredentialStore } from './types.ts';

const SECURITY = '/usr/bin/security';
/** The only characters an Anthropic API key uses; also what makes the stdin command safe. */
export const API_KEY_PATTERN = /^[A-Za-z0-9_-]{20,500}$/;

/** `code` is null when the command could not be started or was killed: nothing is known then. */
function security(
  args: string[],
  stdin?: string,
): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(SECURITY, args, { stdio: ['pipe', 'pipe', 'ignore'] });
    let stdout = '';
    child.on('error', () => resolve({ code: null, stdout: '' }));
    child.on('close', (code) => resolve({ code, stdout }));
    // Not started: the error follows on the next tick. With no file handle left (EMFILE) the child
    // has no streams either, so nothing below may be touched.
    if (child.pid === undefined) return;
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    // `security` can exit before it has read its input: the write then fails (EPIPE) on this
    // stream, and an unheard stream error ends the server. The exit code tells the outcome.
    child.stdin.on('error', () => undefined);
    child.stdin.end(stdin ?? '');
  });
}

/**
 * macOS login keychain entry. The secret is handed to `security` over stdin, never as a
 * command-line argument (arguments are visible to other processes), and is never written
 * anywhere else by Studio.
 */
export class MacKeychainStore implements CredentialStore {
  readonly available = process.platform === 'darwin' && existsSync(SECURITY);
  readonly #service: string;
  readonly #account: string;

  constructor(service = 'jarqa-studio', account = 'anthropic-api-key') {
    if (!/^[A-Za-z0-9._-]+$/.test(service) || !/^[A-Za-z0-9._-]+$/.test(account))
      throw new Error('invalid keychain service or account name');
    this.#service = service;
    this.#account = account;
  }

  async get(): Promise<string | null> {
    if (!this.available) return null;
    const result = await security([
      'find-generic-password',
      '-s',
      this.#service,
      '-a',
      this.#account,
      '-w',
    ]);
    const value = result.stdout.trim();
    return result.code === 0 && value !== '' ? value : null;
  }

  /**
   * Whether the entry exists, WITHOUT reading its value: no `-w`/`-g`, so `security` prints only
   * the item's attributes (discarded here) and the keychain does not ask for access to the secret.
   */
  async has(): Promise<boolean> {
    if (!this.available) return false;
    const result = await security([
      'find-generic-password',
      '-s',
      this.#service,
      '-a',
      this.#account,
    ]);
    return result.code === 0;
  }

  async set(secret: string): Promise<void> {
    if (!this.available) throw new Error('no secure credential store on this machine');
    if (!API_KEY_PATTERN.test(secret)) throw new Error('credential has an unexpected format');
    const result = await security(
      ['-i'],
      `add-generic-password -U -s ${this.#service} -a ${this.#account} -w ${secret}\n`,
    );
    if (result.code !== 0 || (await this.get()) !== secret)
      throw new Error('keychain write failed');
  }

  /**
   * Removing an entry that is not there is not an error. Fails when the command did not run: the
   * entry is still there then, and `has()` cannot tell (it says "no" for the same reason).
   */
  async delete(): Promise<void> {
    if (!this.available) return;
    const { code } = await security([
      'delete-generic-password',
      '-s',
      this.#service,
      '-a',
      this.#account,
    ]);
    if (code === null) throw new Error('keychain delete failed');
  }
}
