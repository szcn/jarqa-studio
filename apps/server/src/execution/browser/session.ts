/**
 * Bir koşunun yalıtık tarayıcı oturumu (`BrowserSession`).
 *
 * Bekleme yaklaşımı (sabit uyku yok):
 * 1. Öğe, eylemden önce yoklanarak beklenir: belirmesi (varsayılan en çok 5 sn), sonra
 *    görünür/etkin olması (eylem zaman aşımına kadar). Playwright ayrıca kendi eyleme
 *    uygunluk denetimini yapar.
 * 2. Eylemden sonra sayfaya bir tur söz verilir (zamanlanmış işleyiciler çalışsın), ana
 *    çerçevede gezinme başladıysa `load` beklenir, ardından belge/XHR/fetch istekleri 100 ms
 *    boyunca sıfırda kalana dek beklenir; bu son bekleme en çok 1,5 sn sürer.
 *
 * Çağrılar oturum içinde sıraya girer. İptal edilen çağrı hemen `AbortError` ile döner;
 * arkadaki Playwright işlemi bitene (en geç kendi zaman aşımına) dek sıradaki çağrı bekler,
 * böylece gecikmiş bir tıklama sonraki adıma karışmaz. `close()` sırayı beklemez.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type {
  BrowserAction,
  BrowserConfig,
  Json,
  Target,
  UiAssertionSpec,
} from '@studio/contracts';
import type { BrowserContext, Dialog, Download, Locator, Page } from 'playwright';

import { LocatorError } from '../ports.ts';
import type {
  ActResult,
  BrowserSession,
  CallOptions,
  ConsoleEntry,
  FormField,
  LiveFrameData,
  NetworkEntry,
  OriginPolicy,
  PageObservation,
  RawEvidence,
  UiAssertionOutcome,
} from '../ports.ts';
import {
  BrowserEngineError,
  abortError,
  bounded,
  firstLine,
  isAbortError,
  isTargetClosed,
  isTimeout,
  pollUntil,
  raceAbort,
  throwIfAborted,
} from './errors.ts';
import { FrameFeed } from './frames.ts';
import {
  ambiguousProblem,
  buildAll,
  buildTarget,
  countMatches,
  describeTarget,
  isBrittle,
  maskedError,
  notFoundProblem,
  redactPasswords,
  resolveOne,
} from './locators.ts';
import { MASK, ResolveFailure, SecretMasker } from './mask.ts';
import { redactZip } from './trace-redact.ts';
import { BoundedLog, NetworkMonitor } from './network.ts';
import type { CdpOpener } from './network.ts';
import {
  collectAlerts,
  collectForms,
  isPasswordField,
  listPasswordValues,
  readState,
  readText,
  scrollElement,
  scrollWindow,
  yieldToPage,
} from './page-scripts.ts';
import { blockMessage, checkNavigable, documentUrlAllowed } from './policy.ts';
import { RegexRunner } from './regex-runner.ts';

export const ACTION_TIMEOUT_MS = 15_000;
export const NAVIGATION_TIMEOUT_MS = 30_000;
/** Öğenin belirmesi ve doğrulamanın tutması için beklenen süre. */
export const APPEAR_TIMEOUT_MS = 5_000;
const SETTLE_QUIET_WINDOW_MS = 100;
const SETTLE_MAX_MS = 1_500;
const MAX_PAGES = 5;
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
/** Aynı anda bellekte tutulan (süren ya da henüz bir eyleme teslim edilmemiş) indirme sayısı. */
export const MAX_RETAINED_DOWNLOADS = 5;
/** Tutulan indirmelerin toplam bayt tavanı. */
export const MAX_DOWNLOAD_TOTAL_BYTES = 40 * 1024 * 1024;
const MAX_CONSOLE = 2_000;
const DEFAULT_SNAPSHOT_CHARS = 20_000;

const MEDIA_TYPES: Record<string, string> = {
  txt: 'text/plain',
  csv: 'text/csv',
  json: 'application/json',
  pdf: 'application/pdf',
  html: 'text/html',
  xml: 'application/xml',
  zip: 'application/zip',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

export interface SessionInit {
  runId: string;
  context: BrowserContext;
  config: BrowserConfig;
  policy: OriginPolicy;
  workDir: string;
  frameIntervalMs: number;
  /** Yönlendirme bekçisinin CDP oturumunu açan işlev; yalnız testler değiştirir. */
  openCdp?: CdpOpener;
  /** Bağlam başka bir oturumun durumuyla (çerez, localStorage) açıldı. */
  seeded?: boolean;
  /** İndirme tavanları; yalnız testler küçültür. */
  downloadLimits?: { maxRetained?: number; maxTotalBytes?: number };
  onClosed: () => void;
}

interface ActionMark {
  writes: number;
  navigations: number;
  dialogs: number;
  downloads: number;
  blockedNavigations: number;
}

type DownloadCapture = { evidence: RawEvidence } | { error: string };

/** Bellekte tutulan indirme: bir eylem teslim alana ya da bırakılana dek yaşar. */
interface HeldDownload {
  /** Oturumdaki sıra numarası (eylem işaretiyle karşılaştırılır). */
  seq: number;
  fileName: string;
  download: Download;
  capture: Promise<DownloadCapture>;
  /** Toplam tavana sayılan bayt. */
  bytes: number;
  released: boolean;
}

/** Bir doğrulama okumasının sonucu. */
type Reading =
  | { ok: boolean; actual: Json }
  | { problem: 'not_found' | 'ambiguous'; matches: number }
  | { problem: 'unreadable'; reason: string; fatal: boolean }
  /** Doğrulama tanımı hiçbir şey sınamıyor ya da değerlendirilemiyor. */
  | { problem: 'invalid'; reason: string };

const normalize = (text: string): string => text.replace(/\s+/g, ' ').trim();

function compareCount(actual: number, expected: number, mode: 'eq' | 'gte' | 'lte'): boolean {
  if (mode === 'gte') return actual >= expected;
  if (mode === 'lte') return actual <= expected;
  return actual === expected;
}

/** Yükleme dosya adı: yol parçaları ve sıra dışı karakterler atılır; hep `workDir` içinde kalır. */
export function sanitizeFileName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? '';
  const clean = base
    .replace(/[^\p{L}\p{N}._ -]/gu, '_')
    .replace(/^[.\s]+/, '')
    .trim()
    .slice(0, 120);
  return clean === '' ? 'dosya' : clean;
}

export class PlaywrightSession implements BrowserSession {
  private runId: string;
  private context: BrowserContext;
  private config: BrowserConfig;
  private policy: OriginPolicy;
  private workDir: string;
  private onClosed: () => void;

  private masker = new SecretMasker();
  private mask = (text: string): string => this.masker.mask(text);
  private net: NetworkMonitor;
  private frames: FrameFeed;
  private consoleLog = new BoundedLog<ConsoleEntry>(MAX_CONSOLE);

  private pages: Page[] = [];
  private active: Page | null = null;
  private viewport: { width: number; height: number };
  private lastTitle = '';

  private isClosed = false;
  private closing: Promise<{ trace: RawEvidence | null }> | null = null;
  private tail: Promise<void> = Promise.resolve();

  private touchedSecret = false;
  private seeded: boolean;
  private regex = new RegexRunner();
  private navigations = 0;
  private armedDialog: { accept: boolean; promptText?: string } | null = null;
  private dialogs: string[] = [];
  /** Tutulan indirmeler; tavanlar `maxRetained` ve `maxDownloadBytes`. */
  private held: HeldDownload[] = [];
  private downloadSeq = 0;
  private downloadBytes = 0;
  private maxRetained: number;
  private maxDownloadBytes: number;
  private consoleCursor = 0;
  private networkCursor = 0;

  constructor(init: SessionInit) {
    this.runId = init.runId;
    this.context = init.context;
    this.config = init.config;
    this.policy = init.policy;
    this.workDir = path.resolve(init.workDir);
    this.onClosed = init.onClosed;
    this.viewport = { ...init.config.viewport };
    this.seeded = init.seeded ?? false;
    this.maxRetained = init.downloadLimits?.maxRetained ?? MAX_RETAINED_DOWNLOADS;
    this.maxDownloadBytes = init.downloadLimits?.maxTotalBytes ?? MAX_DOWNLOAD_TOTAL_BYTES;
    this.net = new NetworkMonitor(init.policy, this.mask, init.openCdp);
    // K-325: a bearer the page sent is masked like a resolved secret (observations, trace).
    this.net.onBearer = (token) => this.masker.add(token);
    this.frames = new FrameFeed(init.context, init.frameIntervalMs, () => ({
      url: this.active && !this.active.isClosed() ? this.mask(this.active.url()) : '',
      title: this.lastTitle,
      viewport: { ...this.viewport },
    }));
  }

  /** Ağ politikasını kurar, iz kaydını başlatır, ilk sayfayı açar. */
  async start(): Promise<void> {
    const context = this.context;
    context.setDefaultTimeout(ACTION_TIMEOUT_MS);
    context.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
    await this.net.install(context);
    context.on('console', (message) => {
      const type = message.type();
      const level = type === 'error' ? 'error' : type === 'warning' ? 'warning' : 'info';
      this.pushConsole(level, message.text());
    });
    context.on('weberror', (webError) => {
      this.pushConsole('error', `Yakalanmamış hata: ${webError.error().message}`);
    });
    context.on('page', (page) => this.addPage(page));
    context.on('close', () => this.markClosed());
    if (this.config.trace) {
      await context.tracing.start({ screenshots: true, snapshots: true });
    }
    const page = await context.newPage();
    if (!this.pages.includes(page)) this.addPage(page);
    await this.frames.attach(page);
  }

  get closed(): boolean {
    return this.isClosed;
  }

  get sensitive(): boolean {
    return this.touchedSecret;
  }

  /* ---------------------------------------------------------------- sayfalar */

  private pushConsole(level: ConsoleEntry['level'], text: string): void {
    this.consoleLog.push({
      level,
      text: this.mask(text.slice(0, 2000)),
      at: new Date().toISOString(),
    });
  }

  private addPage(page: Page): void {
    if (this.pages.includes(page)) return;
    if (this.pages.length >= MAX_PAGES) {
      this.pushConsole(
        'warning',
        `Sayfa sınırı (${MAX_PAGES}) aşıldı; yeni açılan sekme kapatıldı.`,
      );
      void page.close().catch(() => undefined);
      return;
    }
    this.pages.push(page);
    if (!this.active) this.active = page;
    page.on('dialog', (dialog) => this.onDialog(dialog));
    page.on('download', (download) => this.onDownload(download));
    page.on('framenavigated', (frame) => {
      if (frame !== page.mainFrame()) return;
      this.navigations += 1;
      const url = frame.url();
      if (documentUrlAllowed(this.policy, url)) return;
      // Yönlendirme ile izinsiz kökene düşen belge: kayda geçer, sayfa boşaltılır.
      this.net.recordBlockedDocument(url);
      void page.goto('about:blank').catch(() => undefined);
    });
    page.on('close', () => {
      this.pages = this.pages.filter((item) => item !== page);
      if (this.active === page) {
        this.active = this.pages[this.pages.length - 1] ?? null;
        if (this.active && !this.isClosed) void this.frames.attach(this.active);
      }
    });
  }

  private onDialog(dialog: Dialog): void {
    this.dialogs.push(this.mask(dialog.message()));
    if (dialog.type() === 'beforeunload') {
      void dialog.accept().catch(() => undefined);
      return;
    }
    const armed = this.armedDialog;
    this.armedDialog = null;
    if (armed?.accept) void dialog.accept(armed.promptText).catch(() => undefined);
    // Beklenmeyen iletişim kutusu kapatılır (confirm/prompt için "vazgeç").
    else void dialog.dismiss().catch(() => undefined);
  }

  private onDownload(download: Download): void {
    const fileName = sanitizeFileName(download.suggestedFilename());
    this.downloadSeq += 1;
    if (this.isClosed || this.held.length >= this.maxRetained) {
      this.pushConsole(
        'warning',
        `İndirme sınırı (${this.maxRetained}) aşıldı; indirme iptal edildi: ${fileName}`,
      );
      void download.cancel().catch(() => undefined);
      void download.delete().catch(() => undefined);
      return;
    }
    const entry: HeldDownload = {
      seq: this.downloadSeq,
      fileName,
      download,
      capture: Promise.resolve({ error: '' }),
      bytes: 0,
      released: false,
    };
    this.held.push(entry);
    entry.capture = this.captureDownload(entry);
  }

  /** İndirmeyi tutulanlardan çıkarır, baytlarını tavandan düşer; süren okuma durur. */
  private releaseDownload(entry: HeldDownload, note: string | null): void {
    if (entry.released) return;
    entry.released = true;
    this.downloadBytes -= entry.bytes;
    entry.bytes = 0;
    this.held = this.held.filter((item) => item !== entry);
    if (note !== null) {
      this.pushConsole('warning', `${note}: ${entry.fileName}`);
      void entry.download.cancel().catch(() => undefined);
    }
  }

  private async captureDownload(entry: HeldDownload): Promise<DownloadCapture> {
    const { download, fileName } = entry;
    try {
      const failure = await download.failure();
      if (entry.released) return { error: `İndirme bırakıldı: ${fileName}` };
      if (failure) return { error: `İndirme tamamlanamadı: ${fileName} (${failure})` };
      const stream = await download.createReadStream();
      const chunks: Buffer[] = [];
      let size = 0;
      let truncated = false;
      for await (const chunk of stream) {
        let buffer = chunk as Buffer;
        if (entry.released) {
          stream.destroy();
          return { error: `İndirme bırakıldı: ${fileName}` };
        }
        if (this.downloadBytes + buffer.length > this.maxDownloadBytes) {
          stream.destroy();
          return {
            error: `İndirme alınamadı: ${fileName} (oturumun indirme tavanı ${this.maxDownloadBytes} bayt aşıldı).`,
          };
        }
        if (size + buffer.length > MAX_DOWNLOAD_BYTES) {
          buffer = buffer.subarray(0, MAX_DOWNLOAD_BYTES - size);
          truncated = true;
        }
        chunks.push(buffer);
        size += buffer.length;
        entry.bytes += buffer.length;
        this.downloadBytes += buffer.length;
        if (truncated) {
          stream.destroy();
          break;
        }
      }
      if (entry.released) return { error: `İndirme bırakıldı: ${fileName}` };
      const extension = /\.([A-Za-z0-9]{1,8})$/.exec(fileName)?.[1]?.toLowerCase() ?? 'bin';
      return {
        evidence: {
          type: 'download',
          title: fileName,
          mediaType: MEDIA_TYPES[extension] ?? 'application/octet-stream',
          extension,
          data: Buffer.concat(chunks),
          metadata: {
            fileName,
            url: this.mask(download.url().slice(0, 2000)),
            sizeBytes: size,
            truncated,
          },
        },
      };
    } catch (error) {
      return { error: `İndirme okunamadı: ${fileName} (${this.mask(firstLine(error))})` };
    } finally {
      await download.delete().catch(() => undefined);
    }
  }

  private async page(): Promise<Page> {
    if (this.active && !this.active.isClosed()) return this.active;
    const open = this.pages.filter((page) => !page.isClosed());
    const page = open[open.length - 1] ?? (await this.context.newPage());
    if (!this.pages.includes(page)) this.addPage(page);
    this.active = page;
    await this.frames.attach(page);
    return page;
  }

  /* ------------------------------------------------------------------- sıra */

  private markClosed(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.regex.dispose();
    for (const entry of [...this.held]) this.releaseDownload(entry, null);
    this.onClosed();
  }

  private closedError(): BrowserEngineError {
    return new BrowserEngineError('closed', 'Tarayıcı oturumu kapalı.');
  }

  /** Playwright hatasını sır içermeyen, Türkçe bir hataya çevirir. */
  private translate(error: unknown): Error {
    if (error instanceof ResolveFailure) {
      return error.cause instanceof Error ? error.cause : new Error(String(error.cause));
    }
    if (error instanceof LocatorError || error instanceof BrowserEngineError) return error;
    if (isAbortError(error)) return abortError();
    if (this.isClosed || isTargetClosed(error)) return this.closedError();
    const line = this.mask(firstLine(error)).slice(0, 500);
    if (isTimeout(error)) return new BrowserEngineError('timeout', `Zaman aşımı: ${line}`);
    return new BrowserEngineError('invalid', `Tarayıcı işlemi başarısız: ${line}`);
  }

  /** Çağrıyı oturum sırasına alır; iptalde hemen döner, sıra asıl iş bitince açılır. */
  private async run<T>(options: CallOptions, work: () => Promise<T>): Promise<T> {
    throwIfAborted(options.signal);
    if (this.isClosed) throw this.closedError();
    const previous = this.tail;
    let release: () => void = () => undefined;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    let running = false;
    // İptal anında süren yükleme durdurulur; böylece arkadaki gezinme kendi zaman aşımını
    // beklemeden biter ve sıra hemen açılır.
    const onAbort = (): void => {
      if (running) void this.interrupt();
    };
    options.signal.addEventListener('abort', onAbort, { once: true });
    const job = (async (): Promise<T> => {
      await previous;
      try {
        throwIfAborted(options.signal);
        if (this.isClosed) throw this.closedError();
        running = true;
        return await work();
      } catch (error) {
        throw this.translate(error);
      } finally {
        running = false;
        options.signal.removeEventListener('abort', onAbort);
        release();
      }
    })();
    return raceAbort(job, options.signal);
  }

  private async interrupt(): Promise<void> {
    const page = this.active;
    if (!page || page.isClosed() || this.isClosed) return;
    try {
      const cdp = await this.context.newCDPSession(page);
      await cdp.send('Page.stopLoading').catch(() => undefined);
      void cdp.detach().catch(() => undefined);
    } catch {
      // Sayfa bu arada kapanmış olabilir.
    }
  }

  /* ----------------------------------------------------------------- eylemler */

  private secret(text: string, options: CallOptions): string {
    const resolved = this.masker.resolve(text, options);
    // Sır yazılan oturumun iz kaydı (ağ, anlık görüntü) değeri barındırabilir.
    if (resolved.secret) this.touchedSecret = true;
    return resolved.value;
  }

  private beginAction(): ActionMark {
    // Önceki eylemlerden artan (hiçbir eylemin teslim almadığı) indirmeler bellekte tutulmaz.
    for (const stale of [...this.held]) {
      this.releaseDownload(stale, 'İndirme hiçbir eyleme bağlanmadı; bırakıldı');
    }
    return {
      writes: this.net.writes,
      navigations: this.navigations,
      dialogs: this.dialogs.length,
      downloads: this.downloadSeq,
      blockedNavigations: this.net.blockedNavigations.length,
    };
  }

  private async title(page: Page): Promise<string> {
    if (page.isClosed()) return this.lastTitle;
    const title = await bounded(page.title(), 2000, null);
    if (title !== null) this.lastTitle = this.mask(title).slice(0, 300);
    return this.lastTitle;
  }

  private async alerts(page: Page, mark: boolean): Promise<{ text: string; fresh: boolean }[]> {
    if (page.isClosed()) return [];
    const list = await bounded(page.evaluate(collectAlerts, mark), 2000, []);
    return list.map((item) => ({ text: this.mask(item.text), fresh: item.fresh }));
  }

  /** Eylem sonrası bekleme; yaklaşım dosya başında anlatılır. */
  private async settle(page: Page, mark: ActionMark, options: CallOptions): Promise<void> {
    const navigationTimeout = options.timeoutMs ?? NAVIGATION_TIMEOUT_MS;
    const deadline = Date.now() + navigationTimeout;
    let seen = mark.navigations;
    for (let round = 0; round < 3; round += 1) {
      throwIfAborted(options.signal);
      if (page.isClosed()) return;
      await bounded(page.evaluate(yieldToPage), 500, undefined);
      if (page.isClosed()) return;
      if (this.navigations !== seen || this.net.navigationPending(page)) {
        seen = this.navigations;
        const left = Math.max(1, deadline - Date.now());
        // Gezinme isteği yanıtlanana dek (indirme ya da engelleme ile de bitebilir) bekle.
        await pollUntil(() => !this.net.navigationPending(page), {
          timeoutMs: left,
          signal: options.signal,
          intervalMs: 20,
        });
        try {
          await page.waitForLoadState('load', { timeout: Math.max(1, deadline - Date.now()) });
        } catch (error) {
          if (isTimeout(error)) {
            throw new BrowserEngineError(
              'timeout',
              `Sayfa ${navigationTimeout} ms içinde yüklenmedi: ${this.mask(page.url())}`,
            );
          }
          throw error;
        }
      }
      await this.net.waitQuiet({
        windowMs: SETTLE_QUIET_WINDOW_MS,
        timeoutMs: SETTLE_MAX_MS,
        signal: options.signal,
      });
      if (this.navigations === seen && !this.net.navigationPending(page)) return;
    }
  }

  private async finishAction(
    mark: ActionMark,
    brittle: boolean,
    options: CallOptions,
  ): Promise<ActResult> {
    const blocked = this.net.blockedNavigations[mark.blockedNavigations];
    let download: RawEvidence | null = null;
    const fresh = this.held.filter((entry) => entry.seq > mark.downloads);
    const first = fresh[0];
    // Eylem sonucu tek indirme taşır; fazlası bellekte tutulmaz.
    for (const extra of fresh.slice(1)) {
      this.releaseDownload(extra, 'Aynı eylemde birden çok indirme başladı; yalnız ilki alındı');
    }
    if (first) {
      let taken = false;
      try {
        const capture = await raceAbort(
          bounded(first.capture, options.timeoutMs ?? NAVIGATION_TIMEOUT_MS, {
            error: 'İndirme zaman aşımına uğradı.',
          } as DownloadCapture),
          options.signal,
        );
        if ('error' in capture) throw new BrowserEngineError('navigation', capture.error);
        download = capture.evidence;
        taken = true;
      } finally {
        // Teslim edilen kanıt artık çağıranındır; edilemeyen iptal edilir.
        this.releaseDownload(first, taken ? null : 'İndirme alınamadı; bırakıldı');
      }
    }
    const page = await this.page();
    const title = await this.title(page);
    const alerts = (await this.alerts(page, true)).filter((item) => item.fresh);
    await this.frames.capture(page);
    if (blocked) {
      throw new BrowserEngineError('policy', this.mask(blockMessage(blocked.reason, blocked.url)));
    }
    return {
      url: this.mask(page.url()),
      title,
      alerts: alerts.map((item) => item.text),
      wroteData: this.net.writes > mark.writes,
      dialog: this.dialogs.length > mark.dialogs ? (this.dialogs.at(-1) ?? null) : null,
      download,
      brittle,
    };
  }

  private locate(page: Page, target: Target, options: CallOptions): Promise<Locator> {
    return resolveOne(page, target, {
      timeoutMs: options.timeoutMs ?? APPEAR_TIMEOUT_MS,
      signal: options.signal,
      mask: this.mask,
    });
  }

  /**
   * Öğeyi bulur, `needs` koşulları sağlanana dek yoklar, sonra eylemi uygular. Koşul
   * sağlanmazsa ya da Playwright eylemi süresinde uygulayamazsa `not_actionable`.
   */
  private async actOn(
    page: Page,
    target: Target,
    options: CallOptions,
    needs: ('visible' | 'enabled' | 'editable')[],
    perform: (locator: Locator, timeout: number) => Promise<unknown>,
  ): Promise<void> {
    const timeoutMs = options.timeoutMs ?? ACTION_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    const locator = await this.locate(page, target, options);
    const notActionable = (why: string): LocatorError =>
      maskedError(
        {
          kind: 'not_actionable',
          message: `Öğe bulundu ama eylem uygulanamadı (${why}): ${describeTarget(target)}.`,
          matches: 1,
          candidates: [],
        },
        this.mask,
      );
    let failing = '';
    // Öğe türü eyleme uymuyorsa (ör. düğmeye yazmak) beklemek anlamsızdır: hemen hata.
    const probe = async (check: Promise<boolean>): Promise<boolean> => {
      try {
        return await check;
      } catch (error) {
        if (isTimeout(error) || /context was destroyed|navigat/i.test(firstLine(error))) {
          return false;
        }
        if (this.isClosed || isTargetClosed(error)) throw error;
        throw new BrowserEngineError(
          'invalid',
          `Eylem bu öğeye uygulanamaz (${this.mask(firstLine(error)).slice(0, 200)}): ${this.mask(describeTarget(target))}.`,
        );
      }
    };
    const ready = await pollUntil(
      async () => {
        if (needs.includes('visible') && !(await probe(locator.isVisible()))) {
          failing = 'öğe görünür değil';
          return false;
        }
        if (needs.includes('enabled') && !(await probe(locator.isEnabled({ timeout: 1000 })))) {
          failing = 'öğe devre dışı';
          return false;
        }
        if (needs.includes('editable') && !(await probe(locator.isEditable({ timeout: 1000 })))) {
          failing = 'öğe düzenlenebilir değil';
          return false;
        }
        return true;
      },
      { timeoutMs: Math.max(0, deadline - Date.now()), signal: options.signal },
    );
    if (!ready) {
      throw notActionable(`${failing || 'öğe hazır değil'}, ${timeoutMs} ms beklendi`);
    }
    try {
      await perform(locator, Math.max(1000, deadline - Date.now()));
    } catch (error) {
      if (!isTimeout(error) || this.isClosed) throw error;
      const log = error instanceof Error ? error.message : '';
      let why = 'eylem süresinde tamamlanamadı';
      if (/intercepts pointer events/.test(log)) why = 'başka bir öğe tıklamayı engelliyor';
      else if (/not stable/.test(log)) why = 'öğe hareket ediyor';
      else if (/outside of the viewport/.test(log)) why = 'öğe görünüm alanının dışında';
      throw notActionable(`${why}, ${timeoutMs} ms beklendi`);
    }
  }

  private async goto(page: Page, rawUrl: string, options: CallOptions): Promise<void> {
    const url = checkNavigable(this.secret(rawUrl, options), this.policy, this.mask);
    try {
      await page.goto(url, {
        waitUntil: 'load',
        timeout: options.timeoutMs ?? NAVIGATION_TIMEOUT_MS,
      });
    } catch (error) {
      if (this.isClosed || isTargetClosed(error) || isAbortError(error)) throw error;
      const line = firstLine(error);
      // İndirme başlatan adres ve politikanın durdurduğu gezinme `goto` için hata sayılmaz;
      // ikisi de eylem sonucunda ayrıca ele alınır.
      if (/Download is starting|ERR_ABORTED|ERR_BLOCKED_BY_CLIENT/.test(line)) return;
      if (isTimeout(error)) {
        throw new BrowserEngineError(
          'timeout',
          `Sayfa ${options.timeoutMs ?? NAVIGATION_TIMEOUT_MS} ms içinde yüklenmedi: ${this.mask(url)}`,
        );
      }
      const code = /net::[A-Z_]+/.exec(line)?.[0] ?? this.mask(line).slice(0, 200);
      throw new BrowserEngineError('navigation', `Sayfa açılamadı (${code}): ${this.mask(url)}`);
    }
  }

  private async waitFor(
    page: Page,
    action: Extract<BrowserAction, { action: 'wait' }>,
    options: CallOptions,
  ): Promise<void> {
    const timeoutMs = action.timeoutMs ?? options.timeoutMs ?? ACTION_TIMEOUT_MS;
    const poll = { timeoutMs, signal: options.signal };
    let ok: boolean;
    let what: string;
    if (action.until === 'visible' || action.until === 'hidden') {
      const target = action.target;
      if (!target) {
        throw new BrowserEngineError('invalid', `"${action.until}" beklemesi için hedef gerekir.`);
      }
      const visible = buildTarget(page, target).filter({ visible: true });
      what = `${describeTarget(target)} ${action.until === 'visible' ? 'görünür' : 'gizli'} olmadı`;
      ok = await pollUntil(async () => {
        const count = await countMatches(visible);
        return action.until === 'visible' ? count > 0 : count === 0;
      }, poll);
    } else if (action.until === 'url') {
      const part = action.value;
      if (part === undefined || part === '') {
        throw new BrowserEngineError('invalid', '"url" beklemesi için adres parçası gerekir.');
      }
      what = `adres "${part}" içermedi (şu an: ${this.mask(page.url())})`;
      ok = await pollUntil(() => page.url().includes(part), poll);
    } else if (action.until === 'network_idle') {
      what = 'ağ sakinleşmedi';
      ok = await this.net.waitQuiet({ windowMs: 500, timeoutMs, signal: options.signal });
    } else {
      what = 'sayfa yüklenmedi';
      ok = await page.waitForLoadState('load', { timeout: timeoutMs }).then(
        () => true,
        (error: unknown) => {
          if (isTimeout(error)) return false;
          throw error;
        },
      );
    }
    if (!ok) {
      throw new BrowserEngineError(
        'timeout',
        `Bekleme koşulu ${timeoutMs} ms içinde sağlanmadı: ${this.mask(what)}.`,
      );
    }
  }

  private async upload(
    page: Page,
    action: Extract<BrowserAction, { action: 'upload' }>,
    options: CallOptions,
  ): Promise<void> {
    const fileName = sanitizeFileName(action.fileName);
    const filePath = path.resolve(this.workDir, fileName);
    if (path.dirname(filePath) !== this.workDir) {
      throw new BrowserEngineError('invalid', 'Dosya adı çalışma dizininin dışına çıkıyor.');
    }
    await mkdir(this.workDir, { recursive: true });
    await writeFile(filePath, action.content, { mode: 0o600 });
    await this.actOn(page, action.target, options, [], (locator, timeout) =>
      locator.setInputFiles(filePath, { timeout }),
    );
  }

  private async perform(page: Page, action: BrowserAction, options: CallOptions): Promise<void> {
    switch (action.action) {
      case 'goto':
        await this.goto(page, action.url, options);
        return;
      case 'click':
        await this.actOn(page, action.target, options, ['visible', 'enabled'], (l, timeout) =>
          l.click({ timeout }),
        );
        return;
      case 'fill': {
        const value = this.secret(action.value, options);
        await this.actOn(
          page,
          action.target,
          options,
          ['visible', 'enabled', 'editable'],
          async (l, timeout) => {
            if (await l.evaluate(isPasswordField, undefined, { timeout })) {
              this.touchedSecret = true;
            }
            await l.fill(value, { timeout });
          },
        );
        return;
      }
      case 'select':
        await this.actOn(page, action.target, options, ['visible', 'enabled'], (l, timeout) =>
          l.selectOption(action.value, { timeout }),
        );
        return;
      case 'check':
        await this.actOn(page, action.target, options, ['visible', 'enabled'], (l, timeout) =>
          l.check({ timeout }),
        );
        return;
      case 'uncheck':
        await this.actOn(page, action.target, options, ['visible', 'enabled'], (l, timeout) =>
          l.uncheck({ timeout }),
        );
        return;
      case 'press':
        if (action.target) {
          await this.actOn(page, action.target, options, ['visible'], (l, timeout) =>
            l.press(action.key, { timeout }),
          );
        } else await page.keyboard.press(action.key);
        return;
      case 'hover':
        await this.actOn(page, action.target, options, ['visible'], (l, timeout) =>
          l.hover({ timeout }),
        );
        return;
      case 'scroll':
        if (action.target) {
          const to = action.to;
          await this.actOn(page, action.target, options, [], (l, timeout) =>
            to === 'into_view'
              ? l.scrollIntoViewIfNeeded({ timeout })
              : l.evaluate(scrollElement, to, { timeout }),
          );
        } else if (action.to === 'into_view') {
          throw new BrowserEngineError('invalid', '"into_view" kaydırması için hedef gerekir.');
        } else await page.evaluate(scrollWindow, action.to);
        return;
      case 'wait':
        await this.waitFor(page, action, options);
        return;
      case 'reload':
        await page.reload({
          waitUntil: 'load',
          timeout: options.timeoutMs ?? NAVIGATION_TIMEOUT_MS,
        });
        return;
      case 'back': {
        const before = page.url();
        const response = await page.goBack({
          waitUntil: 'load',
          timeout: options.timeoutMs ?? NAVIGATION_TIMEOUT_MS,
        });
        if (response === null && page.url() === before) {
          throw new BrowserEngineError('invalid', 'Geri gidilecek sayfa yok.');
        }
        return;
      }
      case 'dialog':
        this.armedDialog = {
          accept: action.accept,
          ...(action.promptText !== undefined ? { promptText: action.promptText } : {}),
        };
        return;
      case 'upload':
        await this.upload(page, action, options);
        return;
      case 'viewport':
        await page.setViewportSize(action.viewport);
        this.viewport = { ...action.viewport };
        await this.frames.attach(page);
        return;
      case 'switch_page': {
        const open = this.pages.filter((item) => !item.isClosed());
        const next = open[action.index];
        if (!next) {
          throw new BrowserEngineError(
            'invalid',
            `Sayfa ${action.index} yok: ${open.length} açık sayfa var (sıra 0'dan başlar).`,
          );
        }
        this.active = next;
        await next.bringToFront();
        const size = next.viewportSize();
        if (size) this.viewport = { ...size };
        await this.frames.attach(next);
        return;
      }
    }
  }

  act(action: BrowserAction, options: CallOptions): Promise<ActResult> {
    return this.run(options, async () => {
      const page = await this.page();
      const mark = this.beginAction();
      await this.alerts(page, true);
      await this.perform(page, action, options);
      const quick =
        action.action === 'dialog' || action.action === 'wait' || action.action === 'switch_page';
      if (!quick) await this.settle(page, mark, options);
      const target = 'target' in action ? action.target : undefined;
      return this.finishAction(mark, isBrittle(target), options);
    });
  }

  open(url: string, options: CallOptions): Promise<ActResult> {
    return this.act({ action: 'goto', url }, options);
  }

  /* ------------------------------------------------------------------- gözlem */

  observe(options: CallOptions & { scope?: Target; maxChars?: number }): Promise<PageObservation> {
    return this.run(options, async () => {
      const page = await this.page();
      const timeout = options.timeoutMs ?? ACTION_TIMEOUT_MS;
      const root = options.scope
        ? await this.locate(page, options.scope, options)
        : page.locator('body');
      const passwords = await bounded(page.evaluate(listPasswordValues), 2000, null);
      if (passwords === null) {
        throw new BrowserEngineError('timeout', 'Sayfa gözlenemedi: parola alanları okunamadı.');
      }
      const raw = this.mask(redactPasswords(await root.ariaSnapshot({ timeout }), passwords));
      const maxChars = Math.max(200, options.maxChars ?? DEFAULT_SNAPSHOT_CHARS);
      let snapshot = raw;
      const truncated = raw.length > maxChars;
      if (truncated) {
        const cut = raw.slice(0, maxChars);
        const lineEnd = cut.lastIndexOf('\n');
        snapshot = lineEnd > maxChars / 2 ? cut.slice(0, lineEnd) : cut;
      }
      const fields = await bounded(
        root.evaluate(collectForms, undefined, { timeout }),
        timeout,
        [],
      );
      const forms: FormField[] = fields.map((field) => ({
        ...field,
        label: field.label === null ? null : this.mask(field.label),
        value: field.value === null ? null : this.mask(field.value),
      }));
      const alerts = await this.alerts(page, false);
      const consoleEntries = this.consoleLog
        .since(this.consoleCursor)
        .filter((entry) => entry.level !== 'info');
      const network = this.net.log
        .since(this.networkCursor)
        .filter((entry) => entry.outcome !== 'ok');
      this.consoleCursor = this.consoleLog.total;
      this.networkCursor = this.net.log.total;
      return {
        url: this.mask(page.url()),
        title: await this.title(page),
        snapshot,
        truncated,
        alerts: alerts.map((item) => item.text),
        forms,
        console: consoleEntries,
        network,
        pageCount: this.pages.filter((item) => !item.isClosed()).length,
      };
    });
  }

  /* --------------------------------------------------------------- doğrulama */

  /** Katı okuma: tek öğe yoksa nedenini, varsa `read` sonucunu döner. Sayfayı değiştirmez. */
  private async readOne(
    page: Page,
    target: Target,
    read: (locator: Locator) => Promise<{ ok: boolean; actual: Json }>,
  ): Promise<Reading> {
    const all = buildAll(page, target);
    const count = await countMatches(all);
    if (target.nth !== undefined) {
      if (count <= target.nth) return { problem: 'not_found', matches: count };
    } else if (count === 0) return { problem: 'not_found', matches: 0 };
    else if (count > 1) return { problem: 'ambiguous', matches: count };
    try {
      return await read(target.nth !== undefined ? all.nth(target.nth) : all);
    } catch (error) {
      if (this.isClosed || isTargetClosed(error)) throw error;
      if (error instanceof BrowserEngineError) {
        return error.kind === 'invalid'
          ? { problem: 'invalid', reason: error.message }
          : { problem: 'unreadable', reason: error.message, fatal: true };
      }
      // Zaman aşımı geçicidir (öğe yeniden çizilirken); öğe türü uymuyorsa beklemek anlamsız.
      return {
        problem: 'unreadable',
        reason: this.mask(firstLine(error)).slice(0, 300),
        fatal: !isTimeout(error),
      };
    }
  }

  /**
   * Metin karşılaştırması. Düzenli ifade olay döngüsünde çalıştırılmaz (bkz. `RegexRunner`);
   * her metinle eşleşen desen doğrulama sayılmaz.
   */
  private async matchText(
    actual: string,
    expected: string,
    mode: 'equals' | 'contains' | 'regex',
    timeoutMs: number,
  ): Promise<boolean> {
    if (mode === 'contains') return actual.includes(expected);
    if (mode === 'equals') return actual === expected;
    const verdict = await this.regex.test(expected, actual, timeoutMs);
    if (verdict.vacuous) {
      throw new BrowserEngineError(
        'invalid',
        'Düzenli ifade her metinle eşleşiyor (boş metinle de); bu doğrulama hiçbir şeyi sınamaz. Beklenen metni içeren bir desen ver.',
      );
    }
    return verdict.ok;
  }

  /** `contains`/`regex` için boş beklenen değer her metinle eşleşir: doğrulama sayılmaz. */
  private requireMeaningful(expected: string, mode: 'equals' | 'contains' | 'regex'): void {
    if (mode === 'equals' || expected.trim() !== '') return;
    throw new BrowserEngineError(
      'invalid',
      `Beklenen değer boş; "${mode}" karşılaştırması boş değerle her zaman tutar ve hiçbir şeyi sınamaz.`,
    );
  }

  private reader(page: Page, spec: UiAssertionSpec, options: CallOptions): () => Promise<Reading> {
    const quick = { timeout: 1000 };
    const budget = options.timeoutMs ?? APPEAR_TIMEOUT_MS;
    const visibility = async (target: Target): Promise<'visible' | 'hidden' | 'absent'> => {
      const located = buildTarget(page, target);
      if ((await countMatches(located)) === 0) return 'absent';
      return (await countMatches(located.filter({ visible: true }))) > 0 ? 'visible' : 'hidden';
    };
    switch (spec.type) {
      case 'visible':
        return async () => {
          const actual = await visibility(spec.target);
          return { ok: actual === 'visible', actual };
        };
      case 'hidden':
        return async () => {
          const actual = await visibility(spec.target);
          return { ok: actual !== 'visible', actual };
        };
      case 'enabled':
      case 'disabled':
        return () =>
          this.readOne(page, spec.target, async (locator) => {
            const actual = (await locator.isEnabled(quick)) ? 'enabled' : 'disabled';
            return { ok: actual === spec.type, actual };
          });
      case 'text': {
        const mode = spec.match ?? 'equals';
        const expected = this.secret(spec.expected, options);
        const wanted = mode === 'regex' ? expected : normalize(expected);
        this.requireMeaningful(expected, mode);
        if (mode === 'regex') RegexRunner.validate(expected);
        return () =>
          this.readOne(page, spec.target, async (locator) => {
            const text = normalize(await locator.evaluate(readText, undefined, quick));
            return {
              ok: await this.matchText(text, wanted, mode, budget),
              actual: this.mask(text).slice(0, 2000),
            };
          });
      }
      case 'value': {
        const expected = this.secret(spec.expected, options);
        return () =>
          this.readOne(page, spec.target, async (locator) => {
            const value = await locator.inputValue(quick);
            const hidden = await locator.evaluate(isPasswordField, undefined, quick);
            return {
              ok: value === expected,
              actual: hidden ? MASK : this.mask(value).slice(0, 2000),
            };
          });
      }
      case 'url': {
        const mode = spec.match ?? 'equals';
        const expected = this.secret(spec.expected, options);
        this.requireMeaningful(expected, mode);
        if (mode === 'regex') RegexRunner.validate(expected);
        let absolute = expected;
        try {
          absolute = new URL(expected, this.policy.baseUrl).href;
        } catch {
          absolute = expected;
        }
        return async () => {
          const url = page.url();
          const ok =
            mode === 'equals'
              ? url === expected || url === absolute
              : await this.matchText(url, expected, mode, budget);
          return { ok, actual: this.mask(url) };
        };
      }
      case 'title':
        return async () => {
          const title = await page.title();
          return { ok: title === spec.expected, actual: this.mask(title) };
        };
      case 'count':
        if ((spec.compare ?? 'eq') === 'gte' && spec.expected === 0) {
          throw new BrowserEngineError(
            'invalid',
            'Sayı karşılaştırması "en az 0" her zaman tutar ve hiçbir şeyi sınamaz; en az 1 bekle ya da "eq" kullan.',
          );
        }
        return async () => {
          const count = await countMatches(buildTarget(page, spec.target));
          return { ok: compareCount(count, spec.expected, spec.compare ?? 'eq'), actual: count };
        };
      case 'state':
        return () =>
          this.readOne(page, spec.target, async (locator) => {
            const state = await locator.evaluate(readState, spec.name, quick);
            return {
              ok: state === spec.expected,
              actual: state === null ? null : this.mask(state).slice(0, 2000),
            };
          });
    }
  }

  private expectedOf(spec: UiAssertionSpec): Json {
    switch (spec.type) {
      case 'visible':
      case 'hidden':
      case 'enabled':
      case 'disabled':
        return spec.type;
      default:
        return spec.expected;
    }
  }

  private async evidenceShot(page: Page, title: string, fullPage: boolean): Promise<RawEvidence> {
    const data = await page.screenshot({ type: 'png', fullPage, timeout: 10_000 });
    return {
      type: 'screenshot',
      title,
      mediaType: 'image/png',
      extension: 'png',
      data,
      metadata: {
        url: this.mask(page.url()),
        title: this.lastTitle,
        fullPage,
        viewport: { ...this.viewport },
      },
    };
  }

  assert(spec: UiAssertionSpec, options: CallOptions): Promise<UiAssertionOutcome> {
    return this.run(options, async () => {
      const page = await this.page();
      const timeoutMs = options.timeoutMs ?? APPEAR_TIMEOUT_MS;
      const expected = this.expectedOf(spec);
      const shot = async (): Promise<RawEvidence | null> => {
        await this.title(page);
        return this.evidenceShot(page, `Doğrulama: ${spec.type}`, false).catch(() => null);
      };

      let read: () => Promise<Reading>;
      try {
        read = this.reader(page, spec, options);
      } catch (error) {
        if (error instanceof ResolveFailure) throw error;
        const detail = error instanceof BrowserEngineError ? error.message : firstLine(error);
        return {
          status: 'error',
          actual: null,
          expected,
          reason: `Doğrulama tanımı geçersiz: ${this.mask(detail).slice(0, 300)}`,
          screenshot: await shot(),
        };
      }

      const deadline = Date.now() + timeoutMs;
      let last: Reading = { problem: 'unreadable', reason: 'okunamadı', fatal: false };
      await pollUntil(
        async () => {
          try {
            last = await read();
          } catch (error) {
            if (this.isClosed || isTargetClosed(error)) throw error;
            if (error instanceof BrowserEngineError) {
              last =
                error.kind === 'invalid'
                  ? { problem: 'invalid', reason: error.message }
                  : { problem: 'unreadable', reason: error.message, fatal: true };
            } else {
              last = {
                problem: 'unreadable',
                reason: this.mask(firstLine(error)).slice(0, 300),
                fatal: false,
              };
            }
          }
          if ('ok' in last) return last.ok;
          return (
            last.problem === 'ambiguous' ||
            last.problem === 'invalid' ||
            (last.problem === 'unreadable' && last.fatal)
          );
        },
        { timeoutMs: Math.max(0, deadline - Date.now()), signal: options.signal, intervalMs: 100 },
      );
      if (this.isClosed) throw this.closedError();

      const final = last as Reading;
      const screenshot = await shot();
      if ('ok' in final) {
        return {
          status: final.ok ? 'passed' : 'failed',
          actual: final.actual,
          expected,
          reason: final.ok
            ? null
            : `Beklenen ${JSON.stringify(expected)}, sayfada okunan ${JSON.stringify(final.actual)} (${timeoutMs} ms beklendi).`,
          screenshot,
        };
      }
      let reason: string;
      if (final.problem === 'unreadable') reason = `Değer okunamadı: ${final.reason}`;
      else if (final.problem === 'invalid') {
        reason = `Doğrulama tanımı geçersiz: ${this.mask(final.reason).slice(0, 300)}`;
      } else if ('target' in spec) {
        const problem =
          final.problem === 'ambiguous'
            ? await ambiguousProblem(page, spec.target, final.matches)
            : await notFoundProblem(page, spec.target, final.matches);
        reason = this.mask(problem.message);
      } else reason = 'Değer okunamadı.';
      return { status: 'error', actual: null, expected, reason, screenshot };
    });
  }

  read(
    target: Target,
    what: 'text' | 'value' | 'count' | 'state',
    name: string | undefined,
    options: CallOptions,
  ): Promise<Json> {
    return this.run(options, async () => {
      const page = await this.page();
      if (what === 'count') return countMatches(buildTarget(page, target));
      if (what === 'state' && (name === undefined || name === '')) {
        throw new BrowserEngineError('invalid', 'Durum okumak için durum adı gerekir.');
      }
      const locator = await this.locate(page, target, options);
      const timeout = options.timeoutMs ?? APPEAR_TIMEOUT_MS;
      if (what === 'text') {
        return this.mask(normalize(await locator.evaluate(readText, undefined, { timeout })));
      }
      if (what === 'value') {
        if (await locator.evaluate(isPasswordField, undefined, { timeout })) return MASK;
        return this.mask(await locator.inputValue({ timeout }));
      }
      const state = await locator.evaluate(readState, name ?? '', { timeout });
      return state === null ? null : this.mask(state);
    });
  }

  screenshot(title: string, fullPage: boolean, options: CallOptions): Promise<RawEvidence> {
    return this.run(options, async () => {
      const page = await this.page();
      await this.title(page);
      return this.evidenceShot(page, title, fullPage);
    });
  }

  /* -------------------------------------------------------------- yan yüzeyler */

  async cookieHeader(url: string): Promise<string | null> {
    if (this.isClosed) return null;
    let absolute: string;
    try {
      absolute = new URL(url, this.policy.baseUrl).href;
    } catch {
      return null;
    }
    // İzinsiz kökene çerez taşınmaz (çerezler porta göre ayrılmaz).
    if (!documentUrlAllowed(this.policy, absolute) || !/^https?:/i.test(absolute)) return null;
    const cookies = await this.context.cookies(absolute).catch(() => []);
    if (cookies.length === 0) return null;
    return cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
  }

  /** K-325: sayfanın bu kökene son gönderdiği `Authorization: Bearer …` başlığı; yoksa null. */
  authorizationHeader(url: string): Promise<string | null> {
    if (this.isClosed) return Promise.resolve(null);
    let target: URL;
    try {
      target = new URL(url, this.policy.baseUrl);
    } catch {
      return Promise.resolve(null);
    }
    if (!/^https?:$/i.test(target.protocol) || !documentUrlAllowed(this.policy, target.href))
      return Promise.resolve(null);
    return Promise.resolve(this.net.bearerFor(target.origin));
  }

  /** Yalnız bellekte döner; hiçbir yere yazılmaz (çerez değerleri sır sayılır). */
  async storageState(): Promise<unknown> {
    if (this.isClosed) throw this.closedError();
    try {
      return await this.context.storageState();
    } catch (error) {
      throw this.translate(error);
    }
  }

  frame(): LiveFrameData | null {
    return this.frames.latest();
  }

  onFrame(listener: (frame: Omit<LiveFrameData, 'jpeg'>) => void): void {
    this.frames.onFrame(listener);
  }

  logs(): { console: ConsoleEntry[]; network: NetworkEntry[] } {
    return { console: this.consoleLog.all(), network: this.net.log.all() };
  }

  close(): Promise<{ trace: RawEvidence | null }> {
    this.closing ??= this.shutDown();
    return this.closing;
  }

  private async shutDown(): Promise<{ trace: RawEvidence | null }> {
    const wasOpen = !this.isClosed;
    this.isClosed = true;
    this.frames.dispose();
    this.regex.dispose();
    for (const entry of [...this.held]) this.releaseDownload(entry, null);
    // Süren eylemler sayfa kapanınca hemen biter; iz kaydı bağlam düzeyindedir, etkilenmez.
    await bounded(
      Promise.all(this.pages.map((page) => page.close().catch(() => undefined))),
      5_000,
      undefined,
    );
    let trace: RawEvidence | null = null;
    if (wasOpen && this.config.trace) {
      const file = path.join(this.workDir, `trace-${randomUUID()}.zip`);
      try {
        await mkdir(this.workDir, { recursive: true });
        const stopped = await bounded(
          this.context.tracing.stop({ path: file }).then(() => true),
          20_000,
          false,
        );
        // İz kaydı eylem girdilerini ve istek gövdelerini taşır: çözülen sırlar diske yazılmadan
        // önce arşivden silinir. Arşiv işlenemiyorsa iz kaydı saklanmaz.
        const data = stopped
          ? redactZip(await readFile(file), this.masker.storedForms(), MASK)
          : null;
        if (data) {
          trace = {
            type: 'trace',
            title: 'Tarayıcı iz kaydı',
            mediaType: 'application/zip',
            extension: 'zip',
            data,
            // Aktarılan oturum durumuyla açılan bağlamın ağ kaydı oturum çerezlerini taşır.
            sensitive: this.touchedSecret || this.seeded,
            metadata: { runId: this.runId, viewer: 'playwright show-trace' },
          };
        }
      } catch {
        trace = null;
      } finally {
        await rm(file, { force: true }).catch(() => undefined);
      }
    }
    await bounded(this.context.close(), 10_000, undefined);
    if (wasOpen) this.onClosed();
    return { trace };
  }
}
