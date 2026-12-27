import { z } from 'zod';
import { Id, Timestamp } from './common.ts';
import { ExecutionEvent } from './events.ts';

/**
 * WebSocket yolu. İstemci `?resumeFrom=<son gördüğü sequence>` ile kaçırdığı olayları ister.
 *
 * FAZ 2'den beri sıra numarası kalıcıdır (olay günlüğü SQLite'tadır) ve sunucu yeniden
 * başlasa da kesintisiz artar. `bootId` yalnız bilgi içindir: değişmesi sıra numarasını
 * sıfırlamaz, ama süren akışların kesildiğini gösterir. `resumeFrom` günlükten
 * karşılanamıyorsa (çok eski ya da günlükten büyük) sunucu `resyncRequired: true` döner ve
 * istemci durumu REST'ten yeniden okur.
 */
export const EVENTS_WS_PATH = '/api/events';

export const ServerMessage = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('hello'),
    serverTime: Timestamp,
    /** Sunucu süreci kimliği. Değişmesi sıra numarasını sıfırlamaz; süren akışlar kesilmiştir. */
    bootId: z.string(),
    lastSequence: z.number().int().nonnegative(),
    /** resumeFrom arabellekten karşılanamadıysa true; istemci durumu REST'ten yeniden okur. */
    resyncRequired: z.boolean(),
  }),
  z.object({ kind: z.literal('event'), event: ExecutionEvent }),
  /**
   * `message.delta`: süren asistan yanıtının metin parçası. Olay değildir; sıra numarası
   * taşımaz, günlüğe girmez, yeniden bağlanınca yeniden gönderilmez.
   *
   * `offset`, bu parçanın `parts[partIndex].text` içindeki başlangıç konumudur (UTF-16 kod
   * birimi, `String.length` ile aynı). İstemci elindeki uzunluk `offset`e eşitse ekler;
   * büyükse parça yinelenmiştir, atar; küçükse arada kayıp vardır, iletiyi REST'ten okur
   * (`GET /api/conversations/:id/messages/:messageId` süren yanıtın o anki metnini döner).
   */
  z.object({
    kind: z.literal('delta'),
    conversationId: Id,
    messageId: Id,
    partIndex: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative(),
    text: z.string(),
  }),
  /** Canlılık işareti. Olay değildir: sıra numarası taşımaz, arabelleğe ve günlüğe girmez. */
  z.object({ kind: z.literal('heartbeat'), serverTime: Timestamp }),
]);

/** Sunucunun kalp atışı aralığı; istemci bunun birkaç katı sessizlikte bağlantıyı yeniler. */
export const HEARTBEAT_INTERVAL_MS = 15_000;
/** Sunucu akış parçalarını en çok bu aralıkla toplayıp gönderir. */
export const DELTA_FLUSH_INTERVAL_MS = 50;
export type ServerMessage = z.infer<typeof ServerMessage>;

export const ClientMessage = z.discriminatedUnion('kind', [z.object({ kind: z.literal('ping') })]);
export type ClientMessage = z.infer<typeof ClientMessage>;

/* ---- FAZ 5: kapsamlı olay sayfası (REST) ---- */

/**
 * `GET /api/event-log?scope=conversation|run|agentRun&id=<kimlik>&after=<sıra>&limit=<1..500>`
 * → `EventPageResponse`. Kalıcı günlüğü kapsama göre sayfalar; öğeler akıştakiyle AYNI zarftır
 * (`ExecutionEvent`), `sequence` artan sırada, yinelenmesiz. Geçici olaylar (`run.frame`) ve
 * taşıma iletileri (`delta`, `heartbeat`) günlükte olmadığı için burada da yoktur.
 *
 * Kapsam: `conversation` → zarfın `sessionId` alanı; `run` → `testRunId` (test koşusu);
 * `agentRun` → `agentRunId`. Kimlik bilinmiyorsa 404; `limit`/`after`/`scope` geçersizse 400.
 *
 * Yalnız okur: hiçbir model, araç ya da test adımını başlatmaz; yinelemek güvenlidir.
 */
export const EVENT_LOG_PATH = '/api/event-log';
export const EVENT_PAGE_MAX = 500;
export const EVENT_PAGE_DEFAULT = 200;

export const EventScope = z.enum(['conversation', 'run', 'agentRun']);
export type EventScope = z.infer<typeof EventScope>;

export const ListEventsQuery = z.object({
  scope: EventScope,
  id: Id,
  /** Bu sıra numarasından SONRAKİ olaylar; 0 = baştan. */
  after: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  limit: z.coerce.number().int().min(1).max(EVENT_PAGE_MAX).default(EVENT_PAGE_DEFAULT),
});
export type ListEventsQuery = z.infer<typeof ListEventsQuery>;

export const EventPageResponse = z.object({
  items: z.array(ExecutionEvent),
  /**
   * Sıradaki isteğin `after` değeri. `hasMore` iken sayfadaki son olayın sırası; değilken
   * günlüğün okuma anındaki SON sırası (kapsam dışı olaylar dahil). Böylece son sayfadan sonra
   * akış `?resumeFrom=<lastSequence>` ile boşluksuz ve yinelenmesiz sürdürülür.
   */
  lastSequence: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  /**
   * Akıştaki `hello.resyncRequired` ile aynı anlam: `after` günlükten karşılanamıyor.
   * `after` günlüğün son sırasından büyükse (başka veri dizini) `items` boştur. `after` saklanan
   * geçmişten eskiyse (günlük budanmış) ya da saklanan bir olay artık sözleşmeye uymuyorsa
   * `items` eldeki olayları taşır ama aradaki olaylar eksiktir. İki durumda da istemci durumu
   * kaynak REST uçlarından yeniden okur ve `lastSequence` ile sürer.
   */
  resyncRequired: z.boolean(),
});
export type EventPageResponse = z.infer<typeof EventPageResponse>;
