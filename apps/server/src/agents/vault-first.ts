/**
 * K-361: the vault first. Before a secret question (`kind: 'secret'`) of `user.ask` or
 * `task.needs_input` is opened, the vault the asking run can use is read AGAIN (not the copy the
 * run took when it started: a secret the user stored meanwhile is in the vault, not in the copy).
 * An item whose name the vault holds is not asked: the tool answers with the reference to use.
 * Only the items the vault does not hold are asked; when it holds all of them no question is
 * opened at all.
 *
 * A shortcut that asks LESS, never a gate: no vault, an unreadable vault or a name it does not
 * hold leaves the call exactly as it was. The match is the name itself, whatever the case; another
 * entry of the same account (the `_user` pair) is another name and is never guessed. No value
 * passes through here: names in, references out.
 *
 * K-369: two items are asked whatever the vault holds. `rejected: true`: the agent signed in with
 * the stored value and it was refused; the user gives a new one, which replaces the entry.
 * `oneTime: true`: a one-time code is asked every time.
 */
import type { ToolSpec } from '../providers/types.ts';

/** The tools that can open a secret question. */
export const VAULT_FIRST_TOOLS: readonly string[] = ['user.ask', 'task.needs_input'];

export interface VaultFirstPort {
  /** The names the asking run can use right now (vaults read again); null: no vault is known. */
  names(): Promise<readonly string[] | null>;
  /**
   * The vault names that answered a question: whatever must happen so the run can really use
   * them (skill mode: its browsers). Returns what the agent is told about it ('' = nothing).
   */
  adopted?(names: readonly string[]): Promise<string>;
  /** Told about every question (or item) that was not asked; counts only. */
  onHeld?(info: { tool: string; held: number; asked: number }): void;
}

/** An environment vault entry's name (a stored browser session is not one). */
const ENTRY_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * The vault entry that answers `asked`: the same name, else the ONE entry that differs only by
 * case. Null when there is none, or several and none exact (not guessed).
 */
export function vaultNameFor(asked: string, names: readonly string[]): string | null {
  const wanted = asked.trim();
  if (!ENTRY_NAME.test(wanted)) return null;
  const usable = names.filter((name) => ENTRY_NAME.test(name));
  if (usable.includes(wanted)) return wanted;
  const lower = wanted.toLowerCase();
  const same = usable.filter((name) => name.toLowerCase() === lower);
  return same.length === 1 ? same[0]! : null;
}

const secretNameOf = (item: unknown): string | null => {
  if (item === null || typeof item !== 'object') return null;
  const { kind, secretName, rejected, oneTime } = item as {
    kind?: unknown;
    secretName?: unknown;
    rejected?: unknown;
    oneTime?: unknown;
  };
  if (rejected === true || oneTime === true) return null;
  return kind === 'secret' && typeof secretName === 'string' && secretName.trim() !== ''
    ? secretName.trim()
    : null;
};

const reference = (held: { asked: string; name: string }): string =>
  `\`{{secret:${held.name}}}\`${held.asked !== held.name ? ` (istediğin ad: ${held.asked})` : ''}`;

const HOW =
  'Değerini göremezsin: araç girdilerinde bu başvuruyu olduğu gibi yaz; değeri tahmin etme, kullanıcıdan da isteme. Yalnız bu değerle giriş gerçekten reddedilirse aynı adı `rejected: true` ile yeniden sor (yeni değer kasadakinin üzerine yazılır).';

/** `user.ask` / `task.needs_input` with the vault looked at first. */
export function withVaultFirst(spec: ToolSpec, port: VaultFirstPort): ToolSpec {
  return {
    ...spec,
    run: async (args) => {
      let questions: unknown = args.questions;
      if (typeof questions === 'string') {
        try {
          questions = JSON.parse(questions);
        } catch {
          return spec.run(args);
        }
      }
      if (!Array.isArray(questions)) return spec.run(args);
      const wanted = questions.map(secretNameOf);
      if (wanted.every((name) => name === null)) return spec.run(args);
      let names: readonly string[] | null;
      try {
        names = await port.names();
      } catch {
        names = null;
      }
      if (names === null || names.length === 0) return spec.run(args);
      const held: Array<{ asked: string; name: string }> = [];
      const rest: unknown[] = [];
      for (const [index, item] of questions.entries()) {
        const asked = wanted[index] ?? null;
        const name = asked === null ? null : vaultNameFor(asked, names);
        if (asked === null || name === null) rest.push(item);
        else if (!held.some((other) => other.name === name)) held.push({ asked, name });
      }
      if (held.length === 0) return spec.run(args);
      port.onHeld?.({ tool: spec.id, held: held.length, asked: rest.length });
      // A failing hand-over never hides the answer (its own note says what failed).
      const handOver = await Promise.resolve()
        .then(() => port.adopted?.(held.map((item) => item.name)) ?? '')
        .catch(() => '');
      const list = held.map(reference).join(', ');
      if (rest.length === 0)
        return {
          text: [
            `Soru sorulmadı: istediğin gizli girdi kasada var: ${list}. ${HOW}`,
            ...(handOver !== '' ? [handOver] : []),
          ].join('\n'),
        };
      const result = await spec.run({ ...args, questions: rest });
      return {
        ...result,
        text: [
          result.text,
          '',
          `Şu gizli girdi sorulmadı, kasada var: ${list}. ${HOW}`,
          ...(handOver !== '' ? [handOver] : []),
        ].join('\n'),
      };
    },
  };
}
