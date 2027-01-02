import type { KnowledgeSource } from '@studio/contracts';
import { useId, useState, type ReactNode } from 'react';
import { InlineConfirm } from '../agents/parts';
import { Badge, Button, Panel, StatusIndicator } from '../ds';
import { t } from '../i18n';
import { formatDateTime, formatNumber } from '../lib/format';
import { CODE_DOCS, CONTENT_POLICY, SOURCE_KIND, SOURCE_STATUS } from './labels';

export interface SourceActions {
  /** Opens the import preview of the source; nothing is imported by this. */
  onPreview?(sourceId: string): void;
  onShowDocuments?(sourceId: string): void;
  /** Opens the edit dialog of the source (where the masking switches are, K-187). */
  onEdit?(sourceId: string): void;
  /** Turns the source on or off (`enabled`); an off source is not synced. */
  onEnabledChange?(sourceId: string, enabled: boolean): void;
  /** Called after the confirmation: the source's documents leave every bank (K-186). */
  onRemove?(sourceId: string): void;
  /** The source whose write (enable, remove) or preview is on its way. */
  busyId?: string | null;
  /** The source whose preview is being prepared. */
  previewingId?: string | null;
  /** Disables the actions that need the server or Hindsight (offline, a sync is running). */
  disabled?: boolean;
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-fg-muted">{label}</dt>
      <dd className="min-w-0 text-sm break-words text-fg">{children}</dd>
    </div>
  );
}

/** What the card says about masking; the switches themselves are in the edit dialog. */
function maskState(source: KnowledgeSource): string {
  const { maskSecrets, maskPersonalData } = source.options;
  if (maskSecrets && maskPersonalData) return t('knowledge.sources.mask.state.both');
  if (maskSecrets) return t('knowledge.sources.mask.state.secrets');
  if (maskPersonalData) return t('knowledge.sources.mask.state.personal');
  return t('knowledge.sources.mask.state.off');
}

/** One source: what it is, how much it holds, when it was last synced, who may read it. */
export function SourceCard({
  source,
  onPreview,
  onShowDocuments,
  onEdit,
  onEnabledChange,
  onRemove,
  busyId,
  previewingId,
  disabled,
}: { source: KnowledgeSource } & SourceActions) {
  const enabledNote = useId();
  const [removing, setRemoving] = useState(false);
  const status = SOURCE_STATUS[source.status];
  const busy = busyId === source.id;
  const deleting = source.state === 'deleting';
  return (
    <li
      className="flex flex-col gap-3 border-b border-line-subtle px-4 py-3.5 last:border-b-0"
      data-testid={`knowledge-source-${source.id}`}
      data-source-name={source.name}
      data-kind={source.kind}
      data-status={source.status}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <Badge>{t(SOURCE_KIND[source.kind].labelKey)}</Badge>
        {/* A source name can come from Jira or Confluence: plain text, never a link. */}
        <h3 className="min-w-0 text-sm font-semibold break-words text-fg">{source.name}</h3>
        <StatusIndicator
          tone={status.tone}
          label={t(status.labelKey)}
          pulse={source.status === 'syncing'}
          data-testid="knowledge-source-status"
        />
        <span className="ml-auto flex flex-wrap items-center gap-1">
          {onShowDocuments ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onShowDocuments(source.id)}
              aria-label={t('knowledge.sources.showDocumentsOf', { name: source.name })}
              data-testid="knowledge-source-documents"
            >
              {t('knowledge.sources.showDocuments')}
            </Button>
          ) : null}
          {onEdit && !deleting ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={disabled || busy}
              onClick={() => onEdit(source.id)}
              aria-label={t('knowledge.sources.editOf', { name: source.name })}
              data-testid="knowledge-source-edit"
            >
              {t('knowledge.sources.edit')}
            </Button>
          ) : null}
          {onRemove && !deleting ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={disabled || busy || removing}
              onClick={() => setRemoving(true)}
              aria-label={t('knowledge.sources.removeOf', { name: source.name })}
              data-testid="knowledge-source-remove"
            >
              {t('knowledge.sources.remove')}
            </Button>
          ) : null}
          {onPreview && !deleting ? (
            <Button
              size="sm"
              disabled={disabled || busy}
              loading={previewingId === source.id}
              onClick={() => onPreview(source.id)}
              aria-label={t('knowledge.sources.previewOf', { name: source.name })}
              data-testid="knowledge-source-preview"
            >
              {t('knowledge.sources.preview')}
            </Button>
          ) : null}
        </span>
      </div>
      {removing && onRemove ? (
        <InlineConfirm
          title={t('knowledge.sources.removeTitle')}
          body={t('knowledge.sources.removeBody', { name: source.name })}
          confirmLabel={t('knowledge.sources.remove')}
          danger
          busy={busy}
          onConfirm={() => {
            onRemove(source.id);
            setRemoving(false);
          }}
          onCancel={() => setRemoving(false)}
          testId="knowledge-source-remove-confirm"
        />
      ) : null}
      <dl className="grid grid-cols-2 gap-x-6 gap-y-2 @2xl:grid-cols-4">
        <Field label={t('knowledge.sources.documents')}>
          <span data-testid="knowledge-source-count">
            {t('knowledge.sources.documentCount', { count: formatNumber(source.documentCount) })}
          </span>
        </Field>
        <Field label={t('knowledge.sources.lastSync')}>
          {source.lastSyncAt === null ? (
            <span className="text-fg-secondary" data-testid="knowledge-source-synced">
              {t('knowledge.sources.neverSynced')}
            </span>
          ) : (
            <time dateTime={source.lastSyncAt} data-testid="knowledge-source-synced">
              {formatDateTime(source.lastSyncAt)}
            </time>
          )}
        </Field>
        <Field label={t('knowledge.sources.accessScope')}>
          <span className="font-mono text-xs" data-testid="knowledge-source-scope">
            {source.scope}
          </span>
        </Field>
        <Field label={t('knowledge.sources.bank')}>
          <span className="font-mono text-xs wrap-anywhere" data-testid="knowledge-source-bank">
            {source.bank}
          </span>
        </Field>
        <Field label={t('jira.contentPolicy.label')}>
          <span data-testid="knowledge-source-policy" data-policy={source.contentPolicy}>
            {t(CONTENT_POLICY[source.contentPolicy].labelKey)}
          </span>
        </Field>
        <Field label={t('knowledge.sources.area')}>
          <span data-testid="knowledge-source-area">{t(`knowledge.area.${source.area}`)}</span>
        </Field>
        <Field label={t('knowledge.sources.mask.title')}>
          <span
            data-testid="knowledge-source-mask"
            data-secrets={source.options.maskSecrets ? 'on' : 'off'}
            data-personal={source.options.maskPersonalData ? 'on' : 'off'}
          >
            {maskState(source)}
          </span>
        </Field>
        {source.kind === 'git' ? (
          <Field label={t('knowledge.codeDocs.title')}>
            <span data-testid="knowledge-source-code-docs" data-value={source.options.codeDocs}>
              {t(CODE_DOCS[source.options.codeDocs].labelKey)}
            </span>
          </Field>
        ) : null}
        {source.location.type === 'jira_connection' ? null : (
          <Field label={t('knowledge.sources.location')}>
            <span className="font-mono text-xs wrap-anywhere" data-testid="knowledge-source-path">
              {source.location.path}
            </span>
          </Field>
        )}
      </dl>
      {onEnabledChange && !deleting ? (
        <div className="flex min-w-0 flex-col gap-1">
          <label className="flex items-center gap-2 text-sm text-fg has-disabled:text-fg-muted">
            <input
              type="checkbox"
              checked={source.enabled}
              disabled={Boolean(disabled) || busy}
              onChange={(event) => onEnabledChange(source.id, event.target.checked)}
              aria-describedby={enabledNote}
              className="size-3.5 shrink-0 accent-brand"
              data-testid="knowledge-source-enabled"
            />
            {t('knowledge.sources.enabled')}
          </label>
          <p
            id={enabledNote}
            className="text-xs text-fg-muted"
            data-testid="knowledge-source-enabled-note"
          >
            {t(source.enabled ? 'knowledge.sources.enabledNote' : 'knowledge.sources.disabledNote')}
          </p>
        </div>
      ) : null}
    </li>
  );
}

export function SourceList({
  sources,
  onAddSource,
  ...actions
}: { sources: KnowledgeSource[]; onAddSource?: () => void } & SourceActions) {
  return (
    <Panel
      flush
      title={t('knowledge.sources.title')}
      actions={
        onAddSource ? (
          <Button size="sm" onClick={onAddSource} data-testid="knowledge-add-source">
            {t('knowledge.addSource')}
          </Button>
        ) : undefined
      }
    >
      <ul data-testid="knowledge-source-list" aria-label={t('knowledge.sources.listLabel')}>
        {sources.map((source) => (
          <SourceCard key={source.id} source={source} {...actions} />
        ))}
      </ul>
    </Panel>
  );
}
