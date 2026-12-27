import { describe, expect, it } from 'vitest';
import { t } from '../i18n';
import { ApiClientError } from './client';
import { readFailureText } from './readFailure';

describe('readFailureText (B71-08)', () => {
  it('tells "no answer", "the server failed" and "the server refused" apart', () => {
    expect(readFailureText(new ApiClientError('network', 'fetch failed'))).toEqual({
      summary: t('common.failure.unreachable'),
      detail: 'fetch failed',
    });
    const failed = readFailureText(
      new ApiClientError('api', 'Sunucu hatası (test)', {
        status: 500,
        code: 'internal_error',
        serverCode: 'internal_error',
        requestId: 'x',
      }),
    );
    expect(failed.summary).toBe(t('common.failure.server', { status: 500 }));
    // A 500 is never told as "no answer from the server".
    expect(failed.summary).not.toBe(t('common.failure.unreachable'));
    expect(failed.detail).toBe(
      ['Sunucu hatası (test)', 'Kod: internal_error', 'İstek: x'].join('\n'),
    );
    const refused = readFailureText(
      new ApiClientError('api', 'Geçersiz', {
        status: 400,
        code: 'validation_failed',
        serverCode: 'validation_failed',
        details: [{ path: 'query.q', message: 'çok uzun' }],
      }),
    );
    expect(refused.summary).toBe(t('common.failure.refused', { status: 400 }));
    expect(refused.detail).toContain('query.q: çok uzun');
  });
});
