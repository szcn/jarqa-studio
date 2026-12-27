import type { TestRun } from '@studio/contracts';
import type { RunCaller } from '../src/execution/engine-api.ts';
import { writeLibrary, FIXTURE_SKILLS } from './agent-helpers.ts';
import { BASE_URL, button, rig, VISIBLE } from './execution-fakes.ts';
import type { Rig } from './execution-fakes.ts';
import { ScriptedProvider } from './fake-provider.ts';
import { executionAgents } from './faz5-helpers.ts';
import { waitFor } from './helpers.ts';

export interface World extends Rig {
  provider: ScriptedProvider;
  libraryDir: string;
}

/** A rig with a definition library (so snapshots have content) and a scripted provider. */
export async function world(options: Parameters<typeof rig>[0] = {}): Promise<World> {
  const provider = new ScriptedProvider();
  const libraryDir = options.config?.libraryDir ?? writeLibrary(executionAgents(), FIXTURE_SKILLS);
  const r = await rig({
    providers: [provider],
    ...options,
    config: { ...options.config, libraryDir },
  });
  return { ...r, provider, libraryDir };
}

export const get = (r: Rig, url: string) => r.app.inject({ method: 'GET', url });

export async function start(
  r: Rig,
  caller: RunCaller,
  overrides: { title?: string; task?: string; skills?: string[] } = {},
): Promise<TestRun> {
  return (
    await r.tools.start(
      {
        title: overrides.title ?? 'Deneme koşusu',
        task: overrides.task ?? 'Mağazayı test et',
        baseUrl: BASE_URL,
        skills: (overrides.skills ?? ['form-validation']).map((name) => ({
          name,
          version: '1.0.0',
          revision: 1,
        })),
        agent: { id: 'ui-test-expert', name: 'UI Test Expert', version: '2.1.0' },
      },
      caller,
    )
  ).run;
}

export interface CaseOptions {
  title?: string;
  scenarioId?: string;
  requirementIds?: string[];
  requirement?: string | null;
}

const input = (options: CaseOptions, fallback: string) => ({
  title: options.title ?? fallback,
  kind: 'ui' as const,
  technique: 'positive' as const,
  requirement: options.requirement ?? null,
  expected: 'Çıkış düğmesi görünür',
  ...(options.scenarioId !== undefined ? { scenarioId: options.scenarioId } : {}),
  ...(options.requirementIds !== undefined ? { requirementIds: options.requirementIds } : {}),
});

/** A UI case with one deterministic assertion; passes unless `r.browser.onAssert` says otherwise. */
export async function uiCase(r: Rig, runId: string, caller: RunCaller, options: CaseOptions = {}) {
  await r.tools.beginCase(runId, input(options, 'Giriş'), caller);
  await r.tools.open(runId, '/login', caller);
  await r.tools.act(runId, { action: 'click', target: button('Giriş') }, caller);
  await r.tools.assertUi(runId, { description: 'Çıkış görünür', spec: VISIBLE }, caller);
  return (await r.tools.endCase(runId, {}, caller)).testCase;
}

/** The same case with its assertion failing in the agent's own session. */
export async function failedCase(
  r: Rig,
  runId: string,
  caller: RunCaller,
  options: CaseOptions = {},
) {
  const before = r.browser.onAssert;
  r.browser.onAssert = () => ({ status: 'failed', reason: 'görünmüyor' });
  try {
    return await uiCase(r, runId, caller, { title: 'Başlık', ...options });
  } finally {
    r.browser.onAssert = before;
  }
}

export async function blockedCase(r: Rig, runId: string, caller: RunCaller, title = 'Ödeme') {
  await r.tools.beginCase(runId, input({ title }, title), caller);
  return (
    await r.tools.endCase(runId, { outcome: 'blocked', reason: 'Ödeme sağlayıcısı kapalı' }, caller)
  ).testCase;
}

export async function ended(r: Rig, runId: string): Promise<TestRun> {
  await waitFor(() =>
    ['completed', 'failed', 'error', 'cancelled'].includes(r.execution.runs.get(runId).state),
  );
  return r.execution.runs.get(runId);
}

/** Every row a run owns, as text: to prove that reading and rerunning change nothing. */
export function rowsOf(r: Rig, runId: string): string {
  const sqlite = r.app.studio.database.sqlite;
  const all = (sql: string): unknown[] => sqlite.prepare(sql).all(runId);
  return JSON.stringify({
    run: all('SELECT * FROM test_runs WHERE id = ?'),
    cases: all('SELECT * FROM test_cases WHERE run_id = ? ORDER BY idx'),
    steps: all('SELECT * FROM run_steps WHERE run_id = ? ORDER BY idx'),
    assertions: all('SELECT * FROM assertions WHERE run_id = ? ORDER BY rowid'),
    evidence: all('SELECT * FROM evidence WHERE run_id = ? ORDER BY rowid'),
    snapshot: all('SELECT * FROM run_snapshots WHERE run_id = ?'),
    definitions: all(
      'SELECT * FROM run_definitions WHERE run_id = ? ORDER BY kind, name, agent_id',
    ),
    history: all(
      'SELECT h.* FROM case_result_history h JOIN test_cases c ON c.id = h.case_id WHERE c.run_id = ? ORDER BY h.id',
    ),
  });
}
