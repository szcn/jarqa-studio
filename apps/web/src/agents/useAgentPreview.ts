import type { AgentDefinition, PreviewAgentResponse } from '@studio/contracts';
import { useEffect, useRef, useState } from 'react';
import { agentsApi } from '../api/agents';
import { describeFailure, type WriteFailure } from './model';

export const PREVIEW_DEBOUNCE_MS = 250;

export type AgentPreview =
  | { state: 'idle' }
  | { state: 'pending'; last: PreviewAgentResponse | null }
  | { state: 'ready'; result: PreviewAgentResponse }
  | { state: 'error'; failure: WriteFailure; last: PreviewAgentResponse | null };

/**
 * The server's rendering of an edited definition: `AGENT.md` text, issues and validity. Asked
 * again a moment after every change; an answer to an older edit is dropped. `definition` null
 * means there is nothing to preview (no unsaved change, or the draft cannot be sent).
 */
export function useAgentPreview(
  definition: AgentDefinition | null,
  baseMarkdown: string,
): AgentPreview {
  const [preview, setPreview] = useState<AgentPreview>({ state: 'idle' });
  const sequence = useRef(0);
  // The definition is a new object on every edit; its text is what decides a new request.
  const key = definition === null ? null : JSON.stringify(definition);

  useEffect(() => {
    const current = ++sequence.current;
    if (key === null) {
      setPreview({ state: 'idle' });
      return;
    }
    setPreview((before) => ({
      state: 'pending',
      last: before.state === 'ready' ? before.result : before.state === 'idle' ? null : before.last,
    }));
    const timer = setTimeout(() => {
      agentsApi
        .preview({ definition: JSON.parse(key) as AgentDefinition, baseMarkdown })
        .then((result) => {
          if (sequence.current === current) setPreview({ state: 'ready', result });
        })
        .catch((error: unknown) => {
          if (sequence.current !== current) return;
          setPreview((before) => ({
            state: 'error',
            failure: describeFailure(error),
            last: before.state === 'pending' ? before.last : null,
          }));
        });
    }, PREVIEW_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [key, baseMarkdown]);

  return preview;
}
