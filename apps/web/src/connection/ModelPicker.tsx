import { Select as Base } from '@base-ui/react/select';
import type { ProviderModel, ProviderStatus } from '@studio/contracts';
import { Check, ChevronsUpDown } from 'lucide-react';
import { useId } from 'react';
import { popupClass } from '../ds/popup';
import { t } from '../i18n';
import { cx } from '../lib/cx';
import { isProviderUsable, providerStateInfo } from './providerState';

export interface ModelPickerProps {
  /**
   * The conversation's provider exactly as the server last reported it (one entry of
   * `GET /api/providers`). `undefined` while it is unknown: still loading, or the read failed.
   * The offered models are `provider.models`; there is no client-side list.
   */
  provider: ProviderStatus | undefined;
  /** Selected model id (`ProviderModel.id`). `null` means "the provider's default model". */
  value: string | null;
  /** Fired when the user picks a different model. The picker stores nothing itself. */
  onChange(modelId: string, model: ProviderModel): void;
  /** Caller-side lock, for example while a response is streaming. */
  disabled?: boolean;
  /** Why the caller disabled it. Shown next to the control whenever `disabled` is set. */
  disabledReason?: string;
  className?: string;
  'data-testid'?: string;
}

/**
 * Whether a model can be picked for this provider and, when it cannot, the reason to show.
 * A rate-limited provider still lets the model be changed; the limit is reported elsewhere.
 */
export function modelPickerAvailability(provider: ProviderStatus | undefined): {
  available: boolean;
  reason: string | null;
} {
  if (provider === undefined) return { available: false, reason: t('modelPicker.unknownProvider') };
  if (!isProviderUsable(provider)) {
    const state = t(providerStateInfo[provider.state].labelKey);
    return { available: false, reason: t('modelPicker.providerState', { state }) };
  }
  if (provider.models.length === 0) return { available: false, reason: t('modelPicker.noModels') };
  if (!provider.capabilities.modelSelection)
    return { available: false, reason: t('modelPicker.notSelectable') };
  return { available: true, reason: null };
}

/**
 * Model selector for the composer. A listbox opened from a button: Enter, Space or the arrow
 * keys open it, arrows and typeahead move, Enter picks, Esc closes and returns focus.
 */
export function ModelPicker({
  provider,
  value,
  onChange,
  disabled = false,
  disabledReason,
  className,
  'data-testid': testId = 'model-picker',
}: ModelPickerProps) {
  const reasonId = useId();
  const availability = modelPickerAvailability(provider);
  const models = provider?.models ?? [];
  const selectedId = value ?? provider?.defaultModel ?? null;
  const selected = models.find((model) => model.id === selectedId);
  const locked = disabled || !availability.available;
  // The provider's own reason outranks the caller's: it is the one the user has to fix.
  const reason = availability.reason ?? (disabled ? (disabledReason ?? null) : null);
  // A model the provider no longer lists is shown by its id rather than silently replaced.
  const triggerText = selected?.displayName ?? selectedId ?? t('modelPicker.placeholder');

  return (
    <span className={cx('inline-flex min-w-0 items-center gap-2', className)}>
      <Base.Root
        value={selected?.id ?? null}
        onValueChange={(next) => {
          const model = models.find((entry) => entry.id === next);
          if (model && model.id !== selectedId) onChange(model.id, model);
        }}
        disabled={locked}
      >
        <Base.Trigger
          aria-label={t('modelPicker.label')}
          aria-describedby={reason ? reasonId : undefined}
          data-testid={testId}
          data-model={selectedId ?? ''}
          className={cx(
            'inline-flex h-7 max-w-56 min-w-0 items-center gap-1.5 rounded-sm border border-line bg-panel pr-1.5 pl-2 text-xs text-fg',
            'transition-colors motion-fast hover:border-line-strong hover:bg-hover data-popup-open:bg-raised',
            'data-disabled:cursor-not-allowed data-disabled:border-line-subtle data-disabled:bg-canvas data-disabled:text-fg-muted',
          )}
        >
          <span className="truncate">{triggerText}</span>
          <ChevronsUpDown className="size-3 shrink-0 text-fg-muted" aria-hidden="true" />
        </Base.Trigger>
        <Base.Portal>
          <Base.Positioner className="z-popup" sideOffset={4} alignItemWithTrigger={false}>
            <Base.Popup className={cx(popupClass, 'max-w-80 min-w-(--anchor-width)')}>
              {models.map((model) => (
                <Base.Item
                  key={model.id}
                  value={model.id}
                  data-testid={`${testId}-option`}
                  className="grid cursor-pointer grid-cols-[1fr_auto] items-center gap-3 rounded-sm px-2 py-1.5 text-sm text-fg-body outline-none select-none data-highlighted:bg-hover data-highlighted:text-fg"
                >
                  <span className="flex min-w-0 flex-col">
                    <span className="flex items-baseline gap-2">
                      <Base.ItemText className="truncate">{model.displayName}</Base.ItemText>
                      {model.id === provider?.defaultModel ? (
                        <span className="text-xs text-fg-muted">
                          {t('modelPicker.defaultMark')}
                        </span>
                      ) : null}
                    </span>
                    <span className="truncate font-mono text-xs text-fg-muted">
                      {model.resolvedModel ?? model.id}
                    </span>
                  </span>
                  <Base.ItemIndicator className="flex text-fg">
                    <Check className="size-3.5" aria-hidden="true" />
                  </Base.ItemIndicator>
                </Base.Item>
              ))}
            </Base.Popup>
          </Base.Positioner>
        </Base.Portal>
      </Base.Root>
      {reason ? (
        <span
          id={reasonId}
          data-testid={`${testId}-reason`}
          className="truncate text-xs text-fg-muted"
        >
          {reason}
        </span>
      ) : null}
    </span>
  );
}
