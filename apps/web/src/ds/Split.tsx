import {
  Group,
  Panel,
  Separator,
  type GroupProps,
  type PanelProps,
  type SeparatorProps,
} from 'react-resizable-panels';
import { cx } from '../lib/cx';

/** Width in px within which the pointer grabs the divider: 12 for a mouse, 24 for a finger. */
const HIT_AREA = { fine: 12, coarse: 24 };

/** Thin wrappers over react-resizable-panels v4 so the app has one styled divider. */
export function SplitGroup({ className, ...rest }: GroupProps) {
  return (
    <Group
      className={cx('h-full w-full', className)}
      resizeTargetMinimumSize={HIT_AREA}
      {...rest}
    />
  );
}

export function SplitPane({ className, ...rest }: PanelProps) {
  return <Panel className={cx('min-w-0', className)} {...rest} />;
}

/**
 * Divider: a 1px rule inside a 12px invisible hit area. Arrow keys resize it when focused.
 * Double click is left to the caller (`onDoubleClick`), which knows what the default size is.
 */
export function SplitHandle({ className, ...rest }: SeparatorProps) {
  return (
    <Separator
      disableDoubleClick
      className={cx(
        'group relative w-px shrink-0 bg-line outline-none transition-colors motion-fast',
        'before:absolute before:inset-y-0 before:-left-1.5 before:z-sticky before:w-3 before:content-[""]',
        'hover:bg-line-strong data-[separator=active]:bg-focus data-[separator=hover]:bg-line-strong',
        'focus-visible:bg-focus focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-focus',
        className,
      )}
      {...rest}
    />
  );
}
