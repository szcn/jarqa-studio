import { Toast as Base } from '@base-ui/react/toast';
import { CircleCheck, Info, TriangleAlert, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { cx } from '../lib/cx';

export type ToastTone = 'info' | 'success' | 'warning' | 'failure';

const manager = Base.createToastManager();

export interface ToastInput {
  title: string;
  description?: string;
  tone?: ToastTone;
  /** Milliseconds before auto-dismiss. 0 keeps it until closed. */
  timeout?: number;
}

/** Queues a toast from anywhere (also outside React). Returns its id. */
export function toast({ title, description, tone = 'info', timeout = 5000 }: ToastInput): string {
  return manager.add({
    title,
    description,
    timeout,
    data: { tone },
    priority: tone === 'failure' ? 'high' : 'low',
  });
}

const icons: Record<ToastTone, ReactNode> = {
  info: <Info className="size-4 text-running" aria-hidden="true" />,
  success: <CircleCheck className="size-4 text-success" aria-hidden="true" />,
  warning: <TriangleAlert className="size-4 text-warning" aria-hidden="true" />,
  failure: <TriangleAlert className="size-4 text-failure" aria-hidden="true" />,
};

function ToastList({ closeLabel }: { closeLabel: string }) {
  const { toasts } = Base.useToastManager();
  return toasts.map((item) => {
    const tone = ((item.data as { tone?: ToastTone } | undefined)?.tone ??
      'info') satisfies ToastTone;
    return (
      <Base.Root
        key={item.id}
        toast={item}
        data-testid="toast"
        className={cx(
          'flex w-full items-start gap-2.5 rounded-md border border-line-strong bg-raised py-2.5 pr-2 pl-3 shadow-popup',
          'transition-[opacity,translate] motion-slow data-starting-style:translate-y-2 data-starting-style:opacity-0 data-ending-style:opacity-0',
        )}
      >
        <span className="mt-0.5 flex shrink-0">{icons[tone]}</span>
        <Base.Content className="min-w-0 flex-1">
          <Base.Title className="text-sm font-medium text-fg" />
          <Base.Description className="mt-0.5 text-xs text-fg-secondary" />
        </Base.Content>
        <Base.Close
          aria-label={closeLabel}
          data-testid="toast-close"
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-xs text-fg-secondary transition-colors motion-fast hover:bg-hover hover:text-fg"
        >
          <X className="size-3.5" aria-hidden="true" />
        </Base.Close>
      </Base.Root>
    );
  });
}

/** Mount once at the app root. Toasts are announced politely to assistive technology. */
export function ToastProvider({
  children,
  closeLabel,
}: {
  children: ReactNode;
  closeLabel: string;
}) {
  return (
    <Base.Provider toastManager={manager} limit={4}>
      {children}
      <Base.Portal>
        <Base.Viewport className="fixed right-4 bottom-4 z-toast flex w-[min(22rem,calc(100vw-2rem))] flex-col-reverse gap-2 outline-none">
          <ToastList closeLabel={closeLabel} />
        </Base.Viewport>
      </Base.Portal>
    </Base.Provider>
  );
}
