/**
 * FAZ 7.3: what the /knowledge screen is given. Everything the components draw is a contract
 * type (`@studio/contracts` knowledge) as the server sent it; nothing is renamed or guessed here.
 */
import type { KnowledgeHealth, KnowledgeSourceListResponse } from '@studio/contracts';

/**
 * `disabled`: the module is off on this install (`health.enabled: false`, or a read refused
 * with `knowledge_disabled`). It is a state of its own: not an error and not an empty list.
 * `error` is whatever the read threw (see `readFailureText`).
 */
export type KnowledgeScreenState =
  | { kind: 'loading' }
  | { kind: 'error'; error: unknown }
  | { kind: 'disabled' }
  | {
      kind: 'ready';
      /** Sources, the adapters this server has, the allowed roots and the bank prefix. */
      list: KnowledgeSourceListResponse;
      /** null: health could not be read. Shown as unknown, never as healthy. */
      health: KnowledgeHealth | null;
    };

/** The two masking switches of a source (K-187). */
export interface MaskSwitches {
  maskSecrets: boolean;
  maskPersonalData: boolean;
}
