/**
 * Tracks whether the user is navigating with the keyboard or a pointer and publishes it as
 * `data-modality` on the root element. Text fields need this: browsers match `:focus-visible`
 * on them for mouse clicks too, so CSS alone cannot keep the focus ring for keyboard users.
 *
 * Only navigation keys switch to "keyboard"; typing into a field that was clicked does not.
 */
const NAVIGATION_KEYS = new Set(['Tab', 'F6']);

export function trackInputModality(root: HTMLElement = document.documentElement): () => void {
  const set = (modality: 'keyboard' | 'pointer') => {
    if (root.dataset.modality !== modality) root.dataset.modality = modality;
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (NAVIGATION_KEYS.has(event.key)) set('keyboard');
  };
  const onPointerDown = () => set('pointer');

  set('pointer');
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('pointerdown', onPointerDown, true);
  return () => {
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('pointerdown', onPointerDown, true);
  };
}
