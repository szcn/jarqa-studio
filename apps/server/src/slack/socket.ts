/**
 * K-438: the Socket Mode connection (Slack's "Using Socket Mode"). Studio dials out; nothing of it
 * is reachable from Slack's side.
 *
 * - `apps.connections.open` (the app token) gives a one-time socket address; Slack then says
 *   `hello`, and sends envelopes. Each envelope is acknowledged the moment it arrives, before
 *   anything is done with it: Slack sends again what was not acknowledged within three seconds.
 * - One connection. Slack refreshes it every few hours (`disconnect` with `warning` or
 *   `refresh_requested`): the next one is opened first and the old one closed when the new one
 *   said `hello`, so no event falls between the two. Both may deliver for a moment; the caller
 *   drops what it has seen (`event_id`).
 * - K-469: a connection Slack ends before its `hello`, or within moments of it, is a failed attempt
 *   whatever reason Slack gives: the next one waits like after a lost connection, and the wait
 *   grows until a connection has held.
 * - A lost connection is opened again with a growing wait (1 s … 60 s, jittered). `link_disabled`
 *   (Socket Mode switched off) and a refused token are waited out at the longest step.
 */
import WebSocket from 'ws';
import type { SlackProblem } from '@studio/contracts';
import type { Logger } from '../logger.ts';
import { problemOf, SlackError, SlackProblemError } from './client.ts';

/** What Slack wraps every event and interaction in. `payload` stays inside `slack/`. */
export interface SlackEnvelope {
  envelopeId: string;
  type: string;
  payload: Record<string, unknown>;
}

export interface SocketState {
  state: 'connecting' | 'connected' | 'problem';
  problem: SlackProblem | null;
}

export interface SlackSocketOptions {
  /** `apps.connections.open`: the socket's address. Throws `SlackError`. */
  open: (signal: AbortSignal) => Promise<string>;
  /** Test mode: the address may be `ws://127.0.0.1:<port>`; else only `wss://*.slack.com`. */
  testMode: boolean;
  onEnvelope: (envelope: SlackEnvelope) => void;
  onState: (state: SocketState) => void;
  logger: Pick<Logger, 'info' | 'warn' | 'debug'>;
  /** Waits between attempts. Defaults 1 s and 60 s. */
  minBackoffMs?: number | undefined;
  maxBackoffMs?: number | undefined;
  /** No `hello` within this: the attempt failed. Default 15 s. */
  helloTimeoutMs?: number | undefined;
  /** A connection that answers no ping for this long is dropped. Default 30 s. */
  pingMs?: number | undefined;
  /** How long the replaced connection may stay open beside the new one. Default 15 s. */
  retireMs?: number | undefined;
  /** A connection that lasted this long after its `hello` has held (K-469). Default 10 s. */
  steadyMs?: number | undefined;
}

/** Is this an address Studio may open a socket to? */
export function socketAddressAllowed(address: string, testMode: boolean): boolean {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  if (url.protocol === 'wss:')
    return url.hostname === 'slack.com' || url.hostname.endsWith('.slack.com');
  return testMode && url.protocol === 'ws:' && url.hostname === '127.0.0.1';
}

type SessionEnd = 'refresh' | 'closed' | 'link_disabled' | 'no_hello';

export class SlackSocket {
  readonly #options: SlackSocketOptions;
  readonly #stop = new AbortController();
  readonly #sockets = new Set<WebSocket>();
  #running: Promise<void> | null = null;
  /** The connection being replaced, closed when its successor said `hello`. */
  #retiring: WebSocket | null = null;

  constructor(options: SlackSocketOptions) {
    this.#options = options;
  }

  start(): void {
    this.#running ??= this.#run().catch((err: unknown) =>
      this.#options.logger.warn(
        { reason: err instanceof Error ? err.name : typeof err },
        'slack socket loop ended',
      ),
    );
  }

  /** Closes the connection and ends the loop. Resolves when nothing of it is left. */
  async stop(): Promise<void> {
    this.#stop.abort();
    for (const socket of this.#sockets) socket.terminate();
    await this.#running;
  }

  async #run(): Promise<void> {
    const { signal } = this.#stop;
    const min = this.#options.minBackoffMs ?? 1000;
    const max = this.#options.maxBackoffMs ?? 60_000;
    const steadyMs = this.#options.steadyMs ?? 10_000;
    let failures = 0;
    this.#options.onState({ state: 'connecting', problem: null });
    while (!signal.aborted) {
      let address: string;
      try {
        address = await this.#options.open(signal);
        if (!socketAddressAllowed(address, this.#options.testMode))
          throw new SlackError('unreachable', 'bad_address');
      } catch (err) {
        if (signal.aborted) return;
        const problem = err instanceof SlackProblemError ? err.problem : problemOf(err, 'app');
        this.#options.onState({ state: 'problem', problem });
        this.#options.logger.warn({ problem, failures }, 'slack socket could not be opened');
        failures += 1;
        // A refused token does not get better by asking quickly.
        await this.#sleep(problem.endsWith('_rejected') ? max : backoff(failures, min, max));
        continue;
      }
      let helloAt: number | null = null;
      const end = await this.#session(address, () => {
        helloAt = Date.now();
        this.#options.onState({ state: 'connected', problem: null });
      });
      if (signal.aborted) return;
      // K-469: the count of failures starts over when a connection has held, not at every
      // `hello`: a Slack that greets and then ends every connection would otherwise be dialled
      // again and again with no wait at all.
      const held = helloAt !== null && Date.now() - helloAt >= steadyMs;
      if (held) failures = 0;
      if (end === 'refresh' && held) {
        this.#options.logger.info({}, 'slack socket is being refreshed');
        continue;
      }
      if (end === 'link_disabled') {
        this.#options.onState({ state: 'problem', problem: 'socket_mode_off' });
        await this.#sleep(max);
        continue;
      }
      failures += 1;
      this.#options.onState({ state: 'connecting', problem: null });
      this.#options.logger.info({ end, failures }, 'slack socket closed; connecting again');
      await this.#sleep(backoff(failures, min, max));
    }
  }

  async #sleep(ms: number): Promise<void> {
    const { signal } = this.#stop;
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms);
      timer.unref();
      function done(): void {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      }
      signal.addEventListener('abort', done, { once: true });
    });
  }

  /**
   * One connection, from dialling to the moment it is to be replaced. On `refresh` the socket
   * stays open (as `#retiring`) until the next one is up; otherwise it is gone when this resolves.
   */
  #session(address: string, onHello: () => void): Promise<SessionEnd> {
    return new Promise<SessionEnd>((resolve) => {
      const socket = new WebSocket(address, {
        handshakeTimeout: 15_000,
        maxPayload: 4 * 1024 * 1024,
      });
      this.#sockets.add(socket);
      let ended = false;
      let hello = false;
      let alive = true;
      const end = (how: SessionEnd): void => {
        if (ended) return;
        ended = true;
        clearTimeout(helloTimer);
        if (how === 'refresh' && socket.readyState === WebSocket.OPEN) {
          // Kept beside its successor; it still delivers and is still acknowledged.
          this.#retire(socket);
        } else {
          clearInterval(pinger);
          socket.terminate();
        }
        resolve(how);
      };
      const helloTimer = setTimeout(() => end('no_hello'), this.#options.helloTimeoutMs ?? 15_000);
      helloTimer.unref();
      const pinger = setInterval(() => {
        if (socket.readyState !== WebSocket.OPEN) return;
        if (!alive) return socket.terminate();
        alive = false;
        socket.ping();
      }, this.#options.pingMs ?? 30_000);
      pinger.unref();

      socket.on('pong', () => (alive = true));
      socket.on('ping', () => (alive = true));
      socket.on('error', () => {
        // The runtime's error may carry the address with its ticket: only that it happened.
        this.#options.logger.debug({}, 'slack socket error');
      });
      socket.on('close', () => {
        clearInterval(pinger);
        this.#sockets.delete(socket);
        if (this.#retiring === socket) this.#retiring = null;
        end(hello ? 'closed' : 'no_hello');
      });
      socket.on('message', (data) => {
        alive = true;
        const message = parse(data);
        if (message === null) return;
        if (message.type === 'hello') {
          hello = true;
          clearTimeout(helloTimer);
          // The connection this one replaces has done its part.
          const old = this.#retiring;
          if (old !== null && old !== socket) old.close();
          onHello();
          return;
        }
        if (message.type === 'disconnect') {
          end(message.reason === 'link_disabled' ? 'link_disabled' : 'refresh');
          return;
        }
        const envelopeId = message.envelope_id;
        if (typeof envelopeId !== 'string' || envelopeId.length > 200) return;
        // First the acknowledgement, then the work: Slack waits three seconds, the work may not.
        if (socket.readyState === WebSocket.OPEN)
          socket.send(JSON.stringify({ envelope_id: envelopeId }));
        const payload = message.payload;
        if (typeof message.type !== 'string' || typeof payload !== 'object' || payload === null)
          return;
        try {
          this.#options.onEnvelope({
            envelopeId,
            type: message.type,
            payload: payload as Record<string, unknown>,
          });
        } catch (err) {
          this.#options.logger.warn(
            { reason: err instanceof Error ? err.name : typeof err },
            'slack envelope could not be handled',
          );
        }
      });
    });
  }

  #retire(socket: WebSocket): void {
    this.#retiring?.close();
    this.#retiring = socket;
    const timer = setTimeout(() => socket.terminate(), this.#options.retireMs ?? 15_000);
    timer.unref();
    socket.once('close', () => clearTimeout(timer));
  }
}

/** 1 s, 2 s, 4 s … up to `max`, with up to a quarter taken off so reconnects do not line up. */
function backoff(failures: number, min: number, max: number): number {
  const step = Math.min(max, min * 2 ** Math.min(failures - 1, 16));
  return Math.round(step * (1 - Math.random() * 0.25));
}

function parse(data: WebSocket.RawData): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(String(data));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
