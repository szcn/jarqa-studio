import type { Message } from '@studio/contracts';
import { useEffect, useState } from 'react';
import { useChat } from './store';

/** While a reply streams, its Markdown is parsed again at most this often. */
export const STREAM_RENDER_INTERVAL_MS = 50;

/**
 * One message of the open conversation, for drawing. Tokens arrive far faster than a frame:
 * while the message is streaming, updates are collected and drawn on an animation frame, at
 * most every 50 ms. Anything else (the reply ended, was replaced, failed) is drawn at once.
 * The component that uses this re-renders for its own message only.
 */
export function useThrottledMessage(messageId: string): Message | undefined {
  const [message, setMessage] = useState(() => useChat.getState().messages[messageId]);

  useEffect(() => {
    let frame = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let drawnAt = 0;
    const read = () => useChat.getState().messages[messageId];
    const cancel = () => {
      if (frame !== 0) cancelAnimationFrame(frame);
      clearTimeout(timer);
      frame = 0;
      timer = undefined;
    };
    const draw = () => {
      cancel();
      drawnAt = performance.now();
      setMessage(read());
    };

    // The message may have changed between the first render and this subscription.
    setMessage(read());
    const unsubscribe = useChat.subscribe((state, previous) => {
      const next = state.messages[messageId];
      if (next === previous.messages[messageId]) return;
      if (next?.status !== 'streaming') {
        draw();
        return;
      }
      if (frame !== 0 || timer !== undefined) return;
      const wait = STREAM_RENDER_INTERVAL_MS - (performance.now() - drawnAt);
      if (wait <= 0) {
        frame = requestAnimationFrame(draw);
      } else {
        timer = setTimeout(() => {
          timer = undefined;
          frame = requestAnimationFrame(draw);
        }, wait);
      }
    });
    return () => {
      unsubscribe();
      cancel();
    };
  }, [messageId]);

  return message;
}
