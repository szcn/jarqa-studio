import { LogIn } from 'lucide-react';
import { EmptyState } from '../ds';
import { t } from '../i18n';

/**
 * FAZ 10 (K-342, §5.2): the whole app when the person is not signed in. In a pod every `/api`
 * request needs an identity header the SSO proxy sets; without it `GET /api/me` answers 401
 * `identity_required`, and so would every other call, so there is nothing to show but how to get
 * in. This never appears in the local install (there `/api/me` always answers 200).
 */
export function IdentityRequired() {
  return (
    <div
      className="flex h-full min-h-full items-center justify-center bg-canvas p-6"
      data-testid="identity-required"
    >
      <EmptyState
        headingLevel={1}
        icon={<LogIn aria-hidden="true" />}
        title={t('deployment.identityRequiredTitle')}
        description={t('deployment.identityRequiredBody')}
      />
    </div>
  );
}
