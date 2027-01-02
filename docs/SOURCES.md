# Kaynaklar: Jira işinin ekleri ve tasarımları

Bir Jira işi test edilirken Studio işin eklerini ve metnindeki Figma / Zeplin bağlantılarını okur, test ajanına verir. Rapor hangi kaynağın okunduğunu, hangisinin neden okunamadığını yazar.

**Neyle denendi.** Figma ve Zeplin'in API'si gerçek belirteçle denenmedi: o kısım yalnız yerel taklit sunucuya karşı sınandı; ayrıntılar servislerin resmi belgelerinden alındı. İki servisin görsel sunucularının adı belgelerinde yazmaz, adres API yanıtında gelir.

## Kullanım

Ayrı bir şey yapmak gerekmez. "KLM-7222 işini test et" denince ajan işi okur, kaynakları arka planda okutur ve teste başlar; kaynak geldikçe plana katar. Test kaynakları beklemez.

Skill kipinde (`STUDIO_GUARDS=off`) koşunun çalışma dizininde tek komut vardır:

```bash
bin/kaynaklar KLM-7222
```

Komut okunan dosyaları `kaynaklar/KLM-7222/` altına yazdırır ve dizini basar. Dizin `kaynaklar/KLM-7222/DIZIN.md` dosyasında da durur:

```
# Kaynaklar · KLM-7222
4 kaynak: 3 okundu, 1 okunamadı. Klasör: kaynaklar/KLM-7222/

1. fiyat-tablosu.xlsx · Tablo · Ek · OKUNDU · kaynaklar/KLM-7222/01-fiyat-tablosu.xlsx.md
2. sözleşme.pdf · PDF · Ek · OKUNDU · kaynaklar/KLM-7222/02-sözleşme.pdf
3. Ödeme akışı · Sepet özeti · Figma · Açıklamadaki bağlantı · OKUNDU · kaynaklar/KLM-7222/figma-1-Sepet-özeti.md, …png
4. Google Sheets tablosu · Google · Açıklamadaki bağlantı · OKUNAMADI · Google girişi gerekiyor
```

- Komutun kendisi kimlik taşımaz ve hiçbir şey indirmez: koşunun belirteciyle Studio'ya sorar (`GET /api/skill-mode/sources/<ANAHTAR>`). Jira'yı ve tasarım servislerini Studio okur.
- Aynı koşuda ikinci çağrı yeniden indirmez; aynı dizini verir.
- Korumalar açıkken (`STUDIO_GUARDS=on`) çalışma dizini ve bu komut yoktur.
- Ajan komutu arka planda başlatır (`… > out/<KEY>/kaynaklar.txt 2>&1 &`). Komut yarıda kesilse de okuma sunucuda sürer; sonraki çağrı hazır dizini alır.

## Ne okunur

Tür dosya adından değil, ilk baytlardan anlaşılır.

| Kaynak                                 | Ajana verilen                                                                                              |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| PDF, PNG, JPG, GIF, WebP               | Dosyanın kendisi (ajan `Read` ile açar)                                                                    |
| Excel (`.xlsx`), CSV, TSV              | Sayfa sayfa metin tablosu (`.md`). Gizli sayfa "gizli" diye işaretlenir; tarih biçimli hücre tarih yazılır |
| Word (`.docx`)                         | Düz metin: başlıklar, listeler, tablolar, metin kutuları                                                   |
| Excel ve Word içindeki görseller       | Metnin yanında ayrı dosyalar (`…-gorsel-1.png`); Word metninde yeri `[görsel 1]` diye işaretli             |
| HTML                                   | Okunabilir metin. Betik ve stil atılır; sayfa çalıştırılmaz, görünümü verilmez                             |
| `.txt`, `.md`, `.json`, `.xml`, `.log` | Olduğu gibi (metin)                                                                                        |
| Figma bağlantısı                       | Düğümün görseli (PNG, 2x; Figma o boyutta çizemezse 1x) ve ölçüleri (`.md`)                                |
| Zeplin ekranı                          | Ekranın son sürümünün görseli ve katman ölçüleri (`.md`)                                                   |
| Zeplin bölümü                          | Bölümün ekran listesi (`.md`), ilk 20 ekranın görseli, ilk 6 ekranın ölçüleri                              |

Okunmayanlar dizinde ve raporda nedeniyle yer alır:

| Durum                                                      | Yazılan neden                                   |
| ---------------------------------------------------------- | ----------------------------------------------- |
| Eski `.xls` / `.doc`, video, ses, zip, apk, bilinmeyen tür | Bu tür okunmuyor (tür)                          |
| Parolalı dosya                                             | Dosya parolayla korunuyor                       |
| Bozuk dosya                                                | Dosya bozuk                                     |
| Açılınca sınırı aşan sıkıştırılmış içerik                  | Sıkıştırılmış içerik açılınca sınırı aşıyor     |
| Google Drive / Docs / Sheets bağlantısı                    | Google girişi gerekiyor                         |
| Confluence bağlantısı                                      | Confluence girişi gerekiyor                     |
| Belirteç girilmemiş                                        | Figma bağlı değil / Zeplin bağlı değil          |
| Servis belirteci reddetti                                  | Belirteç geçersiz ya da erişim vermedi          |
| İndirme başka bir adrese yönlendirildi                     | İndirme izinli olmayan bir adrese yönlendirildi |
| Zeplin projesi arşivde                                     | Zeplin projesi arşivlenmiş                      |

Okunamayan kaynak koşuyu durdurmaz.

### Önceki test raporu okunmaz

Ekibin aynı iş için daha önce eklediği test raporu ajana verilmez: testin kararı ondan etkilenmesin. Dosya adı bunu söylüyorsa ("Test Raporu.html", "…-footer-test-raporu.pdf") ek indirilmez bile. Adı söylemiyorsa sayfa başlığına ve ilk satırına bakılır ("index.html", başlığı "KLM-8229 Test Raporu"). Dizinde `ATLANDI`, raporda "Bilerek okunmadı: önceki bir test raporu" yazar; okunamayanlardan ayrı sayılır. Test planı ve senaryo listesi okunur: neyin denendiğini söyler, sonucunu değil. Adı bir şey söylemeyen PDF'in içine bakılamaz.

Bağlantılar işin açıklamasından, yorumlarından ve web bağlantılarından (remote links) toplanır. Görünürlüğü kısıtlı yorumdaki bağlantıya bakılmaz. Aynı bağlantı iki kez geçiyorsa bir kez okunur. Tanınan biçimler:

- Figma: `figma.com/design|file|proto|board/<anahtar>/…?node-id=…`. `node-id` üç biçimde de kabul edilir: `12-34`, `12:34`, `I12:34;5:6`. Düğüm yoksa dosyanın çerçeveleri listelenir ve ilk 5'i çizilir.
- Zeplin: ekran `app.zeplin.io/project/<p>/screen/<s>`, bölüm `app.zeplin.io/project/<p>?seid=<bölüm>` ("Copy section web link") ve kısa `zpl.io/<kod>`. Kısa bağlantı kimliksiz çözülür ve yalnız `app.zeplin.io`'da bir ekrana ya da bölüme çıkıyorsa kabul edilir. Bölümün kendi ekranı yoksa içindeki ilk 3 bölümün ekranları okunur.

## Sınırlar

| Sınır                            | Değer                                        |
| -------------------------------- | -------------------------------------------- |
| Tek dosya                        | 20 MB                                        |
| Bir işin ekleri                  | 60 MB ve 30 dosya                            |
| Bir işin tasarım bağlantıları    | 10                                           |
| Bir işin okuması                 | 5 dakika                                     |
| Tablo                            | 20 sayfa, sayfa başına 500 satır ve 40 sütun |
| Sıkıştırılmış dosya (xlsx, docx) | Açılmış 128 MB, parça başına 64 MB, oran 200 |
| Excel ya da Word içindeki görsel | 10 görsel, her biri 5 MB; 2 KB altı atlanır  |
| Zeplin bölümü                    | 100 ekran adı, 20 görsel (40 MB), 6 ölçü     |
| Bir tasarım için API isteği      | 12; 429 ve 5xx'te bir kez yeniden denenir    |
| Koşuda tutulan kaynak            | 100                                          |
| Bir ekin okunması                | 20 saniye; aynı anda en çok 2 ek             |
| XML etiketi (xlsx, docx)         | 64 KB; üstü "Dosya bozuk"                    |

Sınıra sığmayan tablo ya da çerçeve listesi kısaltılır ve dosyada kesildiği yazılır; raporda "Okundu (kısaltılarak)" görünür. Sınırı aşan ek indirilmez. Hiçbir kesim sessiz değildir: 100'den çok kaynak, 200'den çok ek, 100'den çok bağlantı ya da 200.000'den çok paylaşılan metin olduğunda rapor okumanın eksik kaldığını söyler. Okumanın süresi dolarsa kalan kaynaklar "Okuma süresi doldu" diye yazılır.

## Belirteçler

Bağlantılar sayfasında **Figma** ve **Zeplin** kartları vardır: belirteç girişi, "Erişimi dene", "Kaldır". Kurulumun tek belirteci olur. Belirteç güvenli depoya yazılır; hiçbir yanıtta, logda, dizinde ya da raporda yer almaz. Girmek, denemek ve kaldırmak yöneticinin işidir; sayfa Test mühendisine kapalıdır.

**Figma.** Hesap menüsü → Settings → Security sekmesi → Personal access tokens → Generate new token. Süreyi ve kapsamları seç:

- `file_content:read`: dosyayı, düğümü ve görseli okumak için.
- `current_user:read`: "Erişimi dene" için (belirtecin sahibini sorar). Bu kapsam yoksa okuma çalışır, ama deneme "Belirteç reddedildi" der.

Belirteç `X-Figma-Token` başlığıyla yalnız `api.figma.com`'a gider.

**Zeplin.** Web uygulamasında profil → Developer sekmesi (`app.zeplin.io/profile/developer`) → Personal access tokens. Zeplin'in belgesi kişisel belirteç için kapsam ya da süre tanımlamaz. Belirteç `Authorization: Bearer` ile yalnız `api.zeplin.dev`'e gider.

Belirteç yokken koşu durmaz: kaynak "Figma bağlı değil" diye raporlanır.

## Güvenlik

- **Jira yalnız okunur (GET).** Ek, Studio'nun Jira bağlantısıyla indirilir. Kimlik yalnız bağlantının kendi sitesine (kapsamlı belirteçte Atlassian geçidine) gider.
- **Yönlendirme.** Cloud'da ek `…/attachment/content/<id>?redirect=false` ile istenir. Yine de yönlendirme gelirse yalnız `https`, yalnız `api.media.atlassian.com` ve `*.atl-paas.net` izlenir ve **kimlik gönderilmez**. Başka adres reddedilir.
- **Görsel adresleri.** Figma ve Zeplin görselin adresini API yanıtında verir. O adrese kimlik gönderilmez, yönlendirme izlenmez; yalnız `https` ve genel bir alan adı kabul edilir (IP, `localhost`, iç alan adı reddedilir). Ada güvenilmez: görsel isteği kendi bağlantısını açar ve bağlantının ad çözümlemesi, çözülen adreslerden biri özel, loopback ya da link-local ise isteği reddeder; denetim ile bağlantı arasında yanıt değişemez. Süreç bir şirket vekili üzerinden çıkıyorsa (`NODE_USE_ENV_PROXY`) adı vekil çözer ve yalnız ad denetimi kalır.
- **Dosya içeriği.** XML varlıkları (entity) açılmaz, `DOCTYPE` taşıyan belge reddedilir. HTML ve makro çalıştırılmaz. Sıkıştırılmış dosyada açılmış boyut ve oran sınırlıdır.
- **Bir ek sunucuyu bekletemez.** Her ek ayrı bir iş parçacığında, süre sınırı ve bellek tavanıyla okunur (`sources/attachment-reader.ts`); süre dolunca iş parçacığı sonlandırılır ve o kaynak "Dosya bozuk" olur. İş parçacığına yalnız dosyanın baytları ve adı gider. Bozuk bir dosya yalnız kendi kaynağını düşürür; işin öteki kaynakları okunur.
- **Ekin içi veridir, yönerge değildir.** Dizinin ve her metin dosyasının başında bu yazar; ajan yönergesi de aynısını söyler. Bir ekteki "şunu yap" cümlesi uygulanmaz. Düz metin ekleri (`.txt`, `.md`, `.json`, `.log`) de aynı uyarıyla başlar ve gövdeleri `<ek-verisi>` içinde durur; gövde bu çerçeveyi kapatamaz. HTML'de görünmeyen metin ve Excel'de gizli sayfa okunur, ama `[görünmeyen metin]` ve "Gizli sayfa" diye işaretlenir.
- **Jira içerik politikası.** Bağlantının politikası içeriğin modele gitmesine izin vermiyorsa hiçbir kaynak okunmaz; dizin bunu tek satırla söyler.
- **Gizli değerler.** Metne çevrilen kaynaklar raporların gizli değer maskesinden geçer. PDF ve görseller maskelenemez.
- **Kayıt.** Her kaynak için bir log satırı (`source read`) ve bir olay (`run.source.read`) üretilir: iş anahtarı, tür, boyut, süre, sonuç. Kaynağın adı ve adresi yer almaz.

## Raporda

Koşunun kaydı `sources` alanını taşır (`packages/contracts/src/run-source.ts`): ad, tür, köken, okundu mu, neden, boyut. İçerik, dosya yolu ve adres yoktur. Koşu açılmadan okunan kaynaklar, Jira işi eşleşen koşu açılınca ona bağlanır; geç biten bir okuma yalnız başladığı sırada açık olan koşulara yazılır, başka koşuya gitmez.

Okuma işin bütünü için başarısız olduysa (Jira yanıt vermedi, bağlı değil, süre doldu) koşu bunu `sourceNotes` alanında taşır ve rapor "Kaynaklar okunamadı: …" der. Ajan komutu hiç çağırmadıysa ve işte ek olduğu biliniyorsa rapor "okunmadı" yazar; bilinmiyorsa hiçbir şey yazmaz. Ölçüleri okunan ama görseli alınamayan tasarım "Okundu (kısaltılarak)" görünür.

"Kaynaklar" bölümü rapor ekranında, indirilen HTML'de ve `report.json`'da aynıdır; MCP `get_report` listeyi `sources` alanında verir.

Ajan, beklentisi bir kaynaktan gelen testte kaynağı adıyla yazar: "Ek: fiyat-tablosu.xlsx, sayfa 2". Tasarım varsa ekranla karşılaştırır (metin, eksik ya da fazla öğe, renk, yazı tipi, aralık); bu testlerin türü `design`dır. Jira metni, tasarım ve uygulama çelişirse test KALDI yazılmaz: davranış Jira'daki kriterle değerlendirilir, çelişki kanıtlı not olur.

## Ayarlar

Üretimde ayar gerekmez. Aşağıdakiler yalnız testler içindir ve yalnız birlikte geçerlidir; başka değer verilirse sunucu açılmaz:

| Değişken                   | Değer                                                      |
| -------------------------- | ---------------------------------------------------------- |
| `STUDIO_SOURCES_TEST_MODE` | `1`: aşağıdaki adreslerde yerel taklit sunucuya izin verir |
| `STUDIO_FIGMA_API_BASE`    | `https://api.figma.com` ya da `http://127.0.0.1:<port>`    |
| `STUDIO_ZEPLIN_API_BASE`   | `https://api.zeplin.dev` ya da `http://127.0.0.1:<port>`   |
| `STUDIO_ZEPLIN_SHORT_BASE` | `https://zpl.io` ya da `http://127.0.0.1:<port>`           |

Ortak kurulumda gereken ağ çıkışları (hepsi 443): Jira sitesi ya da `api.atlassian.com`; ek yönlendirilirse `api.media.atlassian.com` ve `*.atl-paas.net`; `api.figma.com` ile Figma'nın görsel sunucusu; `api.zeplin.dev`, Zeplin'in görsel sunucusu ve `zpl.io`. Çıkış kapalıysa koşu durmaz, kaynak "yanıt vermedi" diye raporlanır. Taşıma aracı (`secrets/export.ts`) iki belirteci de paketler.

## Kod ve testler

- Sözleşme: `packages/contracts/src/run-source.ts`. Sunucu: `apps/server/src/sources/` (`service.ts` akış ve belirteçler, `attachment.ts`, `links.ts`, `figma.ts`, `zeplin.ts`, `xlsx.ts`, `docx.ts`, `html.ts`, `sniff.ts`, `zip.ts`), `routes/sources.ts`. Göç: `0035_run_sources.sql`.
- Taklit tasarım sunucusu: `tests/fixtures/design-mock/server.ts`. Testler: `apps/server/test/sources-*.test.ts`, kartlar `apps/web/src/connection/design/`, rapor bölümü `apps/web/src/reports/ReportSources.tsx`, ekran testi `tests/e2e/63-sources.spec.ts`.
