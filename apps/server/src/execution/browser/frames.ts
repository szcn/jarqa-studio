/**
 * Canlı görünüm kareleri. Etkin sayfada CDP ekran yayını açılır: Chromium yalnız görüntü
 * değiştiğinde kare gönderir. Yayından gelen kareler `intervalMs`'de bire seyreltilir (son
 * kare kaybolmaz); eylem sonrası kare hemen alınır. Bellekte yalnız son kare tutulur.
 */
import type { Viewport } from '@studio/contracts';
import type { BrowserContext, CDPSession, Page } from 'playwright';

import type { LiveFrameData } from '../ports.ts';

type Listener = (frame: Omit<LiveFrameData, 'jpeg'>) => void;

export interface FrameInfo {
  url: string;
  title: string;
  viewport: Viewport;
}

export class FrameFeed {
  private context: BrowserContext;
  private intervalMs: number;
  private info: () => FrameInfo;
  private listeners: Listener[] = [];
  private current: LiveFrameData | null = null;
  private sequence = 0;
  private cdp: CDPSession | null = null;
  private lastAcceptedAt = 0;
  private pending: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private disposed = false;
  /** Bu andan önce üretilmiş yayın kareleri yok sayılır. */
  private capturedAfter = 0;

  constructor(context: BrowserContext, intervalMs: number, info: () => FrameInfo) {
    this.context = context;
    this.intervalMs = intervalMs;
    this.info = info;
  }

  latest(): LiveFrameData | null {
    return this.current;
  }

  onFrame(listener: Listener): void {
    this.listeners.push(listener);
  }

  /** Yayını bu sayfaya bağlar (sayfa değişimi ve görünüm alanı değişiminde yeniden çağrılır). */
  async attach(page: Page): Promise<void> {
    this.detach();
    if (this.disposed || page.isClosed()) return;
    try {
      const cdp = await this.context.newCDPSession(page);
      this.cdp = cdp;
      cdp.on('Page.screencastFrame', (event) => {
        void cdp
          .send('Page.screencastFrameAck', { sessionId: event.sessionId })
          .catch(() => undefined);
        // Eylem sonrası alınan kareden eski yayın karesi aynı görüntüyü yineler; atılır.
        const producedAt = (event.metadata.timestamp ?? 0) * 1000;
        if (this.cdp === cdp && producedAt >= this.capturedAfter) this.offer(event.data);
      });
      const viewport = this.info().viewport;
      await cdp.send('Page.startScreencast', {
        format: 'jpeg',
        quality: 60,
        maxWidth: viewport.width,
        maxHeight: viewport.height,
        everyNthFrame: 1,
      });
    } catch {
      // Sayfa bu arada kapanmış olabilir; eylem sonrası kareler yine üretilir.
    }
  }

  private detach(): void {
    const cdp = this.cdp;
    this.cdp = null;
    this.pending = null;
    if (!cdp) return;
    // Beklenmez: gezinmesi askıda olan sayfada ayrılma yanıtı gezinme bitene dek gelmez.
    void cdp.send('Page.stopScreencast').catch(() => undefined);
    void cdp.detach().catch(() => undefined);
  }

  /** Yayından gelen kare: aralık dolmadıysa bekletilir, aralık sonunda en yenisi kabul edilir. */
  private offer(base64: string): void {
    if (this.disposed) return;
    const wait = this.lastAcceptedAt + this.intervalMs - Date.now();
    if (wait <= 0) {
      // Olay döngüsü geciktiyse süresi dolmuş zamanlayıcının beklettiği kare artık eskidir;
      // bırakılmazsa bu karenin hemen ardından gönderilir ve aralık çiğnenir.
      this.pending = null;
      this.accept(Buffer.from(base64, 'base64'));
      return;
    }
    this.pending = base64;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const data = this.pending;
      this.pending = null;
      if (data !== null && !this.disposed) this.accept(Buffer.from(data, 'base64'));
    }, wait);
    this.timer.unref();
  }

  private accept(jpeg: Buffer): void {
    if (this.current && this.current.jpeg.equals(jpeg)) return;
    this.sequence += 1;
    this.lastAcceptedAt = Date.now();
    const info = this.info();
    this.current = {
      sequence: this.sequence,
      capturedAt: new Date().toISOString(),
      url: info.url,
      title: info.title,
      viewport: info.viewport,
      jpeg,
    };
    const meta = {
      sequence: this.current.sequence,
      capturedAt: this.current.capturedAt,
      url: info.url,
      title: info.title,
      viewport: info.viewport,
    };
    for (const listener of this.listeners) {
      try {
        listener(meta);
      } catch {
        // Dinleyicinin hatası oturumu etkilemez.
      }
    }
  }

  /** Eylem sonrası kare: beklemeden alınır ve bekleyen yayın karesinin yerine geçer. */
  async capture(page: Page): Promise<void> {
    if (this.disposed || page.isClosed()) return;
    try {
      const startedAt = Date.now();
      const jpeg = await page.screenshot({
        type: 'jpeg',
        quality: 60,
        scale: 'css',
        timeout: 5000,
      });
      if (this.disposed) return;
      this.pending = null;
      this.capturedAfter = startedAt;
      this.accept(jpeg);
    } catch {
      // Sayfa gezinirken ya da kapanırken kare alınamayabilir.
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.detach();
  }
}
