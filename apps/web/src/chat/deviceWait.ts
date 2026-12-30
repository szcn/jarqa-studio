import { DeviceBridgeNoticeCode, type DeviceBridgeViewQuery } from '@studio/contracts';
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
  /** The switch is shown: a first message refused by the bridge with a notice worth waiting on. */
  offered: boolean;
  /** The switch. */
  on: boolean;
  setOn(on: boolean): void;
  /** The bridge is being asked right now. */
  waiting: boolean;
  /** Waiting ended at the limit, and the switch has not been turned on since. */
  gaveUp: boolean;
}

/**
 * The wait of one pending send (the owner remounts per `clientRequestId`, so a new send starts
 * with the switch on). `resend` is the same action as the card's "try again". After the one
 * re-send the switch is off: a second refusal shows its sentence and waits only if the person
 * turns the switch on again. Unmounting stops everything.
 */
export function useDeviceWait(
  pending: PendingSend,
  resend: () => void,
  options: Pick<DeviceWaitOptions, 'intervalMs' | 'limitMs' | 'timers'> & {
    check?: DeviceWaitCheck;
  } = {},
): DeviceWait {
  const { check = askBridge, intervalMs, limitMs, timers } = options;
  const [on, setOn] = useState(true);
  const [gaveUp, setGaveUp] = useState(false);
  const error = pending.status === 'failed' ? pending.error : null;
  const offered = pending.conversationId === null && isWaitableBridgeCode(error?.deviceBridge);
  const waiting = offered && on;
  const platform = error?.deviceBridgeAsk?.platform;
  const kind = error?.deviceBridgeAsk?.kind;

  const latest = useRef(resend);
  useEffect(() => {
    latest.current = resend;
  }, [resend]);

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
