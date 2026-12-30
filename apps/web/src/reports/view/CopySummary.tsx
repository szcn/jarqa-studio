import { Check, Copy } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button, CodeBlock } from '../../ds';
import { t } from '../../i18n';

/**
 * "Hata özetini kopyala": the server's own text (`RunReport.failureSummaryText`), unchanged.
 * A browser that refuses the clipboard gets the text itself, to be selected by hand.
 */
export function CopySummary({ text }: { text: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy() {
    clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(text);
      setState('copied');
      timer.current = setTimeout(() => setState('idle'), 1600);
    } catch {
      setState('failed');
    }
  }

  return (
    <>
      <Button
        onClick={() => void copy()}
        icon={
          state === 'copied' ? (
            <Check className="size-3.5 text-success" aria-hidden="true" />
          ) : (
            <Copy className="size-3.5" aria-hidden="true" />
          )
        }
        data-testid="report-copy-summary"
      >
        {t(state === 'copied' ? 'common.copied' : 'report.view.copySummary')}
      </Button>
      <span role="status" className="sr-only">
        {state === 'copied'
          ? t('common.copied')
          : state === 'failed'
            ? t('report.view.copyFailed')
            : ''}
      </span>
      {state === 'failed' ? (
        <div className="flex w-full min-w-0 flex-col gap-1.5" data-testid="report-summary-text">
          <p className="text-sm text-fg-secondary">{t('report.view.copyByHand')}</p>
          <CodeBlock
            code={text}
            copyLabel={t('common.copy')}
            copiedLabel={t('common.copied')}
            copyFailedLabel={t('report.view.copyFailed')}
          />
        </div>
      ) : null}
    </>
  );
}
