import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

// jsdom has no matchMedia; the shell only needs a stable "no match" answer in unit tests.
if (typeof window !== 'undefined' && !window.matchMedia) {
  window.matchMedia = (query: string) =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList;
}

// The router restores scroll through window.scrollTo, which jsdom does not implement.
window.scrollTo = () => {};

// jsdom draws a frame every 16 ms of real time. A dialog takes its first focus on that frame, so on
// a busy machine a test already typed into a field and lost the keys to the close button. As a
// zero timer the frame comes before every step user-event takes afterwards, however slow it is.
window.requestAnimationFrame = (callback) =>
  window.setTimeout(() => callback(performance.now()), 0);
window.cancelAnimationFrame = (handle) => window.clearTimeout(handle);

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});
