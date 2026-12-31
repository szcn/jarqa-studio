/**
 * K-396: the rule that finds one environment cause behind several tests that were not run
 * (`reports/environment-issue.ts`). A text rule: what it knows and what it leaves alone.
 */
import { describe, expect, it } from 'vitest';
import { environmentIssueOf, saysBrowserUnavailable } from '../src/reports/environment-issue.ts';
import type { EnvironmentIssueCase } from '../src/reports/environment-issue.ts';

const SENTENCE =
  'Tarayıcı başlatılamadı (Chromium: "No usable sandbox"); sayfa açılamadı, giriş yapılamadı.';
const LINE = (n: number) => `Test tarayıcısı açılmadı. Ortam sorunu; ${n} senaryo koşulmadı.`;

const item = (id: string, over: Partial<EnvironmentIssueCase> = {}): EnvironmentIssueCase => ({
  id,
  result: 'blocked',
  resultReason: null,
  ...over,
});

describe('K-396: the browser that could not be started, said once', () => {
  it('finds the sentence in a blocked test’s actual result, its reason or its summary', () => {
    expect(
      environmentIssueOf([
        item('a', { actual: SENTENCE }),
        item('b', { resultReason: SENTENCE }),
        item('c', { summary: 'Test tarayıcısı açılmadı.' }),
      ]),
    ).toEqual({ code: 'browser_unavailable', caseIds: ['a', 'b', 'c'], text: LINE(3) });
  });

  it('one test says it for itself; from two on the run says it', () => {
    expect(environmentIssueOf([])).toBeNull();
    expect(environmentIssueOf([item('a', { actual: SENTENCE })])).toBeNull();
    expect(
      environmentIssueOf([item('a', { actual: SENTENCE }), item('b', { actual: SENTENCE })]),
    ).toEqual({ code: 'browser_unavailable', caseIds: ['a', 'b'], text: LINE(2) });
  });

  it('never counts a test that ran or ended another way, whatever its text says', () => {
    const others = (
      ['passed', 'failed', 'error', 'skipped', 'inconclusive', 'cancelled'] as const
    ).map((result) => item(result, { result, actual: SENTENCE, resultReason: SENTENCE }));
    expect(
      environmentIssueOf([...others, item('open', { result: null, actual: SENTENCE })]),
    ).toBeNull();
    expect(
      environmentIssueOf([
        ...others,
        item('a', { actual: SENTENCE }),
        item('b', { actual: SENTENCE }),
      ])?.caseIds,
    ).toEqual(['a', 'b']);
  });

  it('leaves other reasons of a blocked test alone', () => {
    for (const reason of [
      'Servis kapalı.',
      'Test kullanıcısının şifresi geçersiz; giriş yapılamadı.',
      'Tarayıcıda giriş sayfası açılamadı: 502 Bad Gateway.',
      'Tarayıcı açıldı. Ödeme sayfası açılamadı.',
      'Chrome launched, but the login page never loaded.',
      // The browser opened and the site did not: a pod without a way out to the test site.
      "Chrome'da ilan detayı açılamadı (403).",
      'Tarayıcıda giriş ekranı açılamadı: bağlantı zaman aşımı.',
      'Tarayıcı açıldı ama giriş ekranı açılamadı.',
      'Tarayıcı açıldı, ancak test ortamı açılamadı (ERR_CONNECTION_TIMED_OUT).',
      'Chrome ile test ortamı açılamadı: 403.',
      'Tarayıcıyla ana ekran açılmadı, ağ izni yok.',
      'Playwright ile listeleme çalıştırılamadı: oturum yok.',
      'Tarayıcı bağlantı hatası verdi, ilan listesi açılmadı.',
      'Tarayıcı test.example.com adresine ulaşamadı (ERR_NAME_NOT_RESOLVED).',
      'Mobil tarayıcıda ilan ver akışı başlatılamadı: giriş gerekiyor.',
      'Firefox desteklenmediği için uygulama başlatılamadı.',
      'Browser opened but the login form did not start.',
      'Could not start the login flow in Chrome.',
      'VPN bağlantısı yok.',
      '',
    ])
      expect(saysBrowserUnavailable(reason), reason).toBe(false);
    expect(
      environmentIssueOf([
        item('a', { resultReason: 'Servis kapalı.' }),
        item('b', { resultReason: 'Servis kapalı.' }),
        item('c', { actual: SENTENCE }),
      ]),
    ).toBeNull();
  });

  it('stays quick on a long text that almost matches', () => {
    const started = performance.now();
    expect(saysBrowserUnavailable(`Tarayıcı ${'süreçte bu ortamda '.repeat(3000)}`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('knows the Turkish and the English wordings, in any case', () => {
    for (const text of [
      SENTENCE,
      'TARAYICI BAŞLATILAMADI',
      'Test tarayıcısı açılmadı.',
      'Ajan tarayıcıyı başlatamadı.',
      "Ajan Chromium'u başlatamadı.",
      'Tarayıcı iki denemede de başlatılamadı.',
      'Tarayıcı bu ortamda hiç açılmadı.',
      'Chromium (başsız) kapta başlatılamadı.',
      'Tarayıcı süreci başlatılamadığı için koşulamadı.',
      'Ortam hatası: tarayıcı açılamadı, senaryo koşulmadı.',
      'Chrome could not be started.',
      'The browser in this container could not be launched.',
      'Chromium başlatılamadı; ortamda sandbox yok.',
      'Failed to launch chromium',
      'Failed to launch the browser process!',
      'No usable sandbox! Update your kernel.',
      'browserType.launch: Target page, context or browser has been closed',
      "browserType.launch: Executable doesn't exist at /ms-playwright/chromium-1140/chrome",
      'Executable doesn’t exist at /ms-playwright',
      'Playwright could not start Chromium.',
      'Browser launch failed.',
    ])
      expect(saysBrowserUnavailable(text), text).toBe(true);
    expect(saysBrowserUnavailable(null)).toBe(false);
    expect(saysBrowserUnavailable(undefined)).toBe(false);
  });
});
