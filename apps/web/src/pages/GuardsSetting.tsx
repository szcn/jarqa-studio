import { Panel, StatusIndicator } from '../ds';
import { t } from '../i18n';
import { SettingRow } from './PageFrame';

/**
 * K-330: the server's guards state (`GET /api/health` → `policy.guards`). It used to sit in the top
 * bar; now it lives only in Settings. `off` is the skill mode — the run's result is the agent's own
 * claim — said in the warning tone; `on` is said quietly. Renders nothing while the server has not
 * said (unknown, offline, or an older server without `policy`).
 */
export function GuardsSetting({ guards }: { guards: 'off' | 'on' | null }) {
  if (guards === null) return null;
  const off = guards === 'off';
  return (
    <Panel flush title={t('settings.guardsTitle')}>
      <SettingRow
        title={t(off ? 'topbar.guards.off' : 'topbar.guards.on')}
        description={t(off ? 'topbar.guards.offHint' : 'topbar.guards.onHint')}
        control={
          <StatusIndicator
            tone={off ? 'warning' : 'success'}
            variant="pill"
            label={t(off ? 'topbar.guards.offShort' : 'topbar.guards.on')}
            data-testid="settings-guards"
            data-guards={guards}
          />
        }
      />
    </Panel>
  );
}
