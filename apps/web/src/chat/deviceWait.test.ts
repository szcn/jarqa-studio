import { deviceWaitCode } from '@studio/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEVICE_WAIT_INTERVAL_MS,
  DEVICE_WAIT_LIMIT_MS,
  isWaitableBridgeCode,
  replyDeviceAsk,
  startDeviceWait,
  type DeviceWaitCheck,
} from './deviceWait';

const answer = (code: string) => Promise.resolve({ code });

function rig(check: DeviceWaitCheck) {
  const onReady = vi.fn();
  const onGiveUp = vi.fn();
  const asked = vi.fn(check);
  const stop = startDeviceWait({
    query: { platform: 'android', kind: 'virtual' },
    check: asked,
    onReady,
    onGiveUp,
  });
  return { asked, onReady, onGiveUp, stop };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the wait for a device (K-391)', () => {
  it('waits on every notice but the installation setting', () => {
    expect(isWaitableBridgeCode('not_connected')).toBe(true);
    expect(isWaitableBridgeCode('device_busy')).toBe(true);
    expect(isWaitableBridgeCode('app_failed')).toBe(true);
    expect(isWaitableBridgeCode('guards_on')).toBe(false);
    expect(isWaitableBridgeCode('too_many')).toBe(false);
    expect(isWaitableBridgeCode(undefined)).toBe(false);
  });

  it('a reply waits only for its last hand-over, refused by the bridge with a notice worth waiting on', () => {
    const call = (tool: string, status: 'failed' | 'completed' | 'denied', code?: string) => ({
      tool,
      status,
      ...(code === undefined ? {} : { code }),
    });
    const refused = call('agent.run', 'failed', deviceWaitCode({ code: 'no_android' }));
    expect(replyDeviceAsk([refused])).toEqual({ platform: 'any', kind: 'any' });
    expect(
      replyDeviceAsk([
        call('skill.read', 'completed'),
        call(
          'agent.run',
          'failed',
          deviceWaitCode({ code: 'device_busy', platform: 'ios', kind: 'virtual' }),
        ),
        call('jira.issue.get', 'failed', 'jira_forbidden'),
      ]),
    ).toEqual({ platform: 'ios', kind: 'virtual' });
    // Nothing to read, another tool, no code, a code of something else, the installation's setting.
    expect(replyDeviceAsk(undefined)).toBeNull();
    expect(replyDeviceAsk([])).toBeNull();
    expect(replyDeviceAsk([{ ...refused, tool: 'run.start' }])).toBeNull();
    expect(replyDeviceAsk([call('agent.run', 'failed')])).toBeNull();
    expect(replyDeviceAsk([call('agent.run', 'failed', 'agent_not_found')])).toBeNull();
    expect(replyDeviceAsk([call('agent.run', 'failed', 'device_wait_android_virtual_nope')])).toBe(
      null,
    );
    expect(
      replyDeviceAsk([call('agent.run', 'failed', deviceWaitCode({ code: 'guards_on' }))]),
    ).toBeNull();
    // A code on a call that did not fail is not a refusal.
    expect(replyDeviceAsk([{ ...refused, status: 'denied' }])).toBeNull();
    // Refused, then handed over after all in the same reply: the test ran.
    expect(replyDeviceAsk([refused, call('agent.run', 'completed')])).toBeNull();
    expect(replyDeviceAsk([call('agent.run', 'completed'), refused])).not.toBeNull();
  });

  it('asks every 3 seconds with the platform and kind, not before', async () => {
    const { asked, onReady } = rig(() => answer('not_connected'));
    expect(DEVICE_WAIT_INTERVAL_MS).toBe(3_000);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(asked).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(asked).toHaveBeenCalledExactlyOnceWith({ platform: 'android', kind: 'virtual' });
    await vi.advanceTimersByTimeAsync(6_000);
    expect(asked).toHaveBeenCalledTimes(3);
    expect(onReady).not.toHaveBeenCalled();
  });

  it('ready: tells once and asks no more', async () => {
    let code = 'no_android';
    const { asked, onReady, onGiveUp } = rig(() => answer(code));
    await vi.advanceTimersByTimeAsync(3_000);
    code = 'ready';
    await vi.advanceTimersByTimeAsync(3_000);
    expect(onReady).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(DEVICE_WAIT_LIMIT_MS);
    expect(asked).toHaveBeenCalledTimes(2);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(onGiveUp).not.toHaveBeenCalled();
  });

  it('a question that fails is ignored and the next one is tried', async () => {
    let n = 0;
    const { asked, onReady } = rig(() => {
      n += 1;
      return n === 1 ? Promise.reject(new Error('network')) : answer('ready');
    });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(onReady).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(asked).toHaveBeenCalledTimes(2);
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it('does not ask on top of a question that is still unanswered', async () => {
    const { asked } = rig(() => new Promise(() => undefined));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('gives up after 15 minutes, once, and asks no more', async () => {
    const { asked, onReady, onGiveUp } = rig(() => answer('not_connected'));
    expect(DEVICE_WAIT_LIMIT_MS).toBe(15 * 60_000);
    await vi.advanceTimersByTimeAsync(DEVICE_WAIT_LIMIT_MS - 1);
    expect(onGiveUp).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onGiveUp).toHaveBeenCalledTimes(1);
    const calls = asked.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked).toHaveBeenCalledTimes(calls);
    expect(onGiveUp).toHaveBeenCalledTimes(1);
    expect(onReady).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stopped: no timer is left, and an answer that arrives late is not acted on', async () => {
    let resolve!: (view: { code: string }) => void;
    const { asked, onReady, onGiveUp, stop } = rig(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    await vi.advanceTimersByTimeAsync(3_000);
    stop();
    expect(vi.getTimerCount()).toBe(0);
    resolve({ code: 'ready' });
    await vi.advanceTimersByTimeAsync(DEVICE_WAIT_LIMIT_MS);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(onReady).not.toHaveBeenCalled();
    expect(onGiveUp).not.toHaveBeenCalled();
  });

  it('takes its timers from the caller when given', () => {
    const timers = {
      setInterval: vi.fn(() => 'i'),
      clearInterval: vi.fn(),
      setTimeout: vi.fn(() => 't'),
      clearTimeout: vi.fn(),
    };
    const stop = startDeviceWait({
      query: {},
      check: () => answer('ready'),
      onReady: vi.fn(),
      onGiveUp: vi.fn(),
      timers,
    });
    expect(timers.setInterval).toHaveBeenCalledWith(expect.any(Function), 3_000);
    expect(timers.setTimeout).toHaveBeenCalledWith(expect.any(Function), 900_000);
    stop();
    expect(timers.clearInterval).toHaveBeenCalledWith('i');
    expect(timers.clearTimeout).toHaveBeenCalledWith('t');
  });
});
