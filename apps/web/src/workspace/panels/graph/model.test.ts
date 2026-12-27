import { describe, expect, it } from 'vitest';
import { graphTask, liveTask, liveView, taskGraph } from '../../../test/graphs';
import { defaultTask, issuesByTask, layoutGraph, liveRows, taskDuration, taskRows } from './model';

describe('graph model', () => {
  it('measures time only between server times: none before the start, no estimate', () => {
    const asOf = '2026-12-20T10:01:30.000Z';
    expect(taskDuration({ startedAt: null, finishedAt: null }, asOf)).toBeNull();
    expect(taskDuration({ startedAt: '2026-12-20T10:00:00.000Z', finishedAt: null }, asOf)).toEqual(
      { ms: 90_000, running: true },
    );
    expect(
      taskDuration({ startedAt: '2026-12-20T10:00:00.000Z', finishedAt: null }, null),
    ).toBeNull();
    expect(
      taskDuration(
        {
          startedAt: '2026-12-20T10:00:00.000Z',
          finishedAt: '2026-12-20T10:00:40.000Z',
          durationMs: 30_000,
        },
        asOf,
      ),
    ).toEqual({ ms: 30_000, running: false });
    expect(
      taskDuration(
        { startedAt: '2026-12-20T10:00:00.000Z', finishedAt: '2026-12-20T10:00:40.000Z' },
        asOf,
      ),
    ).toEqual({ ms: 40_000, running: false });
  });

  it('lays a DAG out by dependency depth and puts a cycle in a marked last column', () => {
    const tasks = [
      graphTask('req'),
      graphTask('ui', { dependsOn: ['req'] }),
      graphTask('api', { dependsOn: ['req'] }),
      graphTask('review', { dependsOn: ['ui', 'api'] }),
    ];
    const dag = layoutGraph(tasks, [{ from: 'ui', to: 'api', kind: 'data_scope' }]);
    const level = Object.fromEntries(dag.nodes.map((node) => [node.id, node.level]));
    // The data scope order puts `api` after `ui`.
    expect(level).toEqual({ req: 0, ui: 1, api: 2, review: 3 });
    expect(dag.nodes.every((node) => !node.cyclic)).toBe(true);
    expect(dag.edges.filter((edge) => edge.kind === 'dependency')).toHaveLength(4);

    const cyclic = layoutGraph(
      [
        graphTask('a'),
        graphTask('b', { dependsOn: ['c'] }),
        graphTask('c', { dependsOn: ['b'] }),
        graphTask('d', { dependsOn: ['c', 'ghost'] }),
      ],
      [],
    );
    const byId = Object.fromEntries(cyclic.nodes.map((node) => [node.id, node]));
    expect(byId.a).toMatchObject({ level: 0, cyclic: false });
    for (const id of ['b', 'c', 'd']) expect(byId[id]).toMatchObject({ level: 1, cyclic: true });
    // An unknown dependency is not drawn.
    expect(cyclic.edges.some((edge) => edge.from === 'ghost')).toBe(false);
  });

  it('takes the live row’s state only when it is not older than the graph', () => {
    const graph = taskGraph(
      [graphTask('ui', { status: 'completed', startedAt: '2026-12-20T10:00:00.000Z' })],
      { revision: 5 },
    );
    const older = { ...liveView(graph, [liveTask('ui', { status: 'running' })]), revision: 4 };
    expect(taskRows(graph, older)[0]).toMatchObject({ status: 'completed' });
    const newer = { ...liveView(graph, [liveTask('ui', { status: 'running' })]), revision: 6 };
    const row = taskRows(graph, newer)[0]!;
    expect(row.status).toBe('running');
    expect(row.toolCalls).toEqual({ total: 0, running: 0, failed: 0, denied: 0, last: null });
    // Without the live view the counts are unknown, not zero.
    expect(taskRows(graph, undefined)[0]!.toolCalls).toBeNull();
  });

  it('opens the detail on the task asked for, else the one with a browser, else a running one', () => {
    const graph = taskGraph([
      graphTask('a', { status: 'completed' }),
      graphTask('b', { status: 'running' }),
      graphTask('c', { status: 'running', testRunId: 'tr-c' }),
    ]);
    const live = liveView(graph, [
      liveTask('a', { status: 'completed' }),
      liveTask('b', { status: 'running' }),
      liveTask('c', {
        status: 'running',
        testRunId: 'tr-c',
        browser: { open: true, frameSequence: 2 },
      }),
    ]);
    const rows = taskRows(graph, live);
    expect(defaultTask(rows, 'a')).toBe('a');
    expect(defaultTask(rows, 'missing')).toBe('c');
    expect(defaultTask(taskRows(graph, undefined), null)).toBe('b');
    expect(defaultTask([], null)).toBeNull();
  });

  it('groups issues by task, the graph-wide ones under null', () => {
    const map = issuesByTask([
      { code: 'cycle', severity: 'error', taskId: 'b', detail: 'b' },
      { code: 'empty_graph', severity: 'error', taskId: null, detail: '' },
      { code: 'agent_missing', severity: 'error', taskId: 'b', detail: 'x' },
    ]);
    expect(map.get('b')).toHaveLength(2);
    expect(map.get(null)).toHaveLength(1);
  });

  it('takes paket E live fields when the live view is newer, and draws rows from it alone (#375)', () => {
    const graph = taskGraph([graphTask('ui', { title: 'Eski başlık', attempts: 1 })], {
      revision: 3,
    });
    const live = liveView({ ...graph, revision: 4 }, [
      liveTask('ui', {
        status: 'waiting_for_input',
        title: 'Arayüz planı',
        kind: 'ui_test_planning',
        attempts: 2,
        questionId: 'q-1',
        currentStep: 'Giriş sayfası açılıyor',
        elapsedMs: 1500,
      }),
    ]);
    const [row] = taskRows(graph, live);
    expect(row).toMatchObject({
      title: 'Arayüz planı',
      kind: 'ui_test_planning',
      attempts: 2,
      questionId: 'q-1',
      currentStep: 'Giriş sayfası açılıyor',
    });
    // An older live view changes none of the graph's own fields.
    const [older] = taskRows({ ...graph, revision: 5 }, live);
    expect(older).toMatchObject({ title: 'Eski başlık', attempts: 1, questionId: null });

    const [alone] = liveRows(live);
    expect(alone).toMatchObject({
      id: 'ui',
      title: 'Arayüz planı',
      status: 'waiting_for_input',
      outputSummary: null,
      durationMs: null,
    });
  });
});
