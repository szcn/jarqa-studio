import { pinnedSkillRef, type PinnedSkill } from '@studio/contracts';
import { Pin } from 'lucide-react';
import { t } from '../../../i18n';
import { cx } from '../../../lib/cx';

/**
 * The skill version a run (or a graph task) was pinned to when it started (FAZ 8 §7): a library
 * skill as `ad@rev`, a draft as `draft:<taslak>@<yineleme>`. The text is the contract's own
 * `pinnedSkillRef()`, so a log, a report and this badge always name a version the same way. The
 * content hash is in the tooltip; the run keeps that text even when the draft moves on.
 */
export function PinnedSkillBadge({ pin, className }: { pin: PinnedSkill; className?: string }) {
  const ref = pinnedSkillRef(pin);
  return (
    <span
      data-testid="pinned-skill"
      data-source={pin.source}
      title={`${pin.name} · sha256 ${pin.sha256.slice(0, 12)}`}
      aria-label={t('composition.pinned.label', { ref })}
      className={cx(
        'inline-flex h-5 max-w-full min-w-0 items-center gap-1 rounded-xs border border-line bg-neutral-soft px-1.5 font-mono text-2xs text-fg-secondary',
        className,
      )}
    >
      <Pin aria-hidden="true" className="size-3 shrink-0" />
      <span className="truncate">{ref}</span>
    </span>
  );
}
