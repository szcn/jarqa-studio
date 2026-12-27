import { describe, expect, it } from 'vitest';
import { AgentRun } from '@studio/contracts';
import { ExternalToolWatch } from '../src/agents/tool-watch.ts';
import { loadConfig } from '../src/config.ts';
import type { RuntimeEvent } from '../src/providers/types.ts';
import { agentChat } from './agent-helpers.ts';
import { post } from './chat-helpers.ts';
import { waitFor } from './helpers.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const started = (toolUseId: string, tool: string, external = true): RuntimeEvent => ({
  type: 'tool',
  phase: 'started',
  toolUseId,
  tool,
  summary: '',
  ...(external ? { external: true } : {}),
});
const ended = (toolUseId: string, tool: string): RuntimeEvent => ({
  type: 'tool',
  phase: 'completed',
  toolUseId,
  tool,
  summary: '',
  external: true,
});

describe('K-356: a limit on one external MCP call', () => {
  it('fires for an MCP call that stays open, once per call, with the tool named', async () => {
    const hung: string[] = [];
    const watch = new ExternalToolWatch(30, (tool) => hung.push(tool));
    watch.note(started('a', 'playwright:browser_evaluate'));
    watch.note(started('b', 'playwright:browser_click'));
    watch.note(ended('b', 'playwright:browser_click'));
    await sleep(80);
    expect(hung).toEqual(['playwright:browser_evaluate']);
    watch.clear();
  });

  it('does not count Studio tools, built-in tools, or anything once cleared or turned off', async () => {
    const hung: string[] = [];
    const watch = new ExternalToolWatch(20, (tool) => hung.push(tool));
    watch.note(started('a', 'agent.run', false));
    watch.note(started('b', 'Bash'));
    watch.note(started('c', 'Task'));
    watch.note({ type: 'text', text: 'x' });
    await sleep(60);
    expect(hung).toEqual([]);
    watch.note(started('d', 'mobile:mobile_take_screenshot'));
    watch.clear();
    const off = new ExternalToolWatch(0, (tool) => hung.push(tool));
    off.note(started('e', 'playwright:browser_evaluate'));
    const endless = new ExternalToolWatch(Number.POSITIVE_INFINITY, (tool) => hung.push(tool));
    endless.note(started('f', 'playwright:browser_evaluate'));
    await sleep(60);
    expect(hung).toEqual([]);
  });

  it('`STUDIO_EXTERNAL_TOOL_TIMEOUT_SECONDS`: default 300, 0 = off', () => {
    expect(loadConfig({}).externalToolMs).toBe(300_000);
    expect(loadConfig({ STUDIO_EXTERNAL_TOOL_TIMEOUT_SECONDS: '0' }).externalToolMs).toBe(0);
    expect(loadConfig({ STUDIO_EXTERNAL_TOOL_TIMEOUT_SECONDS: '45' }).externalToolMs).toBe(45_000);
  });

  it('an agent run whose browser call never returns fails with `timeout` naming the tool', async () => {
    const { app, provider } = await agentChat({
      config: { guards: 'off', externalToolMs: 60 },
      skillModePlaywright: () => null,
    });
    provider.script = async function* (input) {
      yield { type: 'text', text: 'başladı' };
      yield started('t1', 'playwright:browser_evaluate');
      await new Promise<void>((resolve) =>
        input.signal.addEventListener('abort', () => resolve(), { once: true }),
      );
    };
    const res = await post(app, '/api/agents/plain-writer/runs', { input: 'x' });
    expect(res.statusCode, res.body).toBeLessThan(300);
    const id = AgentRun.parse(res.json()).id;
    let run = AgentRun.parse(res.json());
    for (let i = 0; i < 150 && run.status === 'running'; i += 1) {
      await sleep(20);
      run = AgentRun.parse(
        (await app.inject({ method: 'GET', url: '/api/agent-runs/' + id })).json(),
      );
    }
    expect(run.status).toBe('failed');
    expect(run.error?.code).toBe('timeout');
    expect(run.error?.message).toContain('playwright:browser_evaluate');
    await waitFor(() => provider.running === 0);
  });
});
