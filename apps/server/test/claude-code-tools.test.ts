import { chmodSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type * as Sdk from '@anthropic-ai/claude-agent-sdk';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { RuntimeEvent, ToolSpec } from '../src/providers/types.ts';
import { tempDir } from './helpers.ts';

/**
 * The Agent SDK's `query` is replaced by a script of SDK messages, so the provider's reading
 * of a tool-using turn can be tested without Claude Code. Nothing here starts a process.
 */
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

const { ClaudeCodeProvider, FailureCodes, profileOptions, resultText, TOOL_DENIED_MARK } =
  await import('../src/providers/claude-code.ts');

const READ: ToolSpec = {
  id: 'skill.read',
  description: 'okur',
  input: { name: z.string() },
  summarize: () => 'skill: x',
  run: async () => ({ text: 'içerik' }),
};

const gateRequest = (toolUseID: string) =>
  ({ toolUseID, signal: new AbortController().signal, requestId: 'r' }) as Parameters<
    NonNullable<Options['canUseTool']>
  >[2];

const assistant = (blocks: Array<{ id: string; name: string }>) => ({
  type: 'assistant',
  parent_tool_use_id: null,
  uuid: 'a1',
  session_id: 's1',
  message: {
    content: blocks.map((block) => ({
      type: 'tool_use',
      id: block.id,
      name: block.name,
      input: {},
    })),
  },
});

const results = (blocks: Array<{ id: string; text: string; isError?: boolean }>) => ({
  type: 'user',
  parent_tool_use_id: null,
  session_id: 's1',
  message: {
    content: blocks.map((block) => ({
      type: 'tool_result',
      tool_use_id: block.id,
      content: block.text,
      ...(block.isError ? { is_error: true } : {}),
    })),
  },
});

const END = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  stop_reason: 'end_turn',
  result: '',
  session_id: 's1',
  usage: { input_tokens: 1, output_tokens: 1 },
};

async function toolEvents(
  script: (options: Record<string, unknown>) => AsyncGenerator<unknown>,
  tools: ToolSpec[] = [READ],
): Promise<RuntimeEvent[]> {
  const dir = tempDir('studio-claude-gate-');
  const executable = path.join(dir, 'claude');
  writeFileSync(executable, '#!/bin/sh\nexit 64\n');
  chmodSync(executable, 0o755);
  sdk.play = script;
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
    profile: { systemPrompt: 'p', tools, maxTurns: 4 },
    ephemeral: true,
    signal: new AbortController().signal,
  }))
    events.push(event);
  expect(events.at(-1)).toMatchObject({ type: 'done' });
  return events;
}

async function toolPhases(
  script: (options: Record<string, unknown>) => AsyncGenerator<unknown>,
): Promise<string[]> {
  return (await toolEvents(script)).flatMap((event) =>
    event.type === 'tool' ? [`${event.toolUseId}:${event.tool}:${event.phase}`] : [],
  );
}

describe('claude code: which tool calls count as denied', () => {
  it('the gate records the calls it refuses and nothing else', async () => {
    const options = profileOptions({ systemPrompt: 'p', tools: [READ], maxTurns: 2 });
    const gate = options.canUseTool!;
    expect(await gate('mcp__studio__skill_read', {}, gateRequest('t1'))).toEqual({
      behavior: 'allow',
    });
    expect(options.deniedToolUses.size).toBe(0);
    expect(await gate('Bash', {}, gateRequest('t2'))).toMatchObject({ behavior: 'deny' });
    expect(await gate('StructuredOutput', {}, gateRequest('t3'))).toMatchObject({
      behavior: 'deny',
    });
    expect([...options.deniedToolUses]).toEqual(['t2', 't3']);
  });

  it('a result that merely contains the refusal wording is not a denial', async () => {
    const phases = await toolPhases(async function* () {
      yield assistant([
        { id: 't1', name: 'mcp__studio__skill_read' },
        { id: 't2', name: 'mcp__studio__skill_read' },
      ]);
      yield results([
        // A skill whose text quotes the platform's own refusal message.
        { id: 't1', text: `Bu skill şunu anlatır: "${TOOL_DENIED_MARK}: bu ajan ..."` },
        { id: 't2', text: `${TOOL_DENIED_MARK} diye bir dosya yok`, isError: true },
      ]);
      yield END;
    });
    expect(phases).toEqual([
      't1:skill.read:started',
      't2:skill.read:started',
      't1:skill.read:completed',
      't2:skill.read:failed',
    ]);
  });

  it('a call the gate refused is denied whatever its result says', async () => {
    const phases = await toolPhases(async function* (options) {
      const gate = options.canUseTool as NonNullable<Options['canUseTool']>;
      yield assistant([{ id: 't1', name: 'mcp__studio__skill_save' }]);
      await gate('mcp__studio__skill_save', {}, gateRequest('t1'));
      yield results([{ id: 't1', text: 'Permission denied by host', isError: true }]);
      yield END;
    });
    expect(phases).toEqual([
      't1:mcp__studio__skill_save:started',
      't1:mcp__studio__skill_save:denied',
    ]);
  });

  it('a tool name outside the run is denied even when the gate is never asked', async () => {
    const phases = await toolPhases(async function* () {
      yield assistant([
        { id: 't1', name: 'Bash' },
        { id: 't2', name: 'mcp__studio__agent_save' },
        { id: 't3', name: 'mcp__studio__skill_read' },
      ]);
      yield results([
        { id: 't1', text: 'Error: No such tool available: Bash', isError: true },
        { id: 't2', text: 'Error: No such tool available', isError: true },
        { id: 't3', text: 'içerik' },
      ]);
      yield END;
    });
    expect(phases).toEqual([
      't1:Bash:started',
      't2:mcp__studio__agent_save:started',
      't3:skill.read:started',
      't1:Bash:denied',
      't2:mcp__studio__agent_save:denied',
      't3:skill.read:completed',
    ]);
  });
});

describe("claude code: a failing tool's code", () => {
  const JIRA: ToolSpec = {
    id: 'jira.issue.get',
    description: 'okur',
    input: { ref: z.string() },
    summarize: (args) => `Jira kaydı ${String(args.ref)}`,
    run: async (args) =>
      args.ref === 'DENIED-1'
        ? { text: 'Jira: izin yok [jira_forbidden]', isError: true, code: 'jira_forbidden' }
        : args.ref === 'ODD'
          ? { text: 'garip', isError: true, code: 'Not A Code!' }
          : { text: 'okundu' },
  };
  /** Runs the Studio tool through the in-process MCP server the SDK was given (no CLI). */
  const call = async (options: Record<string, unknown>, ref: string): Promise<string> => {
    const servers = options.mcpServers as Record<
      string,
      {
        instance: {
          _registeredTools: Record<
            string,
            { handler: (args: unknown, extra: unknown) => Promise<unknown> }
          >;
        };
      }
    >;
    const out = (await servers.studio!.instance._registeredTools.jira_issue_get!.handler(
      { ref },
      {},
    )) as { content: Array<{ type: string; text: string }> };
    return out.content.map((part) => part.text).join('');
  };

  it('travels from the tool result to the failed event; never for success or a malformed code', async () => {
    const events = await toolEvents(
      async function* (options) {
        yield assistant([
          { id: 't1', name: 'mcp__studio__jira_issue_get' },
          { id: 't2', name: 'mcp__studio__jira_issue_get' },
          { id: 't3', name: 'mcp__studio__jira_issue_get' },
        ]);
        const denied = await call(options, 'DENIED-1');
        const odd = await call(options, 'ODD');
        const fine = await call(options, 'DEMO-1');
        yield results([
          { id: 't1', text: denied, isError: true },
          { id: 't2', text: odd, isError: true },
          { id: 't3', text: fine },
        ]);
        yield END;
      },
      [JIRA],
    );
    const closed = events.filter((e) => e.type === 'tool' && e.phase !== 'started');
    expect(closed).toEqual([
      expect.objectContaining({ toolUseId: 't1', phase: 'failed', code: 'jira_forbidden' }),
      expect.not.objectContaining({ code: expect.anything() }),
      expect.not.objectContaining({ code: expect.anything() }),
    ]);
    expect(closed[1]).toMatchObject({ toolUseId: 't2', phase: 'failed' });
    expect(closed[2]).toMatchObject({ toolUseId: 't3', phase: 'completed' });
  });

  it('codes are found by the result text, also when it comes as text blocks or wrapped', () => {
    const codes = new FailureCodes();
    codes.remember('Jira: izin yok [jira_forbidden]', 'jira_forbidden');
    codes.remember('x', 'NOT VALID');
    expect(codes.find('Jira: izin yok [jira_forbidden]')).toBe('jira_forbidden');
    expect(codes.find('Error: Jira: izin yok [jira_forbidden]')).toBe('jira_forbidden');
    expect(codes.find('x')).toBeNull();
    expect(codes.find('')).toBeNull();
    expect(
      resultText([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }]),
    ).toBe('ab');
    expect(resultText('düz')).toBe('düz');
    expect(resultText(undefined)).toBe('');
  });
});
