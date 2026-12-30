import {
  DeviceBridgeNoticeCode,
  parseDeviceWaitCode,
  type DeviceBridgeViewQuery,
  type ToolCallRecord,
} from '@studio/contracts';
import { useEffect, useRef, useState } from 'react';
import { deviceBridgeApi } from '../api/deviceBridge';
import type { PendingSend } from './store';

/**
 * K-391, "bekleyen test": a mobile test that could not start because the person's computer or
 * device was not ready is asked for again, once, when the bridge says it would start now. Only
 * the web waits: the server keeps nothing, and a closed page waits for nothing.
 */
export const DEVICE_WAIT_INTERVAL_MS = 3_000;
export const DEVICE_WAIT_LIMIT_MS = 15 * 60_000;

/**
 * The refusals worth waiting on: every notice that can change by itself or by the person acting
 * at their computer. `guards_on` is a setting of the installation, so nothing is waited for.
 */
const WAITABLE: ReadonlySet<string> = new Set(
  DeviceBridgeNoticeCode.options.filter((code) => code !== 'guards_on'),
);
export const isWaitableBridgeCode = (code: string | undefined): boolean =>
  code !== undefined && WAITABLE.has(code);

export interface DeviceWaitTimers {
  setInterval(run: () => void, ms: number): unknown;
  clearInterval(id: unknown): void;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
}

// Looked up at call time, so a test's fake timers are the ones used.
const realTimers: DeviceWaitTimers = {
  setInterval: (run, ms) => globalThis.setInterval(run, ms),
  clearInterval: (id) => globalThis.clearInterval(id as number),
  setTimeout: (run, ms) => globalThis.setTimeout(run, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id as number),
};

export type DeviceWaitCheck = (query: DeviceBridgeViewQuery) => Promise<{ code: string }>;

export interface DeviceWaitOptions {
  /** Platform and kind the refused test asked for; empty asks about any platform. */
  query: DeviceBridgeViewQuery;
  check: DeviceWaitCheck;
  /** The bridge answered `ready`. Called at most once; the wait has already stopped. */
  onReady(): void;
  /** The limit passed without `ready`. Called at most once; the wait has already stopped. */
  onGiveUp(): void;
  intervalMs?: number;
  limitMs?: number;
  timers?: DeviceWaitTimers;
}

/**
 * Asks the bridge every `intervalMs` until it says `ready` or `limitMs` passes. A question that
 * fails (network) is ignored and the next one is tried; one that is still unanswered is not
 * asked again on top of itself. Returns the stop function: after it nothing is asked and neither
 * callback runs.
 */
export function startDeviceWait({
  query,
  check,
  onReady,
  onGiveUp,
  intervalMs = DEVICE_WAIT_INTERVAL_MS,
  limitMs = DEVICE_WAIT_LIMIT_MS,
  timers = realTimers,
}: DeviceWaitOptions): () => void {
  let stopped = false;
  let asking = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    timers.clearInterval(tick);
    timers.clearTimeout(limit);
  };
  const tick = timers.setInterval(() => {
    if (stopped || asking) return;
    asking = true;
    check(query).then(
      (view) => {
        asking = false;
        if (stopped || view.code !== 'ready') return;
        stop();
        onReady();
      },
      () => {
        asking = false;
      },
    );
  }, intervalMs);
  const limit = timers.setTimeout(() => {
    if (stopped) return;
    stop();
    onGiveUp();
  }, limitMs);
  return stop;
}

const askBridge: DeviceWaitCheck = (query) => deviceBridgeApi.deviceBridge(query);

export interface DeviceWait {
  /** The switch is shown: a refusal by the bridge with a notice worth waiting on. */
  offered: boolean;
  /** The switch. */
  on: boolean;
  setOn(on: boolean): void;
  /** The bridge is being asked right now. */
  waiting: boolean;
  /** Waiting ended at the limit, and the switch has not been turned on since. */
  gaveUp: boolean;
}

export type DeviceWaitHookOptions = Pick<DeviceWaitOptions, 'intervalMs' | 'limitMs' | 'timers'> & {
  check?: DeviceWaitCheck;
};

/**
 * The switch and its wait, shared by both places a refusal is shown. While `offered` and on, the
 * bridge is asked; `ready` turns the switch off and calls `onReady` once. The limit turns it off
 * too. The switch keeps its state while `offered` is false, so what was sent once is not sent
 * again when the control comes back. Unmounting stops everything.
 */
function useWaitSwitch(
  input: {
    offered: boolean;
    platform: DeviceBridgeViewQuery['platform'];
    kind: DeviceBridgeViewQuery['kind'];
    onReady(): void;
    /** The switch's first position; on unless the caller has a reason. */
    startOn?: boolean;
  },
  options: DeviceWaitHookOptions,
): DeviceWait {
  const { offered, platform, kind, onReady, startOn = true } = input;
  const { check = askBridge, intervalMs, limitMs, timers } = options;
  const [on, setOn] = useState(startOn);
  const [gaveUp, setGaveUp] = useState(false);
  const waiting = offered && on;

  const latest = useRef(onReady);
  useEffect(() => {
    latest.current = onReady;
  }, [onReady]);

  useEffect(() => {
    if (!waiting) return;
    return startDeviceWait({
      query: {
        ...(platform === undefined ? {} : { platform }),
        ...(kind === undefined ? {} : { kind }),
      },
      check,
      onReady: () => {
        setOn(false);
        latest.current();
      },
      onGiveUp: () => {
        setOn(false);
        setGaveUp(true);
      },
      intervalMs,
      limitMs,
      timers,
    });
  }, [waiting, platform, kind, check, intervalMs, limitMs, timers]);

  return {
    offered,
    on: offered && on,
    setOn: (next) => {
      setGaveUp(false);
      setOn(next);
    },
    waiting,
    gaveUp: offered && gaveUp && !on,
  };
}

/**
 * The wait of one pending send (the owner remounts per `clientRequestId`, so a new send starts
 * with the switch on): the first message of a new conversation that the bridge refused.
 * `resend` is the same action as the card's "try again". After the one re-send the switch is
 * off: a second refusal shows its sentence and waits only if the person turns the switch on
 * again.
 */
export function useDeviceWait(
  pending: PendingSend,
  resend: () => void,
  options: DeviceWaitHookOptions = {},
): DeviceWait {
  const error = pending.status === 'failed' ? pending.error : null;
  return useWaitSwitch(
    {
      offered: pending.conversationId === null && isWaitableBridgeCode(error?.deviceBridge),
      platform: error?.deviceBridgeAsk?.platform,
      kind: error?.deviceBridgeAsk?.kind,
      onReady: resend,
    },
    options,
  );
}

/** What a refused `agent.run` asked the bridge for. */
export interface ReplyDeviceAsk {
  platform: 'android' | 'ios' | 'any';
  kind: 'virtual' | 'real' | 'any';
}

/** The tool an agent hands work to another agent with; the bridge refuses the mobile agent there. */
const HANDOVER_TOOL = 'agent.run';

/**
 * Düzeltme 8, the default path: the person talks to the orchestrator, whose hand-over to the
 * mobile agent the bridge refused. The server marks that failed call with `device_wait_…`. Only
 * the reply's last hand-over counts: one that went through after a refusal needs no wait. Null:
 * nothing to wait for (another tool, no code, a code of something else, or `guards_on`).
 */
export function replyDeviceAsk(
  toolCalls: readonly Pick<ToolCallRecord, 'tool' | 'status' | 'code'>[] | undefined,
): ReplyDeviceAsk | null {
  const last = toolCalls?.findLast((call) => call.tool === HANDOVER_TOOL);
  if (last === undefined || last.status !== 'failed') return null;
  const parsed = parseDeviceWaitCode(last.code);
  if (parsed === null || !isWaitableBridgeCode(parsed.code)) return null;
  return { platform: parsed.platform, kind: parsed.kind };
}

/**
 * The wait under a reply (the owner remounts per message, so a newer refusal starts with the
 * switch on). `ask` null: nothing is offered. `any` is "no preference" and is not sent.
 * `send` runs once when the bridge says `ready`; after it the switch is off.
 */
export function useReplyDeviceWait(
  ask: ReplyDeviceAsk | null,
  send: () => void,
  options: DeviceWaitHookOptions & { startOn?: boolean } = {},
): DeviceWait {
  const { startOn, ...rest } = options;
  return useWaitSwitch(
    {
      offered: ask !== null,
      platform: ask === null || ask.platform === 'any' ? undefined : ask.platform,
      kind: ask === null || ask.kind === 'any' ? undefined : ask.kind,
      onReady: send,
      ...(startOn === undefined ? {} : { startOn }),
    },
    rest,
  );
}
