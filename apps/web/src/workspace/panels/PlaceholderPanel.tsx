import { EmptyState } from '../../ds';
import { t } from '../../i18n';
import type { WorkspacePanelProps } from '../registry';

/**
 * Body of every panel kind until its real implementation lands: says what will be here. The
 * roadmap phase appears once, as a muted kicker.
 */
export default function PlaceholderPanel({ panel, definition }: WorkspacePanelProps) {
  const Icon = definition.icon;
  return (
    <div
      className="flex h-full min-h-64 items-center justify-center p-6"
      data-panel-kind={panel.kind}
    >
      <EmptyState
        headingLevel={3}
        icon={<Icon aria-hidden="true" />}
        kicker={<span className="kicker">{t('common.phase', { n: definition.phase })}</span>}
        title={t('workspace.panelNotReady', { title: panel.title ?? t(definition.titleKey) })}
        description={t(definition.bodyKey)}
      />
    </div>
  );
}
