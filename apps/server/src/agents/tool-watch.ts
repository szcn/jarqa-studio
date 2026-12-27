import type { RuntimeEvent } from '../providers/types.ts';

/**
 * K-356: a time limit on ONE call of an external MCP tool (`server:tool`: the skill-mode browser, a
 * device, a user's server). Claude Code gives such a call no limit of its own, so a call that
 * never returns (a page whose window was closed under it, a promise that never settles) left the
 * agent run `running` for good with nothing in the log. Studio's own tools (a delegated run, a
 * waiting question) and Claude's built-in ones (`Bash`, a sub-agent) are NOT counted: they have
 * their own limits or legitimately take long.
 */
export class ExternalToolWatch {
  readonly #limitMs: number;
  readonly #onHung: (tool: string) => void;
  readonly #timers = new Map<string, NodeJS.Timeout>();

  /** `limitMs` 0, negative or infinite: no limit. */
  constructor(limitMs: number, onHung: (tool: string) => void) {
    this.#limitMs = limitMs;
    this.#onHung = onHung;
  }

  get limitMs(): number {
    return this.#limitMs;
  }

  note(event: RuntimeEvent): void {
    if (event.type !== 'tool') return;
    if (event.phase !== 'started') {
      clearTimeout(this.#timers.get(event.toolUseId));
      this.#timers.delete(event.toolUseId);
      return;
    }
    if (event.external !== true || !isMcpTool(event.tool)) return;
    if (!(this.#limitMs > 0) || !Number.isFinite(this.#limitMs)) return;
    const tool = event.tool;
    clearTimeout(this.#timers.get(event.toolUseId));
    this.#timers.set(
      event.toolUseId,
      setTimeout(() => this.#onHung(tool), this.#limitMs),
    );
  }

  clear(): void {
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
  }
}

/**
 * The provider reports an external MCP tool as `server:tool` (`externalToolName`: `playwright:
 * browser_evaluate`); Claude's built-in tools (`Bash`, `Task`) carry no server.
 */
function isMcpTool(tool: string): boolean {
  return tool.startsWith('mcp__') || /^[^:\s]+:.+/.test(tool);
}

export function hungToolMessage(tool: string | null, limit: string): string {
  return `Araç yanıt vermedi: ${tool ?? 'dış araç'} (${limit}). Tarayıcı ya da cihaz kapanmış olabilir.`;
}
