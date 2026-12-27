# @studio/mcp (eski adı: jarqa-studio-mcp)

JARQA Studio'nun yerel REST API'sini saran MCP sunucusu. Transport: **Streamable HTTP** (durumsuz; her `POST /mcp` bağımsızdır). Yalnız `127.0.0.1:8925` üzerinde dinler; her istek `Authorization: Bearer <token>` ister.

## Kurulum ve çalıştırma

Studio deposunun kökünden (pnpm çalışma alanı, paket `@studio/mcp`):

```sh
./pnpm install
./pnpm --filter @studio/mcp build
STUDIO_MCP_TOKEN='<uzun-rastgele-bir-değer>' ./pnpm --filter @studio/mcp start
```

Uç: `http://127.0.0.1:8925/mcp`

## Çevre değişkenleri

| Değişken                       | Varsayılan              | Açıklama                                                                                                                                                                                                                                                       |
| ------------------------------ | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STUDIO_MCP_TOKEN`             | (zorunlu)               | Bearer belirteci. Tanımsızsa sunucu başlamaz. Belirteç dosyaya yazılmaz, loglanmaz.                                                                                                                                                                            |
| `STUDIO_BASE`                  | `http://127.0.0.1:8901` | Studio REST tabanı.                                                                                                                                                                                                                                            |
| `STUDIO_MCP_PORT`              | `8925`                  | Dinleme portu (adres her zaman `127.0.0.1`).                                                                                                                                                                                                                   |
| `STUDIO_TIMEOUT_MS`            | `30000`                 | Studio'ya giden her istek için zaman aşımı.                                                                                                                                                                                                                    |
| `PUBLIC_BASE`                  | `http://127.0.0.1:8925` | Araç dönüşlerindeki rapor adreslerinin (`reportUrl` …) tabanı (tünel arkasında dış adres).                                                                                                                                                                     |
| `REPORT_LINK_TTL_DAYS`         | `30`                    | Rapor bağlantısının geçerlilik süresi (gün). Sayfadaki görsel / video adresleri 24 saat geçerlidir; sayfa yenilenince yenilenir.                                                                                                                               |
| `STUDIO_MCP_TEMPLATES_DIR`     | (yok)                   | Kayıtlı test şablonlarının dizini (`<ad>.md`). Verilmezse şablon araçları boş liste döner.                                                                                                                                                                     |
| `STUDIO_MCP_INSTRUCTIONS_FILE` | (yok)                   | Kurulumun kendi bağlam notu (hangi ortam, kimin yetkisiyle). Sunucu açıklamasına (`instructions`) eklenir.                                                                                                                                                     |
| `STUDIO_MCP_CODE_LINK_TTL_SEC` | `900`                   | "Kod gir" bağlantısının geçerlilik süresi (saniye).                                                                                                                                                                                                            |
| `STUDIO_MCP_WATCH_ANSWERS`     | `all`                   | Canlı izleme sayfasından yanıt: `all` her açık soru; `no-environment` ortam onayı dışındakiler; `off` hiçbiri (soru sayfada görünür, yanıt sohbetten verilir). İzleme bağlantısını elinde tutan soruyu da yanıtlayabilir; bağlantıyı paylaşacaksanız daraltın. |

## Araçlar

| Araç                | Girdi                                           | Studio çağrısı                                                                                                                                                                                                       |
| ------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_environments` | —                                               | `GET /api/environments`                                                                                                                                                                                              |
| `list_agents`       | —                                               | `GET /api/agents`                                                                                                                                                                                                    |
| `run_test`          | `criterion`, `environment`, `agentId?`, `role?` | `POST /api/conversations` — metin: `"{criterion} — {environment} ortamında[, {role} hesabıyla] koş."`; `clientRequestId` her çağrıda yeni uuid. `conversationId` ve oluştuysa (en çok ~3 sn beklenir) `runId` döner. |
| `get_run_status`    | `conversationId?` veya `runId?`                 | `GET /api/test-runs?conversationId=` ile en yeni koşu bulunur; detail + summary + assertions birleştirilir → `{status, verdict, verdictSource, criteria[{…, source}], steps, durationMs, …}`                         |
| `get_report`        | `runId`                                         | detail + summary + assertions + evidence özeti                                                                                                                                                                       |
| `studio_health`     | —                                               | `GET /api/health`                                                                                                                                                                                                    |

Notlar:

- `run_test` her çağrıda **yeni bir konuşma/koşu başlatır** (idempotent değildir). Ortam kimlikle değil, metindeki adıyla çözülür; `environment` için `list_environments` çıktısındaki `name` değerini verin.
- `get_run_status` çıktısında `status` = koşunun `state` alanı, `verdict` = `result` alanı (koşu bitmeden `null`). `verdictSource`, ölçütlerin `verdictSource` değerlerinden türetilir (tekse o değer, birden çoksa `"mixed"`; ayrıntı `verdictSources`). Her ölçütün `source` alanı Studio'nun `verdictSource`'udur; doğrulamaların kaynağı `assertionSources` içindedir.
- Konuşmanın birden çok koşusu varsa en yenisi döner, diğerleri `otherRunIds` içindedir. Henüz koşu yoksa `status: "no_run_yet"` döner.
- Studio hataları (4xx/5xx, erişilemezlik, zaman aşımı) `isError: true` araç sonucu olarak, Studio'nun hata iletisiyle döner.
- **HTML rapor her dönüşte.** `run_test`, `run_jira_test`, `get_run_status` ve `get_report` dönüşünde `reportUrl` (koşu raporu; koşu henüz yoksa konuşmanın birleşik raporu), `conversationReportUrl` ve koşu bir Jira işine bağlıysa `jiraReportUrl` (o işin bütün koşularının birleşik raporu) bulunur. Araç açıklamaları istemciye bağlantıyı kullanıcıya göstermesini söyler.
- **Bulgular ve iş sonu soruları.** `get_run_status` ve `get_report` dönüşünde `findings` (önem etiketiyle) ve, koşu bittiyse ve bir Jira işine bağlıysa, `nextActions` bulunur: `jira_comment` (rapor yorumu taslağı), `jira_bugs` (hata kaydı taslakları; güvenlik bulguları, test hataları ve doğrulanamayanlar girmez), `security_handoff` (güvenlik bulgusu varsa: hata kaydı yerine güvenlik ekibine iletme önerisi). Her soruda `requiresExplicitApproval: true` ve `writer: "client"` vardır: **bu sunucu Jira'ya yazmaz**; istemci taslağı kullanıcıya gösterir, kullanıcı açıkça onaylarsa kendi Jira bağlantısıyla gönderir.
- **Önem etiketi kuralla türetilir**; Studio kaydında önem alanı yoktur. Kural `src/findings.ts` içinde ve her raporun "Sınırlamalar" bölümünde yazılıdır. Etiket etkiyi ölçmez.

## İstemcideki model taşıyıcı değildir

Kurallar (hangi adres, hangi işlem, gizli girdiler) Studio'da tanımlıdır ve orada uygulanır. Bu sunucu, istemcideki modelin (ör. Claude Desktop) test metnini yeniden yazmasına ya da gizli bir değeri taşımasına gerek bırakmayacak biçimde kuruludur:

| Araç / uç                                                                       | Ne yapar                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_test_templates`                                                           | `STUDIO_MCP_TEMPLATES_DIR` içindeki şablonları listeler (`name`, `title`, `params`). Metni döndürmez.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `run_test_template` (`template`, `environment`, `params?`, `agentId?`, `role?`) | Metni dosyadan okur, yalnız `{{ad}}` boşluklarını doldurur ve `POST /api/conversations` ile olduğu gibi gönderir. Eksik ya da fazladan değer hatadır. `{{secret:AD}}` boşluk sayılmaz, Studio'ya aynen gider. Dönüşte metin yer almaz.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `send_message` (`conversationId`, `text`, `questionId?`)                        | Kullanıcının sözünü süren konuşmaya olduğu gibi iletir (`POST /api/conversations/:id/messages`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `get_run_status` → `openQuestions`                                              | Koşu kullanıcıdan yanıt beklerken açık soruları döndürür (`GET /api/conversations/:id/workspace`). Gizli girdi isteyen soruda `codeEntryUrl` vardır.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `answer_question` (`questionId`, `answer`, `itemId?`)                           | Soruyu yanıtlar (`POST /api/questions/:id/answer`). Değer dönüşte yer almaz.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `stop_run` (`conversationId?`, `runId?`)                                        | Süren koşuyu / konuşmanın süren yanıtını durdurur (`POST /api/conversations/:id/cancel`). `send_message` süren yanıt varken reddedildiği için durdurmanın yolu budur.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `ask_user` (`questionId`, `itemId?`) + `ui://jarqa-studio/soru-karti.html`      | Soru kartı (MCP Apps, `io.modelcontextprotocol/ui`): soruyu sohbetin içinde gösterir; kullanıcı yanıtı karta yazar, kart yanıtı yalnız görünümlere açık `submit_answer` aracıyla (`_meta.ui.visibility: ["app"]`) Studio'ya iletir. Yanıt, modelin yazdığı bir araç çağrısından geçmez. Kart açılınca `card_opened` (yalnız görünümlere açık) ile bunu bildirir; `get_run_status` her açık soruda `card` alanını döner (`not_asked` / `pending` / `shown` / `not_shown`). Kart göstermeyen istemcide (terminal / CLI) `not_shown` görülür ve model soruyu sohbette sorup `answer_question` ile iletir. Üç yol da açıktır: kart, canlı izleme sayfası, sohbet; `/kod` bağlantısı da durur. |
| `GET` / `POST /kod/:jeton`                                                      | "Kod gir" sayfası: kullanıcı değeri buraya yazar, değer doğrudan Studio'ya gider; sohbete, araç çağrısına ve bu sunucunun günlüğüne girmez.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `GET /w/:runId`, `GET /f/:runId`                                                | Canlı izleme: `watchUrl` (koşu başlatan araçların ve `get_run_status`'un dönüşünde) koşu sürerken Studio'nun son karesini (`GET /api/test-runs/:id/frame`; JPEG ya da PNG) saniyede bir yenileyen sayfayı açar. Sayfada ajanın o an ne yaptığı (adım, sabit eşlemeyle okunur cümleye çevrilir: `src/step-text.ts`), son adımlar ve senaryo sayıları görünür. Koşu kullanıcıdan yanıt beklerken soru sayfada çıkar ve `POST /w/:runId/answer` ile oradan yanıtlanır (aynı imza; yalnız o koşunun açık sorusu; değer yanıta ve günlüğe yazılmaz). İkisi de imzalı ve sürelidir; kare adresi ana belirteçle açılmaz. Kare olduğu gibi gösterilir (gizleme uygulanmaz).                       |

"Kod gir" bağlantısı yetkinin kendisidir (ana belirteç istenmez): 192 bit rastgele, tek soruya bağlı, süreli (`STUDIO_MCP_CODE_LINK_TTL_SEC`), tek kullanımlık, en çok 5 başarısız gönderim. Biletler yalnız bellektedir; sunucu yeniden başlarsa bağlantılar geçersiz olur. Soran artık beklemiyorsa (`waiting` yok) değer **iletilmez**: yanıt koşuyu yeniden başlatırdı ve tek kullanımlık kodun formu çoktan kapanmıştır.

Sınır: sunucu açıklaması ve araç tanımları istemcideki modele bağlam verir, onu bağlamaz. Model bir aracı çağırmayı yine de reddedebilir; o durumda aynı iş Studio arayüzünden başlatılır.

## HTTP uçları

- `POST /mcp` — MCP (JSON-RPC). `Accept: application/json, text/event-stream` gerekir.
- `GET /r/:runId` — koşu raporu (HTML): özet ve hüküm, öne çıkan bulgular (beklenen ↔ ölçülen), kabul kriterleri kapsam tablosu, koşulamayan senaryolar, adımlar (küçük görselle), **bütün** ekran görüntüleri, video ve adım zaman damgalarından bölüm listesi, doğrulamalar, künye, sınırlamalar. Açık / koyu tema, telefonda tek sütun, saatler TSİ.
- `GET /c/:conversationId` ve `GET /j/:JIRA-ANAHTARI` — birleşik rapor: bir konuşmanın ya da bir Jira işinin bütün koşuları tek sayfada (en yeni 20 koşu).
- `GET /m/:evidenceId` — rapor sayfasının görsel ve video kaynağı. Yalnız görsel (png, jpeg, webp, gif) ve video (mp4, webm, quicktime, ogg) verir; bayt aralığı (`Range`) destekler (Studio desteklemediği için video burada bellekte tutulur). Hassas işaretli ve kayıp kanıt için sayfada adres üretilmez.
- **Bağlantı güvenliği.** Rapor ve medya adresleri `?e=<bitiş>&k=<imza>` taşır: imza tek bir hedefe (o koşu, o konuşma, o iş ya da o kanıt dosyası) bağlıdır ve sürelidir; **ana belirteç adrese girmez**, bu yüzden bağlantıyı paylaşmak MCP'yi paylaşmak değildir. Kapsamlı bağlantıyla açılan sayfa daha geniş rapora bağlantı göstermez. `/m` yalnız imzalı adresle açılır (ana belirteç yetmez). Eski `?token=<STUDIO_MCP_TOKEN>` ve `?by=conversation` bağlantıları ile `Authorization: Bearer` başlığı rapor sayfalarında çalışmaya devam eder; yeni bağlantı üretirken kullanılmaz. Belirteç değişirse bütün eski bağlantılar geçersiz olur.
- `GET /health` — bu sunucunun sağlığı + Studio `/api/health` yanıtı (Studio'ya ulaşılamazsa 502).
- `GET|DELETE /mcp` — 405 (oturum yok).
- Belirteçsiz/yanlış belirteçli her istek — 401.

## Elle deneme

```sh
curl -s http://127.0.0.1:8925/health -H "Authorization: Bearer $STUDIO_MCP_TOKEN"

curl -s -X POST http://127.0.0.1:8925/mcp \
  -H "Authorization: Bearer $STUDIO_MCP_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_environments","arguments":{}}}'
```

## ngrok ile yayımlama

```sh
ngrok http 8925
```

MCP adresi: `https://<ngrok-alanı>/mcp`, başlık: `Authorization: Bearer <STUDIO_MCP_TOKEN>`.

- Tünel açıldığında sunucu internetten erişilebilir olur ve `run_test` gerçek koşu başlatır; tek koruma Bearer belirtecidir. Uzun, rastgele bir belirteç kullanın (ör. `openssl rand -hex 32`) ve `test-token` gibi bir değerle tünel açmayın.
- Sunucu `Host` başlığını denetlemez (ngrok alan adıyla gelen istekler bu yüzden çalışır).
- İstemci yalnız OAuth destekliyor ve özel başlık gönderemiyorsa bu sunucuya bağlanamaz; OAuth desteği yoktur.

## Bir MCP istemcisine bağlama (ör. Claude Desktop)

Özel başlık gönderebilen her MCP istemcisi doğrudan bağlanır: adres `https://<dış-adres>/mcp`, başlık `Authorization: Bearer <STUDIO_MCP_TOKEN>`.

Yalnız yerel (stdio) sunucu tanımlayabilen istemcilerde `mcp-remote` köprüsü kullanılabilir. Claude Desktop için `claude_desktop_config.json` örneği:

```json
{
  "mcpServers": {
    "jarqa-studio": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://<dış-adres>/mcp",
        "--header",
        "Authorization:${STUDIO_MCP_AUTH}"
      ],
      "env": { "STUDIO_MCP_AUTH": "Bearer <STUDIO_MCP_TOKEN>" }
    }
  }
}
```

Belirteç bu dosyada düz metin durur; dosyayı paylaşmayın ve belirteci yalnız bu iş için üretin. Yapılandırmayı değiştirdikten sonra istemciyi yeniden başlatın.

Soru kartı (`ask_user`) yalnız MCP Apps arayüz uzantısını (`io.modelcontextprotocol/ui`) destekleyen istemcilerde kart olarak görünür; diğerlerinde araç metin döner ve `answer_question` ile "kod gir" bağlantısı kullanılır.
