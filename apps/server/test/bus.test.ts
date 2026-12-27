import { describe, expect, it } from 'vitest';
import { EVENT_SCHEMA_VERSION, ExecutionEvent } from '@studio/contracts';
import type { ExecutionEventInput } from '@studio/contracts';
import { EventBus } from '../src/events/bus.ts';

const sample: ExecutionEventInput = {
  type: 'draft.updated',
  payload: { draftId: 'd', deleted: false },
};

describe('EventBus', () => {
  it('stamps the schema version and assigns id, timestamp and a strictly increasing gapless sequence starting at 1', () => {
    const bus = new EventBus();
    expect(bus.lastSequence).toBe(0);
    const events = Array.from({ length: 50 }, () => bus.publish(sample));
    expect(events.map((e) => e.sequence)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    expect(new Set(events.map((e) => e.id)).size).toBe(50);
    for (const event of events) {
      expect(ExecutionEvent.safeParse(event).success).toBe(true);
      expect(event.v).toBe(EVENT_SCHEMA_VERSION);
      expect(event).toMatchObject({ sessionId: null, runId: null, agentId: null, stepId: null });
    }
    expect(bus.lastSequence).toBe(50);
  });

  it('keeps envelope ids supplied by the publisher', () => {
    const bus = new EventBus();
    const event = bus.publish({
      type: 'draft.updated',
      payload: { draftId: 'd', deleted: false },
      runId: 'run-1',
    });
    expect(event.runId).toBe('run-1');
    expect(event.sessionId).toBeNull();
  });

  it('rejects events that violate the contract without consuming a sequence number', () => {
    const bus = new EventBus();
    bus.publish(sample);
    const invalid = {
      type: 'draft.updated',
      payload: { draftId: 1 },
    } as unknown as ExecutionEventInput;
    expect(() => bus.publish(invalid)).toThrow();
    expect(() =>
      bus.publish({ type: 'nope', payload: {} } as unknown as ExecutionEventInput),
    ).toThrow();
    expect(bus.lastSequence).toBe(1);
    expect(bus.publish(sample).sequence).toBe(2);
    expect(bus.bufferedCount).toBe(2);
  });

  it('fans out to subscribers in order and stops after unsubscribe', () => {
    const bus = new EventBus();
    const a: number[] = [];
    const b: number[] = [];
    const offA = bus.subscribe((e) => a.push(e.sequence));
    bus.subscribe((e) => b.push(e.sequence));
    bus.publish(sample);
    bus.publish(sample);
    offA();
    bus.publish(sample);
    expect(a).toEqual([1, 2]);
    expect(b).toEqual([1, 2, 3]);
    expect(bus.subscriberCount).toBe(1);
  });

  it('isolates a throwing subscriber from the others and from the publisher', () => {
    const errors: unknown[] = [];
    const bus = new EventBus({ onListenerError: (err) => errors.push(err) });
    const seen: number[] = [];
    bus.subscribe(() => {
      throw new Error('boom');
    });
    bus.subscribe((e) => seen.push(e.sequence));
    expect(bus.publish(sample).sequence).toBe(1);
    expect(seen).toEqual([1]);
    expect(errors).toHaveLength(1);
  });

  it('bounds the ring buffer and replays only what it still holds', () => {
    const bus = new EventBus({ bufferSize: 5 });
    for (let i = 0; i < 12; i++) bus.publish(sample);
    expect(bus.bufferedCount).toBe(5);

    // Buffer holds 8..12.
    expect(bus.replayAfter(12)).toEqual({ events: [], gap: false });
    expect(bus.replayAfter(10).events.map((e) => e.sequence)).toEqual([11, 12]);
    expect(bus.replayAfter(7).events.map((e) => e.sequence)).toEqual([8, 9, 10, 11, 12]);
    expect(bus.replayAfter(7).gap).toBe(false);
    expect(bus.replayAfter(6)).toEqual({ events: [], gap: true });
    expect(bus.replayAfter(0)).toEqual({ events: [], gap: true });
    // A sequence the server never issued (client from another boot).
    expect(bus.replayAfter(13)).toEqual({ events: [], gap: true });
  });

  it('replays from zero while nothing has been evicted', () => {
    const bus = new EventBus({ bufferSize: 5 });
    expect(bus.replayAfter(0)).toEqual({ events: [], gap: false });
    bus.publish(sample);
    bus.publish(sample);
    expect(bus.replayAfter(0).events.map((e) => e.sequence)).toEqual([1, 2]);
  });

  it('rejects a non-positive buffer size', () => {
    expect(() => new EventBus({ bufferSize: 0 })).toThrow(RangeError);
  });
});
