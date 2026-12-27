import type { McpConnectionListResponse } from '@studio/contracts';
import { Plus } from 'lucide-react';
import { useRef, useState } from 'react';
import { useMcpConnections } from '../../api/mcpQueries';
import { readFailureText } from '../../api/readFailure';
import { Button, ErrorState, Panel, Skeleton } from '../../ds';
import { t } from '../../i18n';
import { restoreFocus } from '../jira/parts';
import { isOnline } from '../machine';
import { useConnection } from '../monitor';
import { McpConnectionForm } from './McpConnectionForm';
import { McpConnectionItem } from './McpConnectionItem';

/** Whether the server gives connections to agents now, as the list's `policy` says. */
function PolicyNote({ policy }: { policy: McpConnectionListResponse['policy'] }) {
  if (policy.guards === 'on' && !policy.withGuards)
    return (
      <div
        role="note"
        className="border-b border-line-subtle bg-warning-soft px-4 py-3"
        data-testid="mcp-policy-off"
      >
        <h3 className="text-sm font-medium text-fg">{t('mcp.policy.offTitle')}</h3>
        <p className="mt-0.5 text-sm text-pretty text-fg-body">{t('mcp.policy.offBody')}</p>
      </div>
    );
  return (
    <p
      className="border-b border-line-subtle px-4 py-2.5 text-xs text-pretty text-fg-secondary"
      data-testid="mcp-policy-attached"
      data-guards={policy.guards}
    >
      {t(policy.guards === 'on' ? 'mcp.policy.attachedWithGuards' : 'mcp.policy.attached')}
    </p>
  );
}

/**
 * K-332: the external MCP servers card of the Connections page. Listed from
 * `GET /api/mcp-connections` and kept current by `mcp.connection.changed`; added, edited,
 * tested and deleted here. Secret values are only ever written (per name, on the row).
 */
export function McpPanel() {
  const online = useConnection(isOnline);
  const query = useMcpConnections();
  const [adding, setAdding] = useState(false);
  const addRef = useRef<HTMLButtonElement>(null);
  const data = query.data;

  return (
    <Panel
      flush
      title={t('mcp.title')}
      data-testid="mcp-panel"
      actions={
        <Button
          ref={addRef}
          size="sm"
          disabled={data === undefined || adding}
          aria-expanded={adding}
          icon={<Plus className="size-3.5" aria-hidden="true" />}
          onClick={() => setAdding(true)}
          data-testid="mcp-add-open"
        >
          {t('mcp.add')}
        </Button>
      }
    >
      <p className="border-b border-line-subtle px-4 py-3 text-sm text-pretty text-fg-muted">
        {t('mcp.body')}
      </p>
      {data ? <PolicyNote policy={data.policy} /> : null}
      {adding ? (
        <McpConnectionForm
          connection={null}
          onDone={() => {
            setAdding(false);
            restoreFocus(addRef);
          }}
          onCancel={() => {
            setAdding(false);
            restoreFocus(addRef);
          }}
        />
      ) : null}
      {data ? (
        data.items.length === 0 ? (
          adding ? null : (
            <div className="px-4 py-3.5" data-testid="mcp-empty">
              <p className="text-sm font-medium text-fg">{t('mcp.emptyTitle')}</p>
              <p className="text-sm text-pretty text-fg-muted">{t('mcp.emptyBody')}</p>
            </div>
          )
        ) : (
          <ul aria-label={t('mcp.listLabel')} data-testid="mcp-list" data-count={data.items.length}>
            {data.items.map((connection) => (
              <McpConnectionItem key={connection.id} connection={connection} />
            ))}
          </ul>
        )
      ) : query.isError ? (
        <div className="p-4">
          <ErrorState
            compact
            title={t('mcp.loadError')}
            description={readFailureText(query.error).summary}
            detail={readFailureText(query.error).detail ?? undefined}
            actions={
              <Button size="sm" onClick={() => void query.refetch()} data-testid="mcp-retry">
                {t('common.retry')}
              </Button>
            }
          />
        </div>
      ) : !online ? (
        <p className="px-4 py-3.5 text-sm text-fg-muted" data-testid="mcp-offline">
          {t('mcp.offline')}
        </p>
      ) : (
        <div
          className="flex flex-col gap-3 p-4"
          role="status"
          aria-label={t('mcp.loading')}
          data-testid="mcp-loading"
        >
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-3 w-72" />
        </div>
      )}
    </Panel>
  );
}
