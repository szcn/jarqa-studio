import type { ProviderCapabilities, ProviderKind } from '@studio/contracts';
import type {
  AIProvider,
  CredentialStore,
  ProviderDiscovery,
  RuntimeEvent,
  ToolResult,
  TurnInput,
} from '../src/providers/types.ts';

/** In-memory stand-in for the OS keychain. Test-only. */
export class MemoryCredentialStore implements CredentialStore {
  available = true;
  value: string | null = null;
  async get(): Promise<string | null> {
    return this.value;
  }
  async set(secret: string): Promise<void> {
    this.value = secret;
  }
  async delete(): Promise<void> {
    this.value = null;
  }
}

export const CONNECTED: ProviderDiscovery = {
  state: 'connected',
  installed: true,
  authenticated: true,
  runtimeReachable: true,
  remedy: null,
  version: '9.9.9',
  authMethod: 'subscription',
  subscriptionType: 'test',
  credentialStored: false,
  models: [
    { id: 'alpha', displayName: 'Alpha' },
    { id: 'beta', displayName: 'Beta' },
  ],
  defaultModel: 'alpha',
  detail: null,
};

export type Script = (input: TurnInput, call: number) => AsyncIterable<RuntimeEvent>;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Resolves when the signal aborts. */
export function untilAborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

/**
 * Test-only scripted provider. It lives under `test/` and is only ever injected through
 * `buildApp({ providers })`; the shipped server has no fake runtime.
 *
 * Default script: answers `yanıt: <prompt>` in small chunks, keeps a "session" that remembers
 * the prompts it was given (so resume and isolation can be asserted).
 */
export class ScriptedProvider implements AIProvider {
  readonly kind: ProviderKind;
  discovery: ProviderDiscovery = { ...CONNECTED };
  readonly calls: TurnInput[] = [];
  /** sessionId -> prompts seen, like a provider-side transcript. */
  readonly sessions = new Map<string, string[]>();
  script: Script | undefined;
  chunkDelayMs = 0;
  nativeResume = true;
  /** Agent tests set this: an agent with tools only runs on a provider that can call them. */
  toolUse = false;
  /** Every result a scripted tool call got back from the REAL tool implementation. */
  readonly toolResults: Array<{ tool: string; result: ToolResult | null }> = [];
  discoverCount = 0;
  /** When set, `discover()` does not answer until this resolves (to overlap callers). */
  discoverGate: Promise<void> | null = null;
  /** When set, `discover()` rejects with it. */
  discoverError: Error | null = null;
  disposed = false;
  running = 0;
  /** The most calls that were ever inside `stream()` at the same time. */
  maxRunning = 0;
  /** Session ids `forget()` was asked to remove, in order. */
  readonly forgotten: string[] = [];
  /** When set, `forget()` records the call and then rejects with it. */
  forgetError: Error | null = null;
  #nextSession = 0;

  constructor(kind: ProviderKind = 'claude-local') {
    this.kind = kind;
  }

  capabilities(): ProviderCapabilities {
    return {
      streaming: true,
      nativeResume: this.nativeResume,
      cancel: true,
      modelSelection: true,
      toolUse: this.toolUse,
    };
  }

  async discover(): Promise<ProviderDiscovery> {
    this.discoverCount += 1;
    if (this.discoverGate) await this.discoverGate;
    if (this.discoverError) throw this.discoverError;
    return this.discovery;
  }

  async *stream(input: TurnInput): AsyncGenerator<RuntimeEvent> {
    this.calls.push(input);
    this.running += 1;
    this.maxRunning = Math.max(this.maxRunning, this.running);
    try {
      if (this.script) {
        yield* this.script(input, this.calls.length);
        return;
      }
      yield* this.echo(input);
    } finally {
      this.running -= 1;
    }
  }

  async *echo(input: TurnInput, text = `yanıt: ${input.prompt}`): AsyncGenerator<RuntimeEvent> {
    let sessionId = input.session.id;
    let mode: 'new' | 'native' | 'reconstructed' = 'native';
    if (!this.nativeResume || sessionId === null || !this.sessions.has(sessionId)) {
      mode = input.history.length > 0 ? 'reconstructed' : 'new';
      sessionId = this.nativeResume && !input.ephemeral ? `s${(this.#nextSession += 1)}` : null;
      if (sessionId !== null)
        this.sessions.set(
          sessionId,
          input.history.filter((h) => h.role === 'user').map((h) => h.text),
        );
    } else if (input.session.resumeAt !== null) {
      const at = Number(input.session.resumeAt.split(':')[1]);
      this.sessions.set(sessionId, this.sessions.get(sessionId)!.slice(0, at));
    }
    yield { type: 'session', sessionId, mode };
    yield { type: 'model', model: input.model ?? 'alpha' };
    for (let i = 0; i < text.length; i += 4) {
      if (input.signal.aborted) return;
      if (this.chunkDelayMs > 0)
        await Promise.race([sleep(this.chunkDelayMs), untilAborted(input.signal)]);
      if (input.signal.aborted) return;
      yield { type: 'text', text: text.slice(i, i + 4) };
    }
    if (sessionId !== null) {
      const transcript = this.sessions.get(sessionId)!;
      transcript.push(input.prompt);
      yield { type: 'checkpoint', providerMessageId: `${sessionId}:${transcript.length}` };
    }
    yield {
      type: 'done',
      stopReason: 'end_turn',
      usage: { inputTokens: input.prompt.length, outputTokens: text.length },
    };
  }

  async forget(sessionId: string): Promise<void> {
    this.forgotten.push(sessionId);
    if (this.forgetError) throw this.forgetError;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }
}

export interface Deferred {
  promise: Promise<void>;
  resolve(): void;
}

export function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/**
 * Script: optionally reports a session, emits `parts` at once, then produces nothing more until
 * the turn is aborted (a provider that is still "thinking").
 */
export function stall(parts: string[] = [], sessionId: string | null = null): Script {
  return async function* (input) {
    yield { type: 'session', sessionId, mode: 'new' };
    for (const text of parts) yield { type: 'text', text };
    await untilAborted(input.signal);
  };
}

/** Script: the default echo answer, but only after `gate` resolves (or the turn is aborted). */
export function heldEcho(provider: ScriptedProvider, gate: Promise<void>): Script {
  return async function* (input) {
    await Promise.race([gate, untilAborted(input.signal)]);
    if (input.signal.aborted) return;
    yield* provider.echo(input);
  };
}

/* ---- agent runs: scripted tool calls against the real tool implementations ---- */

let nextToolUse = 0;

/**
 * Behaves like the real provider around one tool call: `started`, then the profile's own
 * `run` (the REAL Studio implementation), then `completed` / `failed`. A tool that is not in
 * the profile is NOT run: `started` + `denied`, exactly what the permission gate reports.
 * Returns the tool result (null when denied).
 */
export async function* callTool(
  input: TurnInput,
  tool: string,
  args: Record<string, unknown> = {},
  sink?: Array<{ tool: string; result: ToolResult | null }>,
): AsyncGenerator<RuntimeEvent, ToolResult | null> {
  const toolUseId = `tu-${(nextToolUse += 1)}`;
  const spec = input.profile?.tools.find((candidate) => candidate.id === tool);
  if (!spec) {
    yield { type: 'tool', phase: 'started', toolUseId, tool, summary: 'izin verilmeyen araç' };
    yield { type: 'tool', phase: 'denied', toolUseId, tool, summary: 'izin verilmeyen araç' };
    sink?.push({ tool, result: null });
    return null;
  }
  const summary = spec.summarize(args);
  yield { type: 'tool', phase: 'started', toolUseId, tool, summary };
  const result = await spec.run(args);
  yield {
    type: 'tool',
    phase: result.isError ? 'failed' : 'completed',
    toolUseId,
    tool,
    summary,
    ...(result.isError && result.code !== undefined ? { code: result.code } : {}),
    ...(result.outcome !== undefined ? { outcome: result.outcome } : {}),
  };
  sink?.push({ tool, result });
  return result;
}

export type AgentStep =
  { text: string } | { tool: string; args?: Record<string, unknown> } | { structured: unknown };

/** Script: a session, then the steps in order (text, real tool calls, structured result), then done. */
export function agentScript(provider: ScriptedProvider, steps: AgentStep[]): Script {
  return async function* (input) {
    yield {
      type: 'session',
      sessionId: null,
      mode: input.history.length > 0 ? 'reconstructed' : 'new',
    };
    yield { type: 'model', model: input.model ?? 'alpha' };
    for (const step of steps) {
      if (input.signal.aborted) return;
      if ('text' in step) yield { type: 'text', text: step.text };
      else if ('tool' in step)
        yield* callTool(input, step.tool, step.args ?? {}, provider.toolResults);
      else yield { type: 'structured', value: step.structured };
    }
    yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
  };
}
