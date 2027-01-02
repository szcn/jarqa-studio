import type { FastifyInstance } from 'fastify';
import type { WebSocketServer } from 'ws';
import { z } from 'zod';
import { ClientMessage, EVENTS_WS_PATH } from '@studio/contracts';
import type { ExecutionEvent, ServerMessage } from '@studio/contracts';
import type { StudioContext } from '../context.ts';
import { BadRequestError, NotReadyError, parseOrThrow } from '../errors.ts';
import { queueEventFor } from '../execution/run-line.ts';
import { currentActor } from '../identity/actor.ts';
import type { Viewer } from '../identity/ownership.ts';
import { ClientChannel, DEFAULT_FRAME_EVENTS_PER_SECOND } from './channel.ts';

export const WS_MAX_CLIENT_PAYLOAD = 4 * 1024;

/** Clients that have not completed the close handshake by then are cut off. */
const CLOSE_GRACE_MS = 1000;

/**
 * Shutdown step for the WebSocket server: ask every client to close (1001 going away)
 * and terminate the ones that do not answer, so shutdown never waits on a stuck peer.
 */
export function closeEventClients(server: WebSocketServer, graceMs: number = CLOSE_GRACE_MS): void {
  for (const client of server.clients) {
    const timer = setTimeout(() => client.terminate(), graceMs);
    client.once('close', () => clearTimeout(timer));
    client.close(1001, 'server shutting down');
  }
}

const EventsQuery = z.object({
  resumeFrom: z
    .string()
    .regex(/^\d{1,15}$/, 'must be a non-negative integer')
    .transform(Number)
    .optional(),
  /** Accepted for compatibility; the sequence is persistent, so the boot no longer matters. */
  bootId: z.string().min(1).max(128).optional(),
});

/** More simultaneous streams than any real use needs; bounds memory per process. */
export const DEFAULT_MAX_EVENT_CLIENTS = 32;

export interface EventsSocket {
  /**
   * Sends the liveness frame to every connected client. A heartbeat is a transport message,
   * not an event: it has no sequence number and never enters the replay buffer.
   */
  heartbeat(): void;
  /**
   * Sends a transport message (a stream delta) to every connected client. Like the heartbeat
   * it is not an event: no sequence number, no replay.
   */
  broadcast(message: ServerMessage): void;
}

export function registerEventsSocket(
  app: FastifyInstance,
  ctx: StudioContext,
  maxClients: number = DEFAULT_MAX_EVENT_CLIENTS,
): EventsSocket {
  const clients = new Set<(message: ServerMessage) => void>();
  /** K-373: whose stream each client's is (null: not narrowed). */
  const viewers = new Map<(message: ServerMessage) => void, Viewer | null>();
  /** Cuts every stream: after an event was lost, clients reconnect and are told to resync. */
  const cutters = new Set<() => void>();
  const stopLoss = ctx.bus.onLoss(() => {
    for (const cut of [...cutters]) cut();
  });
  app.addHook('onClose', async () => stopLoss());
  const framesPerSecond = ctx.config.frameEventsPerSecond ?? DEFAULT_FRAME_EVENTS_PER_SECOND;

  app.route({
    method: 'GET',
    url: EVENTS_WS_PATH,
    // Runs before the upgrade: a bad query is answered with a normal HTTP 400.
    preValidation: async (request) => {
      parseOrThrow(EventsQuery, request.query, 'query');
      if (request.ws && clients.size >= maxClients)
        throw new NotReadyError('Too many event stream connections');
    },
    handler: () => {
      throw new BadRequestError('This endpoint only accepts WebSocket connections', 426);
    },
    wsHandler: (socket, request) => {
      const query = EventsQuery.parse(request.query);
      const log = request.log;
      // Upgrades that raced past the pre-upgrade check.
      if (clients.size >= maxClients) {
        socket.close(1013, 'too many connections');
        return;
      }

      // Control messages go out at once; frame notifications are coalesced per run and held
      // back while this client is behind, so frame traffic never delays a state event.
      const channel = new ClientChannel(
        {
          bufferedAmount: () => socket.bufferedAmount,
          send: (data) => socket.send(data),
          terminate: () => socket.terminate(),
        },
        {
          framesPerSecond,
          onSlow: () => log.warn('event stream client too slow; dropping connection'),
        },
      );
      const send = (message: ServerMessage): void => {
        if (socket.readyState !== socket.OPEN) return;
        channel.send(message);
      };

      // K-373 (shared installation): a stream carries only its person's events. `live`: the
      // event is being published right now, so whoever caused it is the current actor.
      const viewer = ctx.ownership.viewer(request);
      const mine = (event: ExecutionEvent, live: boolean): boolean => {
        return (
          viewer === null ||
          ctx.ownership.receives(viewer, event, live ? (currentActor()?.id ?? null) : null)
        );
      };

      // K-466: the line names the owner's computer and other conversation, to the owner only.
      const shown = (event: ExecutionEvent): ExecutionEvent =>
        queueEventFor(event, (id) => ctx.ownership.mine(request, 'conversation', id));

      // Everything below is synchronous, so no event can slip between replay and subscribe.
      let replay: ExecutionEvent[] = [];
      let resyncRequired = false;
      if (query.resumeFrom !== undefined) {
        const result = ctx.bus.replayAfter(query.resumeFrom);
        resyncRequired = result.gap;
        replay = result.events;
      }

      send({
        kind: 'hello',
        serverTime: new Date().toISOString(),
        bootId: ctx.bootId,
        lastSequence: ctx.bus.lastSequence,
        resyncRequired,
      });
      for (const event of replay)
        if (mine(event, false)) send({ kind: 'event', event: shown(event) });

      const unsubscribeBus = ctx.bus.subscribe((event, delivery) => {
        if (socket.readyState !== socket.OPEN || !mine(event, true)) return;
        if (delivery.ephemeral) channel.offerFrame(event);
        else channel.send({ kind: 'event', event: shown(event) });
      });
      clients.add(send);
      viewers.set(send, viewer);
      const cut = (): void => {
        log.warn('event lost; dropping event stream connection so the client resyncs');
        socket.terminate();
      };
      cutters.add(cut);
      const unsubscribe = (): void => {
        unsubscribeBus();
        clients.delete(send);
        viewers.delete(send);
        cutters.delete(cut);
        channel.close();
      };

      socket.on('message', (data, isBinary) => {
        // Only `ping` is understood and it needs no answer; anything else is ignored.
        if (isBinary) return;
        try {
          ClientMessage.parse(JSON.parse(data.toString()));
        } catch {
          log.debug('ignoring unrecognised event stream client message');
        }
      });
      socket.on('close', unsubscribe);
      socket.on('error', (err) => {
        log.debug({ err }, 'event stream socket error');
        unsubscribe();
      });
    },
  });
  return {
    broadcast: (message) => {
      // A stream delta is a conversation's text: only its owner's streams get it.
      const conversationId = message.kind === 'delta' ? message.conversationId : null;
      for (const send of clients) {
        const viewer = viewers.get(send) ?? null;
        if (
          viewer !== null &&
          conversationId !== null &&
          !ctx.ownership.sees(viewer, 'conversation', conversationId)
        )
          continue;
        send(message);
      }
    },
    heartbeat: () => {
      const message: ServerMessage = { kind: 'heartbeat', serverTime: new Date().toISOString() };
      for (const send of clients) send(message);
    },
  };
}
