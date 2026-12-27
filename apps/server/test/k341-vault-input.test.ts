/**
 * K-341: a vault value typed through an external MCP tool (a phone's keyboard). The agent writes
 * `{{secret:NAME}}`; a PreToolUse hook puts the value in place for the tools the connection
 * lists, a PostToolUse hook masks what the server echoes, every other external tool that is
 * handed a reference is refused. Synthetic values only.
 */
import { describe, expect, it } from 'vitest';
import type { HookInput } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { McpConnection, SaveMcpConnectionRequest } from '@studio/contracts';
import type { SaveMcpConnectionInput } from '@studio/contracts';
import { secretMasker, toolAllowed } from '../src/mcp/launch.ts';
import { externalMcpPrompt } from '../src/mcp/service.ts';
import { profileOptions } from '../src/providers/claude-code.ts';
import type { ExternalMcpServer, ToolSpec } from '../src/providers/types.ts';
import { mapStrings, VAULT_INPUT_DENIED, vaultInputHooks } from '../src/providers/vault-input.ts';
import { CASE, rig } from './execution-fakes.ts';
import { startApp } from './helpers.ts';

const PASSWORD = 'Synth-Phone-Pass-6620';
const VAULT = new Map([['edinilen_bireysel_ab12cd34', PASSWORD]]);
const REF = '{{secret:edinilen_bireysel_ab12cd34}}';

const resolve = (text: string): { text: string } | { unknown: string } => {
  const names = [...text.matchAll(/\{\{\s*secret:([^}\s]+)\s*\}\}/g)].map((m) => m[1]!);
  const missing = names.find((name) => !VAULT.has(name));
  if (missing !== undefined) return { unknown: missing };
  return {
    text: text.replace(/\{\{\s*secret:([^}\s]+)\s*\}\}/g, (_all, name: string) => VAULT.get(name)!),
  };
};
const mask = (text: string): string => text.split(PASSWORD).join(REF);

type Decision = Parameters<NonNullable<Parameters<typeof vaultInputHooks>[0]['onDecision']>>[0];

function hooks(decisions: Decision[] = []) {
  return vaultInputHooks({
    names: ['mobile'],
    allows: (_server, tool) => tool !== 'filtered_type',
    vaultInput: (server, tool) => server === 'mobile' && toolAllowed(['mobile_type_*'], tool),
    resolve,
    mask,
    onDecision: (info) => decisions.push(info),
  });
}

const call = async (
  map: ReturnType<typeof hooks>,
  event: 'PreToolUse' | 'PostToolUse',
  tool: string,
  payload: Record<string, unknown>,
) => {
  const outputs = [];
  for (const entry of map[event] ?? []) {
    if (entry.matcher !== undefined && !new RegExp(entry.matcher).test(tool)) continue;
    for (const hook of entry.hooks)
      outputs.push(
        await hook(
          { hook_event_name: event, tool_name: tool, tool_use_id: 'x', ...payload } as HookInput,
          'x',
          { signal: new AbortController().signal },
        ),
      );
  }
  return outputs as Array<{ hookSpecificOutput?: Record<string, unknown> }>;
};

describe('K-341: the hooks', () => {
  it('puts the value in place for a listed tool; the decision log carries names only', async () => {
    const decisions: Decision[] = [];
    const [out] = await call(hooks(decisions), 'PreToolUse', 'mcp__mobile__mobile_type_keys', {
      tool_input: { device: 'emulator-5554', text: REF, submit: false },
    });
    expect(out!.hookSpecificOutput).toEqual({
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      updatedInput: { device: 'emulator-5554', text: PASSWORD, submit: false },
    });
    expect(decisions).toEqual([
      {
        tool: 'mcp__mobile__mobile_type_keys',
        decision: 'resolved',
        names: ['edinilen_bireysel_ab12cd34'],
      },
    ]);
    expect(JSON.stringify(decisions)).not.toContain(PASSWORD);
  });

  it('leaves a call without a reference alone', async () => {
    const [out] = await call(hooks(), 'PreToolUse', 'mcp__mobile__mobile_type_keys', {
      tool_input: { text: 'ayse@example.test' },
    });
    expect(out).toEqual({});
  });

  it('refuses a reference handed to a tool that is not listed, and an unknown name', async () => {
    const decisions: Decision[] = [];
    const map = hooks(decisions);
    const [other] = await call(map, 'PreToolUse', 'mcp__mobile__mobile_open_url', {
      tool_input: { url: `https://example.test/?p=${REF}` },
    });
    expect(other!.hookSpecificOutput).toMatchObject({ permissionDecision: 'deny' });
    expect(String(other!.hookSpecificOutput!.permissionDecisionReason)).toContain(
      VAULT_INPUT_DENIED,
    );
    const [unknown] = await call(map, 'PreToolUse', 'mcp__mobile__mobile_type_keys', {
      tool_input: { text: '{{secret:yok_boyle_bir_ad}}' },
    });
    expect(unknown!.hookSpecificOutput).toMatchObject({ permissionDecision: 'deny' });
    expect(String(unknown!.hookSpecificOutput!.permissionDecisionReason)).toContain(
      'yok_boyle_bir_ad',
    );
    expect(decisions.map((d) => d.decision)).toEqual(['refused_tool', 'refused_unknown']);
    for (const out of [other, unknown]) expect(JSON.stringify(out)).not.toContain(PASSWORD);
  });

  it("a tool the connection's own filter leaves out is left to that filter; other servers are not matched", async () => {
    const map = hooks();
    expect(
      await call(map, 'PreToolUse', 'mcp__mobile__filtered_type', { tool_input: { text: REF } }),
    ).toEqual([{}]);
    expect(
      await call(map, 'PreToolUse', 'mcp__sqlreader__run_query', { tool_input: { sql: REF } }),
    ).toEqual([]);
    expect(await call(map, 'PreToolUse', 'Bash', { tool_input: { command: REF } })).toEqual([]);
  });

  it('masks what the server echoes before the model sees it', async () => {
    const map = hooks();
    const [echo] = await call(map, 'PostToolUse', 'mcp__mobile__mobile_type_keys', {
      tool_input: { text: PASSWORD },
      tool_response: [{ type: 'text', text: `Typed text: ${PASSWORD}` }],
    });
    const masked = [{ type: 'text', text: `Typed text: ${REF}` }];
    expect(echo!.hookSpecificOutput).toEqual({
      hookEventName: 'PostToolUse',
      updatedToolOutput: masked,
      updatedMCPToolOutput: masked,
    });
    const [quiet] = await call(map, 'PostToolUse', 'mcp__mobile__mobile_type_keys', {
      tool_input: { text: 'x' },
      tool_response: [{ type: 'text', text: 'Typed.' }],
    });
    expect(quiet).toEqual({});
    // A tool that never receives a value is not rewritten.
    const [other] = await call(map, 'PostToolUse', 'mcp__mobile__mobile_list_elements', {
      tool_input: {},
      tool_response: [{ type: 'text', text: PASSWORD }],
    });
    expect(other).toEqual({});
  });

  it('mapStrings walks nested values and keeps the rest', () => {
    expect(mapStrings({ a: ['x', 1, null, { b: 'y' }], c: true }, (s) => s.toUpperCase())).toEqual({
      a: ['X', 1, null, { b: 'Y' }],
      c: true,
    });
  });
});

describe('K-341: provider options', () => {
  const READ: ToolSpec = {
    id: 'skill.read',
    description: 'okur',
    input: { name: z.string() },
    summarize: () => 'skill: x',
    run: async () => ({ text: 'içerik' }),
  };
  const SERVER: ExternalMcpServer = { type: 'stdio', command: 'node', args: ['m.js'], env: {} };

  it('skill mode with an external connection: the vault hooks run next to the filter', async () => {
    const options = profileOptions(
      {
        systemPrompt: 'p',
        tools: [READ],
        skillMode: { cwd: '/tmp/ws', mcpServers: {}, resolveSecrets: resolve, mask },
        externalMcp: {
          names: ['mobile'],
          launch: async () => ({ mobile: SERVER }),
          allows: () => true,
          mask: secretMasker([]),
          vaultInput: (_server, tool) => tool === 'mobile_type_keys',
        },
      },
      { mobile: SERVER },
    );
    expect(Object.keys(options.hooks!).sort()).toEqual(['PostToolUse', 'PreToolUse']);
    const outputs = await call(
      options.hooks as ReturnType<typeof hooks>,
      'PreToolUse',
      'mcp__mobile__mobile_type_keys',
      { tool_input: { text: REF } },
    );
    expect(outputs.map((o) => o.hookSpecificOutput?.updatedInput).filter(Boolean)).toEqual([
      { text: PASSWORD },
    ]);
  });

  it('without a resolver, or without `vaultInput`, no value is handed over', async () => {
    const options = profileOptions(
      {
        systemPrompt: 'p',
        tools: [READ],
        skillMode: { cwd: '/tmp/ws', mcpServers: {} },
        externalMcp: {
          names: ['mobile'],
          launch: async () => ({ mobile: SERVER }),
          allows: () => true,
          mask: secretMasker([]),
        },
      },
      { mobile: SERVER },
    );
    const outputs = await call(
      options.hooks as ReturnType<typeof hooks>,
      'PreToolUse',
      'mcp__mobile__mobile_type_keys',
      { tool_input: { text: REF } },
    );
    expect(outputs.some((o) => o.hookSpecificOutput?.permissionDecision === 'deny')).toBe(true);
    expect(JSON.stringify(outputs)).not.toContain(PASSWORD);
  });
});

describe('K-341: the connection and the engine', () => {
  const mobile = (extra: Partial<SaveMcpConnectionInput> = {}): SaveMcpConnectionInput =>
    ({
      transport: 'stdio',
      name: 'mobile',
      title: 'Mobil MCP',
      command: process.execPath,
      args: ['mobile.js'],
      ...extra,
    }) as SaveMcpConnectionInput;

  it('contract: the list is optional, patterns are checked', () => {
    expect(SaveMcpConnectionRequest.parse(mobile()).vaultInputTools).toBeUndefined();
    expect(
      SaveMcpConnectionRequest.parse(mobile({ vaultInputTools: ['mobile_type_keys'] }))
        .vaultInputTools,
    ).toEqual(['mobile_type_keys']);
    expect(
      SaveMcpConnectionRequest.safeParse(mobile({ vaultInputTools: ['bad name!'] })).success,
    ).toBe(false);
  });

  it('API: stored, returned, and kept by an update that does not send the field', async () => {
    const { app } = await startApp();
    const post = await app.inject({
      method: 'POST',
      url: '/api/mcp-connections',
      payload: mobile({ vaultInputTools: ['mobile_type_keys'] }) as unknown as Record<
        string,
        unknown
      >,
    });
    expect(post.statusCode, post.body).toBe(201);
    const created = McpConnection.parse(post.json());
    expect(created.vaultInputTools).toEqual(['mobile_type_keys']);
    // The form of an older client: no such field.
    const put = await app.inject({
      method: 'PUT',
      url: `/api/mcp-connections/${created.id}`,
      payload: mobile({ title: 'Mobil' }) as unknown as Record<string, unknown>,
    });
    expect(put.statusCode, put.body).toBe(200);
    expect(McpConnection.parse(put.json())).toMatchObject({
      title: 'Mobil',
      vaultInputTools: ['mobile_type_keys'],
    });
    // An explicit empty list clears it.
    const cleared = await app.inject({
      method: 'PUT',
      url: `/api/mcp-connections/${created.id}`,
      payload: mobile({ vaultInputTools: [] }) as unknown as Record<string, unknown>,
    });
    expect(McpConnection.parse(cleared.json()).vaultInputTools).toEqual([]);
  });

  it('the prompt names the tools only for a connection that lists them', () => {
    const text = externalMcpPrompt([
      { name: 'mobile', title: 'Mobil', description: '', vaultInputTools: ['mobile_type_keys'] },
      { name: 'sqlreader', title: 'sqlreader', description: '' },
    ]);
    const lines = text.split('\n');
    expect(lines.find((l) => l.includes('`mobile`'))).toContain('`mobile_type_keys`');
    expect(lines.find((l) => l.includes('`sqlreader`'))).not.toContain('KASA');
  });

  it("the engine resolves from the live run's vault and names what it does not hold", async () => {
    const r = await rig({ config: { guards: 'off' } });
    expect(r.tools.resolveFor!('yok', REF)).toBeNull();
    const runId = await r.startRun();
    await r.tools.beginCase(runId, CASE, r.caller());
    expect(r.tools.resolveFor!(runId, `x ${REF}`)).toEqual({
      unknown: 'edinilen_bireysel_ab12cd34',
    });
    expect(r.tools.resolveFor!(runId, 'düz metin')).toEqual({ text: 'düz metin' });
  });
});
