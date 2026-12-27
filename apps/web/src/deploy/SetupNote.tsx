import { t, type MessageKey } from '../i18n';
import { useDeploymentFacts } from './useDeploymentFacts';

type Capability = 'visibleBrowser' | 'localMobile' | 'localPaths';

/**
 * FAZ 10 (K-342, paket #6): a one-line note shown where a local-only feature appears but the
 * deployment does not have it (a pod). It never hides or disables the field — the field still
 * works (a command installed in the pod image is valid, a server root path is still a real path);
 * it only explains that these are the server's, not the viewer's. Renders nothing in the local
 * install (the capability is true) or until the facts load.
 *
 * It reads `GET /api/me` against the shared query cache directly, so it works wherever it is
 * placed without needing a `ServerFactsProvider` above it, and shares the `useDeployment` cache.
 */
export function SetupNote({
  capability,
  messageKey,
}: {
  capability: Capability;
  messageKey: MessageKey;
}) {
  const { data } = useDeploymentFacts();
  if (!data || data.capabilities[capability]) return null;
  return (
    <p className="text-xs text-fg-muted" data-testid={`setup-note-${capability}`}>
      {t(messageKey)}
    </p>
  );
}
