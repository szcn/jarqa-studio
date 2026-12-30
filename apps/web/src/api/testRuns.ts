import {
  AssertionListResponse,
  EvidenceListResponse,
  RetractCaseResponse,
  RunControlResponse,
  RunInstruction,
  RunInstructionListResponse,
  RunStepListResponse,
  RunSummary,
  TestRunDetailResponse,
  TestRunListResponse,
  type AssertionStatus,
  type EvidenceType,
  type RerunRequest,
  type RetractCaseRequest,
  type RunDevice,
  type RunInstructionRequest,
} from '@studio/contracts';
import type { z } from 'zod';
import { ApiClientError, createApiClient, type ApiClientOptions, type ReadOptions } from './client';
import { queryString, seg, write } from './request';

/**
 * Pause, resume and stop answer with the run as it is after the request. A stop cuts the
 * running browser action and HTTP request first, so it may take longer than a read.
 */
export const RUN_CONTROL_TIMEOUT_MS = 15_000;
/** A rerun validates the environment (DNS included) and opens a browser before it answers. */
export const RUN_RERUN_TIMEOUT_MS = 30_000;
/** A live frame is worth nothing late: a slow one is dropped and the next one is read. */
export const RUN_FRAME_TIMEOUT_MS = 4000;

export const FRAME_SEQUENCE_HEADER = 'x-frame-sequence';
export const FRAME_CAPTURED_AT_HEADER = 'x-frame-captured-at';
export const FRAME_SENSITIVE_HEADER = 'x-frame-sensitive';
export const FRAME_PLATFORM_HEADER = 'x-frame-platform';

export interface TestRunsApiOptions extends ApiClientOptions {
  controlTimeoutMs?: number;
  rerunTimeoutMs?: number;
  frameTimeoutMs?: number;
}

/** What a rerun sends; `scope` and `allowSideEffects` have server defaults. */
export type RerunInput = z.input<typeof RerunRequest>;

/** The newest live browser frame of a run: the JPEG and what its headers say about it. */
export interface LiveFrameImage {
  blob: Blob;
  /** The frame's own counter (`run.frame` payload `sequence`), not an event sequence. */
  sequence: number;
  /** ISO time the browser produced the frame; its age decides "live" or "not live". */
  capturedAt: string;
  /** A secret was typed in this browser session: the frame may show it. */
  sensitive: boolean;
  /** Which kind of device this is a picture of; null for a browser's. */
  platform: RunDevice['platform'] | null;
}

export type TestRunsApi = ReturnType<typeof createTestRunsApi>;

/**
 * `/api/test-runs*`: real test runs (FAZ 4). Everything here reads or steers a run the server
 * executes; nothing is computed in the interface. A control that cannot be applied in the
 * run's state answers 409 `conflict`, and `error.message` is the server's reason.
 */
export function createTestRunsApi(options: TestRunsApiOptions = {}) {
  const { controlTimeoutMs, rerunTimeoutMs, frameTimeoutMs, ...clientOptions } = options;
  const { request, requestRaw } = createApiClient(clientOptions);
  const base = '/api/test-runs';
  const path = (id: string) => `${base}/${seg(id)}`;
  const control = (id: string, action: 'pause' | 'resume' | 'stop') =>
    request(
      RunControlResponse,
      `${path(id)}/${action}`,
      write('POST', undefined, controlTimeoutMs ?? RUN_CONTROL_TIMEOUT_MS),
    );

  return {
    /** Newest first. Without `conversationId`: the runs of every conversation. */
    list: (params: { conversationId?: string; limit?: number } = {}, read: ReadOptions = {}) =>
      request(
        TestRunListResponse,
        `${base}${queryString({ conversationId: params.conversationId, limit: params.limit })}`,
        read,
      ),

    /** The run, its tests, its open question and the newest frame's metadata. */
    get: (id: string, read: ReadOptions = {}) => request(TestRunDetailResponse, path(id), read),

    /** Oldest first. `after` is the `index` of the last step already read. */
    steps: (
      id: string,
      params: { caseId?: string; after?: number; limit?: number } = {},
      read: ReadOptions = {},
    ) =>
      request(
        RunStepListResponse,
        `${path(id)}/steps${queryString({
          caseId: params.caseId,
          after: params.after,
          limit: params.limit,
        })}`,
        read,
      ),

    /** Oldest first. `after` is the id of the last assertion already read. */
    assertions: (
      id: string,
      params: { caseId?: string; status?: AssertionStatus; after?: string; limit?: number } = {},
      read: ReadOptions = {},
    ) =>
      request(
        AssertionListResponse,
        `${path(id)}/assertions${queryString({
          caseId: params.caseId,
          status: params.status,
          after: params.after,
          limit: params.limit,
        })}`,
        read,
      ),

    /**
     * Evidence metadata of the run, oldest first; the files are read through `evidenceApi`.
     * `after` is the id of the last piece already read (`nextCursor`); `hasMore` says whether
     * another page follows.
     */
    evidence: (
      id: string,
      params: {
        caseId?: string;
        stepId?: string;
        type?: EvidenceType;
        after?: string;
        limit?: number;
      } = {},
      read: ReadOptions = {},
    ) =>
      request(
        EvidenceListResponse,
        `${path(id)}/evidence${queryString({
          caseId: params.caseId,
          stepId: params.stepId,
          type: params.type,
          after: params.after,
          limit: params.limit,
        })}`,
        read,
      ),

    /** The derived, side-effect free summary of a run (also what the FAZ 6 report reads). */
    summary: (id: string, read: ReadOptions = {}) =>
      request(RunSummary, `${path(id)}/summary`, read),

    /**
     * Takes effect between tool calls: while a step is running the answer has
     * `run.pausePending` and the run pauses when the step ends.
     */
    pause: (id: string) => control(id, 'pause'),
    resume: (id: string) => control(id, 'resume'),
    /** Cuts the running action; tests that had not finished become `cancelled`. */
    stop: (id: string) => control(id, 'stop'),

    /**
     * 202: a NEW run that executes the recorded steps without a model. `caseIds` reruns only
     * those tests ("testi yeniden dene"); a test that cannot be replayed (side effects without
     * permission, a masked credential) is recorded `blocked` with its reason, not as a failure.
     */
    rerun: (id: string, body: RerunInput = {}) =>
      request(
        RunControlResponse,
        `${path(id)}/rerun`,
        write('POST', body, rerunTimeoutMs ?? RUN_RERUN_TIMEOUT_MS),
      ),

    /**
     * Withdraws the failure of a wrongly built test (the test was wrong, not the product). Only
     * for a finished test whose result is `failed`, once; anything else answers 409 with the
     * server's reason. The test becomes `inconclusive` ("Geri çekildi: …"); its assertions and
     * evidence stay. Works while the run is live and after it ended.
     */
    retract: (id: string, caseId: string, reason: string) =>
      request(
        RetractCaseResponse,
        `${path(id)}/cases/${seg(caseId)}/retract`,
        write('POST', { reason } satisfies RetractCaseRequest),
      ),

    instructions: (id: string, read: ReadOptions = {}) =>
      request(RunInstructionListResponse, `${path(id)}/instructions`, read),

    /** 201. Handed to the agent with its next tool result. A finished run answers 409. */
    instruct: (id: string, text: string) =>
      request(
        RunInstruction,
        `${path(id)}/instructions`,
        write('POST', { text } satisfies RunInstructionRequest),
      ),

    /**
     * The newest live frame, or null when the run has none (404: no browser was opened, or the
     * run is not known). Any other failure is thrown.
     */
    async frame(id: string): Promise<LiveFrameImage | null> {
      const framePath = `${path(id)}/frame`;
      let response: Response;
      try {
        response = await requestRaw(framePath, {
          headers: { accept: 'image/jpeg' },
          cache: 'no-store',
          timeoutMs: frameTimeoutMs ?? RUN_FRAME_TIMEOUT_MS,
        });
      } catch (error) {
        if (error instanceof ApiClientError && error.status === 404) return null;
        throw error;
      }
      const sequence = response.headers.get(FRAME_SEQUENCE_HEADER)?.trim() ?? '';
      const capturedAt = response.headers.get(FRAME_CAPTURED_AT_HEADER)?.trim() ?? '';
      if (!/^\d+$/.test(sequence) || capturedAt === '' || Number.isNaN(Date.parse(capturedAt))) {
        throw new ApiClientError(
          'invalid_response',
          `Response does not match the contract: ${framePath}`,
          { status: response.status },
        );
      }
      const platform = response.headers.get(FRAME_PLATFORM_HEADER);
      return {
        blob: await response.blob(),
        sequence: Number(sequence),
        capturedAt,
        sensitive: response.headers.get(FRAME_SENSITIVE_HEADER) === '1',
        platform: platform === 'android' || platform === 'ios' ? platform : null,
      };
    },
  };
}

export const testRunsApi = createTestRunsApi();
