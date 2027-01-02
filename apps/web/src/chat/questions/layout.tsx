import { useEffect, useRef, useState, type ReactNode } from 'react';

/*
 * K-451: the two parts of an OPEN question's card, whatever kind it is (text and choices, a
 * hidden input, an environment approval, a save approval).
 *
 *   QuestionBody     what is asked and the fields the answer is given in
 *   QuestionActions  what says why the answer cannot be sent yet, and the buttons
 *
 * In the conversation, on a run's page and in a workspace panel they simply follow each other.
 * Pinned above the composer the card is at most as tall as the dock (`DOCK_MAX_HEIGHT`): there
 * the body scrolls inside the card and the actions stay at its foot, so the button the person
 * must press is on screen however long the question is. The card's own root is a column that
 * may shrink (`min-h-0`) and holds these two and nothing else.
 */

/**
 * The part that scrolls in a pinned card. The small inline and block padding (taken back by the
 * margins) keeps a field's focus ring from being cut at the edge of the scrolling box.
 */
const BODY_CLASS =
  'peer min-w-0 group-data-[placement=dock]/question:-mx-1 group-data-[placement=dock]/question:-my-0.5 group-data-[placement=dock]/question:min-h-0 group-data-[placement=dock]/question:overflow-y-auto group-data-[placement=dock]/question:overscroll-contain group-data-[placement=dock]/question:px-1 group-data-[placement=dock]/question:py-0.5';

/** A line above the buttons while something of the body is scrolled out of sight. */
const ACTIONS_CLASS =
  'flex min-w-0 shrink-0 flex-col gap-3 peer-data-[overflows=true]:border-t peer-data-[overflows=true]:border-ai-line peer-data-[overflows=true]:pt-2.5';

export function QuestionBody({ children }: { children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  useEffect(() => {
    const outer = box.current;
    const inner = content.current;
    if (outer === null || inner === null || typeof ResizeObserver === 'undefined') return;
    const check = () => setOverflows(outer.scrollHeight > outer.clientHeight + 1);
    const observer = new ResizeObserver(check);
    observer.observe(outer);
    observer.observe(inner);
    check();
    return () => observer.disconnect();
  }, []);
  return (
    <div
      ref={box}
      data-testid="question-body"
      data-overflows={overflows ? 'true' : undefined}
      // A box that scrolls must be reachable by the keyboard even when nothing in it is (an
      // approval's body holds text only).
      tabIndex={overflows ? 0 : undefined}
      className={BODY_CLASS}
    >
      <div ref={content} className="flex min-w-0 flex-col gap-3">
        {children}
      </div>
    </div>
  );
}

export function QuestionActions({ children }: { children: ReactNode }) {
  return (
    <div data-testid="question-actions" className={ACTIONS_CLASS}>
      {children}
    </div>
  );
}
