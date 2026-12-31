import { ShieldCheck } from 'lucide-react';
import { EmptyState } from '../ds';
import { t } from '../i18n';
import { cx } from '../lib/cx';

/**
 * K-429: the one line a Test mühendisi reads on a page whose write controls are not drawn for
 * them ("Değişikliği yönetici yapar."). The caller draws it only when `useMayWriteShared()` is
 * false.
 */
export function SharedReadOnlyNote({
  className,
  inline = false,
}: {
  className?: string;
  /** Inside a sentence's own paragraph (an empty state's description). */
  inline?: boolean;
}) {
  const Tag = inline ? 'span' : 'p';
  return (
    <Tag
      className={cx(inline ? undefined : 'text-sm text-fg-secondary', className)}
      data-testid="shared-read-only"
    >
      {t('roles.sharedNote')}
    </Tag>
  );
}

/** K-429: a draft a Test mühendisi cannot save to the library ("Kaydetmeyi yönetici yapar."). */
export function SaveByAdminNote({ className }: { className?: string }) {
  return (
    <p className={cx('text-xs text-fg-secondary', className)} data-testid="save-by-admin">
      {t('roles.saveNote')}
    </p>
  );
}

/**
 * K-429: a page that is an administrator's alone, opened by its address by somebody else: an
 * empty state that says so. Not an error and not a blank page.
 */
export function AdminOnlyPage({ title }: { title: string }) {
  return (
    <div className="flex min-h-full items-center justify-center p-6" data-testid="admin-only-page">
      <EmptyState
        headingLevel={1}
        icon={<ShieldCheck aria-hidden="true" />}
        title={title}
        description={t('roles.adminOnlyPage')}
      />
    </div>
  );
}
