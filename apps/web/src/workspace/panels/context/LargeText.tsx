import { useMemo, useState } from 'react';
import { Button, CodeBlock } from '../../../ds';
import { t } from '../../../i18n';
import { formatBytes, prettyJson } from '../evidence/shared';

/** How much of a long text is drawn at a time: about 200 kB. */
export const TEXT_CHUNK = 200_000;

export interface TextWindow {
  text: string;
  /** Characters not drawn yet. */
  rest: number;
}

/** The first `shown` characters, cut at a line end when one is near so no line is halved. */
export function textWindow(text: string, shown: number): TextWindow {
  if (text.length <= shown) return { text, rest: 0 };
  const lineEnd = text.lastIndexOf('\n', shown - 1);
  const cut = lineEnd > shown - 2000 && lineEnd > 0 ? lineEnd + 1 : shown;
  return { text: text.slice(0, cut), rest: text.length - cut };
}

/** The part of a text that is still on the server, and the way to read the next piece of it. */
export interface RemoteRest {
  /** Size of the whole file, in bytes. */
  totalBytes: number;
  /** Bytes read so far. */
  loadedBytes: number;
  hasMore: boolean;
  loading: boolean;
  /** The last read failed; "more" tries it again. */
  failed: boolean;
  loadMore(): void;
}

/**
 * Machine text of any size in a bounded view: the first 200 kB are drawn and the rest only
 * when asked for, a chunk at a time, so a large response body or log never puts megabytes
 * into the page at once. With `remote` the rest is not even in the browser: `text` is what
 * was read so far and "more" reads the next slice from the server. A long text is not
 * re-indented as JSON (that would need the whole text parsed and copied); it is shown exactly
 * as stored. Copy takes what is drawn.
 */
export function LargeText({
  text,
  label,
  json = false,
  copyLabel,
  maxHeightClass,
  chunk = TEXT_CHUNK,
  remote,
}: {
  text: string;
  label: string;
  json?: boolean;
  copyLabel: string;
  maxHeightClass?: string;
  chunk?: number;
  remote?: RemoteRest;
}) {
  const [shown, setShown] = useState(chunk);
  const partial =
    remote !== undefined && (remote.hasMore || remote.loadedBytes < remote.totalBytes);
  // Long once it was long: after the last slice the note still says how much there is.
  const long = text.length > chunk || partial || (remote?.totalBytes ?? 0) > chunk;
  // Parsed and re-indented once per text, not on every render (a "more" click, a copy).
  const pretty = useMemo(() => (json && !long ? prettyJson(text) : null), [json, long, text]);
  const view = textWindow(pretty ?? text, shown);
  const unread = remote === undefined ? 0 : Math.max(0, remote.totalBytes - remote.loadedBytes);
  const rest = view.rest + (remote?.hasMore === true ? Math.max(unread, 1) : 0);
  const total = remote?.totalBytes ?? text.length;

  function more() {
    setShown((value) => value + chunk);
    // What is in the browser is drawn first; only then is the next slice asked for.
    if (view.rest === 0 && remote?.hasMore === true && !remote.loading) remote.loadMore();
  }

  return (
    <div
      className="flex min-w-0 flex-col gap-2"
      data-testid="large-text"
      data-rest={rest}
      data-loaded={remote?.loadedBytes ?? text.length}
    >
      <CodeBlock
        code={view.text}
        label={pretty === null ? label : `${label} · json`}
        copyLabel={copyLabel}
        copiedLabel={t('common.copied')}
        maxHeightClass={maxHeightClass}
      />
      {long ? (
        <p
          className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-fg-secondary"
          role="status"
        >
          <span data-testid="large-text-note">
            {rest > 0
              ? t('context.largeText.partial', {
                  shown: formatBytes(
                    remote === undefined ? view.text.length : remote.loadedBytes - view.rest,
                  ),
                  total: formatBytes(total),
                })
              : t('context.largeText.whole', { total: formatBytes(total) })}
          </span>
          {remote?.failed === true ? (
            <span role="alert" data-testid="large-text-failed">
              {t('context.largeText.failed')}
            </span>
          ) : null}
          {rest > 0 ? (
            <Button
              size="sm"
              onClick={more}
              loading={remote?.loading === true}
              data-testid="large-text-more"
            >
              {t('context.largeText.more')}
            </Button>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}
