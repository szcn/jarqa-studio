/**
 * Playwright tarayıcı motoru (`BrowserEngine`).
 *
 * Tek Chromium süreci paylaşılır, her oturum kendi `BrowserContext`'inde yalıtıktır. Tarayıcı
 * ilk oturumda başlar; son oturum kapanınca `idleCloseMs` sonra kapanır. Başsız tarayıcı
 * çalışırken pencereli oturum istenirse (ya da tersi) o kip için ikinci süreç açılır.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';

import { proxyUrl } from '@studio/contracts';
import { chromium, devices } from 'playwright';
import type { Browser, BrowserContextOptions } from 'playwright';

import type { BrowserEngine, BrowserSession } from '../ports.ts';
import { BrowserEngineError, bounded, firstLine } from './errors.ts';
import type { CdpOpener } from './network.ts';
import { PlaywrightSession } from './session.ts';

export { BrowserEngineError } from './errors.ts';
export type { BrowserErrorKind } from './errors.ts';
export {
  ACTION_TIMEOUT_MS,
  APPEAR_TIMEOUT_MS,
  NAVIGATION_TIMEOUT_MS,
  sanitizeFileName,
} from './session.ts';

export interface BrowserEngineOptions {
  /** Son oturum kapandıktan sonra tarayıcının açık kalacağı süre. Varsayılan 60 000. */
  idleCloseMs?: number;
  /** Canlı görünümde ekran yayınından en çok bu aralıkla kare alınır. Varsayılan 500. */
  frameIntervalMs?: number;
  /** Oturum başına indirme tavanları (varsayılan: 5 indirme, toplam 40 MB). */
  downloadLimits?: { maxRetained?: number; maxTotalBytes?: number };
  /** Yönlendirme bekçisinin CDP oturumunu açan işlev; yalnız testler değiştirir. */
  openCdp?: CdpOpener;
  /** Chromium'a ek başlatma bayrakları; yalnız testler verir (ör. `--site-per-process`). */
  launchArgs?: string[];
  /**
   * C-04 (K-132): Playwright'ın canlı iz kaydı parçaları ve indirmeleri bu dizinin altında,
   * her tarayıcı süreci için ayrı bir alt dizinde (0700) tutulur; süreç kapanınca alt dizin
   * silinir. Verilmezse Playwright işletim sisteminin geçici dizinini kullanır (yalnız testler).
   * Uygulama `<veri dizini>/workspaces/browser` verir; açılıştaki kurtarma orayı boşaltır.
   */
  artifactsRoot?: string;
}

const CLOSE_TIMEOUT_MS = 10_000;

function removeArtifacts(dir: string | null): void {
  if (dir !== null) rmSync(dir, { recursive: true, force: true });
}

type StorageState = Exclude<BrowserContextOptions['storageState'], string | undefined>;

/** Başka bir oturumun `storageState()` çıktısı mı; değilse bağlam açılmaz. */
function checkStorageState(value: unknown): StorageState {
  const state = value as { cookies?: unknown; origins?: unknown } | null;
  if (
    typeof state !== 'object' ||
    state === null ||
    !Array.isArray(state.cookies) ||
    !Array.isArray(state.origins)
  ) {
    throw new BrowserEngineError(
      'invalid',
      'Oturum durumu geçersiz: yalnız bir tarayıcı oturumunun `storageState()` çıktısı verilebilir.',
    );
  }
  return state as StorageState;
}

/** Mobil kip: dokunmatik, mobil kullanıcı ajanı ve piksel oranı bu tanımdan gelir. */
const MOBILE_DEVICE = devices['Pixel 7'];

interface Slot {
  headless: boolean;
  browser: Browser | null;
  /** Bu süreç için açılan yapıt dizini; süreç kapanınca silinir. */
  artifactsDir: string | null;
  launching: Promise<Browser> | null;
  pid: number | null;
  sessions: Set<PlaywrightSession>;
  /** Açılmakta olan oturumlar; boşta kapatma bunları da sayar. */
  opening: number;
  idleTimer: NodeJS.Timeout | null;
}

async function readBrowserPid(browser: Browser): Promise<number | null> {
  try {
    const cdp = await browser.newBrowserCDPSession();
    try {
      const info = await cdp.send('SystemInfo.getProcessInfo');
      return info.processInfo.find((item) => item.type === 'browser')?.id ?? null;
    } finally {
      await cdp.detach().catch(() => undefined);
    }
  } catch {
    return null;
  }
}

export function createBrowserEngine(options: BrowserEngineOptions = {}): BrowserEngine {
  const idleCloseMs = options.idleCloseMs ?? 60_000;
  const frameIntervalMs = options.frameIntervalMs ?? 500;
  const slots: Record<'headless' | 'headed', Slot> = {
    headless: emptySlot(true),
    headed: emptySlot(false),
  };
  let stopping: Promise<void> | null = null;

  function emptySlot(headless: boolean): Slot {
    return {
      headless,
      browser: null,
      artifactsDir: null,
      launching: null,
      pid: null,
      sessions: new Set(),
      opening: 0,
      idleTimer: null,
    };
  }

  function cancelIdle(slot: Slot): void {
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    slot.idleTimer = null;
  }

  async function closeBrowser(slot: Slot): Promise<void> {
    cancelIdle(slot);
    const browser = slot.browser ?? (await slot.launching?.catch(() => null)) ?? null;
    const pid = slot.pid;
    const artifactsDir = slot.artifactsDir;
    slot.browser = null;
    slot.launching = null;
    slot.pid = null;
    slot.artifactsDir = null;
    if (!browser) {
      removeArtifacts(artifactsDir);
      return;
    }
    const closed = await bounded(
      browser.close().then(() => true),
      CLOSE_TIMEOUT_MS,
      false,
    );
    // Düzgün kapanmayan tarayıcı süreç olarak geride kalmasın.
    if (!closed && pid !== null) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Süreç zaten bitmiş.
      }
    }
    removeArtifacts(artifactsDir);
  }

  function scheduleIdle(slot: Slot): void {
    cancelIdle(slot);
    if (slot.sessions.size > 0 || slot.opening > 0 || !slot.browser) return;
    slot.idleTimer = setTimeout(() => {
      slot.idleTimer = null;
      if (slot.sessions.size === 0 && slot.opening === 0) void closeBrowser(slot);
    }, idleCloseMs);
    slot.idleTimer.unref();
  }

  function ensureBrowser(slot: Slot): Promise<Browser> {
    if (slot.browser?.isConnected()) return Promise.resolve(slot.browser);
    slot.launching ??= (async () => {
      let artifactsDir: string | null = null;
      try {
        if (options.artifactsRoot !== undefined) {
          mkdirSync(options.artifactsRoot, { recursive: true, mode: 0o700 });
          artifactsDir = mkdtempSync(
            path.join(options.artifactsRoot, `${slot.headless ? 'headless' : 'headed'}-`),
          );
        }
        const browser = await chromium.launch({
          headless: slot.headless,
          ...(artifactsDir !== null ? { artifactsDir } : {}),
          ...(options.launchArgs ? { args: options.launchArgs } : {}),
        });
        slot.artifactsDir = artifactsDir;
        slot.pid = await readBrowserPid(browser);
        slot.browser = browser;
        browser.on('disconnected', () => {
          if (slot.browser !== browser) return;
          // Tarayıcı çöktü ya da dışarıdan kapandı: bir sonraki oturum yenisini başlatır.
          slot.browser = null;
          slot.pid = null;
          cancelIdle(slot);
          // Çöken sürecin iz parçaları maskesizdir: diskte bırakılmaz.
          if (slot.artifactsDir === artifactsDir) slot.artifactsDir = null;
          removeArtifacts(artifactsDir);
        });
        return browser;
      } catch (error) {
        removeArtifacts(artifactsDir);
        throw new BrowserEngineError('closed', `Tarayıcı başlatılamadı: ${firstLine(error)}`);
      } finally {
        slot.launching = null;
      }
    })();
    return slot.launching;
  }

  async function createSession(
    input: Parameters<BrowserEngine['createSession']>[0],
  ): Promise<BrowserSession> {
    if (stopping) await stopping;
    // Yalnız bellekte taşınır: Playwright'a nesne olarak verilir, dosya yolu kabul edilmez.
    const storageState =
      input.storageState === undefined ? undefined : checkStorageState(input.storageState);
    const slot = input.config.headless ? slots.headless : slots.headed;
    cancelIdle(slot);
    slot.opening += 1;
    try {
      const browser = await ensureBrowser(slot);
      const contextOptions: BrowserContextOptions = {
        viewport: { ...input.config.viewport },
        acceptDownloads: true,
        // Servis işçisinin istekleri politika süzgecinden geçmez; bu yüzden kapalıdır.
        serviceWorkers: 'block',
        // K-316: vekilli ortamda bağlamın bütün trafiği SOCKS5 tünelinden geçer; Chromium
        // `socks5://` ile adı vekilde çözer (uzak DNS). Ortam politikası (`context.route`)
        // aynen uygulanır: vekil neye ulaşılabileceğini değiştirmez.
        ...(input.policy.proxy ? { proxy: { server: proxyUrl(input.policy.proxy) } } : {}),
        ...(storageState ? { storageState } : {}),
        ...(input.config.mobile
          ? {
              isMobile: true,
              hasTouch: true,
              userAgent: MOBILE_DEVICE.userAgent,
              deviceScaleFactor: MOBILE_DEVICE.deviceScaleFactor,
            }
          : {}),
      };
      const context = await browser.newContext(contextOptions);
      const session: PlaywrightSession = new PlaywrightSession({
        runId: input.runId,
        context,
        config: input.config,
        policy: input.policy,
        workDir: input.workDir,
        frameIntervalMs,
        seeded: storageState !== undefined,
        ...(options.downloadLimits ? { downloadLimits: options.downloadLimits } : {}),
        ...(options.openCdp ? { openCdp: options.openCdp } : {}),
        onClosed: () => {
          slot.sessions.delete(session);
          scheduleIdle(slot);
        },
      });
      try {
        await session.start();
      } catch (error) {
        await context.close().catch(() => undefined);
        throw new BrowserEngineError('closed', `Tarayıcı oturumu açılamadı: ${firstLine(error)}`);
      }
      slot.sessions.add(session);
      return session;
    } finally {
      slot.opening -= 1;
      scheduleIdle(slot);
    }
  }

  function stats(): { sessions: number; browserPid: number | null } {
    return {
      sessions: slots.headless.sessions.size + slots.headed.sessions.size,
      browserPid: slots.headless.pid ?? slots.headed.pid,
    };
  }

  function shutdown(): Promise<void> {
    stopping ??= (async () => {
      try {
        for (const slot of Object.values(slots)) {
          await Promise.all([...slot.sessions].map((session) => session.close()));
          await closeBrowser(slot);
        }
      } finally {
        stopping = null;
      }
    })();
    return stopping;
  }

  return { createSession, stats, shutdown };
}
