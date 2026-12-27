import type { AgentSummary } from '@studio/contracts';
import { useQuery } from '@tanstack/react-query';
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { agentsApi } from '../api/agents';
import { definitionKeys, useAgents } from '../api/definitionQueries';
import { queryClient } from '../api/queries';

/**
 * Display names of agents, for everything a conversation shows about them (who replied, who
 * took over, who asked). One read of the agent list serves the whole message list. An agent
 * the list does not carry (archived, deleted, list not read yet) is shown by its id: the id is
 * what the server stored, a made-up name would not be.
 */
export interface AgentNames {
  name(agentId: string): string;
  get(agentId: string): AgentSummary | undefined;
}

const UNKNOWN: AgentNames = { name: (agentId) => agentId, get: () => undefined };

const AgentNamesContext = createContext<AgentNames>(UNKNOWN);

export function agentNamesOf(agents: readonly AgentSummary[] | undefined): AgentNames {
  if (agents === undefined || agents.length === 0) return UNKNOWN;
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  return { name: (agentId) => byId.get(agentId)?.name ?? agentId, get: (id) => byId.get(id) };
}

export function AgentNamesProvider({ children }: { children: ReactNode }) {
  const { data } = useAgents();
  const names = useMemo(() => agentNamesOf(data?.items), [data]);
  return <AgentNamesContext value={names}>{children}</AgentNamesContext>;
}

export const useAgentNames = (): AgentNames => useContext(AgentNamesContext);

/**
 * The display name of one agent wherever it is shown (#439): inside the message list from its
 * provider; elsewhere (a workspace panel, a graph task's question) from the agent list the page
 * already holds, with no request of its own. Unknown: the id, as the server stored it.
 */
export function useAgentName(agentId: string): string {
  const provided = useContext(AgentNamesContext);
  const cached = useQuery(
    {
      queryKey: definitionKeys.agentList(null),
      queryFn: () => agentsApi.list({}),
      enabled: false,
    },
    queryClient,
  );
  if (provided !== UNKNOWN) return provided.name(agentId);
  return cached.data?.items.find((agent) => agent.id === agentId)?.name ?? agentId;
}
