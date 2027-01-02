import { useEffect, useId, useRef, useState } from 'react';
import { Input } from '../../ds';
import { t } from '../../i18n';
import { jiraKeyOf } from './filters';

/** How long typing rests before a complete key goes to the address. */
export const JIRA_KEY_DEBOUNCE_MS = 300;

/**
 * The Jira filter of `/runs` (FAZ 7): the key of the issue a run is linked to. The endpoint
 * matches the key exactly, so only a complete key (`DEMO-1`) becomes a filter; while what is
 * typed is not a key the list is not narrowed and the field says what it waits for.
 */
export function JiraKeyFilter({
  value,
  onCommit,
}: {
  value: string | null;
  onCommit(next: string | null): void;
}) {
  const [text, setText] = useState(value ?? '');
  const settled = useRef(value);
  const latest = useRef(onCommit);
  latest.current = onCommit;

  // The address changed from outside (back, forward, a link, "clear"): show its key.
  useEffect(() => {
    if (value === settled.current) return;
    settled.current = value;
    setText(value ?? '');
  }, [value]);

  const key = jiraKeyOf(text);
  useEffect(() => {
    if (key === settled.current) return;
    const timer = setTimeout(() => {
      settled.current = key;
      latest.current(key);
    }, JIRA_KEY_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [key]);

  const incomplete = text.trim() !== '' && key === null;
  const id = useId();
  return (
    <Input
      id={id}
      // The name stands inside the field, in front of the key, as in the fields beside it.
      leading={
        <label htmlFor={id} className="text-xs whitespace-nowrap text-fg-muted">
          {t('runs.filter.jiraLabel')}
        </label>
      }
      className="h-9 pointer-coarse:h-10"
      value={text}
      onChange={(event) => setText(event.target.value)}
      placeholder={t('runs.filter.jiraPlaceholder')}
      hint={t(incomplete ? 'runs.filter.jiraIncomplete' : 'runs.filter.jiraHint')}
      autoComplete="off"
      spellCheck={false}
      maxLength={40}
      data-testid="runs-filter-jira"
      data-active={key === null ? 'false' : 'true'}
    />
  );
}
