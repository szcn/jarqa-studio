/**
 * K-342 (FAZ 10, pod): the person a request comes from. Routes read `request.actor`; code far
 * from a request (a provider resolving whose Claude account to use for work that belongs to no
 * conversation) may ask `currentActor()`, which follows the request's asynchronous work.
 * Locally there is no actor.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { AdminKeyScope, StudioRole } from '@studio/contracts';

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
   * K-427 (shared installation with administrators): somebody who is not one of them. Their runs
   * use an environment's vault; nothing they send is written to it or deleted from it.
   */
  vaultReadOnly?: boolean;
  /**
   * K-429 (`STUDIO_DEFAULT_ROLE=tester`): the person's role; absent while the installation has
   * no roles. `admin`: one of `STUDIO_ADMINS`, through the web sign-in. `tester` (Test
   * mühendisi): everybody else, and everybody who comes through the MCP server: runs tests in
   * their own conversations and changes nothing the installation shares.
   */
  role?: StudioRole;
  /**
   * K-375: not a signed-in person but an administrator's KEY, on a narrow door outside the
   * sign-in. It reaches the routes of its scope and nothing else; it is never `admin`. A
   * `runs:read` key (K-398) sees the runs an administrator sees, on its own routes only.
   */
  adminKey?: { id: string; scope: AdminKeyScope };
}

const storage = new AsyncLocalStorage<Actor>();

export const currentActor = (): Actor | null => storage.getStore() ?? null;

/**
 * K-427 (#460): may this person write to an environment's vault? Locally nobody is named and the
 * machine is its owner's. An MCP user (K-360) never may; in a shared installation that names
 * administrators only they may. K-429: a Test mühendisi never may.
 */
export const mayWriteVault = (actor: Actor | null): boolean =>
  actor === null ||
  (actor.restricted !== true && actor.vaultReadOnly !== true && actor.role !== 'tester');

/**
 * K-429: may this person change what the installation shares (environments, connections, saved
 * agents and skills, knowledge sources ...)? Everybody but a Test mühendisi; without roles
 * everybody, as before.
 */
export const mayWriteShared = (actor: Actor | null): boolean =>
  actor === null || actor.role !== 'tester';

/** Runs `next` (and everything it starts) on behalf of `actor`. */
export const runAs = <T>(actor: Actor, next: () => T): T => storage.run(actor, next);

declare module 'fastify' {
  interface FastifyRequest {
    /** The signed-in person (pod); null locally and on the health endpoints. */
    actor: Actor | null;
  }
}
