# Mimari

Yerel, tek kullanıcılı, tek süreçli modüler monolit. Bir Node süreci API'yi, WebSocket olay yolunu ve derlenmiş arayüzü sunar. Konuşmalar, olaylar ve çalışma anı kayıtları tek bir SQLite dosyasındadır; skill ve ajan tanımları diskte Markdown dosyalarıdır; test koşularının kanıt dosyaları disktedir. Aynı süreç test koşularını da yürütür: tarayıcıyı (Playwright, Chromium) ve hedef uygulamaya giden HTTP isteklerini sürer.

```
tarayıcı ──HTTP /api──▶ apps/server (Fastify) ──▶ SQLite (storage/studio.db)
        ◀──WS /api/events── olay yolu (sıra numaralı)
            ▲                       ├──▶ tanım dosyaları (library/, storage/skills, storage/agents)
            │                       ├──▶ kanıt dosyaları (storage/runs/<koşu>/)
            │                       └──▶ Chromium (Playwright) + HTTP ──▶ kayıtlı test ortamı
            └── iki taraf da packages/contracts şemalarıyla doğrular
```

## Paketler

| Paket                | Sorumluluk                                                                                                                                                                                  | Bağımlı olduğu |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| `packages/contracts` | Zod şemaları ve türler: durum modeli, olaylar, çalışma alanı, API, WebSocket, tanım, skill, ajan, seçim, plan, yürütme (`execution.ts`), rapor (`report.ts`), Jira (`jira.ts`) ve diğerleri | —              |
| `apps/server`        | HTTP API, olay yolu, veritabanı, sağlayıcılar, konuşma motoru, tanım deposu, skill motoru, ajan çalışma zamanı, yürütme motoru (tarayıcı, HTTP, kanıt), raporlar, Jira bağlayıcısı          | contracts      |
| `apps/web`           | Arayüz: tasarım sistemi, kabuk, Skill Mode, sohbet, Skill'ler, Ajanlar, çalışma alanı                                                                                                       | contracts      |
| `apps/mcp`           | İsteğe bağlı: Studio'nun REST API'sini uzaktan kullanım için saran MCP sunucusu (`apps/mcp/README.md`)                                                                                      | —              |

Kural: `apps/*` birbirini içe aktarmaz; ortak olan her şey `contracts` içindedir. Sağlayıcı katmanı, ajan çalışma zamanı ve skill motoru sunucunun içindedir; ayrı bir çekirdek paketi yoktur. Yerleşik kütüphane depo kökündeki `library/` dizinidir (paket değildir, salt okunur). Tarayıcı ve HTTP motorları `apps/server/src/execution/` altındadır. Denetimli hedef uygulama `tests/fixtures/target-app/` altındadır ve ürünün parçası değildir.

## Sunucu (`apps/server`)

- **Çalıştırma:** `node src/main.ts`. Node 26 TypeScript'i tip silerek çalıştırır; derleme adımı yoktur.
- **`config.ts`:** ortam değişkenleri Zod ile doğrulanır; geçersizse açıklayıcı hatayla çıkar. Geri döngü dışı adrese bağlanmak `STUDIO_ALLOW_REMOTE=1` ister. Başlıca ayarlar: `STUDIO_LIBRARY_DIR` (varsayılan `./library`), `STUDIO_MAX_AGENT_RUNS` (varsayılan 4, 1–32), `STUDIO_MAX_TEST_RUNS` (varsayılan 2), `STUDIO_RUN_RETENTION_DAYS` (varsayılan 30), `STUDIO_EVIDENCE_MAX_BYTES` (varsayılan 5 GB), `STUDIO_FRAME_EVENTS_PER_SECOND` (varsayılan 5, 1–30), `STUDIO_RUN_HOLD_LIMIT_MINUTES` (varsayılan 120; duraklatılmış / yanıt bekleyen koşunun üst süresi), `STUDIO_ALLOWED_HOSTS` (uzak kipte `Host` izin listesi). Bilgi modülü: `STUDIO_KNOWLEDGE_ENABLED` (varsayılan kapalı), `STUDIO_KNOWLEDGE_URL` (yalnız loopback kökü), `STUDIO_KNOWLEDGE_TIMEOUT_MS` (100–10 000, varsayılan 2000) ve diğer `STUDIO_KNOWLEDGE_*` ayarları (`docs/KNOWLEDGE.md`); `STUDIO_KNOWLEDGE_API_KEY` reddedilir (anahtar yalnız anahtarlıkta). Dış MCP: `STUDIO_MCP_CONNECTIONS_FILE` (dış MCP bağlantıları JSON dosyası, sırsız), `STUDIO_MCP_WITH_GUARDS` (varsayılan kapalı; korumalar açıkken de dış MCP). Tam liste ve sınırlar `config.ts` içindedir.
- **`app.ts`:** `buildApp()` dinlemeye başlamadan bir Fastify örneği kurar; testler bunu geçici veri diziniyle kullanır. `run.ts` içindeki `runServer()` yapılandırmayı okur, dinler ve yaşam döngüsünü yönetir (SIGINT/SIGTERM'de düzgün kapanış); `main.ts` yalnız onu çağırır.
- **Tek süreç:** `buildApp` veritabanını açmadan önce `<dataDir>/studio.lock` kilidini alır (`db/instance-lock.ts`; pid + belirteç, süreci ölmüş kilit devralınır). Aynı veri dizinindeki ikinci süreç `InstanceLockError` ile, veritabanına ve kurtarmaya dokunmadan çıkar. `runServer` port doluysa da veritabanını açmadan çıkar. Açılış kurtarması (`onReady`) yalnız kilidi tutan süreçte çalışır; kilit `onClose`'da ve süreç çıkışında bırakılır.
- **`errors.ts`:** tipli hata sınıfları ve tek hata işleyici. Her hata gövdesi `ApiError` biçimindedir ve istek kimliği taşır; bilinmeyen hata ayrıntı sızdırmaz.
- **`http/security.ts`:** güvenlik başlıkları, `Host` ve `Origin` denetimi. Durum değiştiren istekler ve WebSocket yükseltmesi yalnız geri döngü kökeninden kabul edilir (CSRF ve DNS yeniden bağlama savunması). Uzak kipte (`STUDIO_ALLOW_REMOTE=1`) `Host` yine izin listesindedir: geri döngü, joker olmayan `STUDIO_HOST` ve `STUDIO_ALLOWED_HOSTS` (joker adreste zorunlu).
- **Paylaşılan sunucu kipi:** `STUDIO_DEPLOYMENT=pod` ile Studio, kimlik doğrulayan bir ters vekilin arkasında çok kullanıcılı çalışır: her `/api` isteği vekilin kimlik başlığını taşımalıdır (`STUDIO_IDENTITY_HEADER`, varsayılan `x-forwarded-email`; isteğe bağlı `STUDIO_PROXY_SECRET`; `identity/`), model çağrıları kişinin kendi Claude jetonuyla gider (`identity/claude-accounts.ts`), gizli değerler anahtarlık yerine şifreli dosyada durabilir (`STUDIO_SECRET_STORE=file`, `STUDIO_SECRET_KEY`; `secrets/backend.ts`). Sunucuya yalnız o vekil üzerinden erişilebilmelidir. Örnek dağıtım tanımı: `deploy/pod.example.yaml`. Skill kipinin tarayıcısı kapta kendi korumalı alanını kuramıyorsa `--no-sandbox` ile açılır (`STUDIO_BROWSER_SANDBOX`, varsayılan `auto`: açılışta bir kez denenir, `execution/browser/sandbox.ts`); ortamların ağ vekili bu kipte yok sayılır. Yönetici anahtarı (`STUDIO_ADMINS`) iki dar kapı açar: `/api/admin/vault` kasaya yazar, `/api/admin/read` koşuları yalnız okur (`scripts/run-pull.ts`). Yönetici sayılmışsa ortam kasasına yalnız web'den girmiş yönetici yazar (K-427); başkasının koşuları kasayı kullanır. Başka bir uygulama, yöneticinin ürettiği `tests:run` anahtarı ve kişinin adıyla MCP sunucusu üzerinden test başlatabilir (`routes/external.ts`, `apps/mcp/src/external.ts`) ve `STUDIO_EMBED_ORIGINS`'te adı geçiyorsa Studio'nun sayfasını çerçevede gösterebilir (`apps/web/src/embed/`); ikisi: `docs/EXTERNAL-APPS.md`.
- **`db/`:** bağlantı (WAL, yabancı anahtarlar açık), göç yürütücü, Kysely şeması ve depo sınıfları.
- **`events/`:** `bus.ts` olaya kimlik, zaman ve artan sıra numarası verir, şemayla doğrular, kalıcı günlüğe (`events` tablosu) yazar ve halka arabellekte tutar. Sıra numarası sunucu yeniden başlasa da sürer. `ws.ts` bağlanana `hello` yollar, `resumeFrom` ile kaçan olayları önce arabellekten, yetmezse günlükten yeniden oynatır; akış parçalarını (`delta`) olay olmayan taşıma iletisi olarak yayar. `scope.ts` zarfın kesin kimliklerini (`testRunId`, `agentRunId`, `caseId`, `messageId`) tek yerde türetir; `channel.ts` bağlantı başına kalıcı olayları ve geçici kareleri ayrı şeritlerden gönderir. Günlükte beklenmeyen sıra numarası sayacı bir kez yeniden eşitler; işlenmiş değişikliğin olayı yazılamazsa istek başarısız sayılmaz, akış istemcileri düşürülüp yeniden eşitlemeye yönlendirilir. Sunucunun olay garantileri: `docs/EVENTS.md`.
- **`providers/`:** model çalışma zamanları (aşağıda).
- **`conversations/engine.ts`:** her model çağrısını yürüten tek yer (aşağıda).
- **`definitions/`, `skills/`, `agents/`:** tanım deposu, skill motoru, ajan çalışma zamanı (aşağıda: "Ajanlar ve skill'ler").
- **`execution/`:** yürütme motoru, tarayıcı motoru, HTTP motoru, kanıt deposu, ortam politikası, sır kasası (aşağıda: "Yürütme").
- **`reports/`:** koşum geçmişi, rapor, dışa aktarım, anlatım, yeniden koşu planı ve karşılaştırma (aşağıda: "Koşum geçmişi ve raporlar").
- **`mcp/`:** dış MCP bağlantıları. `service.ts` (kayıt, açılış dosyası `STUDIO_MCP_CONNECTIONS_FILE`, çalıştırma başına kapsam ve başlatma: `forRun` → `TurnProfile.externalMcp`), `secrets.ts` (değerler anahtar zincirinde), `launch.ts` (SDK `mcpServers` girdisi, `{{secret:AD}}`, `cwd` sarmalayıcısı, maske), `probe.ts` (`/test`: resmi MCP istemcisiyle araç listesi), `store.ts`. Sağlayıcı sunucuları turu başlatırken Playwright MCP ve Studio araçlarının yanına koyar; çağrılar dış araç olarak kaydedilir. Korumalar açıkken yalnız `STUDIO_MCP_WITH_GUARDS=1` ile.
- **`app-builds/`:** (`docs/APP-BUILDS.md`) Jira işinin mobil test build'i. `links.ts` (ham metinden Bitrise kimlikleri), `select.ts` (seçim kuralı, saf fonksiyon), `bitrise.ts` (salt okunur istemci), `resolve.ts` (ikisini birleştirir; indirmez), `download.ts` (indirme, bütünlük, önbellek), `apk.ts` (paket adını dosyadan okur), `adb.ts` (emülatöre ve USB telefonuna kurulum, doğrulama; `findAdb` canlı görüntüyle ortak), `store.ts` (`app_builds`), `service.ts` (akışın tamamı), `tool.ts` (`app.acquire`). Köprülü koşuda kurulum `adb.ts` ile değil, `device-bridge/`'in `buildDevice`'ı ile kişinin kendi cihazına yapılır; seçim, indirme ve kayıt aynıdır. Tanım dosyası yoksa araç hiçbir ajana sunulmaz.
- **`fixes/`** (`docs/EXTERNAL-APPS.md` §5): kalan testlerin bulgularını bir geliştirme ajanına verme ve düzeltmeyi yeniden test etme. `store.ts` (`fix_requests`; her geçiş tek koşullu UPDATE), `brief.ts` (raporlardan bulgu dosyası, saf fonksiyon), `coverage.ts` (kalan testlerin hangisi yeniden testte geçti, saf fonksiyon), `service.ts` (istek açma, ajanın bildirimi, yeniden testi başlatma, izleme ve karar). Ajana hiç bağlanmaz, Jira'ya yazmaz.
- **`slack/`** (`docs/SLACK.md`): Slack bağlantısı. `socket.ts` Socket Mode bağlantısını açar, her zarfı hemen onaylar ve kopunca yeniden kurar; `client.ts` Web API çağrılarını yapar (belirteç yalnız başlıkta, 429'da bekler); `service.ts` anmayı kişinin kendi sohbetine çevirir ve olay yolunu dinleyip başlığa durum, soru ve sonuç yazar; `format.ts` iletileri kurar; `store.ts` başlık, gönderim ve olay kayıtlarını tutar (göç 0034). Dışarıdan giriş yoktur; Slack'in olayları bu klasörden dışarı çıkmaz.
- **`sources/`** (`docs/SOURCES.md`): Jira işinin ekleri ve metnindeki Figma / Zeplin bağlantıları. `service.ts` bir işin kaynaklarını okur, koşunun çalışma dizinine yazar ve koşuya bağlar (`TestRun.sources`, göç 0035); `attachment.ts` eki türüne göre metne çevirir (`xlsx.ts`, `docx.ts`, `html.ts`, `sniff.ts`, `zip.ts`); `links.ts` bağlantıları tanır; `figma.ts` ve `zeplin.ts` salt okunur istemcilerdir (`design-http.ts`). Jira yalnız GET ile okunur; okunamayan kaynak koşuyu durdurmaz.
- **`jira/`:** Jira bağlayıcısı: bağlantı, salt okunur istemci, kriterler, maskeleme, içerik politikası, analiz, kaynak belgesi, koşu bağı, yerel hata taslağı ve korumalı yazma (aşağıda: "Jira").
- **`knowledge/`:** isteğe bağlı bilgi modülü (Hindsight); yalnız `STUDIO_KNOWLEDGE_ENABLED=1` ile kurulur. Ayrıntı: `docs/KNOWLEDGE.md`.
- **`orchestrator/`, `composition/`, `review/`, `workspace-view/`:** çok ajanlı çalışma: görev grafikleri ve zamanlayıcı, skill bileştirme, bağımsız QA incelemesi (inceleme motorun test sonuçlarını değiştirmez), çok ajanlı canlı görünüm ve çalışma alanı görünüm önerisi. Sözleşmeler: `packages/contracts/src/graph.ts`, `composition.ts`, `review.ts`.
- **`accounts/`:** test hesabı edinme; yalnız `STUDIO_ACCOUNT_ACQUISITION_FILE` bir tanım dosyası gösteriyorsa açıktır. **Deneysel:** özellik, salt okunur bir SQL sorgu sarmalayıcısının (`query.sh` + ortam dosyası) belirli bir sözleşmesine göre yazılmıştır; kendi veritabanı aracınıza uyarlamanız gerekir ve varsayılan olarak kapalıdır. Örnek tanım: `config/account-acquisition/example-shop.json`.
- **`routes/`:** her dosya bir uç grubudur; başlıcaları: `app-builds` (genel bakış, belirteç, erişim denemesi, seçim), `system` (sağlık, hazırlık, üst veri), `preferences`, `drafts`, `providers`, `conversations`, `skills`, `agents`, `agent-runs`, `workspace` (taslaklar, sorular, seçim, konuşmanın ajanı), `test-runs` (koşular, adımlar, doğrulamalar, kanıt, kare, denetimler, özet), `reports` (rapor, dışa aktarım, anlık görüntü, anlatım, yeniden koşu planı, karşılaştırma, liste süzgeç değerleri), `jira`, `environments`, `events` (kapsamlı olay günlüğü sayfası), `mcp-connections`, `knowledge`, `knowledge-gateway`, `graphs`, `compositions`, `reviews`, `workspace-view`, `skill-sessions`, `account-acquisitions`, `me`, `external` (dış uygulamanın anahtarı kimin, adını verdiği kişi var mı; yalnız MCP sunucusuna), `fixes` (düzeltme istekleri: kişinin ve geliştirme ajanının uçları), `slack` (bağlantı kartı: durum, belirteçler, izinli kişiler, uygulama bildirimi, deneme), `sources` (Figma / Zeplin belirteci ve erişim denemesi; skill kipinin `bin/kaynaklar` ucu).
- **`http/static.ts`:** `apps/web/dist` varsa arayüzü sunar; `/api` dışındaki yollar `index.html`'e düşer. `pnpm build` derlemeden sonra `http/precompress.ts` ile 1 KB'tan büyük metin dosyalarının `.br` / `.gz` kopyalarını yazar; statik sunucu `Accept-Encoding`'e göre onları verir (`preCompressed`).
- **`http/compress.ts`:** bellekteki (dize / Buffer) yanıt gövdesi sıkıştırılabilir türdeyse (JSON, metin, JS, SVG; `text/event-stream` hariç) ve 2 KB'tan büyükse `onSend`'de brotli (kalite 4) ya da gzip ile sıkıştırılır, `Vary: Accept-Encoding` eklenir. Akışlar (kanıt dosyaları, statik dosyalar) dokunulmadan gider.

### Veritabanı

Göçler `apps/server/migrations/NNNN_ad.sql` dosyalarıdır; açılışta sırayla, tek işlemde uygulanır. `schema_migrations` her göçün sağlama toplamını saklar. Uygulanmış bir dosya değişmişse ya da veritabanı kodun bildiğinden yeniyse sunucu açılmaz.

Temel tablolar (`0001_init.sql`): `app_metadata`, `preferences` (kapsam + anahtar → JSON), `composer_drafts`.

Konuşmalar (`0002_conversations.sql`):

| Tablo             | İçerik                                                                                                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `events`          | Ekleme-yalnız olay günlüğü; sıra numarası birincil anahtar. Açılışta son 50.000 olay kalır                                                                                                  |
| `conversations`   | Başlık, sağlayıcı, model, süren yanıtın kimliği (kilit), sağlayıcı oturum kimliği                                                                                                           |
| `messages`        | Sıra numaralı iletiler; parçalar JSON; durum, hata, kullanım (yanıtın toplamı: kendi turu + devredilen çalıştırmalar, ayrımı `delegated`, ajan başına `delegated.byAgent`), `superseded_at` |
| `client_requests` | Gönderim yinelenmezliği: `clientRequestId` → oluşan ileti kimlikleri                                                                                                                        |
| `provider_state`  | Sağlayıcı başına son başarılı model çağrısının zamanı                                                                                                                                       |

Ajanlar (`0004_agents.sql`): `conversations.agent_id`, `messages.agent_id`, `messages.agent_run_id` sütunları ve üç tablo. Skill ve ajan TANIMLARI burada değildir; diskteki dosyalardır.

| Tablo              | İçerik                                                                                                                                                                 |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent_runs`       | Her ajan çalıştırması: ajan ve revizyonu, görev, durum, verilen ve verilmeyen skill'ler, sunulan araçlar, araç çağrıları, çıktı, yapılandırılmış sonuç, hata, kullanım |
| `workspace_drafts` | Konuşmanın kaydedilmemiş çalışması: skill, ajan, plan, seçim. İçerik, önceki içerik, temel revizyon, doğrulama sonucu, durum, yineleme, yazan ileti                    |
| `agent_questions`  | `user.ask` soruları: sorular, durum (açık, yanıtlandı, kapatıldı), yanıt iletisi                                                                                       |

Kimlik bilgisi hiçbir tabloda yoktur; API anahtarı yalnız işletim sistemi anahtar zincirindedir.

Test koşuları (`0005_test_runs.sql`): yedi tablo ve `agent_questions.test_run_id` sütunu. Kanıt dosyasının kendisi diskte durur; sırlar hiçbir tabloda yoktur.

| Tablo              | İçerik                                                                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `environments`     | Test ortamları: ad, `baseUrl`, ek kökenler, tür (`local`, `test`, `staging`, `production`), yazma izni                                      |
| `test_runs`        | Koşu: konuşma, görev, ajanlar, skill'ler ve revizyonları, ortam, tarayıcı ayarı, tavanlar, durum ve nedeni, sonuç, özet, başlangıç ve bitiş |
| `test_cases`       | Test: başlık, tür, teknik, gereksinim, beklenen, sonuç ve gerekçesi, yan etki bayrağı, yeniden doğrulama sonucu, kusur kaydı                |
| `run_steps`        | Adım: araç, başlık, durum, süre, maskelenmiş kayıtlı eylem (`RecordedAction`), hata                                                         |
| `assertions`       | Doğrulama: tür, açıklama, beklenen, gerçekleşen, durum, kaynak (deterministik ya da `ai_judgement`), kanıt başvurusu, başarısızlık nedeni   |
| `evidence`         | Kanıt üst verisi: tür, koşu, adım, ajan, yol, boyut, sha256, `sensitive`, `missing`                                                         |
| `run_instructions` | Koşu sürerken kullanıcının verdiği talimatlar ve iletilme durumu                                                                            |

Sütun adları özet içindir; kesin tanım göç dosyasındadır.

Olay kapsamları ve taslak sürümleri: `0006_event_scopes.sql` (`events.test_run_id`, `events.agent_run_id` sütunları ve kapsam dizinleri; `question_answers`: soru başına yinelenmezlik anahtarı, yanıt parmak izi ve oluşan iletiler), `0007_draft_revisions.sql` (`workspace_draft_revisions`: içeriği değiştiren her taslak yazımı, taslak başına en yeni 20 sürüm). Çalışma alanı tercihleri ayrı tablo değildir: `preferences` içinde `workspace:<konuşma kimliği>` kapsamıdır.

Koşum geçmişi (`0008_run_history.sql`): `test_runs.jira_key` (koşu bir Jira kaydına bağlı değilse NULL), `test_cases.scenario_id` ve `test_cases.requirement_ids_json` sütunları; altı tablo; değişmezlik tetikleyicileri; koşu listesi dizinleri (başlangıç anı, durum, sonuç, ortam, Jira, kaynak koşu, kaynak test). Rapor tablo değildir: her okumada kayıtlardan kurulur (bitmiş koşu için bellekte önbellek).

| Tablo                 | İçerik                                                                                                                                                                                                                                                     |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run_snapshots`       | Koşu başındaki değişmez kayıt: görev ve ad (maskeli), ortam, tarayıcı, tavanlar, sağlayıcı ve model, koşunun kendi planı (`at_start` / `at_finish`), kaynak koşu. Koşu bitince kilitlenir. Satır yoksa kayıt yazılamamıştır ya da koşu bu tablodan eskidir |
| `run_definitions`     | Koşuda kullanılan ajan ve skill sürümleri: revizyon, `sha256`, boyut, destek dosyaları; `recorded = 0` içeriğin saklanmadığını söyler                                                                                                                      |
| `definition_blobs`    | `SKILL.md`, `AGENT.md` ve destek dosyalarının içeriği, içerik özetine göre tekil; değişmez                                                                                                                                                                 |
| `case_result_history` | Test sonucunun her değişikliği (kapanış, yeniden doğrulama, geri çekme, hata kaydı); `test_cases` üzerindeki tetikleyici yazar, motorun yolundan bağımsız; değişmez                                                                                        |
| `run_narratives`      | Claude anlatımı: durum, ifadeler ve başvurular, sağlayıcı, model, modelin gördüğü özetin karması; rapordan ayrı                                                                                                                                            |
| `run_search`          | Koşu listesi araması için Türkçe harfleri katlanmış metin (koşu adı, görev, test adları); sunucu yazar                                                                                                                                                     |

Tetikleyiciler ayrıca `assertions` kaydını bir kez yazılır kılar, `evidence` kaydında yalnız `missing` değişebilir.

Jira: `0009_jira.sql` (yedi tablo, aşağıda), `0010_jira_scoped_token.sql` (`jira_connections` kapsamlı belirteç ve `cloud_id` için yeniden kurulur), `0011_jira_updated_prompt.sql` (`jira_connections.content_policy`, `extra_fields_json`; `jira_issue_reads.issue_id`, `source_id` ve dizin), `0012_jira_question_answers.sql` (açık soruların kullanıcı yanıtı), `0013_jira_answer_supersede.sql` (anahtar taşıyan ileti, `superseded_at`, soru başına tek geçerli yanıt kısmi tekil dizinle). Belirteç ve e-posta hiçbir tabloda yoktur; yalnız anahtarlıktadır. Jira metni tablolara maskelenmiş olarak yazılır.

| Tablo                     | İçerik                                                                                                                                                                                                           |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `jira_connections`        | Site, kurulum, kimlik yöntemi, `cloud_id` (kapsamlı belirteç), hesap etiketi, durum ve son başarılı denetim, kriter alanı eşlemesi, `writes`, içerik politikası, izinli ek alanlar                               |
| `jira_issue_reads`        | Her okuma ayrı satır: maskelenmiş okuma JSON'u (kayıt, kriterler, açık sorular), içerik özeti, Jira `updated`, önceki okuma, `issue_id`, `source_id`; fark ve yeniden okuma için                                 |
| `jira_conversation_focus` | Konuşmanın odak kaydı (son okuma)                                                                                                                                                                                |
| `jira_proposals`          | Ajanın konuşmaya bağlı `ai_suggested` / `assumption` kriterleri ve açık soruları (`question`)                                                                                                                    |
| `jira_run_links`          | Koşu ↔ kayıt; okumanın değişmez kopyası (`snapshot_json`) ve kriterleri; `test_runs.jira_key` aynı anda dolar                                                                                                    |
| `jira_defect_drafts`      | Yerel hata taslağı (`draft_json`: başlık, ortam, ön koşullar, adımlar, beklenen, gerçek, kanıt kimlikleri), içerik özeti, durum (`draft`, `cancelled`, `published`)                                              |
| `jira_write_approvals`    | Hedefi (köken, işlem, kayıt ya da proje + tür) ve içerik özetini bağlayan tek kullanımlık yazma onayı; durum (`approved`, `executing`, `ambiguous`, `consumed`, `invalidated`, `failed`), yinelenmezlik anahtarı |
| `jira_question_answers`   | Açık sorunun kullanıcı yanıtı (konuşma + bağlantı + kayıt + soru), taşıyan iletinin kimliği (anahtar), `client_request_id`, `superseded_at` (ileti düzenlenince; soru başına tek geçerli yanıt)                  |

Proje tablosu yoktur: proje erişimi Jira'dan istek üzerine okunur (`GET /api/jira/connections/:id/projects`), saklanmaz.

Dış MCP (`0023_mcp_connections.sql`): `mcp_connections` (benzersiz `name`, bağlantının tanımı `definition_json` — komut, argümanlar, adres, gizli olmayan ortam/başlık, gizli girdi ADLARI, kapsam, araç süzgeci —, `origin` `api` | `file`). Sır değerleri tabloda değil, anahtar zincirindedir.

Sonraki göçler burada tablo tablo anlatılmaz; kesin tanım dosyalardadır: `0014_knowledge.sql`, `0015_knowledge_gateway.sql` (bilgi modülü), `0016_task_graph.sql`, `0019_test_run_graph.sql`, `0026_graph_criteria.sql` (görev grafikleri), `0017_composition.sql` (skill bileştirme), `0018_review.sql` (bağımsız inceleme), `0020_environment_proxy.sql`, `0021_environment_auth_origins.sql` (ortam ağ vekili ve kimlik kökenleri), `0022_verdict_source.sql`, `0024_account_acquisitions.sql`, `0025_users.sql`.

Mobil build (`0033_app_builds.sql`, K-407): `app_builds` (her `app.acquire` çağrısı bir satır: iş, uygulama, build, artifact, sürüm, dal, commit, sha256, cihaz, durum, sonuç kodu, konuşma ve ajan çalıştırması) ve `test_runs.app_builds_json` (koşunun kendi doğrulanmış kurulumu). Belirteç ve indirme adresi yazılmaz.

Düzeltme istekleri (`0036_fix_requests.sql`, K-446): `fix_requests` (koşu, sohbet, sahibi, Jira işi, durum, kalan testlerin adları, kişinin notu, ajanın son cümlesi, PR adresleri, yeniden testin koşusu ve kararı). Bir Jira işinin bitmemiş tek satırı olur (benzersiz dizin). Bulguların kendisi yazılmaz; e-posta ve belirteç yoktur. `0037_external_door.sql`: isteği alan anahtarın kimliği (anahtarın kendisi değil), bulguları taşınan koşular ve `users.signed_in_at` (kişinin kendi son girişi).

### API

Tümü `/api` altında. İstek ve yanıt şemaları `packages/contracts/src/api.ts` içindedir.

| Uç                                                                        | İş                                                                                                                                                                   |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/health`                                                         | Süreç ayakta mı (veritabanına dokunmaz)                                                                                                                              |
| `GET /api/ready`                                                          | Veritabanı ve şema hazır mı; değilse 503                                                                                                                             |
| `GET /api/meta`                                                           | Sürüm, şema sürümü, kurulum kimliği                                                                                                                                  |
| `GET/PUT/DELETE /api/preferences/:scope[/:key]`                           | Tercihler; bilinen anahtarlar şemayla doğrulanır. Kapsam `app`, `workspace` ya da `workspace:<konuşma>` (`layout`, `followMode`, `pinnedPanel`, `watchedAgentRunId`) |
| `GET/DELETE /api/workspace-layouts`                                       | Kayıtlı çalışma alanı düzenlerinin sayımı ve hepsinin silinmesi (kullanıcı düzeni + her konuşmanın `layout`, `followMode`, `pinnedPanel`); Ayarlar › Düzeni sıfırla  |
| `GET/PUT/DELETE /api/drafts/:id`                                          | Oluşturucu taslakları                                                                                                                                                |
| `WS /api/events`                                                          | Olay akışı; `?resumeFrom=<sıra>`                                                                                                                                     |
| `GET /api/event-log?scope=conversation\|run\|agentRun&id&after&limit`     | Kalıcı olay günlüğü, kapsama göre sayfalı; yalnız okur                                                                                                               |
| `GET /api/providers`                                                      | Sağlayıcıların gerçek durumu                                                                                                                                         |
| `POST /api/providers/:kind/check`                                         | Yeniden denetle (model çağrısı yok)                                                                                                                                  |
| `POST /api/providers/:kind/test`                                          | Gerçek model çağrısıyla bağlantı testi                                                                                                                               |
| `PUT/DELETE /api/providers/anthropic-api/credential`                      | API anahtarını anahtar zincirine yaz / sil                                                                                                                           |
| `GET/POST /api/conversations`                                             | Listele (imleçli) / aç ve ilk iletiyi gönder                                                                                                                         |
| `GET/PATCH/DELETE /api/conversations/:id`                                 | Oku / ad, arşiv, model / sil                                                                                                                                         |
| `GET/POST /api/conversations/:id/messages`                                | Eski iletiler / yeni ileti (202)                                                                                                                                     |
| `POST …/messages/:mid/retry` · `…/edit`                                   | Yeniden dene / düzenleyip yeniden gönder                                                                                                                             |
| `POST /api/conversations/:id/cancel`                                      | Süren yanıtı durdur                                                                                                                                                  |
| `GET /api/conversations/:id/outcome`                                      | Konuşmanın son test isteğinin sonucu, açtığı bütün koşularla                                                                                                         |
| `GET /api/conversations/:id/workspace`                                    | Konuşmanın taslakları, soruları, çalıştırmaları                                                                                                                      |
| `PUT /api/conversations/:id/agent`                                        | Konuşmanın ajanını değiştir (yanıt sürerken 409)                                                                                                                     |
| `GET/POST /api/skills` · `GET/PUT/DELETE /api/skills/:name`               | Listele / oluştur · oku / yeni revizyon / sil                                                                                                                        |
| `POST /api/skills/validate` · `preview-edit` · `import`                   | Kaydetmeden doğrula · düzenleyici işlemini önizle · içe aktar                                                                                                        |
| `POST /api/skills/:name/duplicate` · `archive` · `rollback`               | Çoğalt · arşivle / geri al · eski revizyona dön                                                                                                                      |
| `GET /api/skills/:name/revisions/:n` · `diff` · `file` · `export`         | Revizyon içeriği · fark · başvuru dosyası (yalnız metin) · paket                                                                                                     |
| `GET /api/tools`                                                          | Araç kataloğu                                                                                                                                                        |
| `GET/POST /api/agents` · `GET/PUT/DELETE /api/agents/:id`                 | Listele (araçlar ve varsayılan ajanla) / oluştur · oku / yeni revizyon / sil                                                                                         |
| `POST /api/agents/validate` · `preview`                                   | Kaydetmeden doğrula · yapılandırılmış tanımdan `AGENT.md` önizle                                                                                                     |
| `POST /api/agents/:id/duplicate` · `status` · `rollback` · `PUT …/skills` | Çoğalt · etkin / devre dışı / arşiv · eski revizyona dön · skill ata                                                                                                 |
| `GET /api/agents/:id/revisions/:n` · `diff`                               | Revizyon içeriği · fark                                                                                                                                              |
| `POST/GET /api/agents/:id/runs`                                           | Çalıştırma başlat (gerçek model çağrısı, 202) / geçmiş                                                                                                               |
| `GET /api/agent-runs[/:id]` · `POST …/:id/cancel`                         | Çalıştırmalar · durdur                                                                                                                                               |
| `POST /api/orchestration/select`                                          | Görev için ajan ve skill seç (gerçek model çağrısı; hiçbir şey çalıştırmaz)                                                                                          |
| `GET/PUT /api/workspace-drafts/:id` · `POST …/save` · `discard`           | Taslağı oku / elle düzenle · kalıcı kaydet · at                                                                                                                      |
| `GET /api/workspace-drafts/:id/revisions`                                 | Taslağın sürüm geçmişi                                                                                                                                               |
| `GET /api/questions/:id` · `POST …/answer` · `POST …/dismiss`             | Soruyu oku · yanıtla (gizli girdi ve ortam onayı dahil; `clientRequestId` ile tam bir kez) · yanıtsız kapat                                                          |
| `GET/POST /api/environments` · `PUT/DELETE /api/environments/:id`         | Test ortamları: listele / kaydet · güncelle / sil                                                                                                                    |
| `GET/POST /api/mcp-connections` · `GET/PUT/DELETE …/:id`                  | Dış MCP bağlantıları; liste yanıtında `policy` (bağlantılar şu an ajanlara veriliyor mu)                                                                             |
| `PUT/DELETE /api/mcp-connections/:id/secrets/:name` · `POST …/:id/test`   | Gizli girdi (204, yalnız yazılır; değer anahtar zincirinde) · sunucuyu başlat, araçlarını listele, durdur                                                            |
| `GET /api/test-runs` · `GET /api/test-runs/:id`                           | Koşular (`TestRunListQuery` ile arama, süzgeç, imleç, `includeTotal`) · koşunun ayrıntısı (testler, sayılar, son karenin zamanı, ayrılıyorsa isteğin sonucu)         |
| `GET /api/test-runs/facets`                                               | Koşularda geçen ortam, ajan, skill ve sayıları                                                                                                                       |
| `GET /api/test-runs/:id/steps` · `assertions` · `evidence`                | Adımlar · doğrulamalar · kanıt üst verisi (`after`, `limit` ile sayfalı)                                                                                             |
| `GET /api/test-runs/:id/summary`                                          | Sunucuda türetilen koşu özeti (`RunSummary`)                                                                                                                         |
| `GET /api/test-runs/:id/frame`                                            | Son canlı kare (JPEG, yalnız bellekte; `x-frame-sensitive` başlığı; cihaz görüntüsünde `x-frame-platform`: `android` / `ios`)                                        |
| `POST /api/test-runs/:id/pause` · `resume` · `stop`                       | Duraklat · devam ettir · durdur (uygulanamazsa 409)                                                                                                                  |
| `POST /api/test-runs/:id/rerun`                                           | Kayıtlı adımları modelsiz yürüten yeni koşu (202; `scope`, `caseIds`, `allowSideEffects`, `onMissingVersion`; yanıtta `RerunPlan`)                                   |
| `GET /api/test-runs/:id/rerun-plan`                                       | Yeniden koşunun ne yapacağı, başlatmadan: test başına öngörü, kayıtlı sürümlerin durumu, yan etki izni                                                               |
| `GET /api/test-runs/:id/report` · `report.json` · `report.html`           | Kayıtlardan kurulan rapor · temizlenmiş JSON · tek dosyalık HTML (`?download=1` ile ek)                                                                              |
| `GET /api/test-runs/:id/snapshot` · `…/snapshot/definitions/:kind/:name`  | Koşunun anlık görüntüsü · kayıtlı tanımın tam metni                                                                                                                  |
| `GET/POST /api/test-runs/:id/report/narrative`                            | Claude anlatımı: durum (her zaman 200) · üret (202; sağlayıcı yoksa 200 `provider_unavailable`; koşu bitmediyse 409)                                                 |
| `GET /api/test-runs/:a/compare/:b`                                        | İki koşunun test test karşılaştırması                                                                                                                                |
| `POST /api/test-runs/:id/cases/:caseId/retract`                           | Yanlış kurulmuş testin başarısızlığını gerekçeyle geri çek                                                                                                           |
| `GET/POST /api/test-runs/:id/instructions`                                | Koşu sürerken kullanıcı talimatları                                                                                                                                  |
| `GET /api/evidence/:id` · `GET /api/evidence/:id/content`                 | Kanıt üst verisi · içerik (eksik dosya için 410; `offset`, `limit` ile metin dilimi)                                                                                 |
| `GET /api/app-builds` · `POST …/test` · `POST …/resolve`                  | Mobil build: ayar, tanımlı uygulamalar ve son kayıtlar · belirtecin erişimini dene · işin build'ini seç (indirmez)                                                   |
| `PUT/DELETE /api/app-builds/token`                                        | Bitrise belirtecini güvenli depoya yaz / sil; değeri dönmez                                                                                                          |

Konuşma açma ve ileti gönderme istekleri iki isteğe bağlı alan alır: `agentId` (verilmezse varsayılan ajan, `null` ise ajansız sohbet) ve `questionId` (ileti bir `user.ask` sorusunun yanıtıdır).

Tablo başlıca uçları verir; Jira uçları aşağıda "Jira" bölümündedir, kalanı (bilgi modülü, görev grafikleri, bileştirme, inceleme, skill oturumları, hesap edinme) `apps/server/src/routes/` altındaki dosyalardadır.

### Sağlayıcı katmanı (`providers/`)

Arayüz `AIProvider`'dır (`types.ts`); uygulamaları `ClaudeCodeProvider` ve `AnthropicApiProvider`, kayıt `ProviderRegistry`. `RuntimeEvent` ve `ProviderCapabilities` aynı dosyadadır; sağlık durumu arayüze `ProviderStatus` olarak gider; iptal `AbortSignal` ile yapılır; sağlayıcının kendi oturum kimliği `conversations.provider_session_id` alanında durur.

| Yetenek                                   | Karşılığı                                                  |
| ----------------------------------------- | ---------------------------------------------------------- |
| discover, connect, listCapabilities       | `discover()` (model çağrısı yok) ve `capabilities()`       |
| healthCheck                               | `ProviderRegistry.test()`: gerçek, küçük bir model çağrısı |
| startSession, sendMessage, stream, resume | `stream(TurnInput)`: tek akış; oturum bilgisi girdide      |
| cancel                                    | `TurnInput.signal`                                         |
| dispose                                   | `dispose()`                                                |

- **`ClaudeCodeProvider` (birincil):** bu makinede kurulu Claude Code'u resmî Agent SDK (`@anthropic-ai/claude-agent-sdk`) ile sürer; Claude Code hangi girişle çalışıyorsa onu kullanır. Studio kimlik bilgisini okumaz, kopyalamaz, saklamaz; yalnız `claude` sürecini başlatır. Ortamdaki `ANTHROPIC_API_KEY` alt sürece geçirilmez (abonelik kullanımı sessizce ücretli kullanıma dönmesin). Sohbet oturumunda araç, MCP sunucusu, kullanıcı ya da proje ayarı, kanca ve `CLAUDE.md` yüklenmez; çalışma dizini `storage/workspaces/chat`'tir. Böylece kullanıcının başka Claude Code oturumlarına ve dosyalarına dokunulmaz.
- **`AnthropicApiProvider` (ikincil):** kullanıcının kendi API anahtarıyla Messages API. Durumsuzdur; her çağrıda Studio'nun sakladığı geçmiş gönderilir.
- **`ProviderRegistry`:** her sağlayıcı için yalnız gözlenen durumu tutar (keşif, gerçek çağrı, gerçek hata). Durum değişince `runtime.connected | disconnected | rate_limited` yayınlar.
- **Ajan profili (`TurnProfile`):** bir tur profil taşıyorsa `ClaudeCodeProvider` sohbet ayarlarının üstüne ajanın sistem istemini, süreç içi MCP sunucusunu (`mcp__studio__<ad>`; yalnız o çalıştırmanın araçları), izin kapısını (`canUseTool`), tur sınırını ve istenmişse yapılandırılmış çıktı şemasını koyar. Claude Code'un kendi araçları kapalı kalır (`tools: []`). Kapının reddettiği çağrı `denied` olarak bildirilir ve çalıştırılmaz. Şemadaki `$schema` alanı gönderimden önce çıkarılır (`cliSchema`). `AnthropicApiProvider` araç kullanımı bildirmez (`toolUse: false`); araç isteyen ajan orada başlatılmaz.
- **`redact.ts`:** sağlayıcıdan gelen hata metni saklanmadan, loglanmadan ve gösterilmeden önce anahtar, belirteç, e-posta ve ev dizininden arındırılır.

### Konuşma motoru (`conversations/engine.ts`)

- **Tek yanıt kuralı:** konuşmada süren yanıt varken yeni gönderim 409 `conversation_busy` alır. Kilit `conversations.active_message_id`'dir ve kullanıcı iletisiyle aynı SQLite işleminde alınır.
- **Yinelenmezlik:** her gönderim `clientRequestId` taşır; aynı anahtarla gelen istek ilk sonucun kimliklerini döner, ikinci model çağrısı başlamaz.
- **Akış:** sağlayıcıdan gelen metin bellekte birikir, 50 ms'de bir `delta` taşıma iletisiyle yayılır, saniyede bir veritabanına yazılır. Kalıcı iz `message.started` ile bitiş olayıdır (`completed | failed | cancelled`).
- **Oturum:** sağlayıcı kendi oturumunu sürdürebiliyorsa (Claude Code) o kullanılır. Oturum bulunamazsa bağlam saklı geçmişten yeniden kurulur ve `session.resumed {mode: 'reconstructed'}` yayınlanır.
- **Yeniden deneme ve düzenleme:** dal yoktur. Eski iletiler `superseded_at` alır; sağlayıcı oturumu ilgili noktaya geri sarılır (`resumeSessionAt`), geri sarma noktası yoksa bağlam geçmişten kurulur. Geçersiz kalan yanıtların açık soruları yeni yanıt başlamadan kapatılır (`dismissed`) ve bu sorulardan birini bekleyen koşu "Soruyu soran yanıt … geçersiz kaldı; koşu durduruldu." gerekçesiyle `cancelled` kapanır. Taslaklar (plan, skill, Jira önerisi) dokunulmadan kalır.
- **Zaman aşımı:** ilk olay 120 sn, olaylar arası 300 sn, toplam 30 dk. Açık bir araç çağrısı varken olaylar arası süre sayılmaz; toplam sınır geçerlidir. Ajanlı turda ajanın kendi süre sınırı da uygulanır. Turun sürdüğü koşu `paused` ya da `waiting_for_input` iken toplam sınır ve ajanın sınırı durur (`agents/clock-holds.ts`; yürütme motoru kök ajan çalıştırmasının saatini tutar, devredilen çalıştırmalar da aynı kökü izler). Hata metni dolan sınırı adlandırır: "Ajan süre sınırını aştı", "Yanıt süre sınırını aştı" ya da (yalnız sessizlikte) "Sağlayıcı zamanında yanıt vermedi".
- **Ajanlı tur:** konuşmanın ajanı varsa tur bir ajan çalıştırmasıdır: motor çalışma zamanından denetlenmiş ajanı ve profili alır (`prepare`, `begin`), sağlayıcı olaylarını çalıştırma kaydına da işler, araçların ürettiği parçaları (taslak başvurusu, soru, ajan çalıştırması, devir) asistan iletisine ekler. `conversation.handoff` yanıt tamamlanınca uygulanır; konuşmanın ajanı değişir ve sağlayıcı oturumu bırakılır. Ajansız konuşma araçsız sohbettir.
- **Konuşma silme:** önce konuşmanın canlı koşuları (bekleyen ve duraklatılmış dahil) "Konuşma silindi" nedeniyle `cancelled` kapanır ve park edilmiş sırları düşer, sonra süren yanıt durdurulur, sonra konuşma silinir.
- **Kapanış ve çökme:** düzgün kapanışta süren yanıtlar durdurulur ve `interrupted` olarak kaydedilir. Çökme sonrası açılışta `streaming` kalan iletiler `interrupted` yapılır, kilit açılır. Aynısı ajan çalıştırmaları için geçerlidir: kapanışta önce çalışma zamanı haberdar edilir (`beginShutdown`), böylece durdurulan yanıtın devrettiği çalıştırma "kullanıcı iptal etti" değil `interrupted` yazılır; açılışta `running` kalan çalıştırmalar `interrupted` yapılır. Kapanış tek bütçeye sığar (`shutdown.ts`): 15 sn içinde yanıtlar ve ajan çalıştırmaları birlikte durdurulur (bekleme bütçenin %30'u), koşular kapatılır (kalan süre eksi %25 pay; dolarsa tarayıcı motoru kapatılır, bekleyen iz kaydı / bağlam kapanışı döner ve koşular 1,5 sn içinde "Sunucu kapandı" gerekçesiyle yazılır), anlatım üretimleri ve sağlayıcılar kalan süreyle sınırlı beklenir. `runServer` ancak 18 sn'de zorla çıkar. Yakalanmamış ret (`unhandledRejection`) de aynı düzgün kapanışı çıkış kodu 1 ile dener.

## Ajanlar ve skill'ler

Ayrıntı ve dosya biçimleri: `docs/SKILLS.md`, `docs/AGENTS.md`.

```
library/skills|agents/<ad>/            yerleşik tanımlar (salt okunur, git'te)
<veri dizini>/skills|agents/<ad>/      kullanıcı tanımları, yerleşiklerin kullanıcı kopyaları
  SKILL.md | AGENT.md                  geçerli içerik
  .studio/index.json, revisions/       revizyon dizini ve değişmez kopyalar

DefinitionStore ──▶ SkillService ──(SkillPort)──▶ AgentService, DraftService
                                                   AgentRuntime ──▶ sağlayıcı (TurnProfile)
                                                   Orchestrator ──▶ AgentRuntime
ConversationEngine ──(AgentTurns)──▶ AgentRuntime
```

| Modül                     | Sorumluluk                                                                                                                                                                                                                                                                             |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `definitions/store.ts`    | `DefinitionStore`: `SKILL.md` ve `AGENT.md` için ortak, revizyonlu dosya deposu. Yerleşik dizin hiç yazılmaz; kullanıcı dizini yerleşiği gölgeler. Atomik yazma, iyimser eşzamanlılık (`baseRevision`), yol ve simgesel bağ denetimi, boyut sınırları. Eşzamanlıdır ve olay yayınlamaz |
| `definitions/diff.ts`     | İki revizyon arasında satır tabanlı fark (`DefinitionDiff`)                                                                                                                                                                                                                            |
| `definitions/errors.ts`   | 409 çakışma türleri (`kind`), 400 geçersiz tanım ve geçersiz yol hataları                                                                                                                                                                                                              |
| `skills/parse.ts`         | `SKILL.md` ayrıştırıcı: ön bilgi, bölümler, iş akışı adımları, bağlar. Bozuk dosyada istisna değil sorun listesi üretir                                                                                                                                                                |
| `skills/validate.ts`      | Doğrulama kuralları (hata ve uyarı kodları)                                                                                                                                                                                                                                            |
| `skills/edit.ts`          | Görsel düzenleyicinin işlemleri (`SkillEditOp`): metne yerinde uygulanır; tanınmayan anahtar, yorum ve bölüm korunur                                                                                                                                                                   |
| `skills/bundle.ts`        | İçe ve dışa aktarma paketi: dosya sayısı ve boyut sınırları                                                                                                                                                                                                                            |
| `skills/service.ts`       | `SkillService`: listeleme, oluşturma, güncelleme, çoğaltma, arşiv, geri dönüş, içe aktarma (ad ve sürüm çakışması), dışa aktarma, güvenli dosya okuma                                                                                                                                  |
| `agents/agent-file.ts`    | `AGENT.md` ↔ `AgentDefinition`; yazma YAML belgesi üzerinden, böylece yorum ve bilinmeyen anahtar korunur                                                                                                                                                                              |
| `agents/catalog.ts`       | `AgentService`: ajan kataloğu, doğrulama, önizleme, kayıt, durum, skill atama, geri dönüş                                                                                                                                                                                              |
| `agents/tool-catalog.ts`  | Kapalı araç kataloğu; yürütme araçlarının motor bağlıyken var sayılması; yalnız sohbette kullanılabilen ve devredilen çalıştırmaya sunulmayan araç listeleri                                                                                                                           |
| `agents/tools.ts`         | Araç uygulamaları (`skill.*`, `agent.*`, `conversation.handoff`, `plan.submit`, `user.ask`). Beklenen hata istisna değil, modelin okuduğu hata sonucudur                                                                                                                               |
| `agents/prompt.ts`        | Sistem istemi: platform kuralları; rol ve yönerge; çıktı beklentisi; skill'lerin tam metni; sunulan ve sunulmayan araçlar                                                                                                                                                              |
| `agents/runtime.ts`       | `AgentRuntime`: ajanı denetler, çalıştırmayı kaydeder, bağımsız ve devredilen çalıştırmaları sürer (geçici oturum, geçmişsiz), eşzamanlılık tavanını ve soruları yönetir                                                                                                               |
| `agents/drafts.ts`        | `DraftService`: taslak yazma, elle düzenleme, atma, kalıcı kayıt. Ajan araçları ve REST uçları aynı kurallardan geçer                                                                                                                                                                  |
| `agents/orchestration.ts` | `Orchestrator`: sinyaller, yapılandırılmış seçim çağrısı, katalog denetimi, tek onarım                                                                                                                                                                                                 |
| `agents/ports.ts`         | Modüller arası arayüzler: `SkillPort` (ajan tarafı skill motorunu yalnız bununla görür), `AgentTurns` (konuşma motoru çalışma zamanını yalnız bununla görür), `ToolSink`                                                                                                               |

Akış, sohbetten skill yazımı örneğiyle:

1. Kullanıcı `skill-architect` ile konuşur. Motor ajanı denetler ve bir çalıştırma başlatır; sistem istemine ajan tanımı ve atanmış skill'lerin tam metni girer.
2. Model `mcp__studio__skill_draft` aracını çağırır. İzin kapısı aracı tanır; araç sunucu sürecinde çalışır, taslağı `workspace_drafts` içine yazar, doğrular ve sonucu modele döndürür. Kayıtlı dosyaya dokunulmaz.
3. `workspace.draft.updated` yayınlanır; asistan iletisine `draft_ref` parçası eklenir. Arayüz taslağın panelini açar (taslak başına bir kez).
4. Sonraki ileti aynı taslağı günceller (yineleme artar, önceki içerik fark için saklanır).
5. Kullanıcı kaydetmeyi isterse model `skill_save` çağırır ya da kullanıcı panelden kaydeder. Modelin kaydı, sunucunun sakladığı kullanıcı onayını ister (bu turun kullanıcı iletisinde kayıt isteği ya da `user.ask` kayıt onayı sorusunda seçilen "Kaydet"; sunucu seçimi `approval.decision` olarak saklar ve kapı yalnız onu okur). Kayıt geçersiz içeriği, bayat revizyonu ve ad çakışmasını reddeder; başarılıysa `DefinitionStore` yeni revizyonu atomik yazar ve `skill.changed` yayınlanır.

Olaylar: `skill.changed`, `agent.changed`, `agent.run.started | completed | failed | cancelled`, `tool.started | completed | failed | denied`, `workspace.draft.updated`, `question.asked`, `question.answered`, `conversation.handoff`. İleti parçaları: `tool_activity`, `draft_ref`, `question`, `agent_run`, `handoff`.

## Yürütme

Ayrıntı ve kurallar: `docs/EXECUTION.md`.

```
ConversationEngine ──▶ AgentRuntime ──araç──▶ agents/run-tools.ts ──(RunTools)──▶ ExecutionEngine
                                                                                   ├─(BrowserEngine)─▶ execution/browser ──▶ Chromium
                                                                                   ├─(HttpEngine)────▶ execution/http ─────▶ test ortamı
                                                                                   ├─▶ store.ts (SQLite) · evidence-store.ts (disk)
                                                                                   └─▶ olay yolu (run.*)
```

Koşu, ajan çalışma zamanının içinde yaşar; ayrı bir yürütme sistemi yoktur. Ajan yürütme araçlarını çağırır (`run.*`, `browser.*`, `http.*`, `test.*`); araçlar motorun `engine-api.ts` arayüzüne gider; motor tarayıcı ve HTTP motorlarını `ports.ts` arayüzleriyle sürer. Her eylem kaydedilir ve modelsiz yeniden yürütülebilir. Test sonucunu yalnız motor türetir.

| Modül                                           | Sorumluluk                                                                                                                                                                                                                                                      |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `execution/engine.ts`                           | `ExecutionEngine`: durum makinesi, koşu ve test yaşam döngüsü, duraklatma / devam / durdurma, tavanlar, sürücüsüz koşunun kapatılması, yeniden başlatma sonrası kurtarma, yeniden doğrulama ve yeniden koşu, geri çekme                                         |
| `execution/engine-api.ts`                       | Motorun araçlara sunduğu arayüz (`RunTools`) ve ret kodları (`too_many_runs`, `run_exists`, `no_open_case` …)                                                                                                                                                   |
| `execution/run-line.ts`                         | Konuşmanın testi neyi bekliyor: koşu yeri ya da bellek (motor), kişinin başka testinin kullandığı cihaz (cihaz köprüsü). Okuyan herkese tek yanıt; öteki testin ve bilgisayarın adı yalnız sahibine. Yer değişince `run.queue`                                  |
| `execution/ports.ts`                            | `BrowserEngine`, `BrowserSession`, `HttpEngine` arayüzleri; motor çekirdeği Playwright'ı tanımaz                                                                                                                                                                |
| `execution/verdict.ts`                          | Test ve koşu sonucunun türetilmesi; yeniden doğrulama sınıflaması (`product_defect`, `flaky`, `technical`, `inconclusive`, `test_error`)                                                                                                                        |
| `execution/replay.ts`                           | Kayıtlı eylemlerin modelsiz yürütülmesi; kurulum olarak yürütme                                                                                                                                                                                                 |
| `execution/recording.ts`                        | Kalıcı kaydın maskelenmesi: tek kayıt noktası                                                                                                                                                                                                                   |
| `execution/secrets.ts`                          | Koşunun bellekteki sır kasası; başvuru kalıbı; kodlanmış biçimlerin maskelenmesi                                                                                                                                                                                |
| `execution/policy.ts`, `environments.ts`        | Ortam politikası: izinli kökenler, Studio adreslerinin yasaklanması, DNS çözümlemesi, yazma izni; ortam kayıtları                                                                                                                                               |
| `execution/socks.ts`                            | Ortamın ağ vekili: en küçük SOCKS5 CONNECT istemcisi (uzak DNS, kimlik doğrulamasız) ve üstünde HTTP/1.1 `fetch` karşılığı (TLS doğrulamalı); HTTP motoru, OpenAPI belgesi ve erişilebilirlik yoklaması kullanır. Tarayıcı bağlam başına Playwright `proxy` ile |
| `execution/store.ts`                            | Koşu, test, adım, doğrulama, kanıt üst verisi, talimat (SQLite)                                                                                                                                                                                                 |
| `execution/evidence-store.ts`                   | Kanıt dosyaları: bir kez yazma, sha256, koşu başına tavan, saklama süresi ve toplam tavan                                                                                                                                                                       |
| `execution/browser/*`                           | Playwright: tek Chromium süreci, koşu başına bağlam; konumlayıcılar, eylemler, gözlem, doğrulama, köken politikası ve yönlendirme bekçisi, canlı kare, iz kaydı ve temizliği, düzenli ifade yalıtımı                                                            |
| `execution/http/*`                              | İstek ve taşıma, şablonlar (`{{var:…}}`, `{{secret:…}}`), doğrulamalar, JSON Schema (Ajv) ve şema koruması, OpenAPI 3.0 / 3.1, maskeleme                                                                                                                        |
| `agents/run-tools.ts`                           | Yürütme araçlarının ajana bağlanması: girdi şemaları, ret açıklamaları, sonuç metni, bekleyen kullanıcı talimatının iletilmesi                                                                                                                                  |
| `routes/test-runs.ts`, `routes/environments.ts` | REST uçları                                                                                                                                                                                                                                                     |

Akış, "giriş ekranını test et" örneğiyle:

1. Kullanıcı görevi yazar; konuşmanın ajanı (`qa-orchestrator` ya da doğrudan bir uzman) yanıtlar. Yönlendirici yürütmeyi `agent.run` ile uzmana verebilir; uzman aynı koşuyu kullanır.
2. Ajan `run.start` çağırır. Adres kayıtlı bir ortam değilse araç reddeder ve ajan `user.ask` ile ortam onayı sorar. Motor ortamı doğrular (izinli mi, erişilebilir mi) ve koşuyu açar; ortam erişilemezse koşu `failed` olur, hiçbir test `passed` ya da `failed` almaz.
3. Ajan `run.case` `begin` ile test açar, `browser.open` / `observe` / `act` ile yürütür, `browser.assert` ile doğrular. Her doğrulamayı sunucu ölçer ve ekran görüntüsü kanıtı alır. Gizli bilgi gerekiyorsa ajan `user.ask` ile gizli girdi ister; koşu `waiting_for_input` olur.
4. `run.case` `end` sunucunun türettiği sonucu döndürür. Başarısız test için ajan `test.verify` çağırır: motor kayıtlı adımları, testin başladığı oturum durumuyla, modelsiz yineler ve sınıflar.
5. `run.finish` açık testleri ve tarayıcı bağlamını kapatır, iz kaydını saklar, sayıları döndürür.
6. Her adımda `run.state`, `run.case.updated`, `run.step.updated`, `run.assertion.recorded`, `run.evidence.added` olayları kalıcı günlüğe yazılır ve yayınlanır; `run.frame` yalnız yayınlanır.

Geçici dosyalar ve kurtarma: Playwright'ın canlı iz parçaları ve indirmeleri her Chromium süreci için `<dataDir>/workspaces/browser/<kip>-*` (0700) altındadır (`artifactsDir`), işletim sisteminin geçici dizininde değil; tarayıcı kapanınca silinir. Koşunun çalışma dizini `workspaces/runs/<koşu>`'dur (ham iz zip'i maskelenmeden önce burada durur). Açılış kurtarması ölü koşuları kapattıktan sonra canlı olmayan koşuların çalışma dizinlerini ve `workspaces/browser/*` altını siler. Koşunun kapatmadığı hâlde kapanan tarayıcı oturumu (çökme) bir sonraki tarayıcı aracında `browser_crashed` ile bildirilir: konsol ve ağ kayıtları kanıt olarak saklanır, adım `failed` kaydedilir, sonraki araç yeni ve boş oturum açar. Yeniden koşu isteği `clientRequestId` ile yinelenmez; aynı kaynağın ikinci eşzamanlı yeniden koşusu 409 alır (`execution/rerun-gate.ts`).

Olaylar: `run.created`, `run.state`, `run.case.updated`, `run.step.updated`, `run.assertion.recorded`, `run.evidence.added`, `run.frame` (geçici), `run.instruction`, `environment.changed`. Soru olayları koşuyla ilişkiliyse `testRunId` taşır.

Arayüz tarafı (`apps/web`):

- **Rotalar:** `/runs` (Koşular listesi: durum ve sonuç süzgeçleri), `/runs/$runId` (koşu ekranı), `/environments` (Ortamlar).
- **İstemciler:** `api/testRuns.ts`, `api/environments.ts`, `api/evidence.ts`; `api/runQueries.ts` sorguları `run.*` olaylarıyla eşitler (`startRunSync`). Yanıtlar sözleşme şemalarıyla ayrıştırılır.
- **Koşu ekranı (`pages/runs/RunPage.tsx`, `runs/`):** durum çubuğu (`RunStatusBar`: durum ve ayrı gösterilen sonuç, etkin ajan, ajanın skill'leri, görev, şimdiki test ve adım, ortam, tarayıcı, süre, tavanlar; yüzde yalnız toplam biliniyorsa), denetimler (`RunControls`: Duraklat, Sürdür, Durdur; durdurma onay sorar), talimat (`RunInstructions`), testler (`RunCases`; geri çekme `RunCaseRetract`), yeniden koş (`RunRerun`: tümü, başarısızlar, tek test), özet (`RunSummary`), gizli girdi ve ortam onayı kartları. Durum ve sonuç adları tek tablodan gelir (`runs/status.ts`).
- **Koşu panelleri (`workspace/panels/`):** `live_browser` (`live/`), `execution_timeline` (`timeline/`), `test_matrix` (`matrix/`), `evidence_viewer` (`evidence/`), `api_inspector` (`api/`). Panel hedefi `runId` (ve adım, test ya da kanıt kimliği) taşır; koşu ekranında ve konuşmanın çalışma alanında aynı bileşenlerdir. Doğrulamadan kanıta, kanıttan adıma, HTTP kanıtından API inceleyiciye geçilir.
- **Canlı kare (`live/frameLoop.ts`):** `run.frame` bildirimi gelince son kare `GET /api/test-runs/:id/frame` ile okunur (saniyede en çok yaklaşık iki okuma; yalnız en yeni sıra çizilir). Kare sırası koşu boyunca artar ve kare `browserOpen` taşır: tarayıcı kapalıysa son kare "canlı değil — tarayıcı kapalı" diye gösterilir. Kare zamanı ve yaşı gösterilir. Bağlantı koptuğunda, koşu beklerken ya da duraklatılmışken görüntü "canlı değil" olarak işaretlenir. Hassas kare, kullanıcı "Görüntüyü göster" diyene dek okunmaz ve çizilmez; hassas kanıt önizlemesi de tek tek, istenince açılır.
- **Sohbet:** koşu başlatan iletide koşu kartı (`Koşuyu aç`); gizli girdi ve ortam onayı soruları kart olarak yanıtlanır. Gizli değer karttan yalnız yanıt ucuna gider; durum deposuna, tarayıcı deposuna ve olay kanalına girmez.

## Dinamik çalışma alanı

Ayrıntı: `docs/EVENTS.md` (sunucunun olay garantileri), `apps/web/src/viewmodel/EVENTS.md` (arayüzün olay envanteri).

```
olay akışı (WS) ──▶ connection/monitor ──▶ viewmodel/reducer.ts ──▶ viewmodel/focus.ts ──▶ workspace/follow.ts ──▶ ana panel
                                                 ▲                         │                                         ▲
                       viewmodel/sync.ts ────────┘                         └──▶ viewmodel/activity.ts ──▶ zaman akışı
   (boşlukta ve yenilemede: GET /api/event-log, sonra REST)                                          panel kaydı (panelSpec.ts, registry.ts)
```

| Modül                                              | Sorumluluk                                                                                                                                                                                                                                                      |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `viewmodel/state.ts`, `reducer.ts`                 | Görünüm modeli: konuşma, test koşusu, adım, ajan çalıştırması, soru ve taslak için yalnız kimlik ve durum. Saf, tek yazarlı indirgeyici; her kayıt kendisini son yazan sıra numarasını tutar; yinelenen olay atılır, boşluk tutulur                             |
| `viewmodel/sync.ts`                                | Ekrandaki kapsamların (konuşma, koşu) yeniden okunması: önce kapsamlı olay günlüğü (son canlı olaydan), sonra REST. Yalnız `GET`; başarısızsa 5 sn'den 60 sn'ye artan beklemeyle yeniden dener; sunucu daha kısa bir günlükle dönerse görünüm modeli sıfırlanır |
| `viewmodel/focus.ts`                               | Hangi panelin öne gelmesi gerektiğinin önerisi: öncelik sırası, kapsam (koşu, konuşma, izlenen ajan), yalnız güncel turun edilgen önerileri; kapsamın en yeni koşusundan önce yazılan taslak haber değildir                                                     |
| `viewmodel/activity.ts`                            | Her olayı kısa bir Türkçe cümleye çevirir; yalnız olaydan, saat ya da başka durum kullanmadan. Ham olay isteğe bağlı ayrıntıda                                                                                                                                  |
| `workspace/follow.ts`, `followController.ts`       | İzleme kipleri (otomatik, elle, sabit) saf durum makinesi; yazma, kaydırma ve panel içi odak öneriyi bekletir, "Yeni: …" çağrısı; kapatılan panel aynı konu için yeniden açılmaz; klavye kısayolları                                                            |
| `workspace/layoutScope.ts`                         | Konuşma başına çalışma alanı: yerleşim, kip ve sabit panel `workspace:<konuşma>` kapsamında, yerel-önce eşitlemeyle                                                                                                                                             |
| `workspace/panelSpec.ts`, `registry.ts`            | Tip güvenli panel kaydı: tür, simge, öncelik, en dar genişlik, bileşen; dışarıdan gelen yerleşimin yalnız kayıtlı türü ve izinli kimlik başvurusunu adlandırması; bilinmeyen tür düz metin kartı                                                                |
| `workspace/TimelineDock.tsx`                       | Ana panelin altında daraltılabilir zaman akışı; dar ekranda ayrı görünüm. Kendiliğinden odak almaz, kaydırmaz                                                                                                                                                   |
| `workspace/panels/context/`                        | Bağlam parçaları: skill kural farkı ve sürümler, plan kapsam tablosu (gereksinim, senaryo, atanan uzman, skill sürümü), etkin adım, hata ile aynı adımın kanıtı, büyük metnin sınırlı gösterimi                                                                 |
| `workspace/panels/failure/`, `RunSummaryPanel.tsx` | Hata analizi (beklenen, gerçekleşen ve aynı adımın kanıtı yan yana) ve sunucunun koşu özeti                                                                                                                                                                     |
| `chat/agentWatch`                                  | Paralel ajanlarda bir ajanı izleme: zaman akışı ve öneriler yalnız o ajanın (yalnız oturum içinde; kalıcı tercih olarak saklanmaz)                                                                                                                              |

Yerleşim: solda konuşma, sağda bağlama göre değişen ana panel (sekmeli; sabitleme, büyütme, boyutlandırma, "Otomatiğe dön"), altta daraltılabilir zaman akışı. 1024 px altında görünüm seçiciyle tek ana görünüm (sohbet, panel, zaman akışı) gösterilir. Kullanıcı girdisi ya da onay gerektiğinde soru en yüksek önceliktir, ama sabit paneli bozmaz: çağrıyla sunulur. Yanıt soru ucuna `clientRequestId` ile bir kez gider.

## Koşum geçmişi ve raporlar

Ayrıntı ve kurallar: `docs/REPORTS.md`. Olay: `report.narrative.updated` (`docs/EVENTS.md`). Sözleşme: `packages/contracts/src/report.ts` (ayrıca `api.ts`, `execution.ts`, `events.ts`).

```
ExecutionEngine ──▶ olay yolu ── run.created / run.state ──▶ reports/snapshot.ts ──▶ run_snapshots · run_definitions · definition_blobs
      └──▶ test_cases ── tetikleyici ──▶ case_result_history

routes/reports.ts ──▶ reports/index.ts ──┬──▶ report.ts ──▶ outcome.ts (execution/verdict.ts) · traceability.ts
                                         ├──▶ sanitize.ts ──▶ html.ts            (report.json, report.html)
                                         ├──▶ narrative.ts ──▶ sağlayıcı ──▶ run_narratives
                                         ├──▶ rerun.ts + execution/rerun-predict.ts ──▶ ExecutionEngine (modelsiz yeniden koşu)
                                         ├──▶ compare.ts
                                         └──▶ store.ts (SQLite: anlık görüntü, tanım içerikleri, sonuç geçmişi, anlatım, liste sorgusu)
```

Rapor kurulmadan önce koşunun kanıt kayıtlarına `lstat` uygulanır (`EvidenceStore.probe`, en çok 10 000) ve önbellek anahtarı kanıt dizinlerinin damgasını içerir; koşu listesi satırı raporla aynı saf `decideVerdict` işleviyle `verdict` taşır (`TestRunListItem`); yeniden koşu her testi kökenine kadar izler (`RunStore.replayOrigin`), karşılaştırma `rerun_of` zincirini izler; öngörü kurulum engelinin kodunu (`setupCode`) verir.

Modül yalnız OKUR: yürütme tablolarına (`test_runs`, `test_cases`, `run_steps`, `assertions`, `evidence`) yazmaz; kendi tablolarına (anlık görüntü, arama metni, anlatım) yazar. Yeniden koşuyu motor başlatır.

| Modül                                            | Sorumluluk                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reports/snapshot.ts`                            | Anlık görüntü: olay yolu abonesi, `run.created` anında (ilk adımdan önce) görev, ortam, tarayıcı, tavanlar, ajan ve skill sürümleri içerikleriyle; işe sonradan katılan ajan ilk adımında; bitişte model ve koşu sırasında gönderilen plan. Plan koşunun kendi zaman penceresinden; yazılamayan kayıt `capture_failed` |
| `reports/request-outcome.ts`                     | Konuşmanın son isteğinin sonucu: koşularından hangileri sayılır, en kötüsü hangisi, iş gerçekten bitti mi (`GET /api/conversations/:id/outcome`); kararı yalnız `judgeRequest` verir; sohbet listesi de satırını ona sorar                                                                                             |
| `reports/outcome.ts`                             | Saf sonuç hesabı: teknik bitiş ile kararın ayrılması, karar kuralları, sayılar (`countCases`), pay ve paydalı ölçütler, test sınıfları, yürütülüşler; kayıtlı `passed` `deriveCaseResult` ile yeniden sınanır                                                                                                          |
| `reports/traceability.ts`                        | Saf gereksinim → senaryo → test → doğrulama → kanıt zinciri; gereksinim durumu; sınanabilir gereksinim yoksa kapsam yüzdesi yok; doğrulanma yalnız sağlam geçişle                                                                                                                                                      |
| `reports/report.ts`                              | `RunReport`'un kurulması: koşu, anlık görüntü, testler, bölümler (UI, API ve sözleşme farkı, karma tutarlılık), hata ayrıntısı, uyarılar, dışa aktarım kipleri. Hiçbir şey başlatmaz, hiçbir şey saklamaz                                                                                                              |
| `reports/index.ts`                               | Bağlama: uçların kullandığı servis; bitmiş koşunun raporu için girdi özetiyle anahtarlanan önbellek (24 koşu ve tahmini 64 MB, `reports/cache.ts`; `skill.changed` / `agent.changed` tanım kuşağını artırır)                                                                                                           |
| `reports/sanitize.ts`                            | Dışa aktarım temizliği (`sanitizeDeep`): yazımdaki maskeleyicilerin aynısı bütün rapora bir kez daha, ek olarak anahtar adına ve belirteç biçimine göre serbest metin maskeleme; 40 düzeyden derin yapı maske                                                                                                          |
| `reports/html.ts`, `reports/strings.ts`          | Tek dosyalık HTML: betik, dış istek ve bağlantı yok, satır içi CSS, sıkı CSP; her metin kaçışlanır; gömülen yalnız hassas olmayan küçük PNG/JPEG. Türkçe metinler sunucuda (dosya arayüz olmadan açılır)                                                                                                               |
| `reports/narrative.ts`                           | Anlatım: araçsız, şemalı tek model çağrısı; model yalnız maskeli özeti kısa adlarla (`C1`, `A1`, `E1`, `G1`) görür; başvurusuz ifade atılır; tek üretim, önceki `ready` korunur; `report.narrative.updated`                                                                                                            |
| `reports/rerun.ts`, `execution/rerun-predict.ts` | Yeniden koşu planı: tanım başına kayıtlı sürümün durumu, güncel ortama göre yan etki izni, `onMissingVersion`; test başına öngörü motorun kurallarının aynısıyla (`will_run`, `will_be_blocked` + `RerunBlockCode`, `excluded`)                                                                                        |
| `reports/compare.ts`                             | Saf karşılaştırma: kaynak test kimliğiyle ya da ad + tür + teknikle eşleme; `new_failure`, `fixed`, `unchanged_pass`, `unchanged_fail`, `not_comparable` (+ neden)                                                                                                                                                     |
| `reports/store.ts`                               | Rapor tabloları ve koşu listesi sorgusu: Türkçe katlamalı arama (`run_search`), yarı açık tarih aralığı (anlık zaman), durum / evre / sonuç / ajan / skill / ortam / Jira / kaynak koşu / konuşma süzgeçleri, imleçli sayfalama, toplam, facets                                                                        |
| `routes/reports.ts`                              | REST uçları (yukarıdaki API tablosu)                                                                                                                                                                                                                                                                                   |

Yürütme tarafı: `run.case` `begin` isteğe bağlı `scenarioId` ve `requirementIds` alır (sunucu kaydeder, yargılamaz); yeniden koşu testleri kaynak testin bağlantılarını ve planını taşır; yeniden koşuda yan etki izni güncel ortama göre değerlendirilir; `execution/replay.ts` öngörüyle ortak yardımcıları kullanır.

Arayüz tarafı (`apps/web`):

- **Rotalar:** `/runs` (Koşular: arama ve süzgeçler adreste kalıcı, sunucunun imleciyle sayfalama; süren koşu koşu ekranına, biten koşu raporuna açılır), `/runs/$runId` (koşu ekranı; `#evidence`, `#case`, `#step` çapalarını okur), `/runs/$runId/report`, `/runs/$runId/compare/$otherId`.
- **`reports/`:** rapor sayfasının parçaları: karar ve teknik bitiş (`ReportVerdict`, `ReportHeader`), ölçütler pay ve paydasıyla, izlenebilirlik (`ReportTraceability`), türe göre bölümler (`ReportSections`), hata ayrıntısı (`ReportFailures`), ayrı Claude anlatımı kutusu (`ReportNarrative`; onaydan sonra üretir, `report.narrative.updated` ile eşitlenir); `evidence/` rapordan kanıta çekmece (kimlikler sunucu kaydından), `export/` dışa aktarım çubuğu (JSON ve HTML yalnız indirilir; sayfa HTML'i `iframe` ya da `srcdoc` ile göstermez; dışa aktarılmayan kanıtın özeti), `compare/` karşılaştırma ve anlık görüntü farkı.
- **`runs/list/`, `runs/rerun/`:** liste süzgeçlerinin adresle eşlenmesi; liste satırı sunucunun `verdict`'ini rapor sayfasıyla ortak `VerdictBadge` ile, kayıttaki sonucu altında gösterir; liste soketten gelen koşuyla yerinde güncellenmez, `run.created`, `run.state`, `run.case.updated` olaylarında yeniden okunur; yeniden koşu iletişim kutusu (kapsam, test başına sunucunun öngörüsü ve kurulum engelinin kodu `setupCode`, eksik sürüm seçimi, yan etki izni).
- **İstemciler:** `api/runReport.ts`, `api/rerun.ts`, `api/reportExport.ts`, `api/runQueries.ts`. Metinler `i18n/tr.ts`.
- Kenar çubuğundaki `/reports` sayfası (`pages/reports/ReportsPage.tsx`) sunucunun koşu listesinin bitmiş koşulara daraltılmış hâlidir; her satır raporu açar ve JSON / HTML indirmesini sunar. `report_viewer` çalışma alanı paneli (`workspace/panels/ReportViewerPanel.tsx`) koşunun raporunu çalışma alanında gösterir.

## Jira

Ayrıntı ve kurallar: `docs/JIRA.md`. Sözleşme: `packages/contracts/src/jira.ts` (ayrıca `events.ts`, `orchestration.ts`, `report.ts`). Olaylar: `jira.connection.changed`, `jira.issue.read`, `jira.context.changed`, `jira.run.linked`, `jira.defect.changed`, `jira.write.changed` (yükler yalnız kimlik taşır).

```
sohbet ─► routes/jira.ts POST /api/jira/resolve (istek yok) ─┐
ajan ─► jira/tools.ts (jira.issue.get, jira.issue.related, jira.criteria.propose)
                                                             ▼
jira/service.ts ─► site.ts (izin listesi) ─► credentials.ts (anahtarlık) ─► client.ts JiraReadClient (yalnız GET)
      │                                                                     └─► gateway.ts (kapsamlı belirteç, cloudId)
      ├─► text.ts · pii.ts · reports/sanitize.ts ─► criteria.ts ─► store.ts (SQLite)
      ├─► markdown.ts · source.ts (JiraSourceDocument, revizyon) · analysis.ts (kural tabanlı)
      ├─► policy.ts (external_model_allowed: <jira_data> bloğu | local_only: JiraAgentEnvelope)
      └─► olay yolu run.created ─► jira_run_links + test_runs.jira_key ─► reports (izlenebilirlik kaynağı)
jira/defects.ts (taslak, önizleme, onay) ─► writer.ts JiraWriter (tek POST; site yazma kilidi)
```

Modül yürütme motorundan bağımsızdır: Jira modülü olay yoluna eşzamanlı abone olup `run.created` anında koşuyu konuşmanın odak kaydına bağlar ve rapora gereksinim kaynağını verir (`reports.useRequirementSource`). Bağlayıcı her okumayı kararlı kimlikli bir kaynak belgesi olarak da verir (`JiraSourceDocument`, `jira/source.ts`).

| Modül                 | Sorumluluk                                                                                                                                                                                                                         |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `jira/index.ts`       | Bağlama: `createJira` servisi, yazıcıyı, araçları ve olay abonesini kurar; ağ geçidi adresini yeniden doğrular                                                                                                                     |
| `jira/site.ts`        | Site kuralı ve izin listesi (yalnız `https`, tam kök, `/rest/api/` yolları; sınama kipinde `http://127.0.0.1`); anahtar ve adres tanıma; bilinmeyen alan adına istek yok                                                           |
| `jira/credentials.ts` | Belirteç ve e-posta yalnız işletim sistemi anahtarlığında (`jarqa-studio`, `jira-<id>-token` / `-email`); testlerde bellek içi depo                                                                                                |
| `jira/client.ts`      | `JiraReadClient`: yalnız GET; Cloud v3 / DC v2; zaman aşımı, iptal, 429 ve 503 için sınırlı yeniden deneme, sayfalama, 5 MB bayt sınırı, ayrı hata türleri; proje listesi; `searchUpdatedSince` (artımlı arama; şu an çağıran yok) |
| `jira/gateway.ts`     | Kapsamlı belirteç: `cloudId`'nin `/_edge/tenant_info`'dan kimlik bilgisi göndermeden çözümü; ağ geçidi yolu `api.atlassian.com/ex/jira/<cloudId>`                                                                                  |
| `jira/text.ts`        | ADF ve wiki → düz metin; girdi kesme, görünmez karakter temizliği, doğrusal düzenli ifadeler                                                                                                                                       |
| `jira/pii.ts`         | Kişisel veri maskelemesi: e-posta, telefon, plaka, TCKN, IBAN, yapılandırılmış kaynaklı kişi adı (`Kişi-<6 hex>`)                                                                                                                  |
| `jira/markdown.ts`    | Kaçışlı Markdown; blok blok maskeleme; düğüm, derinlik, girdi ve çıktı sınırları                                                                                                                                                   |
| `jira/criteria.ts`    | Kabul kriterleri (eşlenmiş özel alan, sonra açıklama bölümü), `AC-…` kimlikleri, açık sorular, yorum çelişkisi, kayıtlı ortamla eşleme                                                                                             |
| `jira/source.ts`      | Kaynak kimliği, revizyon, sürümlü içerik özeti, okuma farkı; saf `toSourceDocument`                                                                                                                                                |
| `jira/analysis.ts`    | Kural tabanlı test kapsamı ve risk; model yok                                                                                                                                                                                      |
| `jira/policy.ts`      | İçerik politikası: tek karar noktası, `JiraAgentEnvelope`; bağlantı yoksa `local_only`                                                                                                                                             |
| `jira/tools.ts`       | Ajan araçları; Jira metni `<jira_data … trust="untrusted">` bloğunda, Studio ortam kaydı ve regresyon adayları bloğun dışında; hata kodu araç kaydına                                                                              |
| `jira/service.ts`     | Bağlantı, okuma, ilişkili veri, odak, öneriler, koşu bağı, yeniden okuma farkı, izlenebilirlik birleşimi, regresyon adayları                                                                                                       |
| `jira/defects.ts`     | Yerel hata taslağı ve deterministik ön koşullar; yazma önizlemesi (tam yol, gövde, içerik özeti, engeller), onay, yürütme; taslak başına tek canlı onay, belirsiz yanıtta önce arama                                               |
| `jira/writer.ts`      | `JiraWriter`: yalnız `executing` onayla tek POST, yönlendirme ve yeniden deneme yok; kökeni her şeyden önce denetler: yalnız sınama kipinde yerel döngü                                                                            |
| `jira/store.ts`       | Jira tabloları (yukarıda: "Veritabanı")                                                                                                                                                                                            |
| `jira/errors.ts`      | Hata kodları ve nedenleri; Jira yanıt gövdesi iletiye konmaz                                                                                                                                                                       |
| `routes/jira.ts`      | REST uçları (aşağıda)                                                                                                                                                                                                              |

Uçlar (`/api` altında): `jira/connections` (liste, ekle), `jira/connections/:id` (oku, `PATCH`, sil), `…/:id/credential` (`PUT`), `…/:id/check`, `…/:id/fields`, `…/:id/projects`, `…/:id/issues/:key/reads`; `jira/resolve`, `jira/issues/read`, `jira/issues/related`, `jira/issues/:key/regression-candidates`; `jira/reads/:id`, `…/source`, `…/diff`; `conversations/:id/jira` (bağlam, analiz, adaylar), `DELETE conversations/:id/jira/focus`; `test-runs/:id/jira` (kriter → senaryo → test → doğrulama → kanıt), `POST test-runs/:id/jira/recheck`; `jira/defect-drafts` (liste, oluştur), `…/:id` (oku, `PATCH`), `…/:id/cancel`, `…/:id/write-preview`, `…/:id/approvals` (liste, oluştur); `jira/approvals/:id/execute`.

Yapılandırma: `STUDIO_JIRA_WRITE=1` (gerçek siteye korumalı yazmayı açar; varsayılan kapalı, `docs/JIRA.md` §6), `STUDIO_JIRA_TEST_MODE=1` (yalnız sahte Jira için: `http://127.0.0.1` sitesi ve yerel döngüye yazma), `STUDIO_JIRA_GATEWAY_BASE` (yalnız `https://api.atlassian.com` ya da sınama kipinde `http://127.0.0.1:<port>`; başka değerde sunucu başlamaz). İkisi de arayüzden ve API'den değiştirilemez.

Arayüz tarafı (`apps/web`):

| Modül                               | Sorumluluk                                                                                                                                                                              |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api/jira.ts`, `api/jiraQueries.ts` | Jira uçlarının istemcisi ve sorguları; Jira olaylarıyla geçersizleştirme                                                                                                                |
| `connection/jira/`                  | Bağlantılar'da Jira kartı: üç kimlik yöntemi, durumlar, alan eşlemesi (`JiraFieldMapping`), içerik politikası (`JiraContentPolicy`), erişilen projeler (`JiraProjects`), yazma anahtarı |
| `chat/jira/`                        | Sohbette anahtar ve adres tanıma, site seçimi, okuma kartı (`JiraCard`), hata türleri, odak değişimi (`JiraThread`), regresyon adayları                                                 |
| `workspace/panels/jira/`            | `jira_viewer` paneli: kaynak, kriter grupları, kayıtlı ortam, kriterden kanıta iz, kayıt farkı, kapsam ve risk (`analysis.tsx`), ek alanlar                                             |
| `reports/jira/`, `runs/list/`       | Raporda Jira kaynağı ve kriter izi; koşu listesinde `?jira` süzgeci                                                                                                                     |
| `defects/`, `defects/regression/`   | Yerel hata taslağı, ön koşullar, yazma önizlemesi / onay / yürütme, belirsiz yazma, `site_write_locked`; regresyon adayları ve yeniden koşu bağı                                        |
| `jira/`                             | Ortak Jira metni (`JiraText`: düz metin, bağlantısız; tek kaçış çözümü)                                                                                                                 |

Metinler `i18n/tr.ts`'tedir.

## Arayüz (`apps/web`)

- **`styles/`:** `tokens.css` anlamsal belirteçler, `theme.css` bunları Tailwind 4 temasına bağlar.
- **`ds/`:** tasarım sistemi bileşenleri (Base UI üzerine). Ayrıntı: `DESIGN_SYSTEM.md`.
- **`shell/`:** kabuk, kenar çubuğu (başında logo ve daralt düğmesi, dibinde kişi ve bağlantı durumu), 768 px altındaki ince şerit, hata sınırı. Masaüstünde üst çubuk yoktur.
- **`chats/`, `pages/chats/`:** kenar çubuğundaki son üç sohbet ve `/chats` tam sayfa sohbet tablosu (arama, durum çipleri, arşiv; süzgeç adreste durur; dar kapta kart). Liste `GET /api/conversations` ucunun `q`, `scope`, `status`, `includeTotal`, `include=summary` alanlarını kullanır.
- **`pages/`:** Skill Mode, Skill'ler (liste ve skill çalışma alanı), Ajanlar (liste ve ajan sayfası), Bağlantılar, Ayarlar, Koşular (liste ve koşu ekranı), Ortamlar, Koşu raporu ve karşılaştırma, Raporlar, Bilgi, 404.
- **`chat/`:** konuşma ekranı, ileti listesi, ileti parçaları (`chat/parts`: taslak kartı, soru kartı, ajan çalıştırması, devir notu, seçim durumu).
- **`skills/`:** skill çalışma alanı: bir `SKILL.md` metni üzerinde on bir görünüm (genel bakış, yönerge, iş akışı, ajanlar, araçlar, kurallar, girdiler, çıktılar, Markdown, geçmiş, fark), görsel düzenleyici, içe ve dışa aktarma. Düzenleme işlemleri sunucuda önizlenir (`preview-edit`); eski revizyon üzerine yapılan değişiklik satır tabanlı üç yollu birleştirmeyle yeniden uygulanır (`lineDiff.ts`).
- **`agents/`:** ajan düzenleyici (tanım sekmeleri, skill atama, deneme çalıştırması, geçmiş); `AGENT.md` önizlemesi sunucudan gelir.
- **`runs/`:** koşu ekranının parçaları ve modeli: durum tablosu (`status.ts`), durum çubuğu, denetimler, talimat, testler, yeniden koş, geri çek, özet; koşu panellerinin çalışma alanında açılması (`workspace.ts`).
- **`composer/`:** oluşturucu ve hızlı başlangıç şablonları.
- **`workspace/`:** yerleşim durumu (`WorkspaceLayout` şemasıyla doğrulanır), panel kayıt defteri, bölünmüş görünüm, taslak deposu ve taslak panelinin kendiliğinden açılması (`draftAutoOpen.ts`), paneller (`panels/`).
- **`connection/`:** sunucu bağlantısının durum makinesi (sağlık yoklaması + WebSocket).
- **`sync/`:** yerel-önce eşitleme: değer önce tarayıcıda saklanır, sunucuya itilir; sunucu yokken yerelde kalır, dönünce eşitlenir.
- **`api/`:** yanıtları sözleşme şemalarıyla ayrıştıran istemci; skill, ajan, araç, taslak, soru, seçim, koşu, ortam ve kanıt istemcileri, sorgular ve olaylarla eşitleme (`definitionQueries`), çakışma türünün okunması (`conflict.ts`).
- **`i18n/`:** metin katmanı; varsayılan ve şimdilik tek dil Türkçe.
- **`dev/`:** yalnız geliştirme sunucusunda bulunan sayfalar (`/dev/design-system`, `/dev/workspace`); üretim derlemesine girmez.

### Çalışma alanı

Yerleşim `WorkspaceLayout` nesnesidir: kip (sohbet / bölünmüş), sohbet genişliği, daraltma, tam ekran paneli, etkin panel ve panel listesi. Panel türleri kapalı bir katalogdur (`WorkspacePanelKind`); kayıt defteri (`workspace/registry.ts`) her türü başlık, simge ve bileşenle eşler. Paneller: `skill_editor`, `agent_editor`, `test_plan`, `task_selection`, `agent_activity`, `user_input_request`; `live_browser`, `execution_timeline`, `test_matrix`, `evidence_viewer`, `api_inspector` (`target.runId` ile koşuya başvurur); `failure_analysis`, `run_summary` (`target.assertionId` ile doğrulamaya da başvurabilir); `workflow_graph`, `multi_agent`, `review_findings`, `report_viewer`, `jira_viewer`, `knowledge_sources`. `approval_request` panelinin içeriği henüz yok; dürüst bir boş durum gösterir. Yerleşim konuşma başınadır ve paneli olaylardan türetilen odak önerisi öne getirir (yukarıda: "Dinamik çalışma alanı"). Panel içerik taşımaz: taslak, plan ve seçim panelleri `target.draftId` ile sunucudaki taslağa başvurur. Paneli ajan değil arayüz açar. Model HTML ya da kod üretmez; görünüm önerisi yalnız bu katalogdan ve kimlik başvurularından seçer.

## Genişleme noktaları

| Yetenek                    | Nereye oturacak                                                                                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Başka sağlayıcılar         | `apps/server/src/providers`; `AIProvider` uygulanır, kayda eklenir                                                                                                  |
| Başka tarayıcı motorları   | `execution/ports.ts` arayüzleri motor türünden bağımsızdır; `BrowserConfig.engine` listesine değer eklenir                                                          |
| Üretilmiş kod çalıştırma   | Kapalı; güvenilir süreç, ağ ve dosya yalıtımı gelince `execution/` altında ayrı bir yürütücü olarak                                                                 |
| Confluence                 | Canlı bağlayıcı yok; bilgi modülü yalnız dışa aktarılmış dökümü okur (`knowledge/confluence-dump.ts`). Yazma eklenirse Jira'daki site yazma kilidi aynen geçerlidir |
| Başka dış sistem yazmaları | Jira'daki desen: hedefi ve içerik özetini bağlayan tek kullanımlık onay                                                                                             |

Modüllerin ajan çalışma zamanına bağlandığı noktalar (bilgi modülü, görev grafikleri ve bileştirme bunları kullanır): ortak kaynak başvurusu `SourceRef` (`JiraSourceDocument.ref`), ajan bağlamına eşzamansız katkı noktası `AgentSystem.context` (sağlayıcı çağrısından hemen önce, süre sınırlı, hata yalıtımlı, çıktısı `<context_data>` veri bloğu, `local_only` dış modele gitmez) ve araç modülü kaydı `AgentSystem.registerToolModule`. Bilgi modülü: `docs/KNOWLEDGE.md`.
