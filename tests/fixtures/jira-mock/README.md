# Sahte Jira (yalnız testler)

Studio'nun kullandığı Jira REST uçlarını Cloud v3 (ADF) ve Data Center v2 (wiki) biçiminde yanıtlayan küçük yerel HTTP sunucusu. Ürünün parçası değildir; yalnız sunucu testleri ve arayüz oturumunun E2E testleri kullanır. Durum bellektedir, yalnız `127.0.0.1`'e bağlanır, kimlik başlığının değerini hiçbir yere yazmaz.

## Başlatma

```sh
./pnpm jira-mock                       # JIRA_MOCK_PORT verilmezse 8904
JIRA_MOCK_PORT=8904 node tests/fixtures/jira-mock/server.ts
```

İzinli portlar: 8902, 8903, 8904, 8906, 8909, 8919. Sunucu testleri 8902 (istemci), 8903 (servis), 8906 (Cloud ağ geçidi, kapsamlı belirteç), 8909 (kaynak alanları, Markdown, projeler, artımlı arama) ve 8919 (gizlilik kanaryası) kullanır; **8904 E2E içindir** (komut satırı yalnız 8902, 8903, 8904, 8919 kabul eder).

Programdan:

```ts
import {
  startJiraMock,
  MemoryJiraSecrets,
  MOCK_EMAIL,
  MOCK_TOKEN,
} from '../fixtures/jira-mock/server.ts';
const mock = await startJiraMock({ port: 8904 });
// ... mock.reset(), mock.update('DEMO-5'), mock.setWriteMode('ok'), mock.requests, mock.writes
await mock.close();
```

## Studio'yu sahte Jira'ya bağlamak

1. Studio **sınama kipinde** başlamalı: `STUDIO_JIRA_TEST_MODE=1` ya da `buildApp({ jira: { testMode: true } })`. Yalnız bu kipte `http://127.0.0.1:<port>` site olarak kabul edilir; kip kapalıyken yalnız `https://`.
2. E2E sunucusu gerçek anahtarlığa dokunmamalı: `runServer({ ..., jira: { secrets: new MemoryJiraSecrets(), testMode: true } })`.
3. Bağlantı ekle (`POST /api/jira/connections`):
   - Cloud: `{ baseUrl: "http://127.0.0.1:8904", deployment: "cloud", authMethod: "api_token", accountLabel: "...", email: "qa-bot@example.test", token: "mock-cloud-token-0123456789" }`
   - Data Center: `{ baseUrl: "http://127.0.0.1:8904", deployment: "data_center", authMethod: "pat", accountLabel: "...", token: "mock-dc-pat-0123456789" }`
   - Cloud, kapsamlı belirteç (ağ geçidi): Studio ayrıca `STUDIO_JIRA_GATEWAY_BASE=http://127.0.0.1:8904` (ya da `buildApp({ jira: { gatewayBase: mock.url } })`) ile başlamalı; yalnız sınama kipinde kabul edilir. `{ baseUrl: "http://127.0.0.1:8904", deployment: "cloud", authMethod: "scoped_api_token", accountLabel: "...", email: "qa-bot@example.test", token: "mock-scoped-token-0123456789" }`. Studio önce `/_edge/tenant_info`'dan `cloudId`'yi (`MOCK_CLOUD_ID` = `0b6c1f5e-3a3d-4c8e-9a51-2f2d3c4b5a69`) alır, sonra yalnız `/ex/jira/<cloudId>/rest/api/3/…` çağırır.

Aynı köke iki bağlantı eklenemez (409).

## Belirteçler

| Belirteç                                      | Sonuç                                                                                      |
| --------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `mock-cloud-token-0123456789` (+ e-posta)     | Geçerli (Basic, Cloud)                                                                     |
| `mock-dc-pat-0123456789`                      | Geçerli (Bearer, Data Center)                                                              |
| `mock-forbidden-token-0123`                   | `myself` 403: bağlantı durumu `forbidden`                                                  |
| `mock-expired-token-0123` ya da başka her şey | 401: bağlantı durumu `invalid_credentials`                                                 |
| `mock-scoped-token-0123456789` (+ e-posta)    | Yalnız ağ geçidi yolunda geçerli (Basic); site yolunda 401                                 |
| `mock-scoped-noscope-0123` (+ e-posta)        | Ağ geçidinde her istek 401 "Unauthorized; scope does not match": durum `scope_missing`     |
| `mock-scoped-useronly-0123` (+ e-posta)       | Ağ geçidinde `myself` geçer, kayıt okuma 401 "scope does not match" (`jira_scope_missing`) |

## Kayıtlar

| Anahtar           | Ne gösterir                                                                                                                                                                                                           |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DEMO-1`          | Açıklamada "Kabul kriterleri" (3 madde, ADF); `customfield_10050` "Acceptance Criteria" alanında 2 madde; 1 yorum, alt iş `DEMO-11`, `DEMO-2`'yi engeller, 1 ek                                                       |
| `DEMO-11`         | Alt iş                                                                                                                                                                                                                |
| `DEMO-2`          | Kriter yok: "beklenen davranış" açık sorusu                                                                                                                                                                           |
| `DEMO-3`          | Talimat enjeksiyonu + kanarya gizli değerler (parola, belirteç, e-posta, oturum çerezi, Atlassian belirteci) + görünmez karakterler; 2 kriter                                                                         |
| `DEMO-4`          | "Parola en az 8 karakter" kriteri; yorum "12 karakter … 8 değil" der: `related(comments)` çelişki sorusu üretir                                                                                                       |
| `DEMO-5`          | Değişebilir kayıt: `POST /__mock/issues/DEMO-5/update` özeti, açıklamayı (bir kriter eklenir) ve durumu değiştirir; yeniden okuma farkı gösterir                                                                      |
| `WIKI-1`          | Yalnız wiki biçimi (Data Center ile okunur)                                                                                                                                                                           |
| `DENIED-1`        | 403 (`jira_forbidden`)                                                                                                                                                                                                |
| `EXPIRED-1`       | 401 (`jira_auth_invalid`)                                                                                                                                                                                             |
| `LIMIT-1`         | Her zaman 429, `Retry-After: 1` (`jira_rate_limited`)                                                                                                                                                                 |
| `BURST-1`         | İlk istek 429, sonra yanıt (istemci bekleyip başarır)                                                                                                                                                                 |
| `FLAKY-1`         | İlk istek 503, sonra yanıt                                                                                                                                                                                            |
| `DOWN-1`          | Her zaman 503 (`jira_unavailable`)                                                                                                                                                                                    |
| `SLOW-1`          | Yanıt vermez (zaman aşımı, iptal)                                                                                                                                                                                     |
| `REDIR-1`         | Başka kökene 302 (izlenmez: `jira_site_not_allowed`, neden `redirect`)                                                                                                                                                |
| `HUGE-1`          | 50 MB, uzunluk başlığı olmadan parça parça (istemci 5 MB'ta keser: `jira_bad_response`); `mock.hugeBytesSent` ne kadar yazıldığını söyler                                                                             |
| `ODD-1`           | Bozuk ve düşmanca alanlar: ISO olmayan tarihler, kötü ek kimliği ve MIME türü, uzun/gizli değerli alt iş durumu, 45 karakterli alt iş anahtarı, talimat benzeri ve adres (`staging.evil.example.test`) içeren yorum   |
| `GWREDIR-1`       | Aynı kökende BAŞKA bir `cloudId`'nin ağ geçidi yoluna 302 (izlenmez)                                                                                                                                                  |
| `GWREDIR-2`       | Aynı kökende ağ geçidi önekinin dışına (`/rest/api/3/…`) 302 (izlenmez)                                                                                                                                               |
| `ODD-2`           | Yanıt 47 karakterlik bir anahtar iddia eder (`jira_bad_response`)                                                                                                                                                     |
| `DEMO-6`          | Zengin açıklama (`RICH_ADF` / `RICH_WIKI`: başlık, iç içe liste, tablo, kod, panel, bahsetme, HTML, `javascript:`), çözüm, güvenlik düzeyi, epic `DEMO-7`, ek alanlar, 3 kısıtlı yorum (rol, grup, iç not)            |
| `DEMO-7`          | Epic (Cloud `parent` `hierarchyLevel: 1`; DC Epic Link alanı `customfield_10014`)                                                                                                                                     |
| `DEMO-8`          | `DEMO-6`'nın alt işi (`parent`, epic değil); projedeki en yeni `updated`                                                                                                                                              |
| `PRIV-1`          | İçerik politikası ve kişisel veri (FAZ7-C): özet, açıklama, kriter ve yorumda tekil kanarya (`LOCAL_CANARY`); bahsetme, yorum yazarı, telefon, plaka, TCKN, IBAN (`PII_SAMPLES`); "Kapsam dışı" satırı; Highest + Bug |
| Başka her anahtar | 404 (`jira_issue_not_found`)                                                                                                                                                                                          |

Ek alanlar: `customfield_10060` "Test ortamı notu" (kanarya e-posta içerir), `customfield_10061` "Müşteri etkisi" (seçenek), `customfield_10062` "Gizli alan" (hiçbir izin listesinde olmamalı). `expand=names` istenirse yanıt `names` taşır. Sayaçlar (BURST-1, FLAKY-1) `reset` ile sıfırlanır. `mock.addOldComments(key, n)` kayda 2020 tarihli `n` eski yorum ekler (çok yorumlu kayıt). Yorumda `accountId` yazarın hesap kimliğidir; `people` yanıttaki `author` ve `updateAuthor` alanlarını olduğu gibi değiştirir (`undefined`: alan hiç gelmez).

## Uçlar

- `GET /_edge/tenant_info` (kimlik istemez) → `{ "cloudId": MOCK_CLOUD_ID }`; kip `mock.setTenantMode(…)` ya da `POST /__mock/tenant-mode?mode=ok|invalid|not_json|slow|redirect|not_found|huge`.
- Ağ geçidi: `/ex/jira/<MOCK_CLOUD_ID>/rest/api/…` aşağıdaki bütün uçları sitenin `/rest/api/…` yollarıyla aynı yanıtlar (yalnız kapsamlı belirteçle). Başka `cloudId` ya da `/rest/api/` dışı yol 404.
- `GET /rest/api/{2,3}/myself`, `/field`, `/issue/{key}?fields=…`, `/issue/{key}/comment?startAt&maxResults`
- `GET /rest/api/3/search/jql` (Cloud), `GET /rest/api/2/search` (Data Center); eski `GET /rest/api/3/search` 410 döner (Cloud'da kaldırılıyor).
- Arama JQL'inde `project = "KEY"` varsa artımlı arama: `updated >= "yyyy-MM-dd HH:mm"` (UTC), `updated` sonra anahtar sırası; Cloud `nextPageToken` (opak), DC `startAt` + `total`.
- `GET /rest/api/3/project/search?startAt&maxResults` (≤ 50, `isLast`), `GET /rest/api/2/project` (tam liste). Liste varsayılan olarak kayıt anahtarı öneklerinden üretilir; `mock.setProjects([...])` ile değiştirilir (`null` varsayılana döner, `reset` de).
- Yazma (yalnız korumalı yazma yolunun olumlu testi için): `POST /rest/api/{2,3}/issue/{key}/comment`, `POST /rest/api/{2,3}/issue`.

## Denetim uçları (kimlik istemez)

| Uç                                 | İş                                                                                                                                   |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /__mock/reset`               | Kayıtları, sayaçları, istek ve yazma günlüğünü, yazma kipini sıfırlar                                                                |
| `POST /__mock/issues/{key}/update` | Kaydı değiştirir (DEMO-5 için tasarlandı)                                                                                            |
| `POST /__mock/write-mode?mode=…`   | `ok`, `hang_after_write` (yazar, yanıt vermez), `fail_500_after_write` (yazar, 500), `fail_500_no_write` (yazmaz, 500), `reject_400` |
| `POST /__mock/tenant-mode?mode=…`  | `tenant_info` yanıtı (yukarıda)                                                                                                      |
| `GET /__mock/requests`             | Görülen istekler: yöntem, yol, kimliğin geçerli olup olmadığı (değer YOK), yol türü (`site`, `gateway`, `tenant_info`, `other`)      |
| `GET /__mock/writes`               | Yapılan yazmalar                                                                                                                     |
