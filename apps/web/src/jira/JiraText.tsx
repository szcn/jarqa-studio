import type { ElementType } from 'react';
import { cx } from '../lib/cx';

/**
 * The ONE way text that came from Jira (description, comment, criterion, summary) is drawn:
 * a plain text node with its line breaks kept (`pre-wrap`). It is never laid out as Markdown or
 * HTML, so nothing in it becomes a link, an image, a heading or a control: an address in a Jira
 * record stays a piece of text the user can read and copy, not something to click.
 * The chat card, the Jira panel and the report all use this; none of them renders Jira text
 * in another way.
 */
export function JiraText({
  text,
  as: Tag = 'p',
  className,
  testId,
}: {
  text: string;
  /** `span` for a short value inside a line; `p` (default) for a block. */
  as?: ElementType;
  className?: string;
  testId?: string;
}) {
  return (
    <Tag
      data-jira-text=""
      data-testid={testId}
      className={cx('min-w-0 break-words whitespace-pre-wrap', className)}
    >
      {text}
    </Tag>
  );
}
