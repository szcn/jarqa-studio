import { WifiOff, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { deriveStatus } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { t } from '../i18n';

/** Non-blocking notice while the server is unreachable. Comes back on the next outage. */
export function OfflineBanner() {
  const unreachable = useConnection((state) => deriveStatus(state) === 'unreachable');
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (!unreachable) setDismissed(false);
  }, [unreachable]);

  if (!unreachable || dismissed) return null;
  return (
    <div
      role="status"
      data-testid="offline-banner"
      className="flex shrink-0 items-start gap-2.5 border-b border-line bg-warning-soft py-2 pr-2 pl-4 text-sm"
    >
      <WifiOff className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
      <p className="min-w-0 flex-1 text-fg-body">
        <span className="font-medium text-fg">{t('connection.bannerTitle')}</span>{' '}
        {t('connection.bannerBody')}
      </p>
      <button
        type="button"
        aria-label={t('connection.bannerDismiss')}
        onClick={() => setDismissed(true)}
        className="inline-flex size-6 shrink-0 items-center justify-center rounded-xs text-fg-secondary transition-colors motion-fast hover:bg-hover hover:text-fg"
      >
        <X className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}
