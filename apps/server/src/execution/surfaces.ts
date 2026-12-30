/**
 * K-385: which surfaces a test really drove (a browser, a phone sized browser, a device, HTTP
 * only). Studio knows it from the tool calls, so what the agent wrote gives way to it.
 */
import type { TestCase, TestPlatform } from '@studio/contracts';

/** Below this width a page shows its phone layout. */
const NARROW_WIDTH = 768;

export const browserPlatform = (view: { mobile: boolean; width: number }): TestPlatform =>
  view.mobile || view.width < NARROW_WIDTH ? 'mobile_web' : 'web';

/** A simulator's id, or a real iPhone's (new and old form). Everything else is an Android name. */
const APPLE_UDID =
  /^(?:[0-9A-F]{8}-(?:[0-9A-F]{4}-){3}[0-9A-F]{12}|[0-9A-F]{8}-[0-9A-F]{16}|[0-9a-f]{40})$/i;

export const devicePlatform = (device: string): 'ios' | 'android' =>
  APPLE_UDID.test(device.trim()) ? 'ios' : 'android';

/** Platforms with the number of tool calls that drove them, most used first. */
class Tally {
  readonly #counts = new Map<TestPlatform, number>();

  add(platform: TestPlatform): void {
    const count = (this.#counts.get(platform) ?? 0) + 1;
    // Set again at the end: of two platforms used equally often, the later one comes first.
    this.#counts.delete(platform);
    this.#counts.set(platform, count);
  }

  clear(): void {
    this.#counts.clear();
  }

  get list(): TestPlatform[] {
    return [...this.#counts]
      .reverse()
      .sort((a, b) => b[1] - a[1])
      .map(([platform]) => platform);
  }
}

/** What a run drove so far, and what its open test drove. */
export class DrivenSurfaces {
  readonly #run = new Tally();
  readonly #case = new Tally();
  /** Width set by `browser_resize` in the skill mode desktop browser; null: its own (wide). */
  #resized: number | null = null;

  note(platform: TestPlatform, inCase: boolean): void {
    this.#run.add(platform);
    if (inCase) this.#case.add(platform);
  }

  /** An external tool call (`server:tool`). One that drives no screen is not counted. */
  noteTool(
    call: { tool: string; device?: string | undefined; width?: number | undefined },
    inCase: boolean,
  ): void {
    const [server, name] = call.tool.split(':');
    if (call.device !== undefined && call.device !== '') {
      this.note(devicePlatform(call.device), inCase);
      return;
    }
    if (server === 'playwright-mobil') this.note('mobile_web', inCase);
    if (server !== 'playwright') return;
    if (name === 'browser_resize' && call.width !== undefined) this.#resized = call.width;
    if (name === 'browser_close') this.#resized = null;
    else
      this.note(browserPlatform({ mobile: false, width: this.#resized ?? NARROW_WIDTH }), inCase);
  }

  /** The next test starts with nothing driven. */
  endCase(): void {
    this.#case.clear();
  }

  /** The only screen the run drove; undefined: none, or more than one. */
  get only(): TestPlatform | undefined {
    const screens = this.#run.list.filter((platform) => platform !== 'api');
    return screens.length === 1 ? screens[0] : undefined;
  }

  /**
   * The platform of a test that is being closed. While it was open Studio saw which screens were
   * driven: the agent's word counts only if it names one of them. A test that drove nothing itself
   * (recorded afterwards, or never run: `open` false) has the agent's word, else the run's only
   * screen.
   */
  platformOf(
    kind: TestCase['kind'],
    claimed: TestPlatform | undefined,
    open: boolean,
  ): TestPlatform | undefined {
    const own = open ? this.#case.list : [];
    const screens = own.filter((platform) => platform !== 'api');
    if (screens.length > 0) {
      const seen = kind === 'api' ? [...screens, 'api' as const] : own;
      if (claimed !== undefined && seen.includes(claimed)) return claimed;
      return kind === 'api' ? 'api' : screens[0];
    }
    if (own.length > 0) return 'api';
    return claimed ?? (kind === 'api' ? 'api' : this.only);
  }
}
