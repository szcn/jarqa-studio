import { useLocation } from '@tanstack/react-router';
import { ExternalLink } from 'lucide-react';
import { Tooltip } from '../ds';
import { t } from '../i18n';
import { cx } from '../lib/cx';
import { embedded } from './host';

/** K-437: the open page in a browser tab of its own. Only inside another application's frame. */
export function OpenInTab({ className }: { className?: string }) {
  const address = useLocation({ select: (location) => location.href });
  if (!embedded) return null;
  return (
    <Tooltip content={t('topbar.openInTab')}>
      <a
        href={address}
        target="_blank"
        rel="noreferrer"
        aria-label={t('topbar.openInTab')}
        data-testid="open-in-tab"
        className={cx(
          'inline-flex size-8 shrink-0 items-center justify-center rounded-sm text-fg-secondary transition-colors motion-fast hover:bg-hover hover:text-fg',
          className,
        )}
      >
        <ExternalLink className="size-4" aria-hidden="true" />
      </a>
    </Tooltip>
  );
}
