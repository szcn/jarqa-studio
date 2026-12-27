/**
 * Modelin verdiği düzenli ifadeyi sunucunun olay döngüsü dışında, ayrı bir iş parçacığında
 * değerlendirir. Desen de metin de güvenilmezdir (metin sayfadan gelir): geri izlemesi patlayan
 * bir desen (`(a+)+$`) olay döngüsünde çalışsaydı bütün sunucuyu kilitlerdi. Süre dolunca iş
 * parçacığı sonlandırılır; çağrı `timeout` hatasıyla biter, sonraki çağrı yenisini başlatır.
 */
import { Worker } from 'node:worker_threads';

import { BrowserEngineError } from './errors.ts';

/** Bundan uzun desen değerlendirilmez. */
export const MAX_REGEX_LENGTH = 500;
/** Tek değerlendirmenin üst süresi; meşru bir desen bunun çok altında biter. */
export const REGEX_EVAL_TIMEOUT_MS = 1_000;

/**
 * Boş metinle de ilgisiz bir metinle de eşleşen desen (`.*`, `x?`, boş desen) her metinle
 * eşleşir: doğrulama hiçbir şey sınamaz. `^$` gibi yalnız boş metni kabul edenler bunun dışında.
 */
const PROBE = '';

const WORKER_SOURCE = `
const { parentPort } = require('node:worker_threads');
parentPort.on('message', (job) => {
  try {
    const re = new RegExp(job.pattern);
    const vacuous = re.test('') && re.test(job.probe);
    parentPort.postMessage({ id: job.id, ok: re.test(job.text), vacuous });
  } catch (error) {
    parentPort.postMessage({ id: job.id, error: String(error && error.message ? error.message : error) });
  }
});
`;

export interface RegexVerdict {
  ok: boolean;
  /** Desen her metinle eşleşiyor. */
  vacuous: boolean;
}

type Reply = { id: number; ok: boolean; vacuous: boolean } | { id: number; error: string };

interface Pending {
  id: number;
  timer: NodeJS.Timeout;
  resolve(verdict: RegexVerdict): void;
  reject(error: Error): void;
}

export class RegexRunner {
  private worker: Worker | null = null;
  private pending: Pending | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private nextId = 1;
  private disposed = false;

  /** Desen uzunluğunu ve sözdizimini denetler (derleme geri izleme yapmaz, güvenlidir). */
  static validate(pattern: string): void {
    if (pattern.length > MAX_REGEX_LENGTH) {
      throw new BrowserEngineError(
        'invalid',
        `Düzenli ifade çok uzun (${pattern.length} karakter); en çok ${MAX_REGEX_LENGTH} karakter olabilir.`,
      );
    }
    try {
      new RegExp(pattern);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new BrowserEngineError('invalid', `Düzenli ifade geçersiz: ${detail.slice(0, 200)}`);
    }
  }

  /** `pattern`'i `text` üzerinde dener. Süre dolarsa `timeout` türünde `BrowserEngineError`. */
  test(pattern: string, text: string, timeoutMs: number): Promise<RegexVerdict> {
    const run = this.queue.then(() => this.evaluate(pattern, text, timeoutMs));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private evaluate(pattern: string, text: string, timeoutMs: number): Promise<RegexVerdict> {
    if (this.disposed) {
      return Promise.reject(new BrowserEngineError('closed', 'Tarayıcı oturumu kapalı.'));
    }
    RegexRunner.validate(pattern);
    const limit = Math.max(20, Math.min(timeoutMs, REGEX_EVAL_TIMEOUT_MS));
    const worker = this.ensureWorker();
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<RegexVerdict>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = null;
        this.stopWorker();
        reject(
          new BrowserEngineError(
            'timeout',
            `Düzenli ifade ${limit} ms içinde değerlendirilemedi; desen bu metin için çok maliyetli (iç içe yinelemelerden kaçın).`,
          ),
        );
      }, limit);
      this.pending = { id, timer, resolve, reject };
      worker.postMessage({ id, pattern, text, probe: PROBE });
    });
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(WORKER_SOURCE, { eval: true });
    // Boşta bekleyen iş parçacığı sunucunun kapanmasını engellemesin.
    worker.unref();
    worker.on('message', (reply: Reply) => {
      const pending = this.pending;
      if (!pending || pending.id !== reply.id) return;
      this.pending = null;
      clearTimeout(pending.timer);
      if ('error' in reply) {
        pending.reject(
          new BrowserEngineError('invalid', `Düzenli ifade geçersiz: ${reply.error.slice(0, 200)}`),
        );
      } else pending.resolve({ ok: reply.ok, vacuous: reply.vacuous });
    });
    const onGone = (): void => {
      // Süre aşımında sonlandırılan eski iş parçacığının kapanışı yeni işi etkilemez.
      if (this.worker !== worker) return;
      this.worker = null;
      const pending = this.pending;
      if (!pending) return;
      this.pending = null;
      clearTimeout(pending.timer);
      pending.reject(new BrowserEngineError('invalid', 'Düzenli ifade değerlendirilemedi.'));
    };
    worker.on('error', onGone);
    worker.on('exit', onGone);
    this.worker = worker;
    return worker;
  }

  private stopWorker(): void {
    const worker = this.worker;
    this.worker = null;
    if (worker) void worker.terminate().catch(() => undefined);
  }

  dispose(): void {
    this.disposed = true;
    const pending = this.pending;
    this.pending = null;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(new BrowserEngineError('closed', 'Tarayıcı oturumu kapalı.'));
    }
    this.stopWorker();
  }
}
