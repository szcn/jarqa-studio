/**
 * K-354: a one-time code asked in skill mode. The answer goes to the vault (never to a message,
 * a run's input or a tool result), and the agent types it in its own browser by reference: the
 * value is put in place as the Playwright MCP call leaves, read from the vault at that moment.
 */
import { describe, expect, it } from 'vitest';
import type { HookInput } from '@anthropic-ai/claude-agent-sdk';
import { BROWSER_VAULT_TOOLS, profileOptions } from '../src/providers/claude-code.ts';
import type { TurnProfile } from '../src/providers/types.ts';

const CODE = 'Synth-Otp-481516';

describe("K-354: vault values for the run's own browser", () => {
  const vault = new Map<string, string>();
  const decisions: string[] = [];
  const options = () =>
    profileOptions({
      systemPrompt: 'p',
      tools: [],
      skillMode: {
        cwd: '/tmp/ws',
        mcpServers: {
          playwright: { command: 'node', args: [] },
          other: { command: 'node', args: [] },
        },
        resolveSecrets: (text: string) => {
          const missing = [...text.matchAll(/\{\{secret:([A-Z0-9_]+)\}\}/g)].find(
            (m) => !vault.has(m[1]!),
          );
          if (missing) return { unknown: missing[1]! };
          return {
            text: text.replace(/\{\{secret:([A-Z0-9_]+)\}\}/g, (_all, name: string) =>
              vault.get(name)!,
            ),
          };
        },
        mask: (text: string) =>
          [...vault].reduce(
            (out, [name, value]) => out.split(value).join(`{{secret:${name}}}`),
            text,
          ),
        onVaultInput: (info: { decision: string }) => decisions.push(info.decision),
      },
    } as unknown as TurnProfile);
  const run = async (
    event: 'PreToolUse' | 'PostToolUse',
    tool: string,
    payload: Record<string, unknown>,
  ) => {
    const outputs: Record<string, unknown>[] = [];
    for (const entry of options().hooks![event] ?? []) {
      if (entry.matcher !== undefined && !new RegExp(entry.matcher).test(tool)) continue;
      for (const hook of entry.hooks)
        outputs.push(
          (await hook(
            {
              hook_event_name: event,
              tool_name: tool,
              tool_use_id: 'x',
              cwd: '/tmp/ws',
              ...payload,
            } as unknown as HookInput,
            'x',
            { signal: new AbortController().signal },
          )) as Record<string, unknown>,
        );
    }
    return outputs
      .map((o) => o.hookSpecificOutput as Record<string, unknown> | undefined)
      .filter((o) => o !== undefined);
  };

  it('a typing tool gets the value at call time; the model keeps the reference', async () => {
    expect([...BROWSER_VAULT_TOOLS].sort()).toEqual(['browser_fill_form', 'browser_type']);
    // Not answered yet: refused, nothing typed.
    const early = await run('PreToolUse', 'mcp__playwright__browser_type', {
      tool_input: { ref: 'e1', text: '{{secret:OTP_KODU}}' },
    });
    expect(early).toEqual([expect.objectContaining({ permissionDecision: 'deny' })]);
    // The answer arrives while the browser is open.
    vault.set('OTP_KODU', CODE);
    const typed = await run('PreToolUse', 'mcp__playwright__browser_type', {
      tool_input: { ref: 'e1', text: '{{secret:OTP_KODU}}' },
    });
    expect(typed).toEqual([
      expect.objectContaining({
        permissionDecision: 'allow',
        updatedInput: { ref: 'e1', text: CODE },
      }),
    ]);
    const form = await run('PreToolUse', 'mcp__playwright__browser_fill_form', {
      tool_input: { fields: [{ name: 'Kod', value: '{{secret:OTP_KODU}}' }] },
    });
    expect(JSON.stringify(form)).toContain(CODE);
    // What the server echoes back is masked before the model sees it.
    const echoed = await run('PostToolUse', 'mcp__playwright__browser_type', {
      tool_input: {},
      tool_response: [{ type: 'text', text: `await page.fill('${CODE}')` }],
    });
    expect(JSON.stringify(echoed)).not.toContain(CODE);
    expect(JSON.stringify(echoed)).toContain('{{secret:OTP_KODU}}');
    expect(decisions).toEqual(['refused_unknown', 'resolved', 'resolved']);
  });

  it('no other browser tool, and no other server, is handed a value', async () => {
    vault.set('OTP_KODU', CODE);
    for (const tool of ['browser_evaluate', 'browser_run_code', 'browser_navigate']) {
      const out = await run('PreToolUse', `mcp__playwright__${tool}`, {
        tool_input: { code: '{{secret:OTP_KODU}}', url: '{{secret:OTP_KODU}}' },
      });
      expect(out, tool).toEqual([expect.objectContaining({ permissionDecision: 'deny' })]);
      expect(JSON.stringify(out)).not.toContain(CODE);
    }
    // A server that is not the run's browser is not this hook's: nothing is put in place.
    const other = await run('PreToolUse', 'mcp__other__type', {
      tool_input: { text: '{{secret:OTP_KODU}}' },
    });
    expect(JSON.stringify(other)).not.toContain(CODE);
    // A later snapshot of the page shows what was typed: masked for every tool of the browser.
    const snap = await run('PostToolUse', 'mcp__playwright__browser_snapshot', {
      tool_input: {},
      tool_response: [{ type: 'text', text: `- textbox "Kod": ${CODE}` }],
    });
    expect(JSON.stringify(snap)).toContain('{{secret:OTP_KODU}}');
    expect(JSON.stringify(snap)).not.toContain(CODE);
    const bash = await run('PostToolUse', 'Bash', {
      tool_input: {},
      tool_response: { stdout: CODE },
    });
    expect(bash).toEqual([]); // not the browser: left as it was (K-345 masks credentials only)
    // A call without a reference is left alone.
    expect(
      await run('PreToolUse', 'mcp__playwright__browser_type', {
        tool_input: { ref: 'e1', text: 'merhaba' },
      }),
    ).toEqual([]);
  });
});
