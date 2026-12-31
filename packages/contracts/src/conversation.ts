import { z } from 'zod';
import { Id, Timestamp, Version, WorkOwner } from './common.ts';
import { DefinitionName } from './definition.ts';
import { ProviderKind } from './provider.ts';

export const CONVERSATION_TITLE_MAX = 200;
/** Tek iletide gönderilebilecek en uzun metin (oluşturucu taslağı sınırıyla aynı). */
export const MESSAGE_TEXT_MAX = 20_000;
/** Devir nedeninin en uzun hali (`conversation.handoff` aracının `reason` sınırıyla aynı). */
export const HANDOFF_REASON_MAX = 400;

export const Conversation = z.object({
  id: Id,
  title: z.string().max(CONVERSATION_TITLE_MAX),
  /** `auto`: ilk iletiden türetildi. `user`: kullanıcı adlandırdı; otomatik başlık bunu ezmez. */
  titleSource: z.enum(['auto', 'user']),
  providerKind: ProviderKind,
  /** Sağlayıcıya verilen model değeri (ör. `sonnet`); null ise sağlayıcının varsayılanı. */
  model: z.string().max(200).nullable(),
  /**
   * Konuşmayı yürüten ajan. null: ajansız düz sohbet. Değeri kullanıcı seçer ya da yönlendirici
   * ajan devreder (`conversation.handoff`). Ajan değişince sağlayıcı oturumu yeniden kurulur:
   * yeni ajan görünür geçmişi alır, önceki ajanın iç bağlamını almaz.
   */
  agentId: DefinitionName.nullable(),
  /** Yanıtı süren asistan iletisi. Null değilse konuşma meşguldür: yeni gönderim 409 döner. */
  activeMessageId: Id.nullable(),
  /** Geçerli (yerine yenisi geçmemiş) ileti sayısı. */
  messageCount: z.number().int().nonnegative(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  archivedAt: Timestamp.nullable(),
  /** K-374: sahibi; yalnız yöneticiye ve iş başkasınınsa. Eklemeli. */
  owner: WorkOwner.optional(),
});
export type Conversation = z.infer<typeof Conversation>;

/**
 * İstemdeki roller: kullanıcı, asistan, sistem bildirimi, araç etkinliği, ajan etkinliği,
 * kullanıcı kararı. FAZ 2'de yalnız `user`, `assistant` ve `system` üretilir.
 */
export const MessageRole = z.enum(['user', 'assistant', 'system', 'tool', 'agent', 'decision']);
export type MessageRole = z.infer<typeof MessageRole>;

/**
 * - `streaming`: yanıt sürüyor (yalnız asistan iletisi).
 * - `completed`: bitti.
 * - `cancelled`: kullanıcı durdurdu; o ana kadarki metin saklıdır.
 * - `failed`: sağlayıcı ya da çalışma zamanı hatası; `error` doludur.
 * - `interrupted`: yanıt sürerken sunucu kapandı; o ana kadarki metin saklıdır.
 */
export const MessageStatus = z.enum([
  'streaming',
  'completed',
  'cancelled',
  'failed',
  'interrupted',
]);
export type MessageStatus = z.infer<typeof MessageStatus>;

export const MessageErrorCode = z.enum([
  'provider_not_installed',
  'authentication_required',
  'provider_unavailable',
  'rate_limited',
  'network',
  'timeout',
  'refusal',
  'unsupported',
  'internal',
]);
export type MessageErrorCode = z.infer<typeof MessageErrorCode>;

export const MessageError = z.object({
  code: MessageErrorCode,
  /** Kullanıcıya gösterilebilir, sırlardan arındırılmış açıklama. */
  message: z.string().max(2000),
  retryable: z.boolean(),
  /**
   * #653: yalnız `rate_limited`. Yanıt, Claude kullanım sınırı (planın penceresi) dolduğu için
   * reddedildi; geçici yoğunluk değil. `resetsAt`: sınırın sıfırlanacağı an (bilinmiyorsa null).
   * Alan yoksa neden bu değildir. Saat veri olarak taşınır; cümleyi gösteren yüzey biçimler.
   */
  usageLimit: z.object({ resetsAt: Timestamp.nullable() }).optional(),
});
export type MessageError = z.infer<typeof MessageError>;

export const MessagePart = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({
    type: z.literal('tool_activity'),
    toolUseId: Id,
    tool: z.string(),
    summary: z.string(),
    /** `denied`: ajanın izni yoktu; araç ÇALIŞTIRILMADI. */
    status: z.enum(['running', 'succeeded', 'failed', 'denied']),
  }),
  /** Ajanın bu yanıtta güncellediği taslak (skill, ajan, plan, seçim). İçerik REST'ten okunur. */
  z.object({
    type: z.literal('draft_ref'),
    draftId: Id,
    kind: z.enum(['skill', 'agent', 'plan', 'selection']),
    iteration: z.number().int().positive(),
  }),
  /** Ajanın kullanıcıya sorduğu yapılandırılmış soru. */
  z.object({ type: z.literal('question'), questionId: Id }),
  /** FAZ 4: bu yanıtta başlatılan test koşusu. Durum ve sonuç REST'ten okunur. */
  z.object({ type: z.literal('test_run'), testRunId: Id }),
  /** Başka bir ajana verilen iş (bağımsız bağlamda çalıştı). */
  z.object({ type: z.literal('agent_run'), runId: Id, agentId: DefinitionName }),
  /**
   * Bu yanıtın sonunda konuşma başka bir ajana devredildi (`conversation.handoff` aracı). Canlı
   * `conversation.handoff` olayının kalıcı karşılığı: sayfa yenilenince neden buradan okunur.
   * Yalnız devir GERÇEKLEŞTİYSE eklenir (yanıt tamamlandıysa); iptal edilen yanıtta bulunmaz.
   *
   * Devreden ajan yeni ajana görev yazdıysa (aracın `continueWith` girdisi) sunucu bu yanıtın
   * hemen ardından iki ileti açar: `system` rolünde, metni o görev olan bir ileti (devir
   * talimatı; kullanıcı yazmadı) ve ona `replyTo` ile bağlı yeni ajanın yanıtı. Kullanıcı iletisi
   * başına en çok bir kez olur; devirle başlamış yanıt başka bir yanıtı kendiliğinden başlatmaz.
   */
  z.object({
    type: z.literal('handoff'),
    fromAgentId: DefinitionName.nullable(),
    toAgentId: DefinitionName.nullable(),
    reason: z.string().max(HANDOFF_REASON_MAX).nullable(),
  }),
  z.object({ type: z.literal('user_input_request'), requestId: Id }),
  z.object({ type: z.literal('approval_request'), requestId: Id }),
  z.object({ type: z.literal('artifact_ref'), artifactId: Id }),
]);
export type MessagePart = z.infer<typeof MessagePart>;

/** `DelegatedUsage.byAgent` en çok bu kadar ajan taşır (ilk çalıştırma sırasıyla ilkler). */
export const DELEGATED_BY_AGENT_MAX = 20;

/**
 * FAZ 7.2 (K-178): devredilen çalıştırmaların bir ajana düşen kısmı. Belirteçler yalnız
 * kullanım bildiren çalıştırmalarındır; `unreportedRuns` bildirmeyenleri sayar. `durationMs`
 * bitmiş çalıştırmaların süreleri toplamıdır (paralel çalıştırmalarda duvar saatinden uzun
 * olabilir). Para birimi yoktur: abonelik girişinde gerçek fiyat bilinmez, uydurulmaz.
 */
export const DelegatedAgentUsage = z.object({
  agentId: DefinitionName,
  /** Çalıştırma anındaki görünen ad (ajan sonradan yeniden adlandırılmış olabilir). */
  agentName: z.string().max(200),
  /**
   * Tanımın sürümü (`version`), yalnız çalıştırmanın kullandığı revizyon hâlâ kayıtlı güncel
   * revizyonsa; bilinmiyorsa yok.
   */
  agentVersion: Version.optional(),
  runs: z.number().int().positive(),
  unreportedRuns: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative(),
});
export type DelegatedAgentUsage = z.infer<typeof DelegatedAgentUsage>;

/**
 * FAZ 7.1 D-04: bir yanıtın `agent.run` ile devrettiği çalıştırmaların toplam kullanımı (alt
 * alta devredilenler dahil). Kullanım bildirmeyen (başarısız, durdurulan, kesilen) çalıştırmalar
 * `unreportedRuns` ile sayılır; harcadıkları toplamda YOKTUR.
 */
export const DelegatedUsage = z.object({
  runs: z.number().int().nonnegative(),
  unreportedRuns: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  /**
   * FAZ 7.2 (K-178, eklemeli): aynı toplamın ajan başına ayrımı, ilk çalıştırma sırasıyla.
   * Satırların toplamı üst toplamlara eşittir (`DELEGATED_BY_AGENT_MAX` ajandan fazlası
   * olursa kalanlar satırda yoktur, üst toplamda vardır). FAZ 7.2 öncesi iletilerde yok.
   */
  byAgent: z.array(DelegatedAgentUsage).max(DELEGATED_BY_AGENT_MAX).optional(),
});
export type DelegatedUsage = z.infer<typeof DelegatedUsage>;

/**
 * Belirteç kullanımı. `inputTokens` önbellekten okunan ve önbelleğe yazılan girdiyi DE içerir;
 * `cacheReadTokens` (sağlayıcı bildirdiyse) bunun önbellekten okunan kısmıdır.
 *
 * Ajan çalıştırmasında (`AgentRun.usage`) yalnız o çalıştırmanın kendi turudur. Sohbet
 * yanıtında (`Message.usage`, `message.completed`) FAZ 7.1'den (D-04) beri yanıtın TOPLAMIdır:
 * kendi turu + `delegated` (devredilen çalıştırmalar); `delegated` yoksa devretme olmamıştır
 * (ya da ileti FAZ 7.1'den eskidir). Kendi turu = toplam − `delegated`.
 */
export const MessageUsage = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  delegated: DelegatedUsage.optional(),
});
export type MessageUsage = z.infer<typeof MessageUsage>;

export const Message = z.object({
  id: Id,
  conversationId: Id,
  role: MessageRole,
  status: MessageStatus,
  parts: z.array(MessagePart),
  /** Asistan iletisinin yanıtladığı kullanıcı iletisi. */
  replyTo: Id.nullable(),
  /** Yanıtı üreten model (sağlayıcının bildirdiği tam kimlik); bilinmiyorsa null. */
  model: z.string().nullable(),
  error: MessageError.nullable(),
  /** Sağlayıcının bildirdiği durma nedeni (ör. `end_turn`, `max_tokens`). */
  stopReason: z.string().nullable(),
  usage: MessageUsage.nullable(),
  /** Asistan iletisini üreten ajan ve çalıştırma kaydı; ajansız sohbette null. */
  agentId: DefinitionName.nullable(),
  agentRunId: Id.nullable(),
  /**
   * Yeniden deneme ya da düzenleyip yeniden gönderme sonrası bu iletinin yerine yenisi geçti.
   * Dal yoktur: yerine yenisi geçen iletiler geçmişte tutulur ama modele gönderilmez ve
   * varsayılan listede dönmez.
   */
  supersededAt: Timestamp.nullable(),
  /**
   * Asistan iletisinde: yanıt üretilirken modelin bağlamı nereden geldi. `native`: sağlayıcının
   * kendi oturumu sürdü. `reconstructed`: oturum bulunamadı ya da geri sarılamadı, bağlam saklı
   * geçmişten yeniden kuruldu (arayüz bunu iletide küçük bir notla gösterir). `new`: ilk ileti.
   * Sağlayıcı henüz bildirmediyse ya da ileti asistan iletisi değilse null.
   */
  sessionMode: z.enum(['new', 'native', 'reconstructed']).nullable(),
  createdAt: Timestamp,
  completedAt: Timestamp.nullable(),
});
export type Message = z.infer<typeof Message>;

/** Asistan iletisinin düz metni (kopyalama ve önizleme için). */
export function messageText(message: Pick<Message, 'parts'>): string {
  let out = '';
  for (const part of message.parts) if (part.type === 'text') out += part.text;
  return out;
}
