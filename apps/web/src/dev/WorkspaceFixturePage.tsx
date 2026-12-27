import type { WorkspacePanelKind } from '@studio/contracts';
import { useEffect, useRef, useState } from 'react';
import { Badge, Button, CodeBlock, Panel, Select } from '../ds';
import { t } from '../i18n';
import { d } from './messages';
import { PageFrame } from '../pages/PageFrame';
import { MAX_PANELS } from '../workspace/layout';
import { panelKinds, panelRegistry } from '../workspace/registry';
import { devWorkspace } from '../workspace/store';

/** Module is DEV-only (see router.tsx), where the dev store always exists. */
const useDevWorkspace = devWorkspace!;

/** A spread of kinds across phases; enough tabs to exercise switching without hitting the limit. */
const FIXTURE_KINDS: WorkspacePanelKind[] = [
  'test_plan',
  'live_browser',
  'api_inspector',
  'evidence_viewer',
  'run_summary',
];

function loadFixtures() {
  const store = useDevWorkspace.getState();
  store.closeAllPanels();
  for (const kind of FIXTURE_KINDS) store.addPanel(kind);
  const first = useDevWorkspace.getState().layout.panels[0];
  if (first) store.setActivePanel(first.id);
}

/**
 * Development-only harness for the workspace. It fills a separate, in-memory layout store with
 * panels from the registry so resize, collapse, fullscreen and tabs can be exercised. Nothing
 * here reaches the synced product layout, so sample panels never show up in Skill Mode. The
 * panels carry no product data: each one renders its own "not ready yet" state.
 */
export default function WorkspaceFixturePage() {
  const layout = useDevWorkspace((state) => state.layout);
  const [kind, setKind] = useState<WorkspacePanelKind>('workflow_graph');
  const loaded = useRef(false);

  useEffect(() => {
    // Empty workspace: open the sample set so the page is useful at once.
    if (loaded.current) return;
    loaded.current = true;
    if (useDevWorkspace.getState().layout.panels.length === 0) loadFixtures();
  }, []);

  const full = layout.panels.length >= MAX_PANELS;

  return (
    <PageFrame
      title={d('workspaceTitle')}
      description={d('workspaceBody')}
      meta={<Badge tone="warning">{d('badge')}</Badge>}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Button onClick={loadFixtures} data-testid="dev-load-fixtures">
          {d('loadFixtures')}
        </Button>
        <Button
          onClick={() => useDevWorkspace.getState().closeAllPanels()}
          data-testid="dev-clear-panels"
        >
          {d('clearPanels')}
        </Button>
        <span aria-hidden="true" className="mx-1 h-4 w-px bg-line" />
        <Select
          aria-label={d('addPanelLabel')}
          value={kind}
          onValueChange={(next) => setKind(next)}
          options={panelKinds.map((value) => ({ value, label: t(panelRegistry[value].titleKey) }))}
          className="min-w-48"
        />
        <Button
          disabled={full}
          onClick={() => useDevWorkspace.getState().addPanel(kind)}
          data-testid="dev-add-panel"
        >
          {d('addPanel')}
        </Button>
      </div>
      {full ? <p className="text-sm text-warning">{d('panelLimit', { max: MAX_PANELS })}</p> : null}

      <Panel flush title={d('layoutState')} kicker={d('layoutScope')}>
        <div className="p-3" data-testid="dev-layout-state">
          <CodeBlock
            label="WorkspaceLayout"
            code={JSON.stringify(layout, null, 2)}
            copyLabel={t('common.copy')}
            copiedLabel={t('common.copied')}
            maxHeightClass="max-h-[28rem]"
          />
        </div>
      </Panel>
    </PageFrame>
  );
}
