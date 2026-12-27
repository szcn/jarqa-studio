/**
 * Bağlamın ağ katmanı: ortam politikasını `context.route` ile uygular, her isteği kayda
 * geçirir, süren istekleri izler (eylem sonrası "ağ sakinleşti" beklemesi için).
 */
import type { BrowserContext, CDPSession, Frame, Page, Request } from 'playwright';

import type { NetworkEntry, OriginPolicy } from '../ports.ts';
import { bounded, pollUntil } from './errors.ts';
import { classifyRequest, isWriteMethod } from './policy.ts';
import type { BlockReason } from './policy.ts';

const MAX_ENTRIES = 3000;
const MAX_URL = 2000;
/** Yönlendirme bekçisinin kurulması için tanınan süre. */
const GUARD_ARM_TIMEOUT_MS = 5_000;
const MAX_NETWORK_IDS = 5_000;
/** K-325: yakalanan `Authorization` başlığının en çok uzunluğu ve biçimi. */
const MAX_BEARER = 16_384;
const BEARER = /^Bearer\s+(\S+)$/i;

/** Sayfaya ya da çerçeveye CDP oturumu açan işlev; testler kurulamama durumunu bununla üretir. */
export type CdpOpener = (context: BrowserContext, target: Page | Frame) => Promise<CDPSession>;

/**
 * `armed`: bekçi kuruldu. `failed`: kurulamadı (istek gönderilmez). `shared`: çerçevenin kendi
 * CDP hedefi yok; istekleri üst çerçevenin bekçisinden geçer.
 */
type GuardState = 'armed' | 'failed' | 'shared';

/** Bitmesi beklenen istek türleri; görsel, yazı tipi vb. sayfanın hazır oluşunu geciktirmez. */
const TRACKED_TYPES = new Set(['document', 'xhr', 'fetch']);

export interface BlockedNavigation {
  url: string;
  reason: BlockReason;
}

/** Üst sınırı olan kayıt listesi; "şu andan sonrası" imleciyle okunur. */
export class BoundedLog<T> {
  private items: T[] = [];
  private dropped = 0;
  private limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  push(item: T): void {
    this.items.push(item);
    if (this.items.length > this.limit) {
      const extra = this.items.length - this.limit;
      this.items.splice(0, extra);
      this.dropped += extra;
    }
  }

  /** Bugüne dek eklenenlerin sayısı; `since` için imleç. */
  get total(): number {
    return this.dropped + this.items.length;
  }

  since(cursor: number): T[] {
    return this.items.slice(Math.max(0, cursor - this.dropped));
  }

  all(): T[] {
    return [...this.items];
  }
}

function mainFrameOf(request: Request): Frame | null {
  try {
    const frame = request.frame();
    return frame.parentFrame() === null ? frame : null;
  } catch {
    return null;
  }
}

export class NetworkMonitor {
  readonly log = new BoundedLog<NetworkEntry>(MAX_ENTRIES);
  /** Sunucuya giden veri değiştiren istek sayısı (engellenenler sayılmaz). */
  writes = 0;
  /** Politikanın engellediği ana çerçeve gezinmeleri. */
  readonly blockedNavigations: BlockedNavigation[] = [];

  private policy: OriginPolicy;
  private mask: (text: string) => string;
  private inflight = new Set<Request>();
  private started = new WeakMap<Request, number>();
  private blocked = new WeakMap<Request, BlockReason>();
  private lastActivity = Date.now();
  private context: BrowserContext | null = null;
  private guards = new WeakMap<Page | Frame, Promise<GuardState>>();
  /** Ayrı süreçteki alt çerçevelerin bekçi oturumları (çerçeve gezinince kapatılır). */
  private frameSessions = new WeakMap<Frame, CDPSession>();
  private watched = new WeakSet<Page>();
  private networkIds = new Set<string>();
  private openCdp: CdpOpener;
  /** Yönlendirme bekçisinin durdurduğu adresler (kayıtta `blocked` görünsün diye). */
  private redirectBlocked = new Set<string>();
  /**
   * K-325: sayfanın her izinli kökene gönderdiği son `Authorization: Bearer …` başlığı.
   * Yalnız bellekte; kayda, kanıta ve loga girmez.
   */
  private bearers = new Map<string, string>();
  /** Yeni yakalanan belirteç (oturum maskeleyicisine eklemek için). */
  onBearer: ((token: string) => void) | null = null;

  constructor(policy: OriginPolicy, mask: (text: string) => string, openCdp?: CdpOpener) {
    this.policy = policy;
    this.mask = mask;
    this.openCdp = openCdp ?? ((context, target) => context.newCDPSession(target));
  }

  async install(context: BrowserContext): Promise<void> {
    this.context = context;
    context.on('request', (request) => {
      this.started.set(request, Date.now());
      if (TRACKED_TYPES.has(request.resourceType())) {
        this.inflight.add(request);
        this.lastActivity = Date.now();
      }
    });
    context.on('requestfinished', (request) => this.finish(request, null));
    context.on('requestfailed', (request) =>
      this.finish(request, request.failure()?.errorText ?? 'failed'),
    );

    // Bekçi sayfa belirir belirmez kurulur; kurulamazsa sayfanın ilk isteğinde yeniden denenir.
    context.on('page', (page) => void this.guardTarget(page, true));

    await context.route('**/*', async (route) => {
      const request = route.request();
      let reason = classifyRequest(this.policy, {
        url: request.url(),
        method: request.method(),
        resourceType: request.resourceType(),
      });
      try {
        if (reason === null) {
          // İlk istek gitmeden önce sayfanın yönlendirme bekçisi kurulmuş olmalı. Kurulamadıysa
          // zincirin sonraki adımları denetlenemez: istek gönderilmez (kapalı kalır).
          if (await this.guardRequest(request)) {
            // A sign-in form or token request to an identity-provider origin is not a data
            // write (K-321): it does not make the case side-effecting (#485 → K-323).
            if (
              isWriteMethod(request.method()) &&
              this.policy.allowsAuthWrite?.(request.url()) !== true
            )
              this.writes += 1;
            this.noteBearer(request);
            await route.continue();
            return;
          }
          reason = 'guard';
        }
        this.blocked.set(request, reason);
        if (request.isNavigationRequest() && mainFrameOf(request) !== null) {
          this.blockedNavigations.push({ url: request.url(), reason });
          // 204: tarayıcı gezinmeyi bırakır ve sayfa olduğu yerde kalır (hata sayfasına
          // düşmez). İstek sunucuya gitmez; kayıtta `blocked` olarak görünür.
          await route.fulfill({ status: 204, body: '' });
          return;
        }
        await route.abort('blockedbyclient');
      } catch {
        // Sayfa ya da bağlam kapanırken istek sahipsiz kalabilir.
      }
    });

    await context.routeWebSocket(/.*/, (ws) => {
      const url = ws.url();
      const httpUrl = url.replace(/^ws/i, 'http');
      const reason = classifyRequest(this.policy, {
        url: httpUrl,
        method: 'GET',
        resourceType: 'websocket',
      });
      if (reason === null) {
        ws.connectToServer();
        return;
      }
      this.push({
        method: 'GET',
        url,
        status: null,
        outcome: 'blocked',
        resourceType: 'websocket',
        durationMs: null,
        at: new Date().toISOString(),
      });
      void ws.close({ code: 1008, reason: 'blocked' }).catch(() => undefined);
    });
  }

  /**
   * K-325: izinli (politikadan geçmiş, gerçekten gönderilen) isteğin `Authorization: Bearer`
   * başlığını kökeniyle tutar. Başka şema (Basic vb.) ve aşırı uzun değer alınmaz.
   */
  private noteBearer(request: Request): void {
    let value: string | undefined;
    let origin: string;
    try {
      value = request.headers()['authorization'];
      origin = new URL(request.url()).origin;
    } catch {
      return;
    }
    if (typeof value !== 'string' || value.length > MAX_BEARER) return;
    const match = BEARER.exec(value);
    if (!match) return;
    if (this.bearers.get(origin) !== value) this.onBearer?.(match[1] ?? '');
    this.bearers.set(origin, value);
  }

  /** K-325: kökenin son belirteç başlığı (tam başlık değeri); yoksa null. */
  bearerFor(origin: string): string | null {
    return this.bearers.get(origin) ?? null;
  }

  /**
   * Yönlendirme bekçisi. `context.route` yalnız zincirin ilk isteğini görür: izinli bir adres
   * izinsiz bir kökene yönlendirirse Playwright ikinci isteği sormadan gönderir. Bu yüzden
   * her CDP hedefinde (sayfa ve ayrı süreçte açılan site dışı alt çerçeve) ayrı bir oturum
   * yönlendirme adımlarını durdurur ve aynı politikayı uygular. Zincirin ilk adımları burada
   * dokunulmadan geçer.
   *
   * İsteğin geçeceği bekçi kurulu mu: değilse (kurulamadıysa ya da isteğin çerçevesi
   * bilinmiyorsa) false döner ve istek gönderilmez.
   */
  private async guardRequest(request: Request): Promise<boolean> {
    let frame: Frame | null;
    try {
      frame = request.frame();
    } catch {
      // Yeni açılan sekmenin ilk gezinme isteği sayfa nesnesi oluşmadan gelir ve sayfa, istek
      // sürdürülmeden belirmez: bekçi bu tek istekten önce kurulamaz. Sekme belirir belirmez
      // kurulur (`install`); izinsiz kökene düşen belgeyi oturum ayrıca boşaltır.
      return request.isNavigationRequest();
    }
    // İsteği gören hedef: çerçevenin kendisi ya da kendi hedefi olan en yakın üst çerçeve.
    while (frame !== null) {
      const parent = frame.parentFrame();
      const state = await (parent === null
        ? this.guardTarget(frame.page(), true)
        : this.guardTarget(frame, false));
      if (state !== 'shared') return state === 'armed';
      frame = parent;
    }
    return false;
  }

  private guardTarget(target: Page | Frame, isPage: boolean): Promise<GuardState> {
    let guard = this.guards.get(target);
    if (!guard) {
      const arming = bounded<GuardState, GuardState>(
        this.armRedirectGuard(target, isPage),
        GUARD_ARM_TIMEOUT_MS,
        'failed',
      );
      guard = arming;
      this.guards.set(target, arming);
      // Kurulamayan bekçi sonraki istekte yeniden denenir.
      void arming.then((state) => {
        if (state === 'failed' && this.guards.get(target) === arming) this.guards.delete(target);
      });
      if (isPage) this.watchFrames(target as Page);
    }
    return guard;
  }

  /**
   * Alt çerçeve gezinince başka bir sürece (CDP hedefine) geçmiş ya da üst çerçevenin sürecine
   * dönmüş olabilir: bildiğimiz durum geçersizdir, sıradaki isteğinde yeniden belirlenir.
   */
  private watchFrames(page: Page): void {
    if (this.watched.has(page)) return;
    this.watched.add(page);
    page.on('framenavigated', (frame) => {
      if (frame.parentFrame() === null) return;
      this.guards.delete(frame);
      const old = this.frameSessions.get(frame);
      this.frameSessions.delete(frame);
      if (old) void old.detach().catch(() => undefined);
    });
  }

  private async armRedirectGuard(target: Page | Frame, isPage: boolean): Promise<GuardState> {
    if (!this.context) return 'failed';
    if (isPage && (target as Page).isClosed()) return 'failed';
    let cdp: CDPSession;
    try {
      cdp = await this.openCdp(this.context, target);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!isPage && /does not have a separate CDP session/.test(message)) return 'shared';
      throw error;
    }
    if (!isPage) this.frameSessions.set(target as Frame, cdp);
    const fail = (requestId: string): void => {
      void cdp
        .send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
        .catch(() => undefined);
    };
    cdp.on('Fetch.requestPaused', (event) => {
      // CORS'lu fetch/XHR başka kökene yönlenince Chromium isteği yeniden başlatır: adım
      // `redirectedRequestId` taşımaz, ama aynı ağ kimliğiyle ikinci kez durur.
      const continued = event.networkId !== undefined && this.seenNetworkId(event.networkId);
      const reason =
        event.redirectedRequestId === undefined && !continued
          ? null
          : classifyRequest(this.policy, {
              url: event.request.url,
              method: event.request.method,
              resourceType: event.resourceType.toLowerCase(),
            });
      if (reason === null) {
        void cdp
          .send('Fetch.continueRequest', { requestId: event.requestId })
          .catch(() => undefined);
        return;
      }
      this.redirectBlocked.add(event.request.url);
      this.push({
        method: event.request.method,
        url: event.request.url,
        status: null,
        outcome: 'blocked',
        resourceType: event.resourceType.toLowerCase(),
        durationMs: null,
        at: new Date().toISOString(),
      });
      if (event.resourceType !== 'Document') {
        fail(event.requestId);
        return;
      }
      // Ana çerçeve gezinmesi 204 ile bırakılır (sayfa yerinde kalır); alt çerçeve reddedilir.
      if (!isPage || (mainFrameId !== null && mainFrameId !== event.frameId)) {
        fail(event.requestId);
        return;
      }
      this.blockedNavigations.push({ url: event.request.url, reason });
      void cdp
        .send('Fetch.fulfillRequest', { requestId: event.requestId, responseCode: 204 })
        .catch(() => undefined);
    });
    // Beklenmez: gezinme durdurulmuşken bu çağrı yanıtlanmaz, gezinme sürünce yanıt gelir.
    let mainFrameId: string | null = null;
    void cdp.send('Page.getFrameTree').then(
      (tree) => {
        mainFrameId = tree.frameTree.frame.id;
      },
      () => undefined,
    );
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    return 'armed';
  }

  /** Ağ kimliği daha önce görüldüyse true; görülmediyse kaydeder (son 5000 kimlik tutulur). */
  private seenNetworkId(id: string): boolean {
    if (this.networkIds.has(id)) return true;
    this.networkIds.add(id);
    if (this.networkIds.size > MAX_NETWORK_IDS) {
      for (const oldest of this.networkIds) {
        this.networkIds.delete(oldest);
        break;
      }
    }
    return false;
  }

  /** Politika gezinme sonrası (yönlendirme) ihlal saptadığında oturum tarafından yazılır. */
  recordBlockedDocument(url: string): void {
    this.blockedNavigations.push({ url, reason: /^https?:/i.test(url) ? 'origin' : 'scheme' });
    this.push({
      method: 'GET',
      url,
      status: null,
      outcome: 'blocked',
      resourceType: 'document',
      durationMs: null,
      at: new Date().toISOString(),
    });
  }

  private push(entry: NetworkEntry): void {
    this.log.push({ ...entry, url: this.mask(entry.url.slice(0, MAX_URL)) });
  }

  private finish(request: Request, failure: string | null): void {
    if (this.inflight.delete(request)) this.lastActivity = Date.now();
    const startedAt = this.started.get(request) ?? Date.now();
    // Bekçinin durdurduğu yönlendirme adımı zaten kayıtta.
    if (request.redirectedFrom() !== null && this.redirectBlocked.has(request.url())) return;
    const blocked = this.blocked.has(request);
    const response = blocked ? null : request.existingResponse();
    const status = response ? response.status() : null;
    let outcome: NetworkEntry['outcome'];
    if (blocked) outcome = 'blocked';
    // İndirme ve yarıda bırakılan gezinme "iptal" olarak biter; yanıt geldiyse yanıt geçerlidir.
    else if (failure !== null && status === null) outcome = 'failed';
    else if (status !== null && status >= 400) outcome = 'http_error';
    else outcome = 'ok';
    this.push({
      method: request.method(),
      url: request.url(),
      status,
      outcome,
      resourceType: request.resourceType(),
      durationMs: Date.now() - startedAt,
      at: new Date(startedAt).toISOString(),
    });
  }

  /** Sayfanın ana çerçevesinde bitmemiş gezinme isteği var mı. */
  navigationPending(page: Page): boolean {
    for (const request of this.inflight) {
      if (!request.isNavigationRequest()) continue;
      const frame = mainFrameOf(request);
      if (frame !== null && frame === page.mainFrame()) return true;
    }
    return false;
  }

  /**
   * Belge/XHR/fetch istekleri `windowMs` boyunca kesintisiz sıfırda kalana dek bekler.
   * `timeoutMs` dolarsa false (uzun yoklama ya da akış yapan sayfa beklemeyi kilitlemez).
   */
  waitQuiet(options: {
    windowMs: number;
    timeoutMs: number;
    signal: AbortSignal;
  }): Promise<boolean> {
    const from = Date.now();
    return pollUntil(
      () =>
        this.inflight.size === 0 &&
        Date.now() - Math.max(this.lastActivity, from) >= options.windowMs,
      { timeoutMs: options.timeoutMs, signal: options.signal, intervalMs: 20 },
    );
  }
}
