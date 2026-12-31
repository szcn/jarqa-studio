/**
 * K-342 (FAZ 10, pod): the person a request comes from. Routes read `request.actor`; code far
 * from a request (a provider resolving whose Claude account to use for work that belongs to no
 * conversation) may ask `currentActor()`, which follows the request's asynchronous work.
 * Locally there is no actor.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { AdminKeyScope } from '@studio/contracts';

export interface Actor {
  id: string;
  name: string;
  /**
   * K-360 (local, personal MCP keys): an ordinary user, registered with an invite code. Reaches
   * only what Studio's MCP server needs for running tests, and only their own conversations.
   */
  restricted?: boolean;
  /**
   * K-374 (shared installation): an administrator (`STUDIO_ADMINS`). Sees everybody's work and
   * changes only their own. Only through the web sign-in, never through the MCP server.
   */
  admin?: boolean;
  /**
   * K-375: not a signed-in person but an administrator's KEY, on a narrow door outside the
   * sign-in. It reaches the routes of its scope and nothing else; it is never `admin`. A
   * `runs:read` key (K-398) sees the runs an administrator sees, on its own routes only.
   */
  adminKey?: { id: string; scope: AdminKeyScope };
}

const storage = new AsyncLocalStorage<Actor>();

export const currentActor = (): Actor | null => storage.getStore() ?? null;

/** Runs `next` (and everything it starts) on behalf of `actor`. */
export const runAs = <T>(actor: Actor, next: () => T): T => storage.run(actor, next);

declare module 'fastify' {
  interface FastifyRequest {
    /** The signed-in person (pod); null locally and on the health endpoints. */
    actor: Actor | null;
  }
}
