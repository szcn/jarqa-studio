/**
 * K-361: the vault first. A secret question (`kind: 'secret'`) of `user.ask` or
 * `task.needs_input` whose name the vault already holds is not asked. Pure wrapper; the vault is
 * a port here. Synthetic data only.
 */
import { describe, expect, it } from 'vitest';
import { vaultNameFor, withVaultFirst } from '../src/agents/vault-first.ts';
import type { VaultFirstPort } from '../src/agents/vault-first.ts';
import type { ToolSpec } from '../src/providers/types.ts';

function asking(id = 'user.ask') {
  const calls: Array<Record<string, unknown>> = [];
  const spec: ToolSpec = {
    id,
    description: '',
    input: {},
    summarize: () => 'soru',
    run: async (args) => {
      calls.push(args);
      return { text: 'SORULDU' };
    },
  };
  return { spec, calls };
}

const vault = (names: string[] | null, over: Partial<VaultFirstPort> = {}): VaultFirstPort => ({
  names: async () => names,
  ...over,
});

describe('K-361: which vault entry answers a secret name', () => {
  it('the same name, whatever the case; never a guess', () => {
    expect(vaultNameFor('HESAP_A', ['hesap_a', 'hesap_b'])).toBe('hesap_a');
    expect(vaultNameFor('hesap_a', ['hesap_a'])).toBe('hesap_a');
    expect(vaultNameFor('Hesap_A', ['HESAP_A'])).toBe('HESAP_A');
    // The exact name wins; two entries that differ only by case and no exact one: not guessed.
    expect(vaultNameFor('Hesap', ['hesap', 'Hesap', 'HESAP'])).toBe('Hesap');
    expect(vaultNameFor('hESAP', ['hesap', 'HESAP'])).toBeNull();
    // Another entry of the same account is another name (the `_user` pair).
    expect(vaultNameFor('HESAP_A_USER', ['hesap_a'])).toBeNull();
    expect(vaultNameFor('HESAP_A', ['hesap_a_user'])).toBeNull();
    expect(vaultNameFor('HESAP', [])).toBeNull();
    // Only an entry name is looked up (a stored browser session is not one).
    expect(
      vaultNameFor('browser_session:http://shop.test', ['browser_session:http://shop.test']),
    ).toBeNull();
  });
});

describe('K-361: a secret the vault holds is not asked', () => {
  it('every asked secret is in the vault: no question; the references are the answer', async () => {
    const { spec, calls } = asking();
    const adopted: string[][] = [];
    const tool = withVaultFirst(
      spec,
      vault(['hesap_a', 'hesap_a_user', 'baska'], {
        adopted: async (names) => {
          adopted.push([...names]);
          return 'TARAYICI-NOTU';
        },
      }),
    );
    const result = await tool.run({
      questions: [
        { text: 'Hesabın kullanıcı adı', kind: 'secret', secretName: 'HESAP_A_USER' },
        { text: 'Hesabın parolası', kind: 'secret', secretName: 'HESAP_A' },
      ],
    });
    expect(calls).toEqual([]);
    expect(result.isError).toBeFalsy();
    expect(result.text).toContain('Soru sorulmadı');
    expect(result.text).toContain('`{{secret:hesap_a_user}}` (istediğin ad: HESAP_A_USER)');
    expect(result.text).toContain('`{{secret:hesap_a}}` (istediğin ad: HESAP_A)');
    expect(result.text).toContain('TARAYICI-NOTU');
    expect(adopted).toEqual([['hesap_a_user', 'hesap_a']]);
  });

  it('only what the vault does not hold is asked (the other items as they were)', async () => {
    const { spec, calls } = asking('task.needs_input');
    const tool = withVaultFirst(spec, vault(['hesap_a']));
    const other = { text: 'Tek kullanımlık kod', kind: 'secret', secretName: 'OTP_KODU' };
    const plain = { text: 'Hangi rol?', options: ['ALICI', 'SATICI'] };
    const result = await tool.run({
      reason: 'giriş',
      partialOutput: 'yarım',
      questions: [{ text: 'Parola', kind: 'secret', secretName: 'HESAP_A' }, other, plain],
    });
    expect(calls).toEqual([{ reason: 'giriş', partialOutput: 'yarım', questions: [other, plain] }]);
    expect(result.text).toContain('SORULDU');
    expect(result.text).toContain('sorulmadı, kasada var: `{{secret:hesap_a}}`');
  });

  it('a name the tool itself would refuse (lower case) still finds its entry', async () => {
    const { spec, calls } = asking();
    const tool = withVaultFirst(spec, vault(['hesap_a']));
    const result = await tool.run({
      questions: JSON.stringify([{ text: 'Parola', kind: 'secret', secretName: 'hesap_a' }]),
    });
    expect(calls).toEqual([]);
    expect(result.text).toContain('`{{secret:hesap_a}}`');
    expect(result.text).not.toContain('istediğin ad');
  });

  it('as before: no secret item, no vault, an unreadable vault, a name it does not hold', async () => {
    const secret = { questions: [{ text: 'Parola', kind: 'secret', secretName: 'YOK' }] };
    const text = { questions: [{ text: 'Sürdüreyim mi?', options: ['Evet', 'Hayır'] }] };
    let read = 0;
    for (const [port, args] of [
      [vault(['hesap_a'], { names: async () => ((read += 1), ['hesap_a']) }), text],
      [vault(null), secret],
      [vault([]), secret],
      [vault(['hesap_a']), secret],
      [vault(null, { names: () => Promise.reject(new Error('kasa okunamadı')) }), secret],
      [vault(['hesap_a']), { questions: 'bozuk' }],
      [vault(['hesap_a']), {}],
    ] as const) {
      const { spec, calls } = asking();
      const result = await withVaultFirst(spec, port).run(args);
      expect(calls).toEqual([args]);
      expect(result).toEqual({ text: 'SORULDU' });
    }
    // A call with no secret item does not read the vault at all.
    expect(read).toBe(0);
  });

  it('a failing hand-over does not hide the answer', async () => {
    const { spec } = asking();
    const tool = withVaultFirst(
      spec,
      vault(['hesap_a'], { adopted: () => Promise.reject(new Error('yeniden başlatılamadı')) }),
    );
    const result = await tool.run({
      questions: [{ text: 'Parola', kind: 'secret', secretName: 'HESAP_A' }],
    });
    expect(result.isError).toBeFalsy();
    expect(result.text).toContain('`{{secret:hesap_a}}`');
  });
});
