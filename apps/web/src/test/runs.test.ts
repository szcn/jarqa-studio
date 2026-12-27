import { ConsoleContent, HttpExchangeContent, NetworkContent } from '@studio/contracts';
import { describe, expect, it } from 'vitest';
import {
  aiJudgement,
  assertion,
  consoleContent,
  defectReport,
  environment,
  environmentQuestion,
  evidence,
  EVIDENCE_TYPES,
  failedHttpExchangeContent,
  failureVerification,
  finishedCase,
  finishedRun,
  frameResponse,
  httpExchangeContent,
  httpStep,
  liveFrame,
  networkContent,
  runEvent,
  runInstruction,
  runStep,
  secretQuestion,
  testCase,
  testRun,
  testRunDetail,
} from './runs';

describe('run fixtures', () => {
  it('builds every fixture through its contract schema', () => {
    // Each factory parses with the contract; building them all is the check.
    expect(environment('e', { kind: 'production', allowWrites: false }).kind).toBe('production');
    expect(testRun().state).toBe('running');
    expect(finishedRun('r', 'failed')).toMatchObject({ state: 'completed', result: 'failed' });
    expect(finishedRun('r', 'failed').counts).toMatchObject({ total: 1, failed: 1, open: 0 });
    expect(testCase().result).toBeNull();
    expect(
      finishedCase('c', 'failed', { verification: failureVerification(), defect: defectReport() }),
    ).toMatchObject({ state: 'finished', result: 'failed' });
    expect(runStep().action?.type).toBe('browser');
    expect(httpStep().action?.type).toBe('http');
    expect(assertion().source).toBe('deterministic');
    expect(aiJudgement().source).toBe('ai_judgement');
    expect(runInstruction('i', { status: 'delivered' }).status).toBe('delivered');
    expect(liveFrame(3)).toMatchObject({ sequence: 3, sensitive: false });
    expect(testRunDetail({ frame: liveFrame() }).cases).toHaveLength(1);
    expect(
      runEvent({ type: 'run.created', payload: { runId: 'r', conversationId: null } }).type,
    ).toBe('run.created');
  });

  it('has evidence of every type, with the media type that type really has', () => {
    expect(EVIDENCE_TYPES).toHaveLength(10);
    for (const type of EVIDENCE_TYPES) expect(evidence('e', type).type).toBe(type);
    expect(evidence('e', 'screenshot').mediaType).toBe('image/png');
    expect(evidence('e', 'page_snapshot').mediaType).toBe('text/plain');
    expect(evidence('e', 'trace', { sensitive: true })).toMatchObject({
      mediaType: 'application/zip',
      sensitive: true,
    });
    expect(evidence('e', 'log', { missing: true }).missing).toBe(true);
  });

  it('has the three JSON evidence contents, valid against their schemas', () => {
    expect(HttpExchangeContent.parse(httpExchangeContent()).response?.status).toBe(200);
    expect(HttpExchangeContent.parse(failedHttpExchangeContent('blocked'))).toMatchObject({
      response: null,
      failure: { kind: 'blocked' },
    });
    expect(ConsoleContent.parse(consoleContent()).entries.map((entry) => entry.level)).toEqual([
      'error',
      'warning',
      'info',
    ]);
    expect(NetworkContent.parse(networkContent()).entries.map((entry) => entry.outcome)).toEqual([
      'ok',
      'http_error',
      'blocked',
    ]);
  });

  it('has a secret question and an environment approval, tied to what they are about', () => {
    const secret = secretQuestion();
    expect(secret.questions[0]).toMatchObject({ kind: 'secret', secretName: 'TEST_PAROLA' });
    expect(secret.testRunId).toBe('run-1');
    const approval = environmentQuestion('q', { wantsWrites: false });
    expect(approval.questions[0]).toMatchObject({
      kind: 'environment',
      environment: { baseUrl: 'http://127.0.0.1:8896', wantsWrites: false },
    });
  });

  it('answers a frame with the headers the server sends', async () => {
    const response = frameResponse(4, { sensitive: true });
    expect(response.headers.get('x-frame-sequence')).toBe('4');
    expect(response.headers.get('x-frame-sensitive')).toBe('1');
    expect((await response.blob()).size).toBeGreaterThan(0);
  });
});
