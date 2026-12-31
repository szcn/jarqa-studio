/**
 * K-428: an account that is refused at sign-in is no question for the person while the vault
 * holds another suitable one. In the first trial on a real issue two experts read the same vault:
 * one went on with the next account, the other one asked.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { skillModePrompt } from '../src/agents/prompt.ts';
import { REJECTED_ACCOUNT_RULE, vaultAccounts } from '../src/agents/skill-vault.ts';
import { accountNames, acquiredNote } from '../src/execution/environment-secrets.ts';

const account = (name: string): Array<[string, string]> => [
  [`${name}_user`, `${name}@ornek.test`],
  [name, 'Synth-Parola-1'],
];
const ACQUIRED = 'edinilen_uye_1a2b3c4d';

function prompt(names: readonly string[]): string {
  return skillModePrompt([], {
    playwright: true,
    vault: {
      source: 'environment',
      environments: [{ name: 'Mağaza', baseUrl: 'http://shop.test' }],
      entries: names.flatMap(account),
    },
  } as Parameters<typeof skillModePrompt>[1]);
}

describe('K-428: the order "the first of equals" is taken from', () => {
  it('registered accounts first, by name; acquired ones last (their password may have changed)', () => {
    const names = [ACQUIRED, 'uye', 'admin'];
    expect(vaultAccounts(names.flatMap(account)).accounts.map((a) => a.name)).toEqual([
      'admin',
      'uye',
      ACQUIRED,
    ]);
    expect(accountNames(names.map((name) => `${name}_user`))).toEqual(['admin', 'uye', ACQUIRED]);
  });

  it('only acquired accounts: still offered, without a warning', () => {
    expect(accountNames([`${ACQUIRED}_user`])).toEqual([ACQUIRED]);
    expect(acquiredNote([ACQUIRED])).toBe('');
    expect(prompt([ACQUIRED])).not.toContain('önce onu seç');
  });

  it('both kinds: the list says to choose the registered one first', () => {
    expect(acquiredNote(['uye', ACQUIRED])).toContain('role uyan başka hesap varsa önce onu seç');
    expect(prompt(['uye', ACQUIRED])).toContain('role uyan başka hesap varsa önce onu seç');
    expect(acquiredNote(['uye'])).toBe('');
  });
});

describe('K-428: a refused account', () => {
  it('skill mode: every agent is told to go on with the next one, where there is a next one', () => {
    expect(prompt(['admin', ACQUIRED])).toContain(REJECTED_ACCOUNT_RULE);
    expect(prompt(['admin'])).not.toContain(REJECTED_ACCOUNT_RULE);
  });

  it('the experts, the manager and the test skill say the same', () => {
    const library = path.resolve(import.meta.dirname, '../../../library');
    for (const file of [
      'agents/qa-orchestrator/AGENT.md',
      'agents/ui-test-expert/AGENT.md',
      'agents/api-test-expert/AGENT.md',
      'agents/mobile-test-expert/AGENT.md',
      'skills/qa-test-akisi/SKILL.md',
    ]) {
      const text = readFileSync(path.join(library, file), 'utf8');
      expect(text, file).toMatch(/girişte reddedilirse aynı role uyan sıradaki/);
      expect(text, file).toMatch(/en çok iki hesap daha/);
    }
  });
});
