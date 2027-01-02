# Olay envanteri ve görünüm modeli (FAZ 5)

Kaynak: `packages/contracts/src/events.ts`. Görünüm modeli (`reducer.ts`) her olayı tek abonelikle
(`sync.ts` → `monitor.onEvent`) alır; olaylar yalnız kimlik ve durum taşır, içerik REST'ten okunur.
Durum yalnız bellektedir; sayfa yenilenince boş başlar ve REST'ten yeniden kurulur.

## Yayınlanan olaylar

| Olay                                                                                                                                        | Zarf (`sessionId` / `runId` / `agentId` / `stepId`)                       | Görünüm modeli                                        | Etkinlik satırı                    | Odak önerisi                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------- | ---------------------------------- | ------------------------------------------------------ |
| `message.created`                                                                                                                           | konuşma / – / – / –                                                       | `role: user` ise tur sınırı (`turnSeq`)               | –                                  | edilgen adayları (taslak, plan, özet) eskitir          |
| `message.started` · `failed` · `cancelled`                                                                                                  | konuşma                                                                   | –                                                     | evet                               | –                                                      |
| `message.completed` · `superseded`                                                                                                          | konuşma                                                                   | –                                                     | –                                  | –                                                      |
| `session.resumed`                                                                                                                           | konuşma                                                                   | –                                                     | yalnız `reconstructed`             | –                                                      |
| `conversation.handoff`                                                                                                                      | konuşma                                                                   | –                                                     | evet                               | –                                                      |
| `conversation.deleted`                                                                                                                      | konuşma                                                                   | konuşmanın bütün kayıtları silinir                    | –                                  | adaylar düşer                                          |
| `conversation.created` · `updated`                                                                                                          | konuşma                                                                   | –                                                     | –                                  | –                                                      |
| `agent.run.started` · `completed` · `failed` · `cancelled`                                                                                  | konuşma / **ajan çalıştırması** / ajan                                    | `agentRuns` (bitmiş, yeniden başlamaz)                | evet                               | – (etkin ajanlar)                                      |
| `tool.started`                                                                                                                              | konuşma / **ajan çalıştırması** / ajan                                    | `browser.*` → UI, `http.*` → API yüzeyi               | evet                               | `ui_step` / `api_step` (adım türü REST'ten gelene dek) |
| `tool.failed` · `denied`                                                                                                                    | aynı                                                                      | –                                                     | evet                               | –                                                      |
| `tool.completed`                                                                                                                            | aynı                                                                      | –                                                     | –                                  | –                                                      |
| `workspace.draft.updated`                                                                                                                   | konuşma                                                                   | `drafts`                                              | evet                               | `skill_draft` · `agent_draft` · `plan` · `selection`   |
| `question.asked`                                                                                                                            | konuşma / **ajan çalıştırması** / ajan (`payload.testRunId`: test koşusu) | `questions` (açık)                                    | evet                               | `question`                                             |
| `question.answered`                                                                                                                         | konuşma                                                                   | `questions` (kapalı; kesin)                           | evet                               | `question` düşer, geri gelmez                          |
| `run.created`                                                                                                                               | konuşma / **test koşusu**                                                 | `runs`                                                | evet                               | –                                                      |
| `run.state`                                                                                                                                 | konuşma / test koşusu                                                     | koşu durumu, sonucu                                   | evet                               | bitince `run_summary`; adım adayları düşer             |
| `run.case.updated`                                                                                                                          | konuşma / test koşusu                                                     | `runs[].cases`                                        | evet                               | test kapanınca `failed_assertion` düşer                |
| `run.step.updated`                                                                                                                          | konuşma / test koşusu / – / adım                                          | `runs[].steps` (tür REST'ten)                         | `running` · `failed` · `cancelled` | `ui_step` / `api_step`                                 |
| `run.assertion.recorded`                                                                                                                    | konuşma / test koşusu                                                     | `failed` · `error` → `runs[].failures`                | evet                               | `failed_assertion`                                     |
| `run.evidence.added` · `run.instruction`                                                                                                    | konuşma / test koşusu                                                     | –                                                     | evet                               | –                                                      |
| `run.frame`                                                                                                                                 | –                                                                         | **olay değil** (`monitor.onFrame`; sıra numarası yok) | –                                  | –                                                      |
| `system.server.started` · `preferences.updated` · `draft.updated` · `runtime.*` · `skill.changed` · `agent.changed` · `environment.changed` | –                                                                         | yalnız sıra numarası                                  | –                                  | –                                                      |

Zarftaki `runId` iki ayrı şeydir: `agent.run.*`, `tool.*` ve `question.asked` içinde **ajan
çalıştırması**, `run.*` içinde **test koşusu**. Görünüm modelinin kapsamındaki `runId` her zaman test
koşusudur.

**FAZ 5 kimlikleri (çıkarım yok).** Zarf `testRunId`, `agentRunId`, `caseId`, `messageId` taşır;
görünüm modeli test koşusunu yalnız olayın söylediğinden bilir:

- `run.created` / `run.state` → `agentRunId` (koşuyu süren ajan çalıştırması); `run.step.updated`
  → `kind`, `tool`, `agentId` (adımın yüzeyi REST'e sorulmaz); `run.assertion.recorded` → `stepId`.
- `tool.*` ve `agent.run.*` → `testRunId`. En yeni sıra numarası kazanır; alanı hiç taşımayan
  (FAZ 5 öncesi) olay bir şey söylememiş sayılır. `run.start` çağrısının `tool.started` olayında
  `testRunId` null'dur, yeni koşunun kimliği `tool.completed` ile gelir.
- `testRunOf`: ajan çalıştırmasının olayları bir koşu adı verdiyse o; hiçbir şey söylemedilerse
  `agentRunId`'si bu çalıştırma olan tek koşu. "Konuşmada yaşayan tek koşu" çıkarımı KALDIRILDI:
  koşu adı vermeyen satır hiçbir koşunun listesine girmez.
- `[[run-login-fail]]` gibi akışta başarısız doğrulamanın ADIMI `succeeded` olur; başarısızlık
  odağı ve etkinlik satırı `run.assertion.recorded` (status `failed`) olayından kurulur.
- Konuşmasız koşuda `sessionId` null'dur; etkinlik `r:<testRunId>` kovasına yazılır.
- `run.frame` kalıcı değildir, sıra numarası son kalıcı olayınkini yineler; görünüm modeline
  girmez (yineleme ayıklamasının dışındadır).

## YAYINLANMAZ (eski taslaklar)

`task.received`, `task.classified`, `plan.created`, `step.started|completed|failed`,
`screenshot.captured`, `api.request`, `api.response`, `assertion.passed|failed`, `evidence.created`,
`user.input.required`, `approval.required`, `run.paused|resumed|cancelled|completed`,
`report.generated`. Sunucu bunları hiç yayınlamaz; reducer yok sayar (yalnız sıra numarası sayılır).

## Sıra, yineleme, boşluk

- **Yineleme:** sıra numarası daha önce alınmış olay atılır (aynı durum nesnesi döner). Sunucu
  kimlik ve sıra numarasını birlikte verir.
- **Sıra dışı:** her kayıt kendisini son yazan sıra numarasını (`stamp`) tutar, eski yazı yok
  sayılır; etkinlik satırları sıraya göre yerleştirilir. Aynı olaylar hangi sırayla gelirse gelsin
  aynı durum çıkar.
- **Boşluk:** teslim edilmeyen sıra aralığı `holes` içinde tutulur; açıkken `syncNeeded` doğrudur.
  Geç gelen olay boşluğunu kapatır. Kapanmayan boşlukta ekrandaki her kapsam önce olay
  günlüğünden okunur (`GET /api/event-log?scope=conversation|run&id&after`, sayfa başına 500, en çok
  20 sayfa; `replay` eylemi akış aralığını genişletmeden katlar), sonra REST'ten (`snapshot`).
  Günlük bütün kapsamlarda eksiksiz okunduysa `synced` `recovered` ile gelir ve etkinlikte boşluk
  işareti KALMAZ; `resyncRequired`, hata ya da sayfa sınırı aşımında yalnız REST onarır ve boşluğun
  yeri işaretlenir.
- **Yenileme / kapsamın ekrana gelmesi:** aynı günlük okuması `after=0` ile yapılır; etkinlik
  listesi sunucudan yeniden kurulur. Günlükten okunan olay canlı sayılmaz (`sourceSequence: null`).
- **Okunamayan olay** (yeni sunucunun türü): `monitor.onUnknownEvent` → `sequence`; boşluk sayılmaz.
- **Eşitleme yalnız okur:** `GET /api/conversations/:id/workspace`, `GET /api/test-runs`,
  `GET /api/test-runs/:id`, `…/steps`, `…/assertions?status=failed` ve `?status=error` (tek değer;
  iki ayrı istek), `GET /api/questions/:id`, `GET /api/event-log`.
  Yeniden bağlanma hiçbir test, araç ya da model çağrısı başlatmaz.

## Odak önceliği (`selectFocus`)

| Öncelik | Tür                           | Panel                            | Ne zaman aday                                                                                                                                                |
| ------- | ----------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 100     | `question`                    | `user_input_request`             | soru açıkken; birden çoksa ilk sorulan; sohbette sabitliyken (K-451, `questionsInChat`) aday değil; kartı süresinde gelmeyen (`releasedQuestions`) yine aday |
| 80      | `failed_assertion`            | `failure_analysis`               | bitmemiş koşuda, testi hâlâ açık olan başarısız doğrulama                                                                                                    |
| 60      | `ui_step` · `api_step`        | `live_browser` · `api_inspector` | bitmemiş koşunun süren adımı, yoksa son tarayıcı/HTTP adımı ya da araç çağrısı                                                                               |
| 50      | `skill_draft` · `agent_draft` | `skill_editor` · `agent_editor`  | taslak `draft` durumunda                                                                                                                                     |
| 40      | `plan` · `selection`          | `test_plan` · `task_selection`   | taslak `draft` durumunda                                                                                                                                     |
| 30      | `run_summary`                 | `run_summary`                    | kapsamın en yeni koşusu bittiğinde                                                                                                                           |

- 50, 40 ve 30 yalnız **bu turun haberi** ise adaydır (konuşmanın son kullanıcı iletisinden sonra
  yazıldıysa). Eski, kaydedilmemiş bir taslak yeni biten koşunun özetini örtmez.
- Taslak (50, 40) ayrıca kapsamın en yeni koşusundan **sonra** yazılmış olmalıdır: koşu sürerken
  başlangıcından, bittiyse bitişinden sonra. Aynı turda önce plan gönderip sonra koşuyu başlatan
  ajanın planı koşu başlayınca haber olmaktan çıkar; koşu bitince ekrana özet gelir, plan değil.
- Eşit öncelikte en yenisi kazanır.
- `runId` verilen kapsamda yalnız o koşunun kendi konuları adaydır; başka koşunun ya da konuşmanın
  olayı öneriyi değiştirmez. Yalnız konuşma verilirse bitmemiş en yeni koşu izlenir.
- `sourceSequence: null`: öneri canlı olaydan değil, REST'ten ya da olay günlüğünden (yenileme,
  konuşmayı yeniden açma).
