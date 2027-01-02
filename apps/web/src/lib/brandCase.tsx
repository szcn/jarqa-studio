import { Fragment, type ReactNode } from 'react';

/**
 * K-451: the page is Turkish (`lang="tr"`), so a label that CSS upper-cases (the mono kicker,
 * a table head) is upper-cased as Turkish: "Jira" becomes "JİRA", "Skill" "SKİLL". A product or
 * platform name is not a Turkish word. These are the names the interface writes whose capitals
 * differ between the two languages (they have an "i"); a Turkish suffix after the name
 * ("Jira'dan", "Skill'ler") is not part of the match and keeps its Turkish capitals.
 */
const NAMES =
  /(?<![\p{L}\p{N}])(Jira|Skill|skill|Bitrise|iOS|iPhone|iPad|Android|Studio|Figma|Zeplin|Hindsight|Playwright|Appium|GitHub|Firefox|Safari)(?![\p{L}\p{N}])/gu;

/**
 * The text with every such name inside `<span lang="en">`, so it is upper-cased as English.
 * Anything that is not a string (an element, a number, nothing) is returned as it is.
 */
export function brandCase(text: ReactNode): ReactNode {
  if (typeof text !== 'string') return text;
  const parts = text.split(NAMES);
  if (parts.length === 1) return text;
  // `split` with one capture group: plain text at even places, a name at odd ones.
  return parts.map((part, index) =>
    index % 2 === 1 ? (
      <span key={index} lang="en">
        {part}
      </span>
    ) : (
      <Fragment key={index}>{part}</Fragment>
    ),
  );
}
