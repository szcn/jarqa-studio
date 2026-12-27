/**
 * K-317: code-derived documents written by Claude through Studio's own subscription provider
 * (`claude-local`: Claude Code / Agent SDK, the stored sign-in, the company subscription). Never
 * an Anthropic API key (the API-key provider is refused here), never the Hindsight bridge.
 *
 * Same input as the local model (`codegen.ts`): the K-202 system prompt and the bounded,
 * line-numbered, secret-masked excerpts. One turn, no tools, no session kept. Generations run
 * one at a time, like `OllamaCodeModel`. Errors carry a code only, never content.
 */
import { CLAUDE_EXCERPT_BUDGET, CodegenError } from './codegen.ts';
import type { CodeModel } from './codegen.ts';
import type { AIProvider } from '../providers/types.ts';

const ANSWER_MAX_CHARS = 1024 * 1024;

export class ClaudeCodeModel implements CodeModel {
  readonly model: string;
  readonly label: string;
  readonly backend = 'claude' as const;
  readonly excerptBudget: number;
  readonly #provider: () => AIProvider | undefined;
  readonly #timeoutMs: number;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: {
    /** Studio's provider registry entry for `claude-local`; looked up at each generation. */
    provider: () => AIProvider | undefined;
    model: string;
    timeoutMs: number;
    /** Excerpt characters per document (default `CLAUDE_EXCERPT_BUDGET`). */
    excerptBudget?: number;
  }) {
    this.#provider = options.provider;
    this.model = options.model;
    this.label = `Claude ${options.model} (abonelik, Claude Code)`;
    this.#timeoutMs = options.timeoutMs;
    this.excerptBudget = options.excerptBudget ?? CLAUDE_EXCERPT_BUDGET;
  }

  generate(input: { system: string; prompt: string }, signal: AbortSignal): Promise<string> {
    const run = this.#queue.then(() => this.#call(input, signal));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #call(input: { system: string; prompt: string }, signal: AbortSignal): Promise<string> {
    if (signal.aborted) throw new CodegenError('aborted');
    const provider = this.#provider();
    // Only the subscription runtime: the API-key provider would need a key (never used here).
    if (!provider || provider.kind !== 'claude-local') throw new CodegenError('model_unreachable');
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(this.#timeoutMs)]);
    let text = '';
    let failure: string | null = null;
    try {
      for await (const event of provider.stream({
        conversationId: 'knowledge-codegen',
        prompt: input.prompt,
        model: this.model,
        session: { id: null, resumeAt: null },
        history: [],
        profile: { systemPrompt: input.system, tools: [], maxTurns: 1 },
        ephemeral: true,
        signal: bounded,
      })) {
        if (event.type === 'text') {
          text += event.text;
          if (text.length > ANSWER_MAX_CHARS) throw new CodegenError('model_answer_too_large');
        } else if (event.type === 'error') failure = `model_${event.error.code}`;
      }
    } catch (err) {
      if (err instanceof CodegenError) throw err;
      throw new CodegenError('model_unreachable');
    }
    if (bounded.aborted) throw new CodegenError(signal.aborted ? 'aborted' : 'model_timeout');
    if (failure !== null) throw new CodegenError(failure.slice(0, 60));
    return text;
  }
}
