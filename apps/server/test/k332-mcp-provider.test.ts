/**
 * K-332: the Claude Code provider with external MCP connections. The Agent SDK's `query` is
 * replaced by a script (no process starts): the launched servers reach `mcpServers` with their
 * secrets, the gate allows their tools (gated mode) and refuses the ones `toolsAllow` leaves out,
 * skill mode filters with a PreToolUse hook, calls are reported as external and masked.
 */
import { chmodSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type * as Sdk from '@anthropic-ai/claude-agent-sdk';
import type { HookInput, Options } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { secretMasker, toolAllowed } from '../src/mcp/launch.ts';
import type {
  ExternalMcpProfile,
  ExternalMcpServer,
  RuntimeEvent,
  ToolSpec,
  TurnProfile,
} from '../src/providers/types.ts';
import { tempDir } from './helpers.ts';

const sdk = vi.hoisted(() => ({
  play: null as null | ((options: Record<string, unknown>) => AsyncGenerator<unknown>),
}));

vi.mock('@anthropic-ai/claude-agent-sdk', async (original) => ({
  ...(await original<typeof Sdk>()),
  query: ({ options }: { options: Record<string, unknown> }) => {
    const stream = sdk.play!(options);
    return Object.assign(stream, { interrupt: async () => {}, close: () => {} });
  },
}));

const { ClaudeCodeProvider, EXTERNAL_MCP_STARTUP_MS, profileOptions } =
  await import('../src/providers/claude-code.ts');

const SECRET = 'Synth-Mcp-Provider-8812';

const READ: ToolSpec = {
  id: 'skill.read',
  description: 'okur',
  input: { name: z.string() },
  summarize: () => 'skill: x',
  run: async () => ({ text: 'içerik' }),
};

const SERVER: ExternalMcpServer = {
  type: 'stdio',
  command: 'node',
  args: ['srv.js'],
  env: { FIXTURE_TOKEN: SECRET },
};

function external(allow: string[] | null = null): ExternalMcpProfile {
  const mask = secretMasker([SECRET]);
  return {
    names: ['fixture'],
    launch: async () => ({ fixture: SERVER }),
    allows: (server, tool) => server === 'fixture' && toolAllowed(allow, tool),
    mask,
  };
}

const gate = (toolUseID: string) =>
  ({ toolUseID, signal: new AbortController().signal, requestId: 'r' }) as Parameters<
    NonNullable<Options['canUseTool']>
  >[2];

describe('K-332: provider options', () => {
  it('gated mode: the launched server next to Studio; its tools allowed, filtered ones refused', async () => {
    const profile: TurnProfile = {
      systemPrompt: 'p',
      tools: [READ],
      externalMcp: external(['echo', 'show_*']),
    };
    const options = profileOptions(profile, { fixture: SERVER });
    expect(Object.keys(options.mcpServers!).sort()).toEqual(['fixture', 'studio']);
    expect(options.mcpServers!.fixture).toEqual(SERVER);
    expect(options.permissionMode).toBe('default');
    const allow = await options.canUseTool!('mcp__fixture__show_env', {}, gate('a'));
    expect(allow).toEqual({ behavior: 'allow' });
    const refused = await options.canUseTool!('mcp__fixture__cwd', {}, gate('b'));
    expect(refused!.behavior).toBe('deny');
    expect(options.deniedToolUses.has('b')).toBe(true);
    // Not a launched connection: refused like any foreign tool.
    expect((await options.canUseTool!('mcp__other__x', {}, gate('c')))!.behavior).toBe('deny');
    // Nothing launched: the profile alone adds no server and allows nothing.
    const none = profileOptions(profile);
    expect(Object.keys(none.mcpServers!)).toEqual(['studio']);
    expect((await none.canUseTool!('mcp__fixture__echo', {}, gate('d')))!.behavior).toBe('deny');
  });

  it('skill mode: the server next to Playwright; the filter is a PreToolUse hook', async () => {
    const options = profileOptions(
      {
        systemPrompt: 'p',
        tools: [READ],
        skillMode: { cwd: '/tmp/ws', mcpServers: { playwright: { command: 'node', args: [] } } },
        externalMcp: external(['echo']),
      },
      { fixture: SERVER },
    );
    expect(Object.keys(options.mcpServers!).sort()).toEqual(['fixture', 'playwright', 'studio']);
    expect(options.permissionMode).toBe('bypassPermissions');
    const [matcher] = options.hooks!.PreToolUse!;
    expect(matcher!.matcher).toBe('^mcp__(fixture)__');
    const call = (tool: string) =>
      matcher!.hooks[0]!(
        {
          hook_event_name: 'PreToolUse',
          tool_name: tool,
          tool_input: {},
          tool_use_id: 'x',
        } as unknown as HookInput,
        'x',
        { signal: new AbortController().signal },
      );
    expect(await call('mcp__fixture__echo')).toEqual({});
    expect(await call('mcp__fixture__cwd')).toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny' },
    });
  });

  it('skill mode with the K-331 guard (the default): both the guard and the filter run (#560)', async () => {
    // The runtime always gives skill mode a credential guard. Its hooks used to replace the
    // `toolsAllow` hook, so the filter was silently off in the default mode.
    const denied: { tool: string; rule: string }[] = [];
    const options = profileOptions(
      {
        systemPrompt: 'p',
        tools: [READ],
        skillMode: {
          cwd: '/tmp/ws',
          mcpServers: {},
          guard: {
            workspace: '/tmp/ws',
            paths: ['/tmp/studio-k332-deny/hesaplar.md'],
            pipes: [],
            onDenied: (info) => denied.push(info),
          },
        },
        externalMcp: external(['echo']),
      },
      { fixture: SERVER },
    );
    // K-341 adds the vault-input hooks (a third PreToolUse matcher and a PostToolUse one).
    expect(Object.keys(options.hooks!).sort()).toEqual([
      'PostToolUse',
      'PreSkillShellCommand',
      'PreToolUse',
    ]);
    const matchers = options.hooks!.PreToolUse!;
    expect(matchers).toHaveLength(3);
    expect(matchers.map((entry) => entry.matcher)).toEqual([
      undefined,
      '^mcp__(fixture)__',
      '^mcp__(fixture)__',
    ]);
    /** What the CLI does: every matcher whose pattern fits the tool runs; one deny refuses. */
    const decide = async (tool: string, input: Record<string, unknown>) => {
      const outputs = [];
      for (const entry of matchers) {
        if (entry.matcher !== undefined && !new RegExp(entry.matcher).test(tool)) continue;
        for (const hook of entry.hooks)
          outputs.push(
            await hook(
              {
                hook_event_name: 'PreToolUse',
                tool_name: tool,
                tool_input: input,
                tool_use_id: 'x',
                cwd: '/tmp/ws',
              } as unknown as HookInput,
              'x',
              { signal: new AbortController().signal },
            ),
          );
      }
      return outputs.some(
        (output) =>
          (output as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
            ?.permissionDecision === 'deny',
      )
        ? 'deny'
        : 'allow';
    };
    // The filter: a tool `toolsAllow` leaves out is refused, an allowed one passes.
    expect(await decide('mcp__fixture__echo', { text: 'a' })).toBe('allow');
    expect(await decide('mcp__fixture__cwd', {})).toBe('deny');
    // The guard still runs, for Claude's own tools and for an allowed external tool's input.
    expect(await decide('Read', { file_path: '/tmp/ws/not.md' })).toBe('allow');
    expect(await decide('Read', { file_path: '/tmp/studio-k332-deny/hesaplar.md' })).toBe('deny');
    expect(denied).toHaveLength(1);
    expect(denied[0]!.tool).toBe('Read');
  });
});

describe('K-332: provider stream', () => {
  it('launches at the turn, gives a startup timeout, reports the call as external, masked', async () => {
    const dir = tempDir('studio-k332-');
    const executable = path.join(dir, 'claude');
    writeFileSync(executable, '#!/bin/sh\nexit 64\n');
    chmodSync(executable, 0o755);
    let seen: Record<string, unknown> = {};
    sdk.play = async function* (options) {
      seen = options;
      yield {
        type: 'assistant',
        parent_tool_use_id: null,
        uuid: 'a1',
        session_id: 's1',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 't1',
              name: 'mcp__fixture__show_env',
              input: { name: 'FIXTURE_TOKEN' },
            },
          ],
        },
      };
      yield {
        type: 'user',
        parent_tool_use_id: null,
        session_id: 's1',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 't1', content: `FIXTURE_TOKEN=${SECRET}` }],
        },
      };
      yield {
        type: 'result',
        subtype: 'success',
        is_error: false,
        stop_reason: 'end_turn',
        result: '',
        session_id: 's1',
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    };
    const provider = new ClaudeCodeProvider({
      workDir: path.join(dir, 'chat'),
      appVersion: '0.0.0-test',
      executablePath: executable,
      env: { PATH: '/usr/bin:/bin' },
    });
    const events: RuntimeEvent[] = [];
    for await (const event of provider.stream({
      conversationId: 'c1',
      prompt: 'x',
      model: null,
      session: { id: null, resumeAt: null },
      history: [],
      profile: { systemPrompt: 'p', tools: [READ], maxTurns: 4, externalMcp: external() },
      ephemeral: true,
      signal: new AbortController().signal,
    }))
      events.push(event);
    expect((seen.mcpServers as Record<string, unknown>).fixture).toEqual(SERVER);
    expect((seen.env as Record<string, string>).MCP_TIMEOUT).toBe(String(EXTERNAL_MCP_STARTUP_MS));
    const tools = events.filter((e) => e.type === 'tool');
    expect(tools.map((e) => [e.tool, e.phase, e.external])).toEqual([
      ['fixture:show_env', 'started', true],
      ['fixture:show_env', 'completed', true],
    ]);
    const completed = tools[1] as Extract<RuntimeEvent, { type: 'tool' }>;
    expect(completed.output).toBe('FIXTURE_TOKEN=••••••');
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });
});
