import { Link, useLocation } from '@tanstack/react-router';
import { ArrowLeft } from 'lucide-react';
import { buttonClass, EmptyState } from '../ds';
import { t } from '../i18n';

export function NotFoundPage() {
  const pathname = useLocation({ select: (location) => location.pathname });
  return (
    <div className="flex min-h-full items-center justify-center p-6" data-testid="not-found">
      <EmptyState
        headingLevel={1}
        kicker={<span className="kicker">{t('notFound.kicker')}</span>}
        title={t('notFound.title')}
        description={t('notFound.body')}
        actions={
          <Link to="/" className={buttonClass('secondary')}>
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            {t('common.backToSkillMode')}
          </Link>
        }
      >
        <code className="max-w-full truncate rounded-sm border border-line bg-sunken px-2 py-1 font-mono text-xs text-fg-body">
          {pathname}
        </code>
      </EmptyState>
    </div>
  );
}
