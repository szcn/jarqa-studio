import { PanelRight } from 'lucide-react';
import { createContext, useContext, type Ref } from 'react';
import { IconButton } from '../ds';
import { t } from '../i18n';
import { cx } from '../lib/cx';
import { mod } from '../lib/format';

/** The workspace of the page on screen, as the shell knows it. */
export interface WorkspaceToggleState {
  visible: boolean;
  onToggle(): void;
  toggleRef: Ref<HTMLButtonElement>;
  /**
   * Where the one toggle is drawn. True (1024 px and wider, the workspace is a pane beside the
   * page): the page draws it beside its heading. False (the workspace is a layer that covers the
   * page and makes it inert): the shell draws it in the view row above the page, where it stays
   * reachable while the layer is open.
   */
  inPage: boolean;
}

const WorkspaceToggleContext = createContext<WorkspaceToggleState | null>(null);
export const WorkspaceToggleProvider = WorkspaceToggleContext.Provider;

/** K-451: the workspace button (⌘J) that lived in the top bar. One per screen. */
export function WorkspaceToggleButton({
  state,
  className,
}: {
  state: WorkspaceToggleState;
  className?: string;
}) {
  return (
    <IconButton
      ref={state.toggleRef}
      label={state.visible ? t('topbar.closeWorkspace') : t('topbar.openWorkspace')}
      shortcut={mod('J')}
      pressed={state.visible}
      onClick={state.onToggle}
      data-testid="workspace-toggle"
      className={cx('shrink-0 pointer-coarse:size-10', className)}
    >
      <PanelRight aria-hidden="true" />
    </IconButton>
  );
}

/**
 * The page's own copy of the workspace button, beside its heading. Draws nothing on a page
 * without a workspace, and nothing where the shell draws the button itself (`inPage` false).
 */
export function WorkspaceToggle({ className }: { className?: string }) {
  const state = useContext(WorkspaceToggleContext);
  if (state === null || !state.inPage) return null;
  return <WorkspaceToggleButton state={state} className={className} />;
}
