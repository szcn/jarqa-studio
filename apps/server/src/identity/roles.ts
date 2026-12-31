/**
 * K-429 (shared installation, the owner's decision of 31.12.2026): roles. Switched on by
 * `STUDIO_DEFAULT_ROLE=tester`: the people of `STUDIO_ADMINS` are administrators, everybody else
 * who signs in is a Test mühendisi (`tester`): they run web and mobile tests in their own
 * conversations and change nothing the installation shares. Without the setting there are no
 * roles and nothing here says "limited" about anybody.
 *
 * The routes are held at the gate (`ROUTE_SCOPES`, `routeRefusal`). This is for the paths the
 * route table cannot see: an agent's tool that saves a draft, an answer that would register an
 * environment, an acquired account, a run's start. There the question is whose WORK it is, not
 * only who is asking now: a turn may go on after the request that started it is over.
 *
 * One line per shared write that is let through and per role refusal (`record`): who, which
 * route (its pattern), which target. Never a value, a body or a name of a secret.
 */
import type { StudioRole } from '@studio/contracts';
import type { Config } from '../config.ts';
import type { Logger } from '../logger.ts';
import { currentActor } from './actor.ts';
import type { Actor } from './actor.ts';
import type { Ownership } from './ownership.ts';
import type { IdentityStore } from './store.ts';

/** The work something is done for: its conversation, else the agent run that does it. */
export interface RoleWork {
  conversationId?: string | null | undefined;
  agentRunId?: string | null | undefined;
}

export interface RoleRecord {
  userId: string | null;
  /** A route's `METHOD pattern` (never the address with its ids), or `tool <name>`. */
  route: string;
  targetId: string | null;
}

export class Roles {
  /** The installation has roles (`STUDIO_DEFAULT_ROLE=tester`, pod only). */
  readonly enabled: boolean;
  readonly #admins: ReadonlySet<string>;
  readonly #identity: IdentityStore;
  readonly #ownership: Ownership;
  readonly #logger: Pick<Logger, 'info'>;

  constructor(options: {
    config: Pick<Config, 'deployment' | 'defaultRole' | 'admins'>;
    identity: IdentityStore;
    ownership: Ownership;
    logger: Pick<Logger, 'info'>;
  }) {
    this.enabled = options.config.deployment === 'pod' && options.config.defaultRole === 'tester';
    this.#admins = new Set(options.config.admins ?? []);
    this.#identity = options.identity;
    this.#ownership = options.ownership;
    this.#logger = options.logger;
  }

  /** The actor of a request with its role; unchanged while there are no roles. */
  assign(actor: Actor): Actor {
    if (!this.enabled) return actor;
    return { ...actor, role: actor.admin === true ? 'admin' : 'tester' };
  }

  /** The role a person has when they sign in through the web; undefined without roles. */
  ofUser(userId: string): StudioRole | undefined {
    if (!this.enabled) return undefined;
    const identity = (this.#identity.identityOf(userId) ?? '').toLowerCase();
    return identity !== '' && this.#admins.has(identity) ? 'admin' : 'tester';
  }

  /**
   * Is whoever asks now held to a Test mühendisi's limits? A tester, and anybody the MCP server
   * stands for (an ordinary user, its own page): never an administrator there (K-374).
   */
  limits(actor: Actor | null): boolean {
    return this.enabled && actor !== null && (actor.role === 'tester' || actor.restricted === true);
  }

  /**
   * Is this WORK a Test mühendisi's? Yes when whoever asks now is limited; else by the person the
   * work belongs to (the conversation's owner, the agent run's starter), else by who asks. Work
   * that is nobody's is limited: closed unless somebody is known to be an administrator.
   */
  limitsWork(work: RoleWork): boolean {
    if (!this.enabled) return false;
    const actor = currentActor();
    if (this.limits(actor)) return true;
    const who = this.#ownerOf(work) ?? actor?.id ?? null;
    return who === null || this.ofUser(who) !== 'admin';
  }

  #ownerOf(work: RoleWork): string | null {
    const owner = (scope: 'conversation' | 'agentRun', id: string): string | null => {
      const found = this.#ownership.ownerOf(scope, id);
      return found === undefined || found === 'shared' ? null : found.owner;
    };
    if (typeof work.conversationId === 'string')
      return (
        owner('conversation', work.conversationId) ??
        this.#identity.actorOfTurn(work.conversationId)
      );
    return typeof work.agentRunId === 'string' ? owner('agentRun', work.agentRunId) : null;
  }

  /**
   * The audit line. `shared_write`: a write to what the installation shares was let through;
   * `refused`: the role closed something. Nothing while there are no roles.
   */
  record(
    event: 'shared_write' | 'refused',
    what: RoleRecord,
    logger: Pick<Logger, 'info'> = this.#logger,
  ): void {
    if (!this.enabled) return;
    logger.info(
      { event: `role.${event}`, userId: what.userId, route: what.route, targetId: what.targetId },
      event === 'refused' ? 'role refusal' : 'shared write',
    );
  }
}
