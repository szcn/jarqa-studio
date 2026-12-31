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

/** The provider; `query` is the script above, so the executable is never started. */
function claude(): InstanceType<typeof ClaudeCodeProvider> {
  const dir = tempDir('studio-claude-gate-');
  const executable = path.join(dir, 'claude');
  writeFileSync(executable, '#!/bin/sh\nexit 64\n');
  chmodSync(executable, 0o755);
  return new ClaudeCodeProvider({
    workDir: path.join(dir, 'chat'),
    appVersion: '0.0.0-test',
    executablePath: executable,
    env: { PATH: '/usr/bin:/bin' },
  });
}

async function toolEvents(
  script: (options: Record<string, unknown>) => AsyncGenerator<unknown>,
  tools: ToolSpec[] = [READ],
): Promise<RuntimeEvent[]> {
  sdk.play = script;
  const provider = claude();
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

describe('claude code: a resumed session that first reports a command left in the background', () => {
  /** What Claude Code 2.1.326 sends (seen with a real `sleep`): a turn of its own, no model call. */
  const NOTICE = {
    ...END,
    stop_reason: null,
    num_turns: 0,
    origin: { kind: 'task-notification' },
    usage: { input_tokens: 0, output_tokens: 0 },
  };
  const INIT = { type: 'system', subtype: 'init', session_id: 's1', model: 'claude-haiku' };
  const REPORT = {
    type: 'system',
    subtype: 'task_notification',
    status: 'stopped',
    session_id: 's1',
  };
  const text = (value: string, uuid: string) => [
    {
      type: 'stream_event',
      parent_tool_use_id: null,
      session_id: 's1',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: value } },
    },
    {
      type: 'assistant',
      parent_tool_use_id: null,
      uuid,
      session_id: 's1',
      message: { content: [{ type: 'text', text: value }] },
    },
  ];
  const usage = (input: number, cacheRead: number, output: number) => ({
    input_tokens: input,
    cache_read_input_tokens: cacheRead,
    output_tokens: output,
  });

  async function resumed(
    script: () => AsyncGenerator<unknown>,
    signal = new AbortController().signal,
  ): Promise<RuntimeEvent[]> {
    sdk.play = script;
    const events: RuntimeEvent[] = [];
    for await (const event of claude().stream({
      conversationId: 'c1',
      prompt: 'Yanıtım: ayse',
      model: null,
      session: { id: 's1', resumeAt: 'a0' },
      history: [{ role: 'user', text: 'önceki ileti' }],
      profile: { systemPrompt: 'p', tools: [READ], maxTurns: 4 },
      ephemeral: false,
      signal,
    }))
      events.push(event);
    return events;
  }
  const last = (events: RuntimeEvent[]) =>
    events.filter((event) => event.type === 'done' || event.type === 'error');

  it("the notice's result does not end the turn: the user's message is answered", async () => {
    const events = await resumed(async function* () {
      yield REPORT;
      yield INIT;
      yield NOTICE;
      yield INIT;
      yield assistant([{ id: 't1', name: 'mcp__studio__skill_read' }]);
      yield results([{ id: 't1', text: 'içerik' }]);
      yield* text('KIRMIZI', 'a2');
      yield { ...END, num_turns: 2, usage: usage(2, 100, 9) };
    });
    expect(events.map((event) => event.type)).toEqual([
      'session',
      'model',
      'tool',
      'tool',
      'text',
      'checkpoint',
      'done',
    ]);
    expect(events).toContainEqual({ type: 'session', sessionId: 's1', mode: 'native' });
    expect(events).toContainEqual({ type: 'text', text: 'KIRMIZI' });
    expect(events).toContainEqual({ type: 'checkpoint', providerMessageId: 'a2' });
    expect(events.at(-1)).toEqual({
      type: 'done',
      stopReason: 'end_turn',
      usage: { inputTokens: 102, outputTokens: 9, cacheReadTokens: 100 },
    });
  });

  it('what several notices used is counted with the answer', async () => {
    const events = await resumed(async function* () {
      yield INIT;
      yield { ...NOTICE, num_turns: 1, usage: usage(3, 40, 5) };
      yield { ...NOTICE, num_turns: 1, usage: usage(1, 50, 2) };
      yield* text('KIRMIZI', 'a2');
      yield { ...END, usage: usage(2, 100, 9) };
    });
    expect(last(events)).toEqual([
      {
        type: 'done',
        stopReason: 'end_turn',
        usage: { inputTokens: 196, outputTokens: 16, cacheReadTokens: 190 },
      },
    ]);
  });

  it('#653: api_retry becomes a retrying event, in its place among the others', async () => {
    const RETRY = {
      type: 'system',
      subtype: 'api_retry',
      session_id: 's1',
      uuid: 'r1',
      max_retries: 10,
      error: 'rate_limit',
    };
    const events = await resumed(async function* () {
      yield INIT;
      yield { ...RETRY, attempt: 1, retry_delay_ms: 1000, error_status: 529 };
      // A connection error has no HTTP status.
      yield { ...RETRY, attempt: 2, retry_delay_ms: 2000, error_status: null };
      yield* text('KIRMIZI', 'a2');
      yield END;
    });
    expect(events.map((event) => event.type)).toEqual([
      'session',
      'model',
      'retrying',
      'retrying',
      'text',
      'checkpoint',
      'done',
    ]);
    expect(events.filter((event) => event.type === 'retrying')).toEqual([
      { type: 'retrying', attempt: 1, maxAttempts: 10, delayMs: 1000, status: 529 },
      { type: 'retrying', attempt: 2, maxAttempts: 10, delayMs: 2000, status: null },
    ]);
  });

  it('the only result of the stream still ends the turn, once', async () => {
    // Nobody answered: an error the user can retry, never an empty answer.
    expect(
      last(
        await resumed(async function* () {
          yield INIT;
          yield NOTICE;
        }),
      ),
    ).toEqual([
      {
        type: 'error',
        error: expect.objectContaining({ code: 'provider_unavailable', retryable: true }) as object,
      },
    ]);
    // Claude Code answered both in one turn.
    const together = await resumed(async function* () {
      yield INIT;
      yield* text('KIRMIZI', 'a2');
      yield { ...NOTICE, stop_reason: 'end_turn', num_turns: 1, usage: usage(2, 100, 9) };
    });
    expect(last(together)).toEqual([
      {
        type: 'done',
        stopReason: 'end_turn',
        usage: { inputTokens: 102, outputTokens: 9, cacheReadTokens: 100 },
      },
    ]);
    expect(together).toContainEqual({ type: 'checkpoint', providerMessageId: 'a2' });
  });

  it('an error, a refusal and a stop end the turn as before', async () => {
    const failed = await resumed(async function* () {
      yield INIT;
      yield { ...NOTICE, is_error: true, result: 'API Error: 429 rate limit' };
      yield* text('okunmaz', 'a2');
      yield END;
    });
    expect(last(failed)).toEqual([
      { type: 'error', error: expect.objectContaining({ code: 'rate_limited' }) as object },
    ]);
    const refused = await resumed(async function* () {
      yield INIT;
      yield NOTICE;
      yield { ...END, stop_reason: 'refusal' };
    });
    expect(last(refused)).toEqual([
      { type: 'error', error: expect.objectContaining({ code: 'refusal' }) as object },
    ]);
    const broken = await resumed(async function* () {
      yield INIT;
      yield NOTICE;
      throw new Error('Claude Code process exited with code 1');
    });
    expect(last(broken)).toHaveLength(1);
    expect(last(broken)[0]!.type).toBe('error');
    const stop = new AbortController();
    const stopped = await resumed(async function* () {
      yield INIT;
      yield NOTICE;
      stop.abort();
      yield INIT;
      yield END;
    }, stop.signal);
    expect(last(stopped)).toEqual([]);
  });
});
