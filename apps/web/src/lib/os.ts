/** What of `navigator` tells the operating system; every field may be missing. */
export interface NavigatorLike {
  /** Chromium only; the one the browser does not freeze or shorten. */
  userAgentData?: { platform?: string } | undefined;
  platform?: string | undefined;
  userAgent?: string | undefined;
}

export type ClientOs = 'windows' | 'other';

/**
 * The person's operating system, as far as the page needs it: Windows or not. The first source
 * that says anything decides; nothing said is "other".
 */
export function clientOs(nav: NavigatorLike | undefined): ClientOs {
  if (nav === undefined) return 'other';
  const hinted = nav.userAgentData?.platform?.trim() ?? '';
  if (hinted !== '') return /^win/i.test(hinted) ? 'windows' : 'other';
  const platform = nav.platform?.trim() ?? '';
  if (platform !== '') return /^win/i.test(platform) ? 'windows' : 'other';
  // "Windows Phone" was never a place to install the bridge.
  return /Windows NT/i.test(nav.userAgent ?? '') ? 'windows' : 'other';
}

/** The browser's own answer; "other" where there is no navigator. */
export const currentOs = (): ClientOs =>
  clientOs(typeof navigator === 'undefined' ? undefined : (navigator as NavigatorLike));
