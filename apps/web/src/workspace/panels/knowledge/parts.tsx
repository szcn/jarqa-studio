import type {
  KnowledgeBasis,
  KnowledgeDocumentInfo,
  KnowledgePlanSource,
  KnowledgePrivacyState,
} from '@studio/contracts';
import { Link } from '@tanstack/react-router';
import { FileCode2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { Badge } from '../../../ds';
import { t } from '../../../i18n';
import { JiraText } from '../../../jira/JiraText';
import { cx } from '../../../lib/cx';
import { formatDateTime } from '../../../lib/format';
import {
  BASIS,
  docKindLabel,
  privacyModeLabel,
  privacySourceText,
  sourceKindLabel,
  VERIFICATION,
} from './labels';

/*
 * Pieces the knowledge panel, the composer control and the test plan share. Everything a
 * document carries (title, address, version) is DATA from a company source: it is drawn as a
 * plain text node (`JiraText`), never as a link, markup or a label of a control.
 */

export const linkClass =
  'min-w-0 rounded-xs text-left text-sm break-words text-running underline decoration-line-strong underline-offset-2 hover:decoration-current';

/** K-222: shown wherever code-derived knowledge may reach the agents. */
export function CodeDerivedMark({ className }: { className?: string }) {
  return (
    <span
      data-testid="knowledge-code-derived"
      className={cx('inline-flex items-center gap-1 text-xs text-warning', className)}
    >
      <FileCode2 aria-hidden="true" className="size-3.5 shrink-0" />
      {t('knowledgeContext.privacy.codeDerived')}
    </span>
  );
}

/** The mode in force, where it came from, and the code-derived mark when it is on. */
export function PrivacyLine({ privacy }: { privacy: KnowledgePrivacyState }) {
  return (
    <p
      data-testid="knowledge-privacy"
      data-mode={privacy.mode}
      data-source={privacy.source}
      className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fg-secondary"
    >
      <span>
        {t('knowledgeContext.privacy.inForce')}:{' '}
        <span className="font-medium text-fg">{privacyModeLabel(privacy.mode)}</span>
      </span>
      <span className="text-fg-muted">· {privacySourceText(privacy)}</span>
      {privacy.codeDerivedActive ? <CodeDerivedMark /> : null}
    </p>
  );
}

export function BasisBadge({ basis }: { basis: KnowledgeBasis }) {
  const info = BASIS[basis];
  return (
    <span data-testid="knowledge-basis" data-basis={basis}>
      <Badge tone={info.tone}>{t(info.labelKey)}</Badge>
    </span>
  );
}

type BadgeFacts = Pick<
  KnowledgeDocumentInfo,
  'title' | 'docKind' | 'verification' | 'sourceType' | 'codeDerived'
>;

/** The document's title as text, or the panel's own word when it has none. */
export function DocumentTitle({ title }: { title: string | null }) {
  return title === null || title.trim() === '' ? (
    <span className="text-sm text-fg-muted">{t('knowledgeContext.document.untitled')}</span>
  ) : (
    <JiraText as="span" text={title} className="text-sm font-medium text-fg" />
  );
}

/** Kind, verification and source type as small badges. */
export function DocumentBadges({ document }: { document: BadgeFacts }) {
  const verification = VERIFICATION[document.verification];
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {document.sourceType === null ? null : <Badge>{sourceKindLabel(document.sourceType)}</Badge>}
      <Badge>{docKindLabel(document.docKind)}</Badge>
      <span data-testid="knowledge-verification" data-verification={document.verification}>
        <Badge tone={verification.tone}>{t(verification.labelKey)}</Badge>
      </span>
    </span>
  );
}

/** One labelled fact of a document. */
export function DocFact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
      <dt className="text-xs text-fg-secondary">{label}:</dt>
      <dd className="min-w-0 text-sm break-words text-fg-body">{children}</dd>
    </div>
  );
}

const unknown = () => (
  <span className="text-fg-muted">{t('knowledgeContext.document.unknown')}</span>
);

/** Id, bank, address (plain text), version and recency of a document. */
export function DocumentFacts({ document }: { document: KnowledgeDocumentInfo }) {
  return (
    <dl className="flex min-w-0 flex-col gap-1">
      <DocFact label={t('knowledgeContext.document.id')}>
        <span data-testid="knowledge-document-id" className="font-mono text-xs break-all">
          {document.documentId}
        </span>
      </DocFact>
      <DocFact label={t('knowledgeContext.document.bank')}>
        <span className="font-mono text-xs">{document.bank}</span>
      </DocFact>
      <DocFact label={t('knowledgeContext.document.url')}>
        {document.sourceUrl === null ? (
          unknown()
        ) : (
          <JiraText
            as="span"
            text={document.sourceUrl}
            testId="knowledge-source-url"
            className="font-mono text-xs break-all"
          />
        )}
      </DocFact>
      <DocFact label={t('knowledgeContext.document.version')}>
        {document.version === null ? (
          unknown()
        ) : (
          <JiraText as="span" text={document.version} className="font-mono text-xs" />
        )}
      </DocFact>
      <DocFact label={t('knowledgeContext.document.updatedAt')}>
        {document.updatedAt === null ? (
          unknown()
        ) : (
          <time data-testid="knowledge-updated-at" dateTime={document.updatedAt}>
            {formatDateTime(document.updatedAt)}
          </time>
        )}
      </DocFact>
    </dl>
  );
}

/** The Bilgi screen's documents section (the router link keeps the open conversation). */
export function KnowledgeDocumentsLink({ children }: { children?: ReactNode }) {
  return (
    <Link
      to="/knowledge"
      search={{ tab: 'documents' } as never}
      data-testid="knowledge-documents-link"
      className="text-xs text-brand-text underline underline-offset-2"
    >
      {children ?? t('knowledgeContext.document.openInKnowledge')}
    </Link>
  );
}

/** A plan's source by its label: the `K1` chip of a scenario, with the document's title. */
export function sourceByLabel(
  sources: readonly KnowledgePlanSource[] | undefined,
): Map<string, KnowledgePlanSource> {
  return new Map((sources ?? []).map((source) => [source.label, source]));
}
