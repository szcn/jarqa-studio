// First on purpose: configures zod before any contract schema is created (see the module).
import './zod-config';
import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import './styles/index.css';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { startConversationDrafts } from './chat/drafts';
import { startChat } from './chat/store';
import { startChatsSync } from './chats/queries';
import { connectionMonitor, useConnection } from './connection/monitor';
import { toast } from './ds';
import { t } from './i18n';
import { trackInputModality } from './lib/modality';
import { startSync } from './sync/resources';

// Local-first stores reconcile whenever the server becomes reachable. A toast is shown only
// when that follows an outage the user actually saw, never on a normal first load.
let sawOutage = false;
useConnection.subscribe((state) => {
  if (state.health === 'failed') sawOutage = true;
});

startSync(connectionMonitor, ({ pushedLocalChanges }) => {
  if (!sawOutage) return;
  sawOutage = false;
  toast({
    tone: 'success',
    title: t('connection.restoredTitle'),
    description: pushedLocalChanges
      ? t('connection.restoredSynced')
      : t('connection.restoredPlain'),
  });
});
// Conversations: events and stream pieces flow into the chat store, and it re-reads what may
// be stale. Nothing is ever sent from here; a message goes out only on a user action.
startChat(connectionMonitor);
startConversationDrafts(connectionMonitor);
// K-450: the sidebar's last conversations and the /chats table are server lists; a change of the
// chat store, a run or a question reads them again.
startChatsSync(connectionMonitor);
// Skills, agents, runs, drafts and questions are query-cached; their events invalidate what
// they made stale. Loaded apart from the entry chunk: the query library is not needed for the
// shell, and nothing can be stale before a first query exists.
void import('./api/definitionQueries').then(({ startDefinitionSync }) =>
  startDefinitionSync(connectionMonitor),
);
// The provider list: `runtime.*` events and failed replies make it stale.
void import('./api/queries').then(({ startProviderSync }) => startProviderSync(connectionMonitor));
// Test runs, their steps, assertions, evidence and environments: the same, for `run.*` events.
void import('./api/runQueries').then(({ startRunSync }) => startRunSync(connectionMonitor));
// FAZ 8: task graphs (`multi_agent`, `workflow_graph`, the multi-agent view): `graph.*` events.
void import('./api/graphs').then(({ startGraphSync }) => startGraphSync(connectionMonitor));
// FAZ 8 §10: which events can change the workspace view (a server suggestion built before one
// of them is stale; tool, message and frame events are not among them).
void import('./workspace/viewSuggestion').then(({ startViewTriggerSync }) =>
  startViewTriggerSync(connectionMonitor),
);
// Jira connections, reads, contexts, drafts and write approvals: the same, for `jira.*` events.
void import('./api/jiraQueries').then(({ startJiraSync }) => startJiraSync(connectionMonitor));
// K-332: external MCP connections, for `mcp.connection.changed`.
void import('./api/mcpQueries').then(({ startMcpSync }) => startMcpSync(connectionMonitor));
// The Bitrise token and the mobile test builds, for `app.build.changed`.
void import('./api/appBuildsQueries').then(({ startAppBuildSync }) =>
  startAppBuildSync(connectionMonitor),
);
// Knowledge sources, sync runs and documents: the same, for `knowledge.*` events.
void import('./api/knowledgeQueries').then(({ startKnowledgeSync }) =>
  startKnowledgeSync(connectionMonitor),
);
// FAZ 7.4: the gateway reads every screen shares (status, settings, banks, the skills' modes, the
// usage log): the Bilgi page, the skill page, Skill Mode and the workspace panel.
void import('./api/knowledgeGateway').then(({ startKnowledgeGatewaySync }) =>
  startKnowledgeGatewaySync(connectionMonitor),
);
// FAZ 7.4: a conversation's knowledge settings, used sources, stages and traces (Skill Mode, the
// `knowledge_sources` panel, the test plan): `knowledge.activity` folds in, the rest is re-read.
void import('./api/knowledgeContext').then(({ startKnowledgeContextSync }) =>
  startKnowledgeContextSync(connectionMonitor),
);
// A draft an agent writes in the conversation on screen opens its panel by itself, once.
void import('./workspace/draftAutoOpen').then(({ startDraftAutoOpen }) =>
  startDraftAutoOpen(connectionMonitor),
);
// The view model (which panel deserves the screen, what each agent is doing): one subscription
// to the same events, kept in memory only and repaired from REST. It reads; it never sends.
void import('./viewmodel/sync').then(({ startViewModel }) => startViewModel(connectionMonitor));
connectionMonitor.start();
trackInputModality();

const root = document.getElementById('root');
if (!root) throw new Error('Missing #root element');
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
