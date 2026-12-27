/**
 * K-341 (skill mode): vault values typed through an external MCP tool (a phone's keyboard).
 *
 * The agent writes `{{secret:NAME}}` in the tool's input. For a tool its connection lists in
 * `vaultInputTools`, a PreToolUse hook puts the value in place just before the call leaves for
 * the MCP server; a PostToolUse hook masks whatever the server echoes back before the model
 * sees it. What Studio records is the model's own tool call (the reference) and the masked
 * output: the value is in no step, event, log or answer. Any other external tool that is
 * handed a reference is refused, so the reference text is never typed somewhere as it stands.
 */
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { secretRefs } from '../execution/secrets.ts';
import { maskCredentials } from './redact.ts';

export const VAULT_INPUT_DENIED = 'KASA DEĞERİ VERİLMEDİ';

export interface VaultInputOptions {
  /** External server keys (`mobile`); their tools are `mcp__<key>__<tool>`. */
  names: readonly string[];
  /** The connection's `toolsAllow` (a filtered tool is left to the filter's own refusal). */
  allows(server: string, tool: string): boolean;
  /** Whether this tool may receive vault values (`vaultInputTools`). */
  vaultInput(server: string, tool: string): boolean;
  /** Puts the values in place; `unknown` names the first reference the vault does not hold. */
  resolve(text: string): { text: string } | { unknown: string };
  /** Masks vault values in a text (value → reference). */
  mask(text: string): string;
  /** Told about every decision, without any value. */
  onDecision?(info: {
    tool: string;
    decision: 'resolved' | 'refused_tool' | 'refused_unknown';
    names: string[];
  }): void;
}

/** Every string of a JSON-like value through `fn`; other values as they are. */
export function mapStrings(value: unknown, fn: (text: string) => string): unknown {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, fn));
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        mapStrings(item, fn),
      ]),
    );
  return value;
}

function refsOf(value: unknown): string[] {
  const names = new Set<string>();
  mapStrings(value, (text) => {
    for (const name of secretRefs(text)) names.add(name);
    return text;
  });
  return [...names];
}

const deny = (reason: string) => ({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse' as const,
    permissionDecision: 'deny' as const,
    permissionDecisionReason: reason,
  },
});

/** K-345: whether the PostToolUse hook below rewrites this tool's output. */
export function vaultInputRewrites(
  o: Pick<VaultInputOptions, 'names' | 'vaultInput'>,
  toolName: string,
): boolean {
  const match = /^mcp__([a-z][a-z0-9-]{0,39})__(.+)$/.exec(toolName);
  return match !== null && o.names.includes(match[1]!) && o.vaultInput(match[1]!, match[2]!);
}

export function vaultInputHooks(o: VaultInputOptions): NonNullable<Options['hooks']> {
  if (o.names.length === 0) return {};
  const matcher = `^mcp__(${o.names.join('|')})__`;
  const parse = (name: string): { server: string; tool: string } | null => {
    const match = /^mcp__([a-z][a-z0-9-]{0,39})__(.+)$/.exec(name);
    return match && o.names.includes(match[1]!) ? { server: match[1]!, tool: match[2]! } : null;
  };
  return {
    PreToolUse: [
      {
        matcher,
        hooks: [
          async (input) => {
            if (input.hook_event_name !== 'PreToolUse') return {};
            const tool = parse(input.tool_name);
            if (tool === null || !o.allows(tool.server, tool.tool)) return {};
            const names = refsOf(input.tool_input);
            if (names.length === 0) return {};
            if (!o.vaultInput(tool.server, tool.tool)) {
              o.onDecision?.({ tool: input.tool_name, decision: 'refused_tool', names });
              return deny(
                `${VAULT_INPUT_DENIED}: "${input.tool_name}" kasadaki gizli değeri alamaz (bağlantısının "kasa değeri alabilen araçlar" listesinde yok). \`{{secret:AD}}\` başvurusunu bu araca yazma; değer gerekiyorsa bunu raporda söyle.`,
              );
            }
            let unknown: string | null = null;
            const updated = mapStrings(input.tool_input, (text) => {
              if (unknown !== null || secretRefs(text).length === 0) return text;
              const resolved = o.resolve(text);
              if ('unknown' in resolved) {
                unknown = resolved.unknown;
                return text;
              }
              return resolved.text;
            });
            if (unknown !== null) {
              o.onDecision?.({ tool: input.tool_name, decision: 'refused_unknown', names });
              return deny(
                `${VAULT_INPUT_DENIED}: kasada "${String(unknown)}" adında bir gizli girdi yok. Adı \`hesaplar.md\` ya da \`account.acquire\` sonucundaki gibi yaz; değeri tahmin etme, düz metin yazma.`,
              );
            }
            o.onDecision?.({ tool: input.tool_name, decision: 'resolved', names });
            return {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse' as const,
                permissionDecision: 'allow' as const,
                updatedInput: updated as Record<string, unknown>,
              },
            };
          },
        ],
      },
    ],
    PostToolUse: [
      {
        matcher,
        hooks: [
          async (input) => {
            if (input.hook_event_name !== 'PostToolUse') return {};
            const tool = parse(input.tool_name);
            if (tool === null || !o.vaultInput(tool.server, tool.tool)) return {};
            // The server may echo what it typed: the model gets the reference, not the value.
            let changed = false;
            // K-345: session credentials too; this hook's rewrite is the one that counts for
            // these tools (see `output-mask.ts`).
            const masked = mapStrings(input.tool_response, (text) => {
              const out = maskCredentials(o.mask(text));
              if (out !== text) changed = true;
              return out;
            });
            if (!changed) return {};
            return {
              hookSpecificOutput: {
                hookEventName: 'PostToolUse' as const,
                updatedToolOutput: masked,
                updatedMCPToolOutput: masked,
              },
            };
          },
        ],
      },
    ],
  };
}
