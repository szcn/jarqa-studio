import { describe, expect, it } from 'vitest';
import { clientOs } from './os';

describe('clientOs', () => {
  it('Windows by the client hint, the platform or the user agent', () => {
    expect(clientOs({ userAgentData: { platform: 'Windows' } })).toBe('windows');
    expect(clientOs({ platform: 'Win32' })).toBe('windows');
    expect(
      clientOs({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }),
    ).toBe('windows');
  });

  it('everything else is "other"', () => {
    expect(clientOs({ userAgentData: { platform: 'macOS' } })).toBe('other');
    expect(clientOs({ platform: 'MacIntel' })).toBe('other');
    expect(clientOs({ platform: 'Linux x86_64' })).toBe('other');
    expect(clientOs({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' })).toBe(
      'other',
    );
    expect(clientOs({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' })).toBe('other');
    expect(clientOs({})).toBe('other');
    expect(clientOs(undefined)).toBe('other');
  });

  it('the first source that says anything decides', () => {
    // A hint outranks the frozen fields a browser may still report.
    expect(clientOs({ userAgentData: { platform: 'macOS' }, platform: 'Win32' })).toBe('other');
    expect(clientOs({ userAgentData: { platform: 'Windows' }, platform: 'MacIntel' })).toBe(
      'windows',
    );
    expect(
      clientOs({ platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }),
    ).toBe('other');
    // An empty hint or platform says nothing: the next source is asked.
    expect(clientOs({ userAgentData: { platform: '' }, platform: 'Win32' })).toBe('windows');
    expect(clientOs({ userAgentData: {}, platform: '', userAgent: 'Windows NT 10.0' })).toBe(
      'windows',
    );
  });
});
