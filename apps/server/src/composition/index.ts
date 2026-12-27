/**
 * FAZ 8 package C: skill composition (§7) wired. `createComposition` is called once in the
 * composition root (`app.ts`); the tool module is registered there before any run starts.
 */
import type BetterSqlite3 from 'better-sqlite3';
import type { AgentSystem } from '../agents/index.ts';
import type { EventBus } from '../events/bus.ts';
import type { KnowledgeFlow } from '../knowledge/flow.ts';
import type { Logger } from '../logger.ts';
import type { ProviderKind } from '@studio/contracts';
import type { SkillService } from '../skills/service.ts';
import { CompositionService } from './service.ts';
import type { CompositionJiraPort } from './service.ts';
import { CompositionStore } from './store.ts';
import { compositionToolModule } from './tools.ts';

export { CompositionService } from './service.ts';
export type { CompositionJiraPort } from './service.ts';

export interface Composition {
  readonly service: CompositionService;
  /** Startup: compositions a previous process left running become `failed` (`interrupted`). */
  recover(): number;
  shutdown(): void;
  dispose(): void;
}

export function createComposition(options: {
  sqlite: BetterSqlite3.Database;
  bus: EventBus;
  logger: Logger;
  skills: SkillService;
  agents: AgentSystem;
  knowledge: () => KnowledgeFlow | null;
  jira: () => CompositionJiraPort | null;
  conversation: (id: string) => { providerKind: ProviderKind; model: string | null } | undefined;
}): Composition {
  const service = new CompositionService({
    store: new CompositionStore(options.sqlite),
    ...options,
  });
  options.agents.registerToolModule(compositionToolModule(() => service));
  // K-146: saving the composition's draft to the library is recorded on the composition.
  const unsubscribe = options.agents.drafts.onSaved((draft) => {
    if (draft.compositionId) service.onDraftSaved(draft.id, draft.savedRevision);
  });
  // #437 (K-311): no library save while a conflict is unresolved (non-mandatory ones: by name).
  const unguard = options.agents.drafts.addSaveGuard((draft, save) =>
    service.guardSave(draft, save),
  );
  // #422 (K-289): a composition's draft written elsewhere is checked again against its text.
  const unsubscribeChanged = options.agents.drafts.onChanged((draft) => {
    if (draft.compositionId) service.onDraftChanged(draft);
  });
  // #421 (K-290): the user's decision on the composer's proposal moves its rules in (or drops them).
  const unsubscribeDecided = options.agents.drafts.onProposalDecided((draft, proposal) => {
    if (draft.compositionId) service.onDraftChanged(draft, proposal);
  });
  return {
    service,
    recover: () => service.recover(),
    shutdown: () => service.shutdown(),
    dispose: () => {
      unsubscribe();
      unguard();
      unsubscribeChanged();
      unsubscribeDecided();
    },
  };
}

/** The focused Jira read for a composition: criterion ids; their text only when the policy allows. */
export function jiraFocusPort(jira: {
  context(conversationId: string): {
    focus: { connectionId: string; readId: string } | null;
    read: { criteria: ReadonlyArray<{ id: string; text: string }> } | null;
  };
  contentPolicy(connectionId: string): 'external_model_allowed' | 'local_only';
}): CompositionJiraPort {
  return {
    focus(conversationId) {
      try {
        const context = jira.context(conversationId);
        if (!context.focus || !context.read) return null;
        const open = jira.contentPolicy(context.focus.connectionId) === 'external_model_allowed';
        return {
          readId: context.focus.readId,
          criteria: context.read.criteria.map((c) => ({ id: c.id, text: open ? c.text : null })),
        };
      } catch {
        return null;
      }
    },
  };
}
