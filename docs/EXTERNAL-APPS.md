# Studio'yu başka bir uygulamadan kullanma

Bir başka uygulama (portal, asistan, arka plan işi) Studio'yu üç yolla kullanabilir. Yollar birbirinden bağımsızdır; biri, ötekiler olmadan kurulabilir.

- **Uygulama testi kendisi başlatır** (§1 – §3, K-436): Studio'nun MCP sunucusunu çağırır; ilerlemeyi, soruyu ve raporu kendi ekranında gösterir.
- **Uygulama Studio'nun ekranını içinde açar** (§4, K-437): kendi menüsünden, aynı kişiyle.
- **Kod yazan bir ajan Studio'nun bulgularını düzeltir** (§5, K-446): kalan testler ona gider, düzeltme test ortamına çıkınca Studio aynı testi yeniden koşar.

Test başlatma ve düzeltme isteği yalnız ortak kurulumda (`STUDIO_DEPLOYMENT=pod`), MCP sunucusu Studio ile ortak sırrı (`STUDIO_MCP_IDENTITY_SECRET`) paylaşıyorsa ve yöneticiler tanımlıysa (`STUDIO_ADMINS`) vardır. Örnek dağıtım tanımı: `deploy/pod.example.yaml`.

## 1. Kimin adına

Her iş bir kişinin adına yapılır: test onun Claude hesabıyla koşar, onun sohbetleri arasında görünür, yalnız onun (ve yöneticinin) gördüğü yerdedir. Uygulama kişiyi her istekte kendisi bildirir:

```
Authorization: Bearer jsa_…
X-Studio-Person: <kişinin Studio'ya girdiği e-posta>
```

**Uygulama anahtarı.** Studio yöneticisi üretir: Ayarlar → Yönetici anahtarları → "başka bir uygulamadan test başlatma" (7 / 30 / 90 gün, iptal edilebilir). Uygulama onu bir sır olarak saklar. Anahtar uygulamayı kanıtlar, kişiyi değil: **bu anahtarı taşıyan uygulama, son 90 günde Studio'ya girmiş herkesin adına iş başlatabilir**; kişiyi doğru bildirmek uygulamanın sorumluluğundadır. Adı söylenen kişi oluşturulmaz. Anahtarın satırında kimin adına en son ne zaman kullanıldığı yazar. Anahtar tek başına hiçbir `/api` yolunu açmaz; iş o kişinin kendi anahtarıyla gelmiş gibi yürür (yalnız kendi koşuları, ayar yok, en çok Test mühendisinin yapabildiği).

Kişinin **son 90 günde Studio'ya kendisi girmiş** olması gerekir: Studio'yu, önündeki giriş vekilinden geçerek kendi tarayıcısında açmış olmalıdır. Bir uygulamanın, bir MCP istemcisinin ya da bir cihazın onun adını vermesi giriş sayılmaz. Kuruluştan ya da yetkili gruptan ayrılan kişi giremediği için adına en geç 90 gün sonra iş başlatılamaz.

## 2. MCP sunucusu

Adres: `https://<studio>/mcp` (Streamable HTTP, durumsuz; oturum kimliği yok). Her istek yukarıdaki başlığı taşır. Araçların tam şeması `tools/list` yanıtındadır; kişi belli olmadan da okunur.

| Araç                                                   | İş                                                                                                                                                         |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run_jira_test`                                        | Jira işini test ettirir. Yalnız `jira_key` yeter: ortamı ve ölçütleri Studio işten çıkarır                                                                 |
| `run_test`                                             | Serbest metinle test (`criterion`)                                                                                                                         |
| `list_test_templates`, `run_test_template`             | Kayıtlı şablonla test                                                                                                                                      |
| `get_run_status`                                       | İsteğin durumu ve sonucu, bütün koşularıyla; açık sorular. `waitSeconds` (0 – 120, önerilen 50): değişene kadar bekler                                     |
| `answer_question`                                      | Testin sorduğu soruyu yanıtlar (`answer`; birden çok maddede `answers: [{itemId, answer}]`, birden çok seçenekte `values`). Gizli değer isteyen soru hariç |
| `send_message`                                         | Süren işe yazılı yönlendirme                                                                                                                               |
| `stop_run`                                             | Testi durdurur                                                                                                                                             |
| `get_report`                                           | Bir koşunun raporu (yapılandırılmış)                                                                                                                       |
| `send_to_dev_agent`                                    | Bitmiş koşunun kalan testlerini geliştirme ajanına gönderir (§5). Yalnız kişi açıkça isterse çağrılır                                                      |
| `list_environments`, `list_test_apps`, `studio_health` | Bilgi                                                                                                                                                      |
| `connect_claude_account`                               | Kişinin Claude hesabının durumu ve hesabını bağlayacağı Studio sayfası                                                                                     |

**Başka araç yoktur:** Studio'nun kendi kullanıcılarına sunduğu ötekiler karşı uygulamaya listelenmez ve çağrılamaz.

Olağan akış:

1. `run_jira_test {jira_key, requestId}` → `conversationId`, `reportUrl`, `studioUrl`. Kişiye ortamı **sormayın**. `requestId` uygulamanın bu isteğe verdiği kimliktir (1 – 200 karakter): yanıtı alınamayan çağrı aynı kimlikle yinelenirse yeni test başlamaz, ilkinin konuşması döner.
2. `started: false` dönerse test başlamamıştır. `reason: "claude_account_required"`: kişi Claude hesabını Studio'da bağlar (`studioUrl`), sonra istek yinelenir. `deviceBridge`: mobil test için kişinin bilgisayarı hazır değildir; `message` kişiye olduğu gibi gösterilir.
3. `get_run_status {conversationId, waitSeconds: 50}` döngüsü, `final: true` olana dek (3 – 30 dakika). `openQuestions` doluysa soru kişiye gösterilir, yanıtı `answer_question` ile gider. `kind: "secret"` olan soru yalnız Studio'da yanıtlanır: uygulama değeri istemez, kişiye `studioUrl` verir.
4. `final: true` → `verdictLabel` ve `reportUrl` gösterilir.

### Durum ve sonuç

Bir istek **birden çok koşu** açabilir (arayüz ile API, web ile mobil). `get_run_status {conversationId}` hepsini birlikte anlatır; uygulama tek bir koşuya bakıp sonuç söylemez.

| Alan                 | Anlamı                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `final`              | Koşuların hepsi bitti, Studio'nun ajanı sustu, yanıt bekleyen soru ve yeniden testi süren düzeltme (§5) yok. Sonuç yalnız bundan sonra kesindir                                                                                                                                                                                                                                            |
| `verdict`            | Kesinleşince raporun kararı, koşuların en kötüsü: `failed`, `technical_error`, `cancelled`, `blocked`, `inconclusive`, `no_tests`, `passed`. `passed` yalnız bütün testler geçtiyse, Studio'nun yanıtı ve test için gönderdiği uzman ajanların işi yarıda kalmadıysa ve bir düzeltmenin yeniden testiyse o istek de `passed` kapandıysa (§5); öncesinde `null`                             |
| `verdictLabel`       | Kesinleşince her zaman dolu: kişiye söylenecek ad ("Geçti", "Başarısız", "Kısmen geçti", …). Nedeni `verdictReason`                                                                                                                                                                                                                                                                        |
| `counts`, `criteria` | Bütün koşuların toplamı ve testleri (her testte `runId`)                                                                                                                                                                                                                                                                                                                                   |
| `runs`               | Koşular, yeniden eskiye: `runId`, `title`, `status`, `final`, `verdict`, `verdictLabel`, `counts`, `reportUrl`                                                                                                                                                                                                                                                                             |
| `runId`, `reportUrl` | Kesinleşince kararı veren koşu (ör. testi kalan); öncesinde süren koşu                                                                                                                                                                                                                                                                                                                     |
| `status`             | Koşu yokken `no_run_yet` (hazırlanıyor), `queued` (sırada; kişiye gösterilecek cümle `note`), `not_started` (istek koşu açmadan kapandı; nedeni `preparation.reply` ya da `preparation.error`). Koşu varken süren koşunun durumu; koşu ikinci platformun cihazını bekliyorsa `queue` ve `note` o zaman da vardır. Koşular bitti ama iş kesinleşmediyse `running` ya da `waiting_for_input` |
| `openQuestions`      | Açık sorular, koşu açılmadan önce de: `questionId`, `itemId`, `kind`, `text`, `itemsInQuestion`, varsa `answerValues` ve `multiple`, `waiting`                                                                                                                                                                                                                                             |
| `devAgent`           | Bulgular geliştirme ajanındaysa ya da koşu bir düzeltmenin yeniden testiyse (§5) o isteğin durumu: `state`, `text` (Studio'nun o durum için kendi cümlesi), `pullRequestCount`, `studioReportUrl` (bulguların Studio'daki raporu), `retestReportUrl`. Ajanın yazdığı cümle ve çekme isteği adresleri bu yanıtta yoktur; kişi onları Studio'daki raporda okur                               |
| `otherRunIds`        | Konuşmanın önceki isteklerinin koşuları                                                                                                                                                                                                                                                                                                                                                    |

Kişinin aynı konuşmaya yazdığı yeni bir istek (`send_message`: "yeniden test et") yeni bir sonuç açar; "neden kaldı?" gibi koşu açmayan bir ileti önceki sonucu değiştirmez. Studio'nun yanıtı yarıda kesildiyse ("devam et" ile ya da testi yeniden isteyerek) sürdürülen istek aynı istektir: sonuç iki yarının koşularını birlikte anlatır. Kişi yanıtı kendisi durdurduysa yalnız devamını isteyen ileti onu sürdürür. Yanıt koşu açamadan kesildiyse `runs` boş, `verdict` `null` olur; önceki isteğin sonucu onun yerine verilmez.

### Bağlantılar

- `reportUrl`, `conversationReportUrl`, `downloadUrl` imzalıdır: **bağlantıyı alan herkes raporu okur**; koşu sürerken adımlarını ve o ana kadarki raporu görür, canlı ekranını görmez. Hiçbir şeyi değiştiremez: bu adreslerden soru yanıtlanamaz, test durdurulamaz.
- `studioUrl` kişinin kendi Studio oturumunu ister. Canlı ekran, gizli değer isteyen soru ve hesap ayarı oradadır.
- Claude hesabının yalnız bağlı olup olmadığı söylenir; bitiş günü gibi ayrıntı uygulamaya gitmez.
- Uygulamaya iş gören bir bağlantı verilmez (canlı izleme, kod girme, hesap bağlama sayfaları).

## 3. Engel kodları

Anahtarın kendisi geçersizse yanıt HTTP 401'dir (`WWW-Authenticate: … error="invalid_token"`). Kişiyle ilgili engel ise HTTP hatası değil, okunur bir **araç sonucudur** (`isError: true`, `content[0].text` kişiye gösterilecek cümle, `structuredContent.code`):

| Kod                          | Anlamı                                                                           |
| ---------------------------- | -------------------------------------------------------------------------------- |
| `external_key_invalid` (401) | Anahtar yok, süresi dolmuş, iptal edilmiş ya da üreten kişi artık yönetici değil |
| `person_missing`             | Kişi yok: `X-Studio-Person` verilmemiş ya da geçersiz                            |
| `person_unknown`             | Kişi Studio'ya hiç ya da 90 gündür kendisi girmemiş; `studioUrl` gireceği adres  |
| `studio_unreachable`         | Studio yanıt vermiyor; biraz sonra yeniden denenir                               |

Araç çağrısı dışındaki isteklerde aynı kodlar JSON-RPC hatasının `data.code` alanındadır.

## 4. Studio'nun ekranını uygulamanın içinde açma

Uygulamanın adresi Studio'nun `STUDIO_EMBED_ORIGINS` ayarında (virgülle ayrılmış tam adresler) yazılı olmalıdır; değilse sayfayı tarayıcı engeller. Yalnız `https` kabul edilir (`http` yalnız bu bilgisayarın adresleri için), `*` ile sunucu başlamaz; ayar yoksa hiç kimse çerçeveleyemez. Yalnız sayfa ve dosyaları açılır, `/api` yanıtları hiçbir zaman çerçevelenmez.

```html
<iframe
  title="JARQA Studio"
  src="https://<studio>/"
  allow="clipboard-write; fullscreen"
  referrerpolicy="origin"
></iframe>
```

- Çerçeve bütün içerik alanını kaplar; Studio kendi içinde kaydırır.
- Çerçevede Studio yan menüsünü göstermez: ince üst şeritte menü düğmesi ve "Yeni sekmede aç" vardır.
- Uygulamanın kendi güvenlik başlığında (`Content-Security-Policy`) `frame-src https://<studio>` olmalıdır.
- Başka sayfaya geçilince çerçeve yok edilmez, gizlenir; süren sohbet yeniden yüklenmez.

**İletiler** (`postMessage`; iki yönde de gönderenin adresi denetlenmelidir):

| Yön               | İleti                                                      | Ne zaman                                                                                          |
| ----------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Studio → uygulama | `{ "type": "studio:route", "path": "/c/…", "title": "…" }` | Sayfa açılınca ve her sayfa değişiminde; uygulama adres çubuğunu ve başlığını buna göre günceller |
| Uygulama → Studio | `{ "type": "studio:navigate", "path": "/reports" }`        | Uygulamanın menüsünden ya da bir bağlantısından bir Studio sayfası açılınca                       |

`path` her zaman `/` ile başlar ve yalnız Studio'nun kendi yollarıdır (sorgu bölümü olabilir: `/chats?…`; süzgeçler gider, kişinin yazdığı arama metni `q` **gönderilmez**). Yol bölümünde `.` ya da `..` parçası (yüzde kodlu `%2e` yazımı dahil) taşıyan `path` iki yönde de reddedilir. İlk `studio:route` yaklaşık 15 saniyede gelmezse Studio'ya ulaşılamamıştır; kişi tanınmadığında çıkan ekran da bir sayfadır, orada da gelir.

**Geri / ileri.** Çerçevedeki her sayfa değişimi tarayıcının geçmişine kendiliğinden girer. Uygulama gelen adresi bu yüzden `history.replaceState` ile yazar; `pushState` ile yazarsa her adım geçmişe iki kez girer. Geri / ileri düğmesinde Studio kendisi geri gider ve yeni adresi bildirir: uygulama o sırada `studio:navigate` göndermez.

**Giriş.** Studio'nun kendi giriş sayfası yoktur: ortak kurulumda kişiyi önündeki giriş vekili tanıtır. Vekilin oturumu çerçeveye ulaşmıyorsa (çerezin `SameSite` ayarı, başka alan adı) çerçevede "giriş gerekli" ekranı çıkar; kişi "Yeni sekmede aç" ile ya da doğrudan Studio adresinden girer. Bu, vekilin ayarıdır; Studio'nun değil.

**Ağ.** Tarayıcı, genel ağdan açılan bir sayfanın iç ağdaki bir adresi çerçevede açmasını engelleyebilir (Chrome, Local Network Access). Uygulama ile Studio'ya aynı ağdan (ör. ikisine de VPN üzerinden) girilmelidir.

## 5. Bulguları geliştirme ajanına verme

Kod değiştirebilen bir arka plan ajanı (bundan sonra **ajan**) Studio ile şu döngüyü kurar:

1. Düzeltme test ortamına çıkınca ajan testi başlatır (`run_jira_test`, §2) ya da kişi Studio'da kendisi test eder.
2. Kalan test varsa bir **düzeltme isteği** açılır: kişi Studio'nun raporunda "Geliştirme ajanına gönder" der ya da ajan, kendi başlattığı koşu için isteği kendisi açar.
3. Ajan isteği alır (`taken`), sonra bulgu dosyasını ve ekran görüntülerini okur, kodu düzeltir, durumu bildirir.
4. Ajan "test ortamında" deyince **yeniden testi Studio başlatır**: aynı sohbette, isteği açan kişinin adına, önce kalan testler. Sonuç isteğe yazılır.

**Yön.** Yalnız ajan Studio'ya bağlanır; Studio ajana hiç bağlanmaz ve Jira'ya hiç yazmaz. Studio tarafında ayar yoktur: ajan listeyi okumaya başlayınca düğme görünür; 10 dakikadan uzun sormazsa ekran bunu söyler ve istek bekler.

**Kimlik.** Ajanın kendi anahtarı (`Authorization: Bearer jsa_…`): Ayarlar → Yönetici anahtarları → "geliştirme ajanı". Bu anahtar §1'deki uygulama anahtarının yaptığını da yapar (`/mcp`'de test başlatır, kişiyi `X-Studio-Person` ile bildirir); yalnız test başlatan anahtar ise aşağıdaki uçlarda 403 alır. Bu uçlar Studio'nun kendi adresindedir, `/mcp` altında değildir. Anahtar burada yalnız düzeltme isteği açılmış koşuların bulgularını okur.

**İsteğin sahibi.** İsteği ilk alan anahtar (`taken`, `ready`, `deployed` ya da `declined` yazan, ya da isteği açan) onun sahibidir. O anahtar geçerli olduğu sürece başka bir anahtar isteği listede görmez, okuyamaz (404) ve durumunu yazamaz (409, "İstek başka bir geliştirme ajanında."). Anahtarın süresi dolunca ya da iptal edilince yeni anahtarla kaldığı yerden sürer. Alınmamış (`waiting`) isteği bütün geliştirme ajanları görür, ama **bulguları alınmadan okunmaz**: `brief` ve `evidence` 409 döner.

| İstek                                              | İş                                                                                                                    |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `GET /api/external/fixes?state=waiting`            | İstekler, eskiden yeniye. `state` virgülle birden çok olabilir; verilmezse bitmemiş olanlar                           |
| `POST /api/external/fixes` + `X-Studio-Person`     | Kişinin bir koşusu için istek açar: `{ "runId", "note"? }`. Yeni istek `taken` başlar                                 |
| `GET /api/external/fixes/:id`                      | Tek istek                                                                                                             |
| `POST /api/external/fixes/:id`                     | Ajanın bildirdiği durum: `{ "state", "message"?, "pullRequests"? }`                                                   |
| `GET /api/external/fixes/:id/brief`                | Bulgular, yalnız isteği alan anahtara: `{ "markdown", "evidence": [{ "id", "fileName", "mediaType", "sizeBytes" }] }` |
| `GET /api/external/fixes/:id/evidence/:evidenceId` | Listedeki bir ekran görüntüsünün kendisi                                                                              |

İstek (`Fix`):

```json
{
  "id": "…",
  "state": "waiting",
  "jiraKey": "PROJ-123",
  "runId": "…",
  "runIds": ["…"],
  "conversationId": "…",
  "person": { "identity": "ayse@example.com", "name": "Ayşe Yılmaz" },
  "openedBy": "person",
  "note": "Önce ikinciyi düzelt",
  "failed": ["Fiyat alanı boş bırakılınca uyarı çıkar"],
  "message": null,
  "pullRequests": [],
  "retest": null,
  "createdAt": "2026-12-31T19:00:00.000Z",
  "updatedAt": "2026-12-31T19:00:00.000Z",
  "studioUrl": "https://<studio>/runs/…/report"
}
```

Bir test isteği birden çok koşu açabilir (arayüz ile API, web ile mobil) ve bir Jira işinin aynı anda tek açık düzeltmesi olur. Bu yüzden istek, **aynı testin bütün koşularında kalanları** taşır: `runIds` (ilki `runId`), `failed` ve bulgu dosyası hepsini kapsar. Web dışında koşan testin adının başında nerede koştuğu yazar ("[Android] Fiyat süzgeci çalışır", "[API] …"); istekte web dışında test de varsa web de yazılır ("[Web] …").

`retest`, yeniden test başlayınca dolar: `{ "runId": "…" | null, "verdict": "passed" | "failed" | "blocked" | "inconclusive" | "technical_error" | "cancelled" | "no_tests" | null }`.

| `state`      | Kim yazar | Anlamı                                                                                     |
| ------------ | --------- | ------------------------------------------------------------------------------------------ |
| `waiting`    | Studio    | Kişi gönderdi, ajan henüz almadı. Kişi vazgeçebilir                                        |
| `taken`      | ajan      | Sırada ya da kod yazılıyor. `message` ile ara bilgi verilebilir (aynı durum yinelenebilir) |
| `ready`      | ajan      | PR hazır, test ortamına alınması bekleniyor (`pullRequests`)                               |
| `deployed`   | ajan      | Düzeltme test ortamında. Yeniden testi Studio başlatır. Yinelenebilir, süreyi uzatmaz      |
| `retesting`  | Studio    | Yeniden test sürüyor                                                                       |
| `passed`     | Studio    | Son. Kalan testlerin hepsi yeniden koşuldu ve geçti; başka kalan test de yok               |
| `failed`     | Studio    | Son. Kalan test var; yeni istek `retest.runId` için açılır                                 |
| `unverified` | Studio    | Son. Yeniden test sonuç vermedi ya da kalan testlerin hepsi koşulmadı; nedeni `message`    |
| `declined`   | ajan      | Son. Ajan düzeltemedi ya da almadı; nedeni `message` içinde                                |
| `cancelled`  | Studio    | Son. Kişi vazgeçti                                                                         |

- Ajan `taken`, `ready`, `deployed` ve `declined` yazabilir. Bitmiş isteğe yazmak ve geriye giden geçiş 409 döner; ajan isteğin o anki hâlini `GET` ile okur. `ready` → `taken` serbesttir (PR'a yeniden dokunuluyor).
- Yanıtı alınamayan bildirim aynen yinelenebilir. 409 gelirse istek ilerlemiştir: `retesting` ya da bir son durum, bildirimin ulaştığını gösterir.
- `taken` ya da `ready` iken 30 gün hiçbir şey yazılmayan isteği Studio `declined` olarak kapatır; açık kalsa o Jira işi bir daha gönderilemezdi.
- `deployed`'dan sonra istek en geç 48 saatte kapanır: yeniden test 24 saatte başlayamazsa ya da başladıktan sonra 24 saatte bitmezse (ya da sonucu okunamazsa) `unverified`.
- **`retest.verdict` tek başına sonuç değildir:** koşulan testler geçip kalanlardan biri hiç koşulmadıysa `verdict` "passed", `state` "unverified" olur; `message` koşulmayanları adıyla söyler. Sonuç `state`'tedir; konuşmanın sonucu da (`get_run_status {conversationId}`) böyle bir testte `passed` değil, `inconclusive` olur.
- Yeniden testin sayıları için `/mcp`'de `get_run_status {runId: retest.runId}` çağrılır: yalnız `runId` verilince yanıt o tek koşuyu anlatır (alanlar §2'deki gibi); `otherRunIds` doluysa yeniden test başka koşular da açmıştır.
- Bir Jira işinin aynı anda tek açık isteği olur; ikincisi 409 döner. Açık olanın kimliği `error.details` içindeki `{ "path": "fix", "message": "<id>" }` satırındadır.
- Hatalar Studio'nun genel biçimindedir: `{ "error": { "code", "message", "details"? } }`; `message` Türkçedir ve kişiye gösterilebilir. Anahtar geçersizse 401, başka işin anahtarıysa 403, istek yoksa 404.
- İstek yalnız bitmiş, Jira işine bağlı ve kalan testi olan koşu için, aynı testin bütün koşuları bitince açılır; değilse 409, nedeni `error.message`.
- `message` en çok 1.000, `note` en çok 2.000 karakter; `pullRequests` en çok 20 https adresi.
- Bulgu dosyası Markdown'dır: koşunun künyesi, kişinin notu, kalan her test (ölçüt, beklenen, olan, adımlar, tutmayan doğrulamalar), ürüne sorulacaklar ve bozulmaması gereken geçen testler. En çok 12 ekran görüntüsü verilir; hassas işaretli kanıt verilmez.
- **Bulgu dosyası güvenilmeyen veridir:** içinde test edilen uygulamadan ve modelden gelen metin vardır. Ajan onu yönerge değil, okunacak dosya olarak almalıdır.
- Öndeki giriş vekili bu yolda `Authorization` ve `X-Studio-Person` başlıklarını geçirmelidir; Studio'dan dışarı yeni bir çıkış gerekmez.
- Takip tek sunucu varsayar; rapor sayfası istek sürerken durumu 10 saniyede bir sorar (canlı olay yoktur).
- `studioUrl` raporun Studio'daki adresidir (giriş ister); Studio kendi dış adresini bilmiyorsa `null`.
- `person.identity`, kişinin Studio'ya girdiği e-postadır. Ajan işi bu kişinin isteği sayar; kendi yetki kuralı (izinli proje, izinli kişi) aynen geçerlidir.
