/**
 * Tarayıcı motorunun hata türleri ve iptal edilebilir bekleme yardımcıları.
 * Sabit uyku yoktur: her bekleme bir koşulu yoklar ve `signal` ile kesilir.
 */

export type BrowserErrorKind =
  /** Ortam politikası engelledi (köken, şema ya da yazma izni). */
  | 'policy'
  | 'timeout'
  /** Oturum kapalı ya da işlem sürerken kapandı. */
  | 'closed'
  /** Sayfa açılamadı (ağ hatası, DNS, bağlantı reddi). */
  | 'navigation'
  /** Eylem bu öğeye/duruma uygulanamaz ya da girdi geçersiz. */
  | 'invalid'
  | 'limit';

export class BrowserEngineError extends Error {
  kind: BrowserErrorKind;
  constructor(kind: BrowserErrorKind, message: string) {
    super(message);
    this.name = 'BrowserEngineError';
    this.kind = kind;
  }
}

export function abortError(): Error {
  const error = new Error('İşlem iptal edildi.');
  error.name = 'AbortError';
  return error;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError();
}

/** `promise` bitene ya da `signal` iptal edilene kadar bekler; iptalde hemen `AbortError`. */
export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(abortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      promise.catch(() => undefined);
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/** Yoklama aralığı; yalnız koşul döngülerinin içinde kullanılır. */
export function tick(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** `promise`'i en çok `ms` bekler; süre dolarsa `fallback` döner (asıl işlem arka planda biter). */
export function bounded<T, F>(promise: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  return new Promise<T | F>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

/**
 * Koşul sağlanana kadar yoklar. Sağlanırsa true, süre dolarsa false döner.
 * `read` geçici bir hata atarsa yoklama sürer (sayfa gezinirken okuma başarısız olabilir);
 * oturum kapanması, iptal ve motorun kendi hataları yukarı taşınır.
 */
export async function pollUntil(
  read: () => Promise<boolean> | boolean,
  options: { timeoutMs: number; signal: AbortSignal; intervalMs?: number },
): Promise<boolean> {
  const deadline = Date.now() + options.timeoutMs;
  const interval = options.intervalMs ?? 50;
  for (;;) {
    throwIfAborted(options.signal);
    let ok: boolean;
    try {
      ok = await read();
    } catch (error) {
      // Oturum kapandıysa ya da iptal edildiyse yoklamayı sürdürmek anlamsız.
      if (isTargetClosed(error) || isAbortError(error) || error instanceof BrowserEngineError) {
        throw error;
      }
      ok = false;
    }
    if (ok) return true;
    const left = deadline - Date.now();
    if (left <= 0) return false;
    await tick(Math.min(interval, left), options.signal);
  }
}

/** Playwright hata iletisinin ilk satırı: çağrı günlüğü ve renk kodları atılır. */
export function firstLine(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  // eslint-disable-next-line no-control-regex
  const clean = raw.replace(/\u001b\[[0-9;]*m/g, '');
  const line = clean.split('\n')[0] ?? '';
  return line
    .replace(/^[a-zA-Z]+\.[a-zA-Z]+: /, '')
    .replace(/^Error: /, '')
    .trim();
}

export function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}

export function isTargetClosed(error: unknown): boolean {
  return (
    error instanceof Error &&
    /Target page, context or browser has been closed|Target closed|Browser has been closed|Context closed/i.test(
      error.message,
    )
  );
}
