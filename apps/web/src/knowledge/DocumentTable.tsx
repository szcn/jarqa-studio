import type { KnowledgeDocument, KnowledgeDocumentContent } from '@studio/contracts';
import { FileText } from 'lucide-react';
import { useState } from 'react';
import { InlineConfirm } from '../agents/parts';
import { readFailureText } from '../api/readFailure';
import { Badge, Button, Panel, Skeleton, StatusIndicator } from '../ds';
import { t } from '../i18n';
import { JiraText } from '../jira/JiraText';
import { cx } from '../lib/cx';
import { formatDateTime, formatNumber } from '../lib/format';
import { DOCUMENT_STATUS, errorCodeText, skipReasonText, SOURCE_KIND } from './labels';
import { QuietEmpty } from './parts';
import { stackAt6xl as stack } from './table';

const none = () => <span className="text-fg-muted">{t('knowledge.documents.none')}</span>;

/**
 * The stored text of one document, read only because the user asked for it (#249: it is as the
 * bank holds it, unmasked unless the source masks). It goes through `JiraText`: a plain text
 * node with its line breaks kept, so nothing that came from Jira, Confluence or a file becomes a
 * link, an image or a control.
 */
export function DocumentPreview({
  documentId,
  content,
  error,
  onClose,
}: {
  documentId: string;
  /** null while the text is being read, or when the read failed (`error`). */
  content: KnowledgeDocumentContent | null;
  error?: unknown;
  onClose?: () => void;
}) {
  const failed = content === null && error !== undefined && error !== null;
  const failure = failed ? readFailureText(error) : null;
  return (
    <Panel
      title={t('knowledge.documents.previewTitle')}
      kicker={documentId}
      data-testid="knowledge-document-preview"
      data-document-id={documentId}
      aria-busy={content === null && !failed ? 'true' : undefined}
      actions={
        onClose ? (
          <Button size="sm" variant="ghost" onClick={onClose} data-testid="knowledge-preview-close">
            {t('knowledge.documents.previewClose')}
          </Button>
        ) : undefined
      }
    >
      {failure ? (
        <p
          className="text-sm whitespace-pre-line text-failure"
          role="alert"
          data-testid="knowledge-document-preview-error"
        >
          {t('knowledge.documents.previewError')}
          {'\n'}
          {failure.summary}
          {failure.detail ? `\n${failure.detail}` : ''}
        </p>
      ) : content === null ? (
        <div
          className="flex flex-col gap-3"
          role="status"
          aria-label={t('knowledge.documents.previewLoading')}
        >
          <Skeleton className="h-3 w-80 max-w-full" />
          <Skeleton className="h-3 w-64 max-w-full" />
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <p className="text-xs text-pretty text-fg-muted" data-testid="knowledge-document-note">
            {t('knowledge.documents.previewNote')}
          </p>
          <JiraText
            text={content.text}
            className="max-h-96 overflow-auto rounded-sm border border-line bg-sunken px-3 py-2 text-sm text-fg-body"
            testId="knowledge-document-text"
          />
          {content.truncated ? (
            <p className="text-xs text-fg-muted" data-testid="knowledge-document-truncated">
              {t('knowledge.documents.previewTruncated')}
            </p>
          ) : null}
        </div>
      )}
    </Panel>
  );
}

export interface DocumentTableProps {
  documents: KnowledgeDocument[];
  /** The source's name, for the panel's kicker. */
  sourceName?: string;
  /** Reads the stored text. Offered only for a document that is in a bank. */
  onPreview?(documentId: string): void;
  /** Called after the user confirmed: out of the bank, and kept out of later syncs. */
  onDelete?(documentId: string): void;
  /** Clears the user's exclusion: the next sync brings the document back. */
  onInclude?(documentId: string): void;
  /** The id whose delete or include is on its way. */
  busyId?: string | null;
  /** There are more documents on the server. */
  onLoadMore?: () => void;
  loadingMore?: boolean;
  /** Why the last delete or include failed. */
  actionError?: string | null;
}

/**
 * The documents of a source: the stable id, its state in the bank, where it came from (as
 * text), its version or commit, when it changed, what was found in it (counts) and its content
 * hash. Deleting asks first, inline.
 */
export function DocumentTable({
  documents,
  sourceName,
  onPreview,
  onDelete,
  onInclude,
  busyId,
  onLoadMore,
  loadingMore,
  actionError,
}: DocumentTableProps) {
  const [confirming, setConfirming] = useState<string | null>(null);
  const hasActions = Boolean(onPreview || onDelete || onInclude);
  if (documents.length === 0) {
    return (
      <Panel
        flush
        title={t('knowledge.documents.title')}
        kicker={sourceName}
        data-testid="knowledge-documents"
      >
        <QuietEmpty icon={<FileText />} testId="knowledge-documents-empty">
          {t('knowledge.documents.empty')}
        </QuietEmpty>
      </Panel>
    );
  }
  return (
    <Panel
      flush
      title={t('knowledge.documents.title')}
      kicker={sourceName}
      data-testid="knowledge-documents"
    >
      {confirming !== null && onDelete ? (
        <div className="border-b border-line-subtle px-4 py-3">
          <InlineConfirm
            title={t('knowledge.documents.deleteTitle')}
            body={t('knowledge.documents.deleteBody', { id: confirming })}
            confirmLabel={t('knowledge.documents.delete')}
            danger
            busy={busyId === confirming}
            onConfirm={() => {
              onDelete(confirming);
              setConfirming(null);
            }}
            onCancel={() => setConfirming(null)}
            testId="knowledge-document-delete-confirm"
          />
        </div>
      ) : null}
      {actionError ? (
        <p
          className="border-b border-line-subtle px-4 py-2 text-sm whitespace-pre-line text-failure"
          role="alert"
          data-testid="knowledge-document-action-error"
        >
          {actionError}
        </p>
      ) : null}
      {/* Eight columns need the container width of 72rem; below it each row is a card. */}
      <table className={stack.table}>
        <caption className="sr-only">{t('knowledge.documents.tableLabel')}</caption>
        <thead className={stack.head}>
          <tr className={stack.headRow}>
            {(
              [
                'document',
                'state',
                'sourceLink',
                'version',
                'updatedAt',
                'found',
                'contentHash',
              ] as const
            ).map((column) => (
              <th key={column} scope="col" className={stack.headCell}>
                {t(`knowledge.documents.${column}`)}
              </th>
            ))}
            {hasActions ? (
              <th scope="col" className={stack.headCell}>
                {t('knowledge.documents.actions')}
              </th>
            ) : null}
          </tr>
        </thead>
        <tbody className={stack.body}>
          {documents.map((document) => {
            const status = DOCUMENT_STATUS[document.status];
            const inBank = document.bank !== null;
            const excluded = document.skipReason === 'user_excluded';
            const busy = busyId === document.documentId;
            return (
              <tr
                key={document.documentId}
                className={stack.row}
                data-testid="knowledge-document-row"
                data-document-id={document.documentId}
                data-status={document.status}
                data-in-bank={inBank ? 'true' : 'false'}
              >
                {/* The id is the row's name: it gets the room, so it breaks as little as it can. */}
                <th scope="row" className={cx(stack.cell, stack.full, 'font-normal @6xl:w-[28%]')}>
                  <span className="flex flex-col gap-1">
                    <span className="flex flex-wrap items-center gap-1.5">
                      <Badge>{t(SOURCE_KIND[document.sourceType].labelKey)}</Badge>
                      <span
                        className="font-mono text-xs break-all text-fg"
                        data-testid="knowledge-document-id"
                      >
                        {document.documentId}
                      </span>
                    </span>
                    {document.title ? (
                      <JiraText
                        as="span"
                        text={document.title}
                        className="text-sm text-fg-secondary"
                        testId="knowledge-document-title"
                      />
                    ) : null}
                  </span>
                </th>
                <td
                  className={cx(stack.cell, stack.full, '@6xl:min-w-36')}
                  data-testid="knowledge-document-status"
                >
                  <span className="flex flex-col gap-0.5">
                    <StatusIndicator tone={status.tone} label={t(status.labelKey)} />
                    {document.skipReason ? (
                      <span className="text-xs text-fg-secondary">
                        {skipReasonText(document.skipReason)}
                      </span>
                    ) : null}
                    {document.errorCode ? (
                      <span className="text-xs text-failure">
                        {errorCodeText(document.errorCode)}
                      </span>
                    ) : null}
                  </span>
                </td>
                {/* The address is text to read and copy, not a link (same rule as Jira text). */}
                <td
                  className={cx(
                    stack.cell,
                    stack.label,
                    stack.full,
                    'font-mono text-xs break-all text-fg-secondary @6xl:min-w-36',
                  )}
                  data-label={t('knowledge.documents.sourceLink')}
                  data-testid="knowledge-document-source"
                >
                  {document.sourceUrl ?? none()}
                </td>
                <td
                  className={cx(
                    stack.cell,
                    stack.label,
                    'font-mono text-xs break-all text-fg-secondary',
                  )}
                  data-label={t('knowledge.documents.version')}
                  data-testid="knowledge-document-version"
                >
                  {document.version ?? document.commit ?? none()}
                  {document.version && document.commit ? ` · ${document.commit}` : null}
                </td>
                <td
                  className={cx(
                    stack.cell,
                    stack.label,
                    'text-xs text-fg-secondary @6xl:whitespace-nowrap',
                  )}
                  data-label={t('knowledge.documents.updatedAt')}
                >
                  {document.updatedAt === null ? (
                    none()
                  ) : (
                    <time dateTime={document.updatedAt}>{formatDateTime(document.updatedAt)}</time>
                  )}
                </td>
                <td
                  className={cx(
                    stack.cell,
                    stack.label,
                    'text-xs text-fg-secondary @6xl:whitespace-nowrap',
                  )}
                  data-label={t('knowledge.documents.found')}
                  data-testid="knowledge-document-found"
                  data-secrets={document.found.secrets}
                  data-personal={document.found.personal}
                >
                  {t('knowledge.documents.foundCounts', {
                    secrets: formatNumber(document.found.secrets),
                    personal: formatNumber(document.found.personal),
                  })}
                  {document.maskApplied.secrets || document.maskApplied.personal ? (
                    <span className="block text-fg-muted">{t('knowledge.documents.masked')}</span>
                  ) : null}
                </td>
                <td
                  className={cx(
                    stack.cell,
                    stack.label,
                    'truncate font-mono text-xs text-fg-secondary @6xl:max-w-20',
                  )}
                  data-label={t('knowledge.documents.contentHash')}
                  title={document.contentHash ?? undefined}
                  data-testid="knowledge-document-hash"
                >
                  {document.contentHash ?? none()}
                </td>
                {hasActions ? (
                  <td className={cx(stack.cell, stack.full, '@6xl:py-1.5')}>
                    <span className="flex flex-wrap items-center gap-1 @6xl:flex-nowrap">
                      {onPreview && inBank ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          // On a card the borderless button's text stands on the card's edge.
                          className="-ml-2 @6xl:ml-0"
                          onClick={() => onPreview(document.documentId)}
                          aria-label={t('knowledge.documents.previewOf', {
                            id: document.documentId,
                          })}
                          data-testid="knowledge-document-preview-button"
                        >
                          {t('knowledge.documents.preview')}
                        </Button>
                      ) : null}
                      {onDelete && inBank ? (
                        <Button
                          size="sm"
                          variant="danger"
                          disabled={confirming !== null || busy}
                          onClick={() => setConfirming(document.documentId)}
                          aria-label={t('knowledge.documents.deleteOf', {
                            id: document.documentId,
                          })}
                          data-testid="knowledge-document-delete"
                        >
                          {t('knowledge.documents.delete')}
                        </Button>
                      ) : null}
                      {onInclude && excluded ? (
                        <Button
                          size="sm"
                          loading={busy}
                          onClick={() => onInclude(document.documentId)}
                          aria-label={t('knowledge.documents.includeOf', {
                            id: document.documentId,
                          })}
                          data-testid="knowledge-document-include"
                        >
                          {t('knowledge.documents.include')}
                        </Button>
                      ) : null}
                    </span>
                  </td>
                ) : null}
              </tr>
            );
          })}
        </tbody>
      </table>
      {onLoadMore ? (
        <div className="border-t border-line-subtle px-4 py-2.5">
          <Button
            size="sm"
            loading={loadingMore}
            onClick={onLoadMore}
            data-testid="knowledge-documents-more"
          >
            {t('knowledge.documents.more')}
          </Button>
        </div>
      ) : null}
    </Panel>
  );
}
