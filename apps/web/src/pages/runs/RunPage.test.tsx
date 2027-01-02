import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../api/client';
import { queryClient } from '../../api/queries';
import { questionsApi } from '../../api/questions';
import { runKeys, runReadRetry } from '../../api/runQueries';
import { testRunsApi } from '../../api/testRuns';
import { runListApi } from '../../runs/list/adapter';
import { initialConnectionState } from '../../connection/machine';
import { useConnection } from '../../connection/monitor';
import { t } from '../../i18n';
import {
  mockRunReads,
  mountRuns,
  online,
  READ_FAILURES,
  refusal,
  resetRunTests,
} from '../../runs/testing';
import { RUN_PANEL_KINDS } from '../../runs/workspace';
import {
  aiJudgement,
  assertion,
  evidence,
  finishedCase,
  finishedRun,
  runCounts,
  runInstruction,
  secretQuestion,
  testCase,
  testRun,
  testRunDetail,
} from '../../test/runs';
import { runAppBuild } from '../../test/appBuilds';
import { agentQuestion } from '../../test/definitions';
import { runWorkspace } from '../../workspace/store';

const panels = () => runWorkspace.getState().layout.panels;
const mount = (id = 'run-1') => mountRuns(`/runs/${id}`);
/** The lifecycle and result labels of the status bar (the summary repeats them). */
const barState = () => within(screen.getByTestId('run-status-bar')).getByTestId('run-state');
const barResult = () => within(screen.getByTestId('run-status-bar')).getByTestId('run-result');

beforeEach(online);
afterEach(resetRunTests);

describe('/runs/$runId — mobile build', () => {
  it('shows "Test edilen uygulama" in the summary of a run that has one, and only there', async () => {
    mockRunReads({
      details: [
        testRunDetail({ run: testRun('run-1', { appBuilds: [runAppBuild()] }) }),
        testRunDetail({ run: testRun('run-2') }),
      ],
    });
    const { router } = await mount('run-1');
    const summary = await screen.findByTestId('run-summary');
    expect(within(summary).getByTestId('run-app-builds').textContent).toContain('#11937');
    await router.navigate({ to: '/runs/$runId', params: { runId: 'run-2' } });
    await waitFor(() => expect(screen.queryByTestId('run-app-builds')).toBeNull());
    expect(screen.getByTestId('run-summary')).toBeTruthy();
  });
});

describe('/runs/$runId — status bar', () => {
  it('shows lifecycle, the active agent with its skills, task, current test and step, elapsed time', async () => {
    mockRunReads({
      details: [
        testRunDetail({
          run: testRun('run-1', {
            agents: [
              { id: 'yonlendirici', name: 'Yönlendirici', version: null },
              { id: 'ornek-ui-ajani', name: 'Örnek UI ajanı', version: '1.0.0' },
            ],
            skills: [
              { name: 'genel-kurallar', version: null, revision: 1, agentId: 'yonlendirici' },
              { name: 'ornek-skill', version: '1.0.0', revision: 1, agentId: 'ornek-ui-ajani' },
              { name: 'kosu-skill', version: null, revision: 2, agentId: null },
            ],
          }),
        }),
      ],
    });
    await mount();
    const bar = await screen.findByTestId('run-status-bar');
    expect(within(bar).getByTestId('run-title').textContent).toBe('Giriş akışı');
    expect(within(bar).getByTestId('run-state').textContent).toBe(t('run.state.running'));
    // Live: no result is shown as one.
    expect(within(bar).getByTestId('run-result').textContent).toBe(t('run.result.none'));
    expect(within(bar).getByTestId('run-active-agent').textContent).toContain('Örnek UI ajanı');
    // Only the active agent's skills, not every skill of the run.
    const skills = within(bar).getByTestId('run-active-skills').textContent ?? '';
    expect(skills).toContain('ornek-skill');
    expect(skills).not.toContain('genel-kurallar');
    // A skill given to this run alone is listed too, marked as such.
    const scoped = bar.querySelector('[data-scope="run"]');
    expect(scoped?.textContent).toContain('kosu-skill');
    expect(scoped?.textContent).toContain(t('run.status.runSkill'));
    expect(bar.querySelectorAll('[data-scope="run"]')).toHaveLength(1);
    expect(within(bar).getByTestId('run-task').textContent).toContain('Giriş sayfasını test et.');
    expect(within(bar).getByTestId('run-current-case').textContent).toContain(
      'Geçerli bilgilerle giriş',
    );
    expect(within(bar).getByTestId('run-current-step').textContent).toContain(
      'Giriş düğmesine tıkla',
    );
    expect(within(bar).getByTestId('run-duration').textContent).toMatch(/\d+ (sn|dk|sa|g)/);
  });

  it('K-466: a run that waits for its second platform says so in the server’s words, while it is live', async () => {
    const message =
      'Testin iPhone bölümü sırada: Ayşe Mac üzerinde iPhone’da başka bir testin sürüyor.';
    const queue = { ahead: 0, running: 1, limit: 1, since: '2027-01-01T05:00:00.000Z', message };
    mockRunReads({
      details: [
        testRunDetail({ queue }),
        // Not this one's any more: the line is the conversation's.
        testRunDetail({ run: finishedRun('run-2'), queue }),
        testRunDetail({ run: testRun('run-3') }),
      ],
    });
    const { router } = await mount('run-1');
    const line = await screen.findByTestId('run-waits');
    expect(line.textContent).toBe(message);
    expect(line.getAttribute('role')).toBe('status');
    for (const runId of ['run-2', 'run-3']) {
      await router.navigate({ to: '/runs/$runId', params: { runId } });
      await waitFor(() => expect(screen.getByTestId('run-page').dataset.runId).toBe(runId));
      expect(screen.queryByTestId('run-waits')).toBeNull();
    }
  });

  it('shows no percentage for an agent run and a measured one for a replay', async () => {
    const counts = runCounts({ total: 4, passed: 1, open: 3 });
    mockRunReads({
      details: [
        testRunDetail({ run: testRun('run-1', { counts }) }),
        testRunDetail({
          run: testRun('run-2', { mode: 'replay', rerunOf: 'run-1', counts, agents: [] }),
        }),
      ],
    });
    const first = await mount('run-1');
    const progress = await screen.findByTestId('run-progress');
    expect(progress.textContent).toContain(t('run.status.progressOpen', { done: 1, open: 3 }));
    expect(screen.queryByTestId('run-percent')).toBeNull();
    expect(progress.textContent).not.toContain('%');

    await first.router.navigate({ to: '/runs/$runId', params: { runId: 'run-2' } });
    await waitFor(() =>
      expect(screen.getByTestId('run-percent').textContent).toBe(
        t('run.status.progressPercent', { percent: 25 }),
      ),
    );
    expect(screen.getByTestId('run-source').getAttribute('href')).toBe('/runs/run-1');
  });

  it('names a pending pause apart from "paused"', async () => {
    mockRunReads({ details: [testRunDetail({ run: testRun('run-1', { pausePending: true }) })] });
    await mount();
    const bar = await screen.findByTestId('run-status-bar');
    expect(within(bar).getByTestId('run-state').textContent).toBe(t('run.state.pausePending'));
    expect(within(bar).getByTestId('run-state').textContent).not.toBe(t('run.state.paused'));
    expect(screen.getByTestId('run-pause-pending').textContent).toBe(
      t('run.status.pausePendingNote'),
    );
    // The pending pause can be withdrawn with resume; pause itself is not offered twice.
    expect(screen.getByTestId('run-resume').textContent).toBe(t('run.controls.cancelPause'));
    expect((screen.getByTestId('run-pause') as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps lifecycle and result apart on an ended run, and never calls a broken run passed (S12)', async () => {
    mockRunReads({
      details: [
        testRunDetail({
          run: testRun('run-1', {
            state: 'failed',
            stateReason: 'Ortam yanıt vermiyor: http://127.0.0.1:8895',
            result: null,
            counts: runCounts({ total: 1, blocked: 1 }),
            currentAgentId: null,
            currentCaseId: null,
            currentStep: null,
            finishedAt: '2026-12-19T10:00:05.000Z',
            durationMs: 4000,
          }),
          cases: [finishedCase('case-1', 'blocked', { resultReason: 'Ortama ulaşılamadı' })],
        }),
      ],
    });
    await mount();
    const bar = await screen.findByTestId('run-status-bar');
    expect(within(bar).getByTestId('run-state').textContent).toBe(t('run.state.failed'));
    expect(within(bar).getByTestId('run-result').getAttribute('data-result')).toBe('none');
    expect(within(bar).getByTestId('run-state-reason').textContent).toContain(
      'Ortam yanıt vermiyor',
    );
    const page = screen.getByTestId('run-page');
    expect(page.textContent).not.toContain(t('run.result.passed'));
    expect(
      within(screen.getByTestId('run-case-case-1')).getByTestId('case-status').textContent,
    ).toBe(t('run.result.blocked'));
    // Ended: no pause / resume / stop.
    expect(screen.queryByTestId('run-controls')).toBeNull();
  });

  it('#504: says an agent’s own verdict is the agent’s, with its notes, and a derived one is verified', async () => {
    const notes = 'Skill kararı: GEÇTİ — üç senaryo geçti.';
    mockRunReads({
      details: [
        testRunDetail({
          run: finishedRun('run-1', 'passed', {
            verdictSource: 'agent',
            agentVerdict: { verdict: 'passed', notes, evidenceRefs: [] },
          }),
          cases: [finishedCase('case-1', 'passed')],
        }),
      ],
    });
    await mount();
    const bar = await screen.findByTestId('run-status-bar');
    expect(within(bar).getByTestId('verdict-source').textContent).toBe('Ajan kararı (skill)');
    expect(within(bar).getByTestId('run-state-hint').textContent).toContain(
      t('run.resultHint.agent'),
    );
    expect(within(bar).getByTestId('run-state-hint').textContent).not.toContain(
      t('run.resultHint.derived'),
    );
    const summary = screen.getByTestId('run-summary');
    expect(within(summary).getByTestId('verdict-source').getAttribute('data-source')).toBe('agent');
    expect(within(summary).getByTestId('agent-verdict-notes').textContent).toBe(notes);
  });

  it('#504: a server-derived result is labelled verified', async () => {
    mockRunReads({
      details: [
        testRunDetail({
          run: finishedRun('run-1', 'failed', { verdictSource: 'engine' }),
          cases: [finishedCase('case-1', 'failed')],
        }),
      ],
    });
    await mount();
    const bar = await screen.findByTestId('run-status-bar');
    expect(within(bar).getByTestId('verdict-source').textContent).toBe(
      t('run.verdictSource.engine'),
    );
    expect(screen.queryByTestId('agent-verdict')).toBeNull();
  });

  it('K-390 (item 12): a partial run with nothing failed is "Kısmen geçti" in the bar and the summary', async () => {
    const partial = (counts: Parameters<typeof runCounts>[0]) =>
      testRunDetail({
        run: finishedRun('run-1', 'inconclusive', {
          counts: runCounts(counts),
          verdictSource: 'agent',
          agentVerdict: { verdict: 'partial', notes: null, evidenceRefs: [] },
        }),
        cases: [finishedCase('case-1', 'passed'), finishedCase('case-2', 'blocked')],
      });
    mockRunReads({ details: [partial({ total: 2, passed: 1, blocked: 1 })] });
    await mount();
    await screen.findByTestId('run-status-bar');
    expect(barResult().textContent).toBe('Kısmen geçti');
    // The record's result is what it was.
    expect(barResult().getAttribute('data-result')).toBe('inconclusive');
    const summary = within(screen.getByTestId('run-summary-result')).getByTestId('run-result');
    expect(summary.textContent).toBe('Kısmen geçti');
    expect(screen.getByTestId('agent-verdict').textContent).toContain('Kısmen geçti');
    expect(screen.getByTestId('run-summary-result').textContent).not.toContain(
      t('run.result.inconclusive'),
    );
    cleanup();
    resetRunTests();
    online();

    // A failed test: the recorded result's own name, as before.
    mockRunReads({ details: [partial({ total: 2, passed: 1, failed: 1 })] });
    await mount();
    await screen.findByTestId('run-status-bar');
    expect(barResult().textContent).toBe(t('run.result.inconclusive'));
    expect(screen.getByTestId('agent-verdict').textContent).toContain(
      t('run.verdictSource.value.partial'),
    );
  });
});

describe('/runs/$runId — controls', () => {
  it('pauses, shows the answered state, then resumes (S7)', async () => {
    const reads = mockRunReads({ details: [testRunDetail()] });
    const pause = vi.spyOn(testRunsApi, 'pause').mockImplementation(async () => {
      const run = testRun('run-1', { state: 'paused' });
      reads.details.set('run-1', testRunDetail({ run }));
      return { run };
    });
    const resume = vi.spyOn(testRunsApi, 'resume').mockImplementation(async () => {
      const run = testRun('run-1');
      reads.details.set('run-1', testRunDetail({ run }));
      return { run };
    });
    const { user } = await mount();
    expect(screen.queryByTestId('run-resume')).toBeNull();
    await user.click(await screen.findByTestId('run-pause'));
    expect(pause).toHaveBeenCalledWith('run-1');
    await waitFor(() => expect(barState().textContent).toBe(t('run.state.paused')));
    expect(screen.queryByTestId('run-pause')).toBeNull();

    await user.click(screen.getByTestId('run-resume'));
    expect(resume).toHaveBeenCalledWith('run-1');
    await waitFor(() => expect(barState().textContent).toBe(t('run.state.running')));
  });

  it('does not offer pause while preparing and says why', async () => {
    mockRunReads({
      details: [testRunDetail({ run: testRun('run-1', { state: 'preparing' }), cases: [] })],
    });
    const pause = vi.spyOn(testRunsApi, 'pause');
    const { user } = await mount();
    const button = (await screen.findByTestId('run-pause')) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByTestId('run-pause-reason').textContent).toBe(
      t('run.controls.pauseReason.preparing'),
    );
    expect(button.getAttribute('aria-describedby')).toBe(screen.getByTestId('run-pause-reason').id);
    await user.click(button);
    expect(pause).not.toHaveBeenCalled();
    // Stop stays available.
    expect((screen.getByTestId('run-stop') as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows a 409 with the server reason as a refusal, not as a system error', async () => {
    mockRunReads({ details: [testRunDetail()] });
    vi.spyOn(testRunsApi, 'pause').mockRejectedValue(refusal('Koşu şu an duraklatılamaz'));
    const { user } = await mount();
    await user.click(await screen.findByTestId('run-pause'));
    const error = await screen.findByTestId('run-control-error');
    expect(error.getAttribute('data-refused')).toBe('true');
    expect(error.textContent).toContain('Koşu şu an duraklatılamaz');
  });

  it('stops only after an in-page confirmation; cancel sends nothing (S8)', async () => {
    const reads = mockRunReads({ details: [testRunDetail()] });
    const stop = vi.spyOn(testRunsApi, 'stop').mockImplementation(async () => {
      const run = testRun('run-1', {
        state: 'cancelled',
        counts: runCounts({ total: 1, cancelled: 1 }),
        currentAgentId: null,
        currentCaseId: null,
        currentStep: null,
        finishedAt: '2026-12-19T10:00:20.000Z',
        durationMs: 19_000,
      });
      reads.details.set(
        'run-1',
        testRunDetail({ run, cases: [finishedCase('case-1', 'cancelled')] }),
      );
      return { run };
    });
    const { user } = await mount();
    await user.click(await screen.findByTestId('run-stop'));
    const confirm = await screen.findByTestId('run-stop-confirm');
    expect(confirm.getAttribute('role')).toBe('alertdialog');
    expect(stop).not.toHaveBeenCalled();
    // Focus starts on the safe choice.
    expect(document.activeElement).toBe(screen.getByTestId('run-stop-confirm-cancel'));
    await user.click(screen.getByTestId('run-stop-confirm-cancel'));
    expect(screen.queryByTestId('run-stop-confirm')).toBeNull();
    expect(stop).not.toHaveBeenCalled();

    await user.click(screen.getByTestId('run-stop'));
    await user.click(await screen.findByTestId('run-stop-confirm-accept'));
    expect(stop).toHaveBeenCalledWith('run-1');
    await waitFor(() => expect(barState().textContent).toBe(t('run.state.cancelled')));
    expect(screen.queryByTestId('run-controls')).toBeNull();
    expect(barResult().getAttribute('data-result')).toBe('none');
  });

  it('offers the open question of a waiting run', async () => {
    // A question of text and choices: no card on the run screen, the panel shows it.
    vi.spyOn(questionsApi, 'get').mockResolvedValue(agentQuestion('q-1'));
    mockRunReads({
      details: [
        testRunDetail({
          run: testRun('run-1', { state: 'waiting_for_input' }),
          questionId: 'q-1',
        }),
      ],
    });
    const { user } = await mount();
    const notice = await screen.findByTestId('run-question');
    expect(notice.textContent).toContain(t('run.question.waiting'));
    expect(screen.getByTestId('run-pause-reason').textContent).toBe(
      t('run.controls.pauseReason.waiting_for_input'),
    );
    expect(screen.getByTestId('run-question-chat').getAttribute('href')).toBe('/c/c1');
    await user.click(screen.getByTestId('run-question-open'));
    expect(panels().at(-1)).toMatchObject({
      kind: 'user_input_request',
      target: { questionId: 'q-1' },
    });
    expect(questionsApi.get).toHaveBeenCalledWith('q-1');
    expect(screen.queryByTestId('run-question-card')).toBeNull();
  });

  it('answers a pending secret input on the run screen itself, with the secret card', async () => {
    const question = secretQuestion('q-secret');
    vi.spyOn(questionsApi, 'get').mockResolvedValue(question);
    const answer = vi.spyOn(questionsApi, 'answer').mockResolvedValue({
      question: { ...question, status: 'answered' },
      userMessageId: 'm2',
      assistantMessageId: 'm3',
    });
    mockRunReads({
      details: [
        testRunDetail({
          run: testRun('run-1', { state: 'waiting_for_input' }),
          questionId: 'q-secret',
        }),
      ],
    });
    const { user } = await mount();
    const card = await screen.findByTestId('run-question-card');
    expect(card.getAttribute('data-question-id')).toBe('q-secret');
    // Who asks is named above the card, and the text inside is marked as the agent's.
    expect(within(card).getByTestId('run-question-agent').textContent).toBe(
      t('questions.titleFrom', { agent: 'ornek-ui-ajani' }),
    );
    expect(card.textContent).toContain(t('questions.environment.agentText'));
    // Where the value goes: the stored environment of THIS run.
    await waitFor(() =>
      expect(within(card).getByTestId('secret-destination').textContent).toBe(
        t('questions.secret.destinationRun', { url: 'http://127.0.0.1:8895' }),
      ),
    );
    const input = within(card).getByTestId('secret-input') as HTMLInputElement;
    expect(input.type).toBe('password');
    expect(input.value).toBe('');

    await user.type(input, 'cok-gizli-deger');
    await user.click(within(card).getByTestId('question-answer'));
    await waitFor(() => expect(answer).toHaveBeenCalledTimes(1));
    expect(answer.mock.calls[0]![0]).toBe('q-secret');
    expect(JSON.stringify(answer.mock.calls[0]![1])).toContain('cok-gizli-deger');
    // Answered: the card leaves the run screen, and the value is nowhere in the document.
    await waitFor(() => expect(screen.queryByTestId('run-question-card')).toBeNull());
    expect(document.body.innerHTML).not.toContain('cok-gizli-deger');
  });
});

describe('/runs/$runId — workspace panels', () => {
  it('opens the run`s panels with target { runId } and isolates two runs (S11)', async () => {
    mockRunReads({
      details: [
        testRunDetail({ run: testRun('run-1') }),
        testRunDetail({ run: testRun('run-2', { title: 'İkinci koşu' }) }),
      ],
    });
    const { router, user } = await mount('run-1');
    await screen.findByTestId('run-status-bar');
    expect(panels().map((panel) => panel.kind)).toEqual([...RUN_PANEL_KINDS]);
    expect(panels().every((panel) => panel.target.runId === 'run-1')).toBe(true);

    await user.click(screen.getByTestId('run-open-execution_timeline'));
    expect(runWorkspace.getState().layout.activePanelId).toBe('execution-timeline');

    await router.navigate({ to: '/runs/$runId', params: { runId: 'run-2' } });
    await waitFor(() => expect(screen.getByTestId('run-title').textContent).toBe('İkinci koşu'));
    expect(panels().map((panel) => panel.target.runId)).toEqual(RUN_PANEL_KINDS.map(() => 'run-2'));
  });

  it('points the evidence viewer at the evidence, test and step the address names', async () => {
    mockRunReads({ details: [testRunDetail({ run: testRun('run-1') })] });
    await mountRuns('/runs/run-1#evidence=ev-9&case=case-2&step=step-4');
    await screen.findByTestId('run-status-bar');
    const viewer = () => panels().find((panel) => panel.kind === 'evidence_viewer');
    await waitFor(() =>
      expect(viewer()?.target).toEqual({
        runId: 'run-1',
        evidenceId: 'ev-9',
        caseId: 'case-2',
        stepId: 'step-4',
      }),
    );
    expect(runWorkspace.getState().layout.activePanelId).toBe(viewer()!.id);
    // Still one panel of each kind, all of this run.
    expect(panels().map((panel) => panel.kind)).toEqual([...RUN_PANEL_KINDS]);
  });

  it('opens the same evidence again after a reload: the address is the source', async () => {
    mockRunReads({ details: [testRunDetail({ run: testRun('run-1') })] });
    await mountRuns('/runs/run-1#evidence=ev-9&case=case-2');
    await screen.findByTestId('run-status-bar');
    // A reload: the page is gone and so is the workspace it held in memory.
    cleanup();
    runWorkspace.getState().reset();
    await mountRuns('/runs/run-1#evidence=ev-9&case=case-2');
    await screen.findByTestId('run-status-bar');
    await waitFor(() =>
      expect(panels().find((panel) => panel.kind === 'evidence_viewer')?.target).toEqual({
        runId: 'run-1',
        evidenceId: 'ev-9',
        caseId: 'case-2',
      }),
    );
  });

  it('ignores an address fragment that names no usable evidence id', async () => {
    mockRunReads({ details: [testRunDetail({ run: testRun('run-1') })] });
    await mountRuns(`/runs/run-1#evidence=${'x'.repeat(200)}&case=case-2`);
    await screen.findByTestId('run-status-bar');
    expect(panels().every((panel) => panel.target.evidenceId === undefined)).toBe(true);
    expect(runWorkspace.getState().layout.activePanelId).toBe('live-browser');
  });

  it('has no panels for a run that does not exist', async () => {
    mockRunReads({ details: [] });
    await mount('yok');
    expect(await screen.findByTestId('run-missing')).toBeTruthy();
    expect(screen.getByText(t('run.missingBody', { id: 'yok' }))).toBeTruthy();
    await waitFor(() => expect(panels()).toEqual([]));
  });
});

describe('/runs/$runId — instructions', () => {
  it('sends an instruction to a live run and lists the earlier ones with their state', async () => {
    const reads = mockRunReads({
      details: [testRunDetail()],
      instructions: [
        runInstruction('ins-1', { status: 'delivered', deliveredAt: '2026-12-19T10:00:12.000Z' }),
      ],
    });
    const instruct = vi.spyOn(testRunsApi, 'instruct').mockImplementation(async (_id, text) => {
      const created = runInstruction('ins-2', { text });
      reads.instructions.mockResolvedValue({
        items: [runInstruction('ins-1', { status: 'delivered' }), created],
      });
      return created;
    });
    const { user } = await mount();
    const first = await screen.findByTestId('run-instruction-ins-1');
    expect(first.getAttribute('data-status')).toBe('delivered');
    expect(first.textContent).toContain(t('run.instructions.status.delivered'));
    // What cannot be changed mid-run is said before anything is sent.
    expect(screen.getByTestId('run-instruction-unsupported').textContent).toBe(
      t('run.instructions.unsupported'),
    );

    const send = screen.getByTestId('run-instruction-send') as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    await user.type(screen.getByTestId('run-instruction-input'), '  API denetimini de ekle  ');
    await user.click(send);
    expect(instruct).toHaveBeenCalledWith('run-1', 'API denetimini de ekle');
    const second = await screen.findByTestId('run-instruction-ins-2');
    expect(second.getAttribute('data-status')).toBe('queued');
    expect((screen.getByTestId('run-instruction-input') as HTMLTextAreaElement).value).toBe('');
  });

  it('shows the reason instead of the form on a live replay run (the server answers 409 to every instruction)', async () => {
    mockRunReads({
      details: [
        testRunDetail({ run: testRun('run-1', { mode: 'replay', rerunOf: 'run-0', agents: [] }) }),
      ],
    });
    const instruct = vi.spyOn(testRunsApi, 'instruct');
    await mount();
    const reason = await screen.findByTestId('run-instruction-replay');
    expect(reason.textContent).toContain(t('run.instructions.replay'));
    expect(screen.queryByTestId('run-instruction-input')).toBeNull();
    expect(screen.queryByTestId('run-instruction-send')).toBeNull();
    // Not "the run ended": it is live, it just has no agent to read an instruction.
    expect(screen.queryByTestId('run-instruction-ended')).toBeNull();
    expect(instruct).not.toHaveBeenCalled();
  });

  it('takes no instruction for an ended run', async () => {
    mockRunReads({ details: [testRunDetail({ run: finishedRun('run-1') })] });
    await mount();
    expect(await screen.findByTestId('run-instruction-ended')).toBeTruthy();
    expect(screen.queryByTestId('run-instruction-input')).toBeNull();
    expect(await screen.findByTestId('run-instructions-empty')).toBeTruthy();
  });

  it('shows a refused instruction with the server reason and keeps the text', async () => {
    mockRunReads({ details: [testRunDetail()] });
    vi.spyOn(testRunsApi, 'instruct').mockRejectedValue(refusal('Koşu sona ermiş'));
    const { user } = await mount();
    await user.type(await screen.findByTestId('run-instruction-input'), 'Bu testi atla');
    await user.click(screen.getByTestId('run-instruction-send'));
    const error = await screen.findByTestId('run-instruction-error');
    expect(error.getAttribute('data-refused')).toBe('true');
    expect(error.textContent).toContain('Koşu sona ermiş');
    // The text is kept so it is not lost.
    expect((screen.getByTestId('run-instruction-input') as HTMLTextAreaElement).value).toBe(
      'Bu testi atla',
    );
  });
});

describe('/runs/$runId — rerun', () => {
  const ended = () =>
    testRunDetail({
      run: finishedRun('run-1', 'failed', {
        counts: runCounts({ total: 3, passed: 1, failed: 1, error: 1 }),
      }),
      cases: [
        finishedCase('case-1', 'passed'),
        finishedCase('case-2', 'failed', { index: 1, title: 'Hatalı parola' }),
        finishedCase('case-3', 'error', { index: 2, title: 'Zaman aşımı' }),
      ],
    });

  it('is not offered while the run is live; in-place step retry is "not yet"', async () => {
    mockRunReads({ details: [testRunDetail()] });
    await mount();
    expect(await screen.findByTestId('run-rerun-not-ended')).toBeTruthy();
    expect(screen.getByTestId('run-retry-step').textContent).toBe(
      t('run.controls.retryStepUnavailable'),
    );
    expect(screen.queryByTestId('run-rerun-start')).toBeNull();
    expect(screen.queryByTestId('run-case-rerun')).toBeNull();
  });

  it('reruns everything, or the failed tests by their ids, and links to the new run', async () => {
    mockRunReads({ details: [ended()] });
    const rerun = vi.spyOn(testRunsApi, 'rerun').mockResolvedValue({
      run: testRun('run-9', { mode: 'replay', rerunOf: 'run-1', state: 'preparing' }),
    });
    const { user } = await mount();
    await user.click(await screen.findByTestId('run-rerun-start'));
    expect(rerun).toHaveBeenLastCalledWith('run-1', {
      scope: 'all',
      allowSideEffects: false,
      clientRequestId: expect.any(String),
    });
    expect((await screen.findByTestId('run-rerun-open')).getAttribute('href')).toBe('/runs/run-9');

    await user.click(screen.getByTestId('run-rerun-scope-failed'));
    await user.click(screen.getByTestId('run-rerun-side-effects'));
    await user.click(screen.getByTestId('run-rerun-start'));
    expect(rerun).toHaveBeenLastCalledWith('run-1', {
      scope: 'failed',
      caseIds: ['case-2', 'case-3'],
      allowSideEffects: true,
      clientRequestId: expect.any(String),
    });
    // #160: every answered request ends its key; a new press is a new request.
    const ids = rerun.mock.calls.map((call) => call[1]?.clientRequestId);
    expect(new Set(ids).size).toBe(2);
  });

  it('#160: repeats a request whose answer was lost under the same key, and shows a live rerun instead of a 409 error', async () => {
    mockRunReads({ details: [ended()] });
    const rerun = vi
      .spyOn(testRunsApi, 'rerun')
      .mockRejectedValueOnce(new ApiClientError('network', 'fetch failed'))
      .mockRejectedValueOnce(
        new ApiClientError('api', 'Bu koşunun yeniden yürütmesi hâlâ sürüyor', {
          status: 409,
          code: 'conflict',
        }),
      );
    const list = vi.spyOn(runListApi, 'list').mockResolvedValue({
      items: [testRun('run-7', { rerunOf: 'run-1', state: 'running' })],
    });
    const { user } = await mount();
    await user.click(await screen.findByTestId('run-rerun-start'));
    expect(await screen.findByTestId('run-rerun-error')).toBeTruthy();
    await user.click(screen.getByTestId('run-rerun-start'));
    const [first, second] = rerun.mock.calls.map((call) => call[1]?.clientRequestId);
    expect(first).toEqual(expect.any(String));
    expect(second).toBe(first);
    expect(list).toHaveBeenCalledWith({ rerunOf: 'run-1', phase: 'live', limit: '1' });
    const live = await screen.findByTestId('run-rerun-live');
    expect(live.textContent).toContain(t('run.rerun.alreadyLive'));
    expect(screen.getByTestId('run-rerun-live-open').getAttribute('href')).toBe('/runs/run-7');
    expect(screen.queryByTestId('run-rerun-error')).toBeNull();
  });

  it('reruns one test from its row', async () => {
    mockRunReads({ details: [ended()] });
    const rerun = vi.spyOn(testRunsApi, 'rerun').mockResolvedValue({
      run: testRun('run-9', { mode: 'replay', rerunOf: 'run-1' }),
    });
    const { user } = await mount();
    const row = await screen.findByTestId('run-case-case-2');
    await user.click(within(row).getByTestId('run-case-rerun'));
    expect(rerun).toHaveBeenCalledWith('run-1', {
      caseIds: ['case-2'],
      clientRequestId: expect.any(String),
    });
    expect((await screen.findByTestId('run-rerun-started')).textContent).toContain(
      t('run.rerun.caseStarted', { title: 'Hatalı parola' }),
    );
  });

  it('shows a credential test of a replay as blocked with its reason, not as an error', async () => {
    const reason = 'Parola alanı kayıtta maskeli; değer olmadan yinelenemez';
    mockRunReads({
      details: [
        testRunDetail({
          run: finishedRun('run-9', 'blocked', {
            mode: 'replay',
            rerunOf: 'run-1',
            agents: [],
            counts: runCounts({ total: 1, blocked: 1 }),
          }),
          cases: [finishedCase('case-1', 'blocked', { runId: 'run-9', resultReason: reason })],
        }),
      ],
    });
    await mount('run-9');
    const notice = await screen.findByTestId('run-replay-blocked');
    // A note, not an alert: nothing failed.
    expect(notice.getAttribute('role')).toBe('note');
    expect(notice.getAttribute('data-tone')).toBe('info');
    expect(notice.textContent).toContain(t('run.rerun.blockedTitle', { count: 1 }));
    const row = screen.getByTestId('run-case-case-1');
    expect(within(row).getByTestId('case-status').textContent).toBe(t('run.result.blocked'));
    expect(within(row).getByTestId('run-case-reason').textContent).toContain(reason);
    expect(screen.getByTestId('run-rerun-blocked-hint').textContent).toBe(
      t('run.rerun.blockedHint'),
    );
    expect(screen.queryByTestId('run-rerun-error')).toBeNull();
  });
});

describe('/runs/$runId — retracting a failed test', () => {
  const REASON = 'Beklenen değer test verisinden tahmin edilmişti; ürün doğru davranıyor.';
  const failedCase = finishedCase('case-2', 'failed', { index: 1, title: 'Hatalı parola' });
  const withFailure = (run = finishedRun('run-1', 'failed')) =>
    testRunDetail({ run, cases: [finishedCase('case-1', 'passed'), failedCase] });
  const retracted = finishedCase('case-2', 'inconclusive', {
    index: 1,
    title: 'Hatalı parola',
    resultReason: `Geri çekildi: ${REASON}`,
    verification: {
      attempts: 2,
      failures: 2,
      reproducibility: 'consistent',
      classification: 'test_error',
      note: 'Test geri çekildi.',
      verifiedAt: '2026-01-05T10:00:40.000Z',
    },
  });

  it('is offered only for a finished, failed test — on a live run too', async () => {
    mockRunReads({
      details: [
        testRunDetail({
          run: testRun('run-1'),
          cases: [finishedCase('case-1', 'passed'), failedCase, testCase('case-3', { index: 2 })],
        }),
      ],
    });
    await mount();
    const row = await screen.findByTestId('run-case-case-2');
    expect(within(row).getByTestId('run-case-retract').textContent).toBe(t('run.cases.retract'));
    expect(
      within(screen.getByTestId('run-case-case-1')).queryByTestId('run-case-retract'),
    ).toBeNull();
    expect(
      within(screen.getByTestId('run-case-case-3')).queryByTestId('run-case-retract'),
    ).toBeNull();
  });

  it('asks in place with a reason of 20..1000 characters, says what is kept, and sends it once', async () => {
    const reads = mockRunReads({ details: [withFailure()] });
    const after = finishedRun('run-1', 'inconclusive');
    const retract = vi.spyOn(testRunsApi, 'retract').mockImplementation(async () => {
      reads.details.set(
        'run-1',
        testRunDetail({ run: after, cases: [finishedCase('case-1', 'passed'), retracted] }),
      );
      return { run: after, case: retracted };
    });
    const { user } = await mount();
    const row = await screen.findByTestId('run-case-case-2');
    await user.click(within(row).getByTestId('run-case-retract'));
    const form = within(row).getByTestId('run-case-retract-form');
    expect(within(form).getByTestId('run-case-retract-note').textContent).toContain(
      'Kanıt ve doğrulamalar silinmez',
    );
    const confirm = within(form).getByTestId('run-case-retract-confirm') as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(within(form).getByTestId('run-case-retract-count').textContent).toBe('0 / 1000');

    // Too short (spaces do not count): still refused in the page, with how much is missing.
    await user.type(within(form).getByTestId('run-case-retract-reason'), '  kısa gerekçe   ');
    expect(within(form).getByTestId('run-case-retract-count').textContent).toBe('12 / 1000');
    expect(within(form).getByTestId('run-case-retract-hint').textContent).toBe(
      t('run.cases.retractTooShort', { min: 20, left: 8 }),
    );
    expect(confirm.disabled).toBe(true);
    expect(retract).not.toHaveBeenCalled();

    await user.clear(within(form).getByTestId('run-case-retract-reason'));
    await user.type(within(form).getByTestId('run-case-retract-reason'), `  ${REASON} `);
    expect(within(form).getByTestId('run-case-retract-hint').textContent).toBe('');
    expect(confirm.disabled).toBe(false);
    await user.click(confirm);
    expect(retract).toHaveBeenCalledTimes(1);
    expect(retract).toHaveBeenCalledWith('run-1', 'case-2', REASON);

    // The row is the server's test afterwards: inconclusive, with the reason; no second offer.
    await waitFor(() =>
      expect(screen.getByTestId('run-case-case-2').getAttribute('data-result')).toBe(
        'inconclusive',
      ),
    );
    const shown = screen.getByTestId('run-case-case-2');
    expect(within(shown).getByTestId('run-case-reason').textContent).toContain(
      `Geri çekildi: ${REASON}`,
    );
    expect(within(shown).getByTestId('run-case-verification').textContent).toContain(
      t('matrix.verification.test_error'),
    );
    expect(within(shown).queryByTestId('run-case-retract')).toBeNull();
    expect(within(shown).queryByTestId('run-case-retract-form')).toBeNull();
  });

  it('cancel sends nothing and closes the form', async () => {
    mockRunReads({ details: [withFailure()] });
    const retract = vi.spyOn(testRunsApi, 'retract');
    const { user } = await mount();
    const row = await screen.findByTestId('run-case-case-2');
    await user.click(within(row).getByTestId('run-case-retract'));
    await user.type(within(row).getByTestId('run-case-retract-reason'), REASON);
    await user.click(within(row).getByTestId('run-case-retract-cancel'));
    expect(within(row).queryByTestId('run-case-retract-form')).toBeNull();
    expect(retract).not.toHaveBeenCalled();
  });

  it('shows a 409 with the server reason and keeps the text', async () => {
    mockRunReads({ details: [withFailure()] });
    vi.spyOn(testRunsApi, 'retract').mockRejectedValue(
      refusal('Yalnız sonucu "failed" olan bitmiş test geri çekilebilir'),
    );
    const { user } = await mount();
    const row = await screen.findByTestId('run-case-case-2');
    await user.click(within(row).getByTestId('run-case-retract'));
    await user.type(within(row).getByTestId('run-case-retract-reason'), REASON);
    await user.click(within(row).getByTestId('run-case-retract-confirm'));
    const error = await within(row).findByTestId('run-case-retract-error');
    expect(error.textContent).toContain('Yalnız sonucu "failed" olan bitmiş test geri çekilebilir');
    expect((within(row).getByTestId('run-case-retract-reason') as HTMLTextAreaElement).value).toBe(
      REASON,
    );
  });
});

describe('/runs/$runId — summary', () => {
  it('counts tests by result, measured assertions apart from AI judgements, evidence, and links failures', async () => {
    mockRunReads({
      details: [
        testRunDetail({
          run: finishedRun('run-1', 'failed', {
            counts: runCounts({ total: 3, passed: 2, failed: 1 }),
          }),
          cases: [
            finishedCase('case-1', 'passed'),
            finishedCase('case-2', 'failed', { index: 1, title: 'Hatalı parola' }),
            finishedCase('case-3', 'passed', { index: 2, title: 'Çıkış' }),
          ],
        }),
      ],
      assertions: [
        assertion('as-1'),
        assertion('as-2', {
          caseId: 'case-2',
          status: 'failed',
          description: 'Hata iletisi görünür',
          failureReason: 'Öğe bulunamadı',
          evidenceIds: ['ev-2'],
        }),
        aiJudgement('as-ai', { status: 'passed' }),
      ],
      evidence: [
        evidence('ev-1'),
        evidence('ev-2'),
        evidence('ev-3', 'trace', { sensitive: true }),
      ],
    });
    const { user } = await mount();
    const summary = await screen.findByTestId('run-summary');
    // Lifecycle and result are two separate statements.
    expect(within(summary).getByTestId('run-summary-lifecycle').textContent).toContain(
      t('run.state.completed'),
    );
    expect(
      within(within(summary).getByTestId('run-summary-result')).getByTestId('run-result')
        .textContent,
    ).toBe(t('run.result.failed'));

    const counts = within(summary).getByTestId('run-summary-counts');
    expect(counts.querySelector('[data-count="total"]')?.textContent).toContain('3');
    expect(counts.querySelector('[data-count="failed"]')?.textContent).toContain('1');
    expect(counts.querySelector('[data-count="passed"]')?.textContent).toContain('2');
    expect(counts.querySelector('[data-count="blocked"]')).toBeNull();

    await waitFor(() =>
      expect(within(summary).getByTestId('run-summary-deterministic').textContent).toContain(
        `${t('run.summary.count.failed', { count: 1 })} · ${t('run.summary.count.passed', { count: 1 })}`,
      ),
    );
    const ai = within(summary).getByTestId('run-summary-ai');
    expect(ai.textContent).toContain(t('run.summary.count.passed', { count: 1 }));
    expect(ai.textContent).toContain(t('run.summary.aiHint'));

    await waitFor(() =>
      expect(within(summary).getByTestId('run-evidence-count').getAttribute('data-count')).toBe(
        '3',
      ),
    );
    expect(within(summary).getByTestId('run-evidence-sensitive').textContent).toBe(
      t('run.summary.evidenceSensitive', { count: 1 }),
    );
    // Steps, duration, environment and agents are the server's own summary of the run.
    const facts = within(summary).getByTestId('run-summary-facts');
    expect(facts.getAttribute('data-final')).toBe('true');
    expect(within(facts).getByTestId('run-summary-environment').textContent).toContain(
      'Pazar (yerel)',
    );
    expect(within(facts).getByTestId('run-summary-duration').textContent).toContain('42 sn');
    expect(within(facts).getByTestId('run-summary-steps').getAttribute('data-total')).toBe('0');

    const failed = within(summary).getByTestId('run-failed-assertion-as-2');
    expect(failed.textContent).toContain('Öğe bulunamadı');
    await user.click(within(failed).getByTestId('run-failed-assertion-open'));
    expect(panels().find((panel) => panel.kind === 'test_matrix')?.target).toEqual({
      runId: 'run-1',
      caseId: 'case-2',
    });
    await user.click(within(failed).getByTestId('run-failed-assertion-evidence'));
    expect(panels().find((panel) => panel.kind === 'evidence_viewer')?.target).toEqual({
      runId: 'run-1',
      evidenceId: 'ev-2',
    });
    expect(runWorkspace.getState().layout.activePanelId).toBe('evidence-viewer');
  });

  it('says the numbers are so far while the run is live, and invents nothing', async () => {
    mockRunReads({ details: [testRunDetail({ cases: [testCase()] })] });
    await mount();
    const summary = await screen.findByTestId('run-summary');
    expect(within(summary).getByTestId('run-summary-live').textContent).toBe(
      t('run.summary.liveNote'),
    );
    expect(await within(summary).findByTestId('run-summary-no-assertions')).toBeTruthy();
    expect(summary.textContent).toContain(t('run.summary.evidenceNone'));
    expect(summary.textContent).toContain(t('run.summary.none'));
    expect(summary.textContent).not.toContain(t('run.result.passed'));
  });
});

describe('/runs/$runId — reload and connection (S9)', () => {
  it('renders the server state again on a fresh mount, whatever it is', async () => {
    mockRunReads({
      details: [testRunDetail({ run: testRun('run-1', { state: 'paused' }) })],
    });
    await mount();
    await screen.findByTestId('run-status-bar');
    expect(barState().textContent).toBe(t('run.state.paused'));
    expect(screen.getByTestId('run-resume').textContent).toBe(t('run.controls.resume'));
  });

  it('says so when the server is unreachable and disables the controls', async () => {
    mockRunReads({ details: [testRunDetail()] });
    await mount();
    await screen.findByTestId('run-status-bar');
    useConnection.setState(initialConnectionState);
    expect(await screen.findByTestId('run-offline')).toBeTruthy();
    expect((screen.getByTestId('run-pause') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('run-stop') as HTMLButtonElement).disabled).toBe(true);
  });

  it('a run that could not be read again is not shown as live: notice, no pulse, no clock, no controls', async () => {
    const reads = mockRunReads({ details: [testRunDetail()] });
    const { user } = await mount();
    await screen.findByTestId('run-status-bar');
    expect(barState().querySelector('[class*="ds-pulse"]')).not.toBeNull();
    expect(screen.queryByTestId('run-stale')).toBeNull();

    // The run ended meanwhile, but the read that would say so fails (and so do its retries).
    reads.get.mockRejectedValue(new ApiClientError('http', 'HTTP 502', { status: 502 }));
    const before = reads.get.mock.calls.length;
    await act(() => queryClient.invalidateQueries({ queryKey: runKeys.detail('run-1') }));
    const stale = await screen.findByTestId('run-stale');
    expect(reads.get.mock.calls.length - before).toBe(1 + runReadRetry.retries);
    expect(stale.textContent).toContain(t('run.staleTitle'));
    expect(stale.textContent).toContain(t('run.staleBody'));
    // The last state that could be read is still shown, but nothing about it moves or acts.
    expect(barState().textContent).toBe(t('run.state.running'));
    expect(barState().querySelector('[class*="ds-pulse"]')).toBeNull();
    const clock = screen.getByTestId('run-duration').textContent;
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(screen.getByTestId('run-duration').textContent).toBe(clock);
    expect((screen.getByTestId('run-pause') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('run-stop') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('run-instruction-input') as HTMLTextAreaElement).disabled).toBe(
      true,
    );
    // The server is reachable: this is not the "unreachable" notice.
    expect(screen.queryByTestId('run-offline')).toBeNull();

    // "Yeniden dene" reads the run again; what the server says now replaces the old state.
    reads.get.mockResolvedValue(testRunDetail({ run: finishedRun('run-1') }));
    await user.click(screen.getByTestId('run-stale-retry'));
    await waitFor(() => expect(screen.queryByTestId('run-stale')).toBeNull());
    expect(barState().textContent).toBe(t('run.state.completed'));
    expect(screen.queryByTestId('run-stop')).toBeNull();
  });
});

describe('/runs/$runId — K-136', () => {
  it('a passed test that made up for a technical step failure says so, apart from a failure reason', async () => {
    const reason = '2 adım teknik hatayla bitti; sonraki başarılı doğrulama sonucu belirledi.';
    mockRunReads({
      details: [
        testRunDetail({
          run: finishedRun('run-1', 'passed', { counts: runCounts({ total: 2, passed: 2 }) }),
          cases: [
            finishedCase('case-1', 'passed', { index: 0, resultReason: reason }),
            finishedCase('case-2', 'passed', { index: 1, title: 'Temiz geçiş' }),
          ],
        }),
      ],
    });
    await mount();
    const row = await screen.findByTestId('run-case-case-1');
    const note = within(row).getByTestId('run-case-pass-note');
    expect(note.textContent).toContain(t('run.cases.passNote'));
    expect(note.textContent).toContain(reason);
    expect(within(row).queryByTestId('run-case-reason')).toBeNull();
    // A clean pass says nothing.
    const clean = screen.getByTestId('run-case-case-2');
    expect(within(clean).queryByTestId('run-case-pass-note')).toBeNull();
  });
  it.each(READ_FAILURES)(
    'tells a $name failure of the run the shared way (#211)',
    async (failure) => {
      const reads = mockRunReads({ details: [testRunDetail()] });
      reads.get.mockRejectedValue(failure.error());
      await mount();
      // A run the server does not know is "not found", never a failure.
      if (failure.name === '404') {
        expect(await screen.findByTestId('run-missing')).toBeTruthy();
        expect(screen.queryByTestId('run-error')).toBeNull();
        return;
      }
      const shown = await screen.findByTestId('run-error');
      expect(shown.textContent).toContain(t('run.loadError'));
      expect(shown.textContent).toContain(failure.summary);
      expect(shown.textContent).toContain(failure.detail);
    },
  );

  it.each(READ_FAILURES)(
    'tells a $name failure of the run panels the shared way (#211)',
    async (failure) => {
      const reads = mockRunReads({ details: [testRunDetail()] });
      reads.assertions.mockRejectedValue(failure.error());
      reads.summary.mockRejectedValue(failure.error());
      reads.instructions.mockRejectedValue(failure.error());
      vi.spyOn(testRunsApi, 'pause').mockRejectedValue(failure.error());
      const { user } = await mount();
      const summary = await screen.findByTestId('run-summary');
      await waitFor(() =>
        expect(summary.textContent).toContain(
          `${t('run.summary.assertionsError')} ${failure.summary}`,
        ),
      );
      await waitFor(() =>
        expect(summary.textContent).toContain(
          `${t('run.summary.evidenceError')} ${failure.summary}`,
        ),
      );
      expect((await screen.findByTestId('run-instructions-error')).textContent).toBe(
        `${t('run.instructions.loadError')} ${failure.summary}`,
      );
      await user.click(screen.getByTestId('run-pause'));
      const control = await screen.findByTestId('run-control-error');
      if (failure.name === '409') {
        expect(control.dataset.refused).toBe('true');
        expect(control.textContent).toContain(
          t('run.controls.refused', { reason: failure.detail }),
        );
        return;
      }
      expect(control.dataset.refused).toBe('false');
      expect(control.textContent).toContain(t('run.controls.failed'));
      expect(control.textContent).toContain(failure.summary);
      expect(control.textContent).toContain(failure.detail);
    },
  );
});
