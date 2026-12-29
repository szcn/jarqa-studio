/**
 * K-345 (skill mode): credentials in a tool's output never reach the model.
 *
 * In skill mode the agent's tools are Claude Code's own and the extra MCP servers; what they
 * print goes to the model as it is. A network dump or a login response can carry the session's
 * access token. This PostToolUse hook rewrites the output of every
 * tool before the model sees it: `maskCredentials` only (Bearer / Basic values, authorization
 * headers, token fields, JWTs). The agent does not need the value on the screen: it keeps a token
 * in a shell variable or a file and passes it on from there (the prompt says so).
 *
 * Hooks of one event run in parallel on the original output and the last rewrite wins, so a tool
 * whose output another hook rewrites (K-341, vault values) is left to that hook, which applies
 * the same masking on top of its own.
 */
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { maskCookiePairs, maskCredentials } from './redact.ts';
import { mapStrings } from './vault-input.ts';

/**
 * K-368: a call that READS the browser's cookies (`document.cookie`, `context.cookies()`, a
 * stored state) prints them as a bare `a=b; c=d` string no pattern can tell from other text. The
 * call's own input says what it is: its output then keeps the cookie names only.
 */
const READS_COOKIES = /document\s*\.\s*cookie|cookieStore|\.cookies\s*\(|\.cookies\b|storageState/;
export function readsCookies(toolInput: unknown): boolean {
  try {
    return READS_COOKIES.test(JSON.stringify(toolInput ?? '').slice(0, 200_000));
  } catch {
    return false;
  }
}

/** A string this long is a file or an image, not a dump; scanning it buys nothing. */
const MAX_SCANNED = 5_000_000;

export interface CredentialOutputOptions {
  /** Tools whose output another PostToolUse hook rewrites (it masks credentials itself). */
  rewrittenElsewhere?(toolName: string): boolean;
  /**
   * K-354: a mask applied before the credential mask to the output of the tools it names (vault
   * values in a page snapshot of the run's own browser); null for a tool it does not cover.
   */
  vaultMask?(toolName: string): ((text: string) => string) | null;
  /** Told that an output was masked: the tool and how many strings changed, never a value. */
  onMasked?(info: { tool: string; strings: number }): void;
}

/** `value` with every credential masked, and how many of its strings changed. */
export function maskCredentialStrings(
  value: unknown,
  first: ((text: string) => string) | null = null,
): { value: unknown; strings: number } {
  let strings = 0;
  const masked = mapStrings(value, (text) => {
    if (text.length > MAX_SCANNED) return text;
    const out = maskCredentials(first !== null ? first(text) : text);
    if (out !== text) strings += 1;
    return out;
  });
  return { value: masked, strings };
}

export function credentialOutputHooks(
  o: CredentialOutputOptions = {},
): NonNullable<Options['hooks']> {
  return {
    PostToolUse: [
      {
        hooks: [
          async (input) => {
            if (input.hook_event_name !== 'PostToolUse') return {};
            if (o.rewrittenElsewhere?.(input.tool_name) === true) return {};
            const vault = o.vaultMask?.(input.tool_name) ?? null;
            const first = readsCookies(input.tool_input)
              ? (text: string) => maskCookiePairs(vault !== null ? vault(text) : text)
              : vault;
            const { value, strings } = maskCredentialStrings(input.tool_response, first);
            if (strings === 0) return {};
            o.onMasked?.({ tool: input.tool_name, strings });
            return {
              hookSpecificOutput: {
                hookEventName: 'PostToolUse' as const,
                updatedToolOutput: value,
                updatedMCPToolOutput: value,
              },
            };
          },
        ],
      },
    ],
  };
}
