# Olay envanteri

Kaynak: `packages/contracts/src/events.ts` (şema), `apps/server/src/events/` (yol, günlük, akış).
Bu belge sunucunun **gerçekte verdiği** garantileri yazar; arayüzün görünüm modeli bunlara dayanır.
Arayüz tarafının kendi envanteri: `apps/web/src/viewmodel/EVENTS.md`.

## 1. Zarf

Her olay aynı zarfı taşır:

| Alan         | Anlam                                                                                                      |
| ------------ | ---------------------------------------------------------------------------------------------------------- |
| `v`          | Zarf sürümü (1).                                                                                           |
| `id`         | Olayın tekil kimliği (UUID). Yineleme anahtarıdır.                                                         |
| `sequence`   | Kalıcı olaylarda boşluksuz, artan sıra numarası; sunucu yeniden başlasa da sürer.                          |
| `timestamp`  | Yayın anı.                                                                                                 |
| `sessionId`  | Konuşma (`Conversation.id`). Konuşma dışı işte null.                                                       |
| `runId`      | **ESKİ, iki anlamlı.** `agent.run.*`, `tool.*`, `question.asked`: ajan çalıştırması. `run.*`: test koşusu. |
| `agentId`    | Olayın ajanı (tanım adı).                                                                                  |
| `stepId`     | Koşu adımı (`RunStep.id`).                                                                                 |
| `testRunId`  | Test koşusu (`TestRun.id`).                                                                                |
| `agentRunId` | Ajan çalıştırması (`AgentRun.id`).                                                                         |
| `caseId`     | Test (`TestCase.id`).                                                                                      |
| `messageId`  | İleti (`Message.id`).                                                                                      |

Son dört alanı sunucu tek yerde türetir (`apps/server/src/events/scope.ts`); yayıncının açıkça
verdiği değer kazanır:

- `testRunId`: `run.*` → `payload.runId`; diğerlerinde `payload.testRunId` (`question.*`, `tool.*`,
  `agent.run.*`).
- `agentRunId`: `agent.run.*` ve `tool.*` → `payload.runId`; `question.asked` → zarfın eski `runId`
  değeri; diğerlerinde `payload.agentRunId`.
- `caseId`, `messageId`, `stepId`: yükteki aynı adlı alan.
- `agentId`: `run.*`, `message.*`, `question.*` olaylarında yükteki `agentId` (yayıncı vermediyse).
- `sessionId`: yayıncı vermediyse `payload.conversationId`.

Görünüm modeli bölümlemesi için `runId` yerine `testRunId` / `agentRunId` kullanılmalıdır. Bu dört
zarf alanı `null` ise ya da yükte karşılığı yoksa (`undefined`) değer "bilinmiyor" demektir.

## 2. Kalıcılık, sıra, yineleme

- **Kalıcı olay** (`bus.publish`): yayınlanmadan önce `events` tablosuna yazılır, sıra numarası alır.
  Sıra numaraları boşluksuzdur ve tek bir bağlantıda **her zaman artan sırayla** teslim edilir;
  yeniden oynatma ile canlı akış arasında olay kaybolmaz, yinelenmez (abonelik eşzamanlı kurulur).
- **Günlüğe yazılamayan olay**: durum değişikliği işlendikten sonra olay günlüğe
  yazılamazsa (disk hatası) istek başarısız sayılmaz; olay teslim edilmez, sıra numarası harcanmaz.
  Sunucu bağlı akışları kapatır; o olaydan önceki bir konumdan yeniden bağlanan istemci
  `resyncRequired: true` alır ve REST ile eşitlenir. Günlükte beklenmeyen bir sıra numarası
  bulunursa (başka bir süreç yazmış) sayaç günlükten bir kez yeniden okunur.
- **Geçici olay** (`bus.publishEphemeral`): `run.frame` ve `workspace.view.suggested`. Günlüğe yazılmaz, yeniden oynatılmaz,
  kendi sıra numarası yoktur: zarfındaki `sequence` o anki **son kalıcı** sıra numarasıdır (yani daha
  önce teslim edilmiş bir olayınkiyle aynıdır). Sıra numarasına göre yineleme ayıklayan kod
  `run.frame` olayını bu ayıklamaya sokmamalıdır.
- **Olay olmayan taşıma iletileri**: `hello`, `heartbeat`, `message.delta` (akış parçası). Sıra
  numarası tüketmezler, günlüğe girmezler.
- **Yineleme anahtarı**: `id` (eşdeğeri: kalıcı olayda `sequence`). Aynı olay yalnız yeniden
  bağlanmada, `resumeFrom` değerinden büyük sıra numaralarıyla yeniden gelir; `resumeFrom` doğru
  verilirse hiç yinelenmez. Olay günlüğü sayfasında (`GET /api/event-log`) aynı `id` aynı olaydır.
- **Sıra dışı teslim yoktur**: tek soket üzerinde kalıcı olaylar sıra numarasına göre gelir. İki ayrı
  kaynaktan (soket + olay günlüğü sayfası) okuyan istemci sıra numarasına göre birleştirmelidir.
- **Saklama**: günlük son 50 000 olayı tutar; eskisi sunucu açılışında budanır. Bellekteki halka
  tampon kısa süreli yeniden bağlanmaları karşılar, yetmezse günlükten okunur.
- **Boşluk**: `resumeFrom` saklanan geçmişten eskiyse ya da günlükteki sondan büyükse `hello`
  `resyncRequired: true` taşır ve hiçbir olay yeniden oynatılmaz; istemci REST'ten yeniden kurar.
- **Sır yok**: olay yükleri yalnız kimlik ve durum taşır; kullanıcı metni, gizli değer, kanıt içeriği
  olaya girmez.

## 3. Olaylar

"REST kaynağı", olay kaçırıldığında durumun yeniden kurulacağı uç noktadır. "Kalıcı" sütunu olmayan
tablolardaki olayların tümü kalıcıdır; geçici olanlar `run.frame` ve `workspace.view.suggested`.

### Sistem ve tercih

| Olay                          | Yük                                                                                                                      | Zarf kimlikleri                                       | REST kaynağı                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- | -------------------------------------------- |
| `system.server.started`       | `version`                                                                                                                | –                                                     | `GET /api/meta`                              |
| `preferences.updated`         | `scope`, `key`                                                                                                           | `sessionId` (yalnız `workspace:<konuşma>` kapsamında) | `GET /api/preferences/:scope`                |
| `draft.updated`               | `draftId`, `deleted`                                                                                                     | –                                                     | `GET /api/drafts/:id` (yazım kutusu taslağı) |
| `runtime.*`                   | sağlayıcı durumu                                                                                                         | –                                                     | `GET /api/providers`                         |
| `skill.changed`               | `name`, `revision`                                                                                                       | –                                                     | `GET /api/skills/:name`                      |
| `agent.changed`               | `agentId`, `revision`                                                                                                    | – (`agentId` tanım adıdır; zarfa taşınmaz)            | `GET /api/agents/:id`                        |
| `environment.changed`         | `environmentId`                                                                                                          | –                                                     | `GET /api/environments`                      |
| `account.acquisition.changed` | `acquisitionId`, `environmentId`, `agentRunId`, `conversationId`, `state`, `code` (kullanıcı adı, parola, belirteç yok)  | `sessionId`, `agentRunId`                             | `GET /api/account-acquisitions`              |
| `app.build.changed`           | `appBuildId`, `agentRunId`, `conversationId`, `state`, `code` (build, cihaz, iş ve adres yok)                            | `sessionId`, `agentRunId`                             | `GET /api/app-builds`                        |
| `run.source.read`             | `issueKey`, `agentRunId`, `conversationId`, `kind`, `state`, `reason`, `sizeBytes`, `durationMs` (ad, adres, içerik yok) | `sessionId`, `agentRunId`                             | `GET /api/test-runs/:id` (`sources`)         |

### Konuşma ve ileti

| Olay                   | Yük                                                                                                                                                                       | Zarf kimlikleri                                   | REST kaynağı                          |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------- |
| `conversation.created` | `conversationId`                                                                                                                                                          | `sessionId`                                       | `GET /api/conversations/:id`          |
| `conversation.updated` | `conversationId`                                                                                                                                                          | `sessionId`                                       | aynı                                  |
| `conversation.deleted` | `conversationId`                                                                                                                                                          | `sessionId`                                       | – (404 olur)                          |
| `conversation.handoff` | `conversationId`, `fromAgentId`, `toAgentId`, `reason`                                                                                                                    | `sessionId`                                       | `GET /api/conversations/:id`          |
| `session.resumed`      | `conversationId`, `mode`                                                                                                                                                  | `sessionId`                                       | –                                     |
| `message.created`      | `conversationId`, `messageId`, `role`                                                                                                                                     | `sessionId`, `messageId`                          | `GET /api/conversations/:id/messages` |
| `message.started`      | `conversationId`, `messageId`, `replyTo`, `providerKind`, `agentId`, `agentRunId`                                                                                         | `sessionId`, `messageId`, `agentId`, `agentRunId` | aynı                                  |
| `message.completed`    | ileti başvurusu, kullanım, `agentId`, `agentRunId`                                                                                                                        | aynı                                              | aynı                                  |
| `message.failed`       | ileti başvurusu, `error`, `agentId`, `agentRunId`                                                                                                                         | aynı                                              | aynı                                  |
| `message.retrying`     | ileti başvurusu, `attempt`, `maxAttempts`, `delayMs`, `status`, `agentId`, `agentRunId` (sağlayıcı geçici bir hatadan sonra bekleyip yeniden deniyor; kalıcı durum değil) | aynı                                              | –                                     |
| `message.cancelled`    | ileti başvurusu, `reason`, `agentId`, `agentRunId`                                                                                                                        | aynı                                              | aynı                                  |
| `message.superseded`   | `conversationId`, `messageIds`                                                                                                                                            | `sessionId`                                       | aynı                                  |

Ajansız (düz) sohbette `agentId` ve `agentRunId` null'dır. Akış parçaları (`message.delta`) olay
değildir; kaçırılan parça için ileti REST'ten okunur.

### Ajan çalıştırması ve araç çağrısı

| Olay                                           | Yük                                                                                               | Zarf kimlikleri                                                         | REST kaynağı                                                               |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `agent.run.started`                            | `runId` (ajan çalıştırması), `agentId`, `conversationId`, `messageId`, `parentRunId`, `testRunId` | `sessionId`, `runId`, `agentId`, `agentRunId`, `messageId`, `testRunId` | `GET /api/agent-runs/:id`, `GET /api/conversations/:id/workspace` (`runs`) |
| `agent.run.completed` · `failed` · `cancelled` | aynı (+ `error` / `reason`), `testRunId`                                                          | aynı                                                                    | aynı                                                                       |
| `tool.started`                                 | `conversationId`, `messageId`, `runId`, `toolUseId`, `tool`, `summary`, `testRunId`               | aynı                                                                    | aynı (`AgentRun.toolCalls`)                                                |
| `tool.completed` · `failed` · `denied`         | aynı (+ `message` / `reason`), `testRunId`                                                        | aynı                                                                    | aynı                                                                       |

`testRunId` kuralları (sunucu yayın anında konuşmanın canlı koşusuna bakar):

- `tool.started`: çağrı başlarken canlı olan koşu; yoksa null.
- `tool.completed|failed|denied`: çağrının **başladığı** koşu; başlarken koşu yoksa bitiş anındaki
  koşu. Yani `run.start` çağrısının `tool.started` olayı null, `tool.completed` olayı açtığı koşuyu
  taşır; `run.finish` çağrısının iki olayı da bitirdiği koşuyu taşır.
- `agent.run.started`: başlarken canlı koşu (koşuyu açacak ilk tur için null; bekleyen koşuyu
  sürdüren tur ve koşu içinde iş verilen alt çalıştırma için koşunun kimliği).
- `agent.run.completed|failed|cancelled`: o anda canlı koşu, yoksa bu çalıştırmanın en son içinde
  çalıştığı koşu (koşuyu `run.finish` ile kapatan çalıştırmanın bitişi o koşuya bağlanır).
- Sunucu açılışında yarım kalmış çalıştırma için yayınlanan `agent.run.cancelled` (`reason:
shutdown`) `testRunId` taşımaz.
- Alt çalıştırmanın (`parentRunId` dolu) `tool.*` olaylarında yükteki `conversationId` ve `messageId`
  null'dır; zarfın `sessionId` alanı yine konuşmadır.

`tool.failed.code`: araç makine okunur bir neden verdiyse kod (ör. `jira_forbidden`,
`jira_auth_invalid`, `jira_rate_limited`, `jira_unavailable`, `jira_issue_not_found`). Aynı kod
`AgentRun.toolCalls[].code` alanında ve ayrıntı metninde (`Araç çağrısı başarısız oldu [kod]`) durur;
sunucu günlüğüne `tool call failed` satırı (`runId`, `agentId`, `tool`, `toolUseId`, `code`) yazılır.
Yalnız `^[a-z][a-z0-9_]{1,63}$` biçimi kabul edilir: Jira metni, ileti ya da belirteç taşımaz. Kod
vermeyen araçta alan yoktur.

Araç çağrısının koşu **adımıyla** doğrudan bağı yoktur: adım `run.step.updated` ile gelir ve
`payload.tool` aynı araç adını taşır.

### Taslak ve soru

| Olay                      | Yük                                                                                   | Zarf kimlikleri                                                                             | REST kaynağı                                   |
| ------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `workspace.draft.updated` | `draftId`, `conversationId`, `kind`, `iteration`, `status`, `messageId`               | `sessionId`, `messageId`                                                                    | `GET /api/workspace-drafts/:id`, `…/revisions` |
| `question.asked`          | `questionId`, `conversationId`, `messageId`, `testRunId`                              | `sessionId`, `runId` (ajan çalıştırması), `agentId`, `agentRunId`, `messageId`, `testRunId` | `GET /api/questions/:id`                       |
| `question.answered`       | `questionId`, `conversationId`, `status`, `testRunId`, `messageId`, `answerMessageId` | `sessionId`, `messageId`, `testRunId`                                                       | aynı                                           |

`question.answered` soru başına **en çok bir kez** yayınlanır (`answered` ya da `dismissed`);
kapanan soru yeniden açılmaz. `answerMessageId` kapatılan soruda null'dır.

### Test koşusu

| Olay                     | Yük                                                                                         | Zarf kimlikleri                                        | Kalıcı    | REST kaynağı                                   |
| ------------------------ | ------------------------------------------------------------------------------------------- | ------------------------------------------------------ | --------- | ---------------------------------------------- |
| `run.queue`              | `conversationId`, `queue` (sıradaki yer ve cümlesi; bitince null; `device` yalnız sahibine) | `sessionId`                                            | evet      | `GET /api/conversations/:id` (`queue`)         |
| `run.created`            | `runId`, `conversationId`, `agentRunId`                                                     | `sessionId`, `runId`, `testRunId`, `agentRunId`        | evet      | `GET /api/test-runs/:id`                       |
| `run.state`              | `runId`, `conversationId`, `state`, `pausePending`, `result`, `agentRunId`                  | aynı                                                   | evet      | aynı; bitince `GET /api/test-runs/:id/summary` |
| `run.case.updated`       | `runId`, `caseId`, `state`, `result`, `agentId`                                             | `sessionId`, `runId`, `testRunId`, `caseId`, `agentId` | evet      | `GET /api/test-runs/:id` (`cases`)             |
| `run.step.updated`       | `runId`, `stepId`, `caseId`, `index`, `status`, `agentId`, `kind`, `tool`                   | + `stepId`                                             | evet      | `GET /api/test-runs/:id/steps`                 |
| `run.assertion.recorded` | `runId`, `caseId`, `assertionId`, `status`, `stepId`                                        | `sessionId`, `runId`, `testRunId`, `caseId`, `stepId`  | evet      | `GET /api/test-runs/:id/assertions`            |
| `run.evidence.added`     | `runId`, `evidenceId`, `type`, `caseId`, `stepId`, `agentId`                                | + `agentId`                                            | evet      | `GET /api/test-runs/:id/evidence`              |
| `run.instruction`        | `runId`, `instructionId`, `status`                                                          | `sessionId`, `runId`, `testRunId`                      | evet      | `GET /api/test-runs/:id/instructions`          |
| `run.frame`              | `runId`, `sequence` (kare sayacı), `capturedAt`, `url`, `title`, `sensitive`                | `sessionId`, `runId`, `testRunId`                      | **hayır** | `GET /api/test-runs/:id/frame`                 |

- `run.step.updated` bir adım için en az iki kez gelir (`running`, sonra bitiş durumu); `kind` ve
  `tool` her ikisinde de vardır (`RunStep.kind`, `RunStep.tool`).
- **Adım durumu doğrulama sonucu değildir.** Başarısız bir doğrulamanın adımı `succeeded` olur (araç
  çalıştı, ölçtü); başarısızlık `run.assertion.recorded` (`status: failed`) ile gelir. Adımın
  `failed` olması aracın kendisinin hata verdiğini söyler.
- Konuşmasız koşuda (modelsiz yeniden koşu) `sessionId` null'dır; koşu kapsamı `testRunId` ile
  kurulur.
- Bir konuşmada aynı anda en çok bir **ajan kipinde** canlı koşu olur; yeniden koşular
  (`mode: rerun`) buna ek olabilir.

### Rapor

| Olay                       | Yük                                                            | Zarf kimlikleri          | Kalıcı | REST kaynağı                              |
| -------------------------- | -------------------------------------------------------------- | ------------------------ | ------ | ----------------------------------------- |
| `report.narrative.updated` | `testRunId`, `status`, `generatedAt` (yalnız `ready`), `model` | `sessionId`, `testRunId` | evet   | `GET /api/test-runs/:id/report/narrative` |

- Anlatımın saklı durumu her değiştiğinde gelir: `generating` (üretim başladı), sonra `ready` ya da
  `failed`; sağlayıcı kullanılamıyorsa tek başına `provider_unavailable`. İstemci yoklama yapmadan
  bununla REST kaynağını yeniden okur. Yükte anlatım metni yoktur.
- Sağlayıcı yeniden kullanılabilir olduğunda olay gelmez: saklı `provider_unavailable`, `GET`
  sırasında sağlayıcı durumuna (en çok 5 sn önbellekli) bakılarak `none` okunur; `runtime.*`
  olayı ya da `POST /api/providers/:kind/check` sonrasında yeniden okumak yeterlidir.

### Jira

Yükler yalnız kimlik ve durum taşır; Jira metni, belirteç ve e-posta olaya girmez. Ayrıntı: `docs/JIRA.md`.

| Olay                      | Yük                                                                            | Zarf kimlikleri          | Kalıcı | REST kaynağı                                |
| ------------------------- | ------------------------------------------------------------------------------ | ------------------------ | ------ | ------------------------------------------- |
| `jira.connection.changed` | `connectionId`, `deleted`                                                      | —                        | evet   | `GET /api/jira/connections`                 |
| `jira.issue.read`         | `readId`, `connectionId`, `issueKey`, `conversationId`, `changedSincePrevious` | `sessionId`              | evet   | `GET /api/jira/reads/:id`                   |
| `jira.context.changed`    | `conversationId`, `focusChange?`                                               | `sessionId`              | evet   | `GET /api/conversations/:id/jira`           |
| `jira.run.linked`         | `runId`, `readId`, `issueKey`                                                  | `sessionId`, `testRunId` | evet   | `GET /api/test-runs/:id/jira`               |
| `jira.defect.changed`     | `draftId`, `runId`, `status`                                                   | `testRunId`              | evet   | `GET /api/jira/defect-drafts/:id`           |
| `jira.write.changed`      | `approvalId`, `draftId`, `status`                                              | —                        | evet   | `GET /api/jira/defect-drafts/:id/approvals` |

- `jira.run.linked` `run.created`'den hemen sonra (aynı tikte değil, bir mikro görevden sonra) gelir.

### Bilgi deposu

Yükler yalnız kimlik ve sayı taşır; belge içeriği, başlığı ve yolu olaya girmez. Ayrıntı: `docs/KNOWLEDGE.md`.

| Olay                        | Yük                                                      | Zarf kimlikleri | Kalıcı | REST kaynağı                                                 |
| --------------------------- | -------------------------------------------------------- | --------------- | ------ | ------------------------------------------------------------ |
| `knowledge.source.changed`  | `sourceId`, `deleted`                                    | —               | evet   | `GET /api/knowledge/sources`, `GET /api/knowledge/documents` |
| `knowledge.sync.changed`    | `runId`, `sourceId`, `status`, `done`, `total`, `failed` | —               | evet   | `GET /api/knowledge/runs/:id`                                |
| `knowledge.profile.changed` | (boş)                                                    | —               | evet   | `GET /api/knowledge/health`                                  |

- `knowledge.source.changed` kaynak eklenince, düzenlenince, silme başlayınca ve bitince (`deleted: true`), belge çıkarılınca ya da geri alınınca gelir.
- Koşunun son `knowledge.sync.changed`'i motor koşuyu bıraktıktan sonra gelir: o anda okunan koşuda durum ve `resumable` kesindir.

### Görev grafiği, bileşim, inceleme, görünüm

Yükler yalnız kimlik, durum kodu ve sayı taşır; görev metni, çıktı özeti, kural ve bulgu metni olaya girmez.

| Olay                               | Yük                                                                                                                                                              | Zarf kimlikleri                        | Kalıcı | REST kaynağı |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | ------ | ------------ |
| `graph.created`                    | `graphId`, `conversationId`, `agentRunId?`, `taskCount`, `issueCount`                                                                                            | `sessionId`, `agentRunId`              | evet   |
| `graph.updated`                    | `graphId`, `conversationId`, `status`, `revision`, `counts`                                                                                                      | `sessionId`                            | evet   |
| `graph.task.updated`               | `graphId`, `conversationId`, `taskId`, `status`, `waitingOn`, `reasonCode`, `attempt`, `agentId`, `agentRunId`, `testRunId`, `questionId`, `verdict`, `revision` | `sessionId`, `agentRunId`, `testRunId` | evet   |
| `composition.updated`              | `compositionId`, `conversationId`, `draftId`, `stage`, `status`, `revision`, `counts`                                                                            | `sessionId`                            | evet   |
| `workspace.draft.proposal.updated` | `draftId`, `conversationId`, `proposalId`, `status`, `hunks`, `accepted`, `rejected`, `conflicts`                                                                | `sessionId`                            | evet   |
| `review.updated`                   | `reviewId`, `testRunId`, `conversationId`, `graphId`, `status`, `verdict`, `round`, `counts`                                                                     | `sessionId`, `testRunId`               | evet   |
| `workspace.view.suggested`         | `conversationId`, `suggestionId`, `view`, `source`, `reason`, `basedOnSequence`                                                                                  | `sessionId`                            | hayır  |

- `question.asked` eklemeli olarak `graphId?`, `graphTaskId?` taşır: soru bir alt ajanın `task.needs_input`'undan geldiyse.
- `graph.task.updated` olaylarının `revision`'ı grafiğinkidir; istemci eski revizyonlu olayı yok sayar.
- `workspace.view.suggested` kalıcı değildir: yeniden oynatılan öneri zaten bayattır (2 sn ömür, `WORKSPACE_VIEW_SUGGESTION_TTL_MS`). Sunucu `publishEphemeral` ile yayınlar: kendi sırası yoktur (son atanan sırayı taşır), akışta kare şeridinden konuşma başına en yenisi gider. Yalnız görünüm değişince yayınlanır; `basedOnSequence` türetme anındaki son sıradır. Görünümü yeniden türeten olaylar `WORKSPACE_VIEW_TRIGGER_EVENTS` (arayüz bayatlığı bunlarla ölçer) ve koşunun `browser` ↔ `http` adım türü değişimi (`run.step.updated`).

### Yayınlanmayan eski taslak türleri

`task.*`, `plan.created`, `step.*`, `screenshot.captured`, `api.request|response`,
`assertion.passed|failed`, `evidence.created`, `user.input.required`, `approval.required`,
`run.paused|resumed|cancelled|completed`, `report.generated`. Şemada durur, sunucu hiç yayınlamaz
(`report.narrative.updated` bunlardan biri değildir; yayınlanır).

## 4. Kare trafiği

`run.frame` bağlantı başına ayrı bir şeritten gider (`apps/server/src/events/channel.ts`):

- Koşu başına saniyede en çok `STUDIO_FRAME_EVENTS_PER_SECOND` bildirim (varsayılan 5, 1–30).
  Arada gelenlerden yalnız **en yenisi** tutulur ve süre dolunca gönderilir (ilk kare hemen gider).
- Kalıcı olaylar (denetim şeridi) hiç bekletilmez, hiç atılmaz ve her zaman bekleyen karelerin
  önünde yazılır. İstemci geride kalmışsa (soket tamponu > 256 kB) kareler tutulur, kalıcı olaylar
  gitmeye devam eder; tampon 8 MB'ı aşarsa bağlantı kesilir ve istemci `resumeFrom` ile döner.
- Kare bildirimi görüntü taşımaz; görüntü `GET /api/test-runs/:id/frame` ile okunur. Kaçan bildirim
  bir kayıp değildir: sıradaki bildirim daha yeni kareyi gösterir.

## 5. Olay günlüğü sayfası

`GET /api/event-log?scope=conversation|run|agentRun&id=<kimlik>&after=<sıra>&limit=<1..500>` →
`{ items, lastSequence, hasMore, resyncRequired }`.

- `items`: kapsamın kalıcı olayları, sıra numarasına göre artan; akıştaki zarfla aynıdır. `run.frame`
  yoktur.
- Kapsam zarf alanlarıyla kurulur: `conversation` → `sessionId`, `run` → `testRunId`, `agentRun` →
  `agentRunId`. Göç 0006 eski olayların sütunlarını yükten doldurur.
- Sayfalama: `hasMore` ise sonraki istek `after=lastSequence` ile yapılır (`lastSequence` son öğenin
  sıra numarasıdır). `hasMore: false` iken `lastSequence` günlüğün son sıra numarasıdır; canlı akışa
  `resumeFrom=lastSequence` ile geçilir ve arada olay kaçmaz.
- `resyncRequired: true`: `after` günlükteki sondan büyük (boş sayfa), `after > 0` olup saklanan
  geçmişten eski (saklanan olaylar yine döner, ama aradakiler yoktur) ya da saklanan bir olay artık
  şemaya uymuyor (o olay atlanır). `after=0` yaş nedeniyle işaretlenmez.
- Bilinmeyen kimlik 404 (`not_found`), geçersiz sorgu 400 (`validation_failed`).
- Yalnız okur: sayfa okumak, yeniden bağlanmak ya da herhangi bir `GET` hiçbir model çağrısı, araç
  çağrısı ya da test adımı başlatmaz.

## 6. Arayüz envanteriyle karşılaştırma

`apps/web/src/viewmodel/EVENTS.md` ile bu belge arasındaki farklar:

1. **`run.frame` bir olaydır** (zarfı vardır, `kind: 'event'` iletisiyle gelir), ama geçicidir ve
   kendi sıra numarası yoktur; zarfındaki `sequence` daha önce verilmiş bir numaradır. "Sıra numarası
   daha önce alınmış olay atılır" kuralı karelere uygulanmamalıdır.
2. **Adımın türü olaydadır**: `run.step.updated` `kind`, `tool` ve `agentId` taşır; "tür REST'ten
   gelene dek" beklemek gerekmez. Zarfın `agentId` alanı da doludur.
3. **`testRunOf` çıkarımı gereksiz**: `tool.*` ve `agent.run.*` olayları `testRunId` taşır (zarf ve
   yük). `TestRun.agentRunId` yalnız koşuyu **açan** çalıştırmayı gösterir; koşuda iş verilen alt
   çalıştırmalar ve koşuyu sürdüren sonraki turlar için doğru kaynak olaydaki `testRunId` değeridir.
4. **Başarısız doğrulamanın adımı `failed` değildir** (`succeeded` olur). Etkinlik satırını yalnız
   adımın `failed` durumuna bağlayan görünüm başarısız doğrulamayı kaçırır; kaynak
   `run.assertion.recorded` olayıdır.
5. **Sıra dışı teslim sunucuda yoktur**; istemcinin sıra dışı olaya dayanıklı olması zararsızdır ama
   sunucu bunu gerektirmez. Aynı sıra numarası tek bir soket üzerinde iki kez gelmez.
6. **`question.answered` kesindir ve tektir**; ayrıca `testRunId`, `messageId`,
   `answerMessageId` taşır.
7. **Eşitleme uçları**: `…/assertions` süzgeci tek bir `status` değeri alır (`failed` ve `error` için
   iki istek); koşunun türetilmiş özeti için `GET /api/test-runs/:id/summary`, kapsamlı yeniden
   oynatma için `GET /api/event-log` kullanılabilir.
8. **`run.evidence.added`, `run.instruction`, `question.*`** olaylarının `sessionId` değeri koşunun
   konuşmasıdır; konuşmasız koşuda null'dır (bölümleme `testRunId` ile yapılmalıdır).
