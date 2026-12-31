---
name: qa-test-akisi
description: Bir Jira işini ekibin QA akışıyla uçtan uca test eder ve "TEST RAPORU" biçiminde rapor ile sonuc.json yazar. İşi okur, kapsamı ve senaryoları açıklamadan ve geliştirici yorumlarından çıkarır, gerektiğinde şirket bilgisine sorar, test ortamında tarayıcıyla (JS, ağ, dataLayer) ve betiklerle (toplu HTTP) koşar. Hesaplar Studio kasasından gelir. "<KEY> işini test et", "QA yap", "test raporu yaz" isteklerinde kullanılır; skill kipinde çalışır.
metadata:
  studio-title: QA Test Akışı
  studio-version: 1.6.1
  studio-author: JARQA Studio
  studio-domain: qa-general
  studio-tags: "jira, uçtan uca, test raporu, skill kipi, playwright"
  studio-task-types: "ui_test, api_test"
  studio-supported-agents: "ui-test-expert"
  studio-required-capabilities: "ui_testing, test_design"
  studio-mode: skill
---

# QA Test Akışı

## Amaç

Bir Jira işinin kabul edilip edilemeyeceğine kanıtla karar vermek. Deneyimli bir insan QA mühendisi Claude ile nasıl çalışıyorsa öyle çalışılır: oturum açılır, sayfada JS çalıştırılır, ağ okunur, gerekiyorsa test ortamına yazılıp geri alınır, toplu kontroller betikle yapılır. Sonuç ekibin rapor biçimindedir: `out/<KEY>/rapor.md` ve `out/<KEY>/sonuc.json`.

Bu skill yalnız skill kipinde (Studio'nun `STUDIO_GUARDS=off` yürütücüsü) çalışır: Claude'un yerleşik araçları (Bash, Read, Write …), Playwright MCP tarayıcısı ve çalışma dizinindeki `bin/` yardımcıları gerekir.

## Ne zaman kullanılır

- "`<KEY>` işini test et", "`<KEY>` için QA yap", "test raporu yaz" istekleri.
- İşin kabul kriterleri test ortamında, tarayıcıda ya da HTTP ile sınanabiliyorsa.
- Kullanılmaz: yalnız senaryo tasarımı isteniyorsa (`test-scenario-design`); canlı ortamda test için (hiçbir zaman).

## Girdiler

- Jira iş anahtarı (`<KEY>`); iş `bin/jira-oku <KEY>` ile okunur.
- Studio'nun istemde verdiği bilgiler: kayıtlı test ortamları (ad, adres, vekil), hesaplar (hesap adı → kullanıcı adı, parolanın gizli girdi adı), tarayıcı sunucuları.
- Çalışma dizinindeki `hesaplar.md`: aynı hesap listesi (parola yok).
- Varsa: kullanıcının iletideki ek talimatı (hedef ortam, rol, kapsam).

## Ön koşullar

- İşin hedef ortamı bir kayıtlı test ortamı olmalı. Ortam ve hesap kullanıcıya SORULMAZ, 5. adımdaki gibi sen seçersin.
- Çalışma dizini: `bin/`, `out/`, `.claude/skills/`. Çıktılar `out/<KEY>/` altına yazılır.

## İş akışı

1. **İşi oku** (zorunlu) — `mkdir -p out/<KEY>/ekran out/<KEY>/betik` ve `bin/jira-oku <KEY> > out/<KEY>/is.txt`. Özet, durum, açıklama, bağlı kayıtlar, alt işler ve yorumlar gelir; ekler indirilmez (`!resim.png!` yalnız "tasarım görseli var" bilgisidir). Bağlı ya da üst kayıt kapsamı netleştiriyorsa onu da oku.
2. **Kapsamı çıkar** (zorunlu) — Kaynaklar, öncelik sırasıyla:
   - En son geliştirici özeti ("Yapılanlar", "PR açıldı", "Değişiklik özeti", "Kapsam dışı"): son kapsamdır. Orada çıkarılan ya da ertelenen maddeyi test etme, raporda "kapsam dışı (geliştirici yorumu)" yaz. Geliştiricinin "test ortamında doğrulanmalı" dediği her nokta senaryoya girer.
   - Açıklamadaki kabul kriterleri (Acceptance, AC, "-meli/-malı" maddeleri).
   - **Kayıtta kabul kriteri yoksa kullanıcıya sorma, sen çıkar:** özet, açıklama, yorumlar, bağlı kayıtlar ve gerekiyorsa şirket bilgisi. `is.txt`'te "Ajan çıkarımı" listesi varsa ondan başla. Çıkardığın kriterin dayanağını (`beklenen` yanında kaynağı) raporda yaz.
   - Yorumlardaki kontrol sorguları (SQL): hangi tablo ve alanı denetlediğini senaryoya çevir; veritabanı erişimi yoksa UI/API karşılığını ara.
   - Yorumlardaki API uçları: UI'ın yanında API'yi de sına (tarayıcının ağ kaydından ya da betikle).
   - Etkilenen komşu alanlar: aynı bileşeni kullanan ekranlar, gerileme, eski hatalar.
3. **Senaryoları yaz** (zorunlu) — İki tablo: **Fonksiyonel (F1, F2…)**: kabul kriterleri, rol ve yetki farkları, sınır değerler, boş/hatalı girdi, gerileme. **UI/UX (U1, U2…)**: yerleşim, hizalama, metin, duyarlı/mobil görünüm, erişilebilirlik; ölçülebileni ölç (`getComputedStyle`, `getBoundingClientRect`). Planı `out/<KEY>/plan.md` olarak kısa yaz: kriter → senaryo, rol, veri.
   - **Kabul kriteri verildiyse her kriter bir senaryoya bağlanır (zorunlu).** Görev metninde "Kabul kriterleri: bu görevin kapsaması gerekenler" bloğu varsa oradaki her kimlik (`C1`, `E3` …) için en az bir senaryo yaz ve senaryonun yanına kimliği not et. Koşuyu kapatırken `run.finish` `criteria` alanında kriter → senaryo adlarını bildir (ör. `{ "id": "C2", "tests": ["F3", "F4"] }`); `run.case` kullanıyorsan testi açarken `requirementIds` vermen yeter. `sonuc.json` senaryolarına da `"kriterler": ["C2"]` yaz. Sınayamadığın kriteri `run.finish` `untestable` alanında nedeniyle yaz (ör. ortam yazmaya kapalı, hesap yok); eşlenmemiş kriter varken `run.finish` koşuyu kapatmaz.
   - **Kriter kimlikleri.** `is.txt`'te "Kriter kimlikleri" bölümü varsa her testte kapsadığı kimliği yaz (`run.case` `requirementIds` ya da `sonuc.json` senaryosunda `"kriterler"`); rapor kriterleri testlere böyle bağlar.
   - **En az bir geçersiz girdi ya da sınır değeri senaryosu (zorunlu).** Her koşuda en az bir senaryo geçersiz girdiyi ya da sınırı sınar: boş / fazla uzun / biçimsiz değer, sınırın bir altı ve bir üstü, yetkisiz rolün aynı işlemi denemesi, yinelenen kayıt, geçersiz sıra. `run.case` kullanıyorsan testi `technique: 'negative'` ya da `'boundary'` olarak aç; kullanmıyorsan `run.finish` `boundaryTests` alanında senaryo adlarını yaz ve `sonuc.json` senaryosuna `"teknik": "negatif"` ya da `"sınır"` ekle. Gerçekten yapılamıyorsa `run.finish` `noBoundaryTest` alanında nedenini yaz; bunlardan biri olmadan koşu kapanmaz.
   - **Beklentinin kaynağı (zorunlu).** Arayüz senaryosunda beklentiyi yalnız kayıttan ya da şirket bilgisinden alma; ön yüz kodundan da doğrula (sayfanın yüklediği betiklerdeki rol / izin / doğrulama denetimi, yönlendirme tanımı ya da şirket bilgisindeki "kod" işaretli belge) ve her senaryoda dayandığın kaynağı yaz. Şirket bilgisi ile kodun ya da uygulamanın bugünkü davranışı çelişirse birini sessizce seçme: çelişkiyi iki kaynağıyla raporda "Çelişki" başlığı altında yaz. Kullanıcıya sorma; uygulamanın davranışı kaynaklardan birine uyuyorsa sonuç `geçti`dir (notuyla), hiçbirine uymuyorsa `kaldı`.
4. **Bilgiye sor** (gerektiğinde) — **Aramadan önce koşuyu aç:** arama dakikalar sürebilir ve koşu açılana kadar kişi ekranda hiçbir şey göremez. Ortam belliyse önce 5. ve 6. adımı yap (`run.start`), aramayı koşu açıkken yap. `bin/hindsight-ara "<soru>"` (tüm bankalar), `bin/hindsight-ara --banks` (bankaları listeler), `bin/hindsight-ara --bank <id> "<soru>"` (tek banka). Ekranın yolunu ya da iş kuralını bilmiyorsan, alanın anlamı belirsizse, test verisi gerekiyorsa ya da gerileme için eski hataları arıyorsan sor. Bir sorgu 10–45 sn sürer; amaçlı sor ve sayısını `hindsightQueries` alanına yaz.
5. **Ortamı ve hesabı seç** (zorunlu; ikisi de sorulmaz) — Hedef ortam Studio'nun istemde verdiği kayıtlı test ortamlarından biridir. İş kaydındaki canlı adresi o ortamın test karşılığına çevir (ör. `x.example.com/yol` → `test-x.example.com/yol`). Kayıtta adres ya da ortam adı yoksa işin konusuna (ekran, modül, ürün; ör. yönetim paneli işi → panelin ortamı) uyan ortamı seç. Hesap, Studio'nun verdiği listeden senaryonun rolüne ve adına göre seçilir; aynı işi gören birden çok hesap varsa ilkini al; yetki farkı varsa karşı örnek rolle de dene. Hesap listesi boşsa önce 6. adımı yap: `run.start` o ortamın kasasını yükler ve hesap adlarını sonucunda yazar. Seçtiğin ortamı ve hesabın kasadaki ADINI `run.finish` notunda ve son yanıtta bir kez yaz. Bkz. "Kurallar → Hesaplar".
6. **Koşuyu aç** (zorunlu) — Teste başlamadan Studio aracı `run.start` ile koşu aç (başlık + ortamın adresi). Açık koşu varsa o kullanılır. Koşuyu erken aç: iş okunup ortam seçilince, bilgi aramasını (4. adım) ve uzun hazırlığı beklemeden.
7. **Tarayıcıyla koş** (zorunlu) — Playwright MCP: `playwright` masaüstü (1440×900), `playwright-mobil` mobil öykünme. İkisi de başsız, yalıtılmış profillidir ve ortamın vekilini kullanır.
   - Gezinme ve etkileşim: `browser_navigate`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_fill_form`, `browser_select_option`, `browser_press_key`, `browser_wait_for`.
   - `browser_evaluate`: hesaplanmış stil, boyut, konum; `window.dataLayer`, DOM'daki sayılar, tablo satırları, localStorage. Uzun listeleri sayfada süz ve özetle.
   - `browser_network_requests` / `browser_network_request`: XHR/fetch istekleri, durum kodları, gövdeler. API'nin döndürdüğü veri UI ile tutarlı mı denetle; analitik istekleri için `static` seçeneğini de dene.
   - `browser_console_messages`: JS hataları. `browser_take_screenshot`: `out/<KEY>/ekran/` altına kısa, anlamlı adla (parola, kullanıcı adı yok). `browser_resize`: ara kırılımlar.
   - Açılır seçim kutuları: önce tıklayıp aç, `browser_snapshot` ile seçenekleri gör, seçeneğe tıkla; gerekirse `browser_evaluate` ile seçenek öğelerini listele.
   - Giriş yapınca oturum açık kalır. Rol değiştirmek için çıkış yap ya da `browser_close` ile tarayıcıyı kapatıp yeniden aç (profil yalıtılmış, oturum sıfırlanır). Yavaş sayfada `browser_wait_for` ile metin ya da süre bekle.
8. **Betikle toplu denetle** (gerektiğinde) — Çok sayıda adres, yönlendirme, durum kodu ya da meta etiket için betik yaz ve `out/<KEY>/betik/` altına koy. Örnek (en çok 8 paralel; vekil Studio'nun ortam bilgisindeki adrestir):

   ```bash
   cat urls.txt | xargs -P 8 -I{} curl -s -o /dev/null --socks5-hostname <vekil-host:port> \
     -w '%{http_code} %{url_effective} %{redirect_url}\n' --max-time 30 '{}'
   ```

   Yalnız test ortamının kökenlerine istek at. Kimlik gerektiren API çağrısında belirteci tarayıcı oturumundan al (`browser_evaluate` ile); belirteci dosyaya ya da rapora yazma, betiğe ortam değişkeniyle ver.
9. **Karar ver** (zorunlu) — Her senaryonun sonucu: `geçti`, `kaldı`, `koşulamadı`, `ürüne sorulacak` (doğru davranış hiçbir kaynakta yazmıyor; `urunSorusu` alanına tek soru yaz), `N/A` (kapsam dışı ya da uygulanamaz), `bilgi` (gözlem, karar dışı). İşin kararı "Karar noktaları"ndaki ölçütlerle verilir.

   **Doğrulama deterministik olmalı — gözle değil, ölçerek (zorunlu).** Bir senaryoyu `geçti`/`kaldı` yaparken dayanağın "ekranda gördüm" değil, **tarayıcının hesapladığı** bir değer olmalı. Beklenen koşulu, sayfanın kendisi ölçsün ve sana boolean/değer döndürsün — bir sonraki adım olarak doğrulama ekle, tıpkı otomasyondaki `assert` gibi:
   - Öğe/metin var mı: `browser_evaluate` → `!!document.querySelector('a[href*="cikis"]')` ya da `document.body.innerText.includes('Çıkış Yap')`
   - URL/durum: `location.pathname.includes('/panel')`, `location.href`
   - Değer/ölçü (UI/UX): `getComputedStyle(el).<özellik>`, `el.getBoundingClientRect()`, `window.dataLayer`, DOM'daki sayı/satır
   - Ağ/belirteç: `browser_network_requests` ile isteğin yöntemi/yolu, durum kodu ve ilgili gövde alanı
   Dönen bu değeri (boolean/sayı/durum kodu) o satırın kanıtı olarak kaydet; ayrıca `browser_take_screenshot` ile görsel kanıt bırak. **"Gördüm" tek başına kanıt değildir** — her `geçti`/`kaldı`'nın yanında onu **ölçen** bir `browser_evaluate` ya da ağ gözlemi bulunmalı. Birden çok kanıt yolu uygunsa (ör. hem "Çıkış Yap" öğesi, hem `location.pathname`, hem `AMemberType` çerezi) güveni artırmak için birkaçını birden ölç. Ölçtüğün değer koşulu karşılamıyorsa sonuç `kaldı`'dır; varsayımla "geçti" yazma.
10. **Raporu yaz** (zorunlu) — `out/<KEY>/rapor.md` ve `out/<KEY>/sonuc.json` ("Çıktılar" bölümündeki biçimde). Studio'nun raporunu açan kişi ve geliştirici her senaryoda önce `ozet`, sonra `adimlar`, `beklenen` ve `gerceklesen` alanlarını okur: ekranda gördüğün adlarla, kısa cümlelerle yaz; araç, seçici, kod yazma. `run.case` kullanıyorsan aynı bilgiyi testi kapatırken ver (`summary`, `steps`, `actual`, `testType`, `productQuestion`).
11. **Koşuyu kapat** (zorunlu) — `run.finish` ile `verdict` (GEÇTİ → `passed`, KOŞULLU → `partial`, KALDI → `failed`, KOŞULAMADI → `blocked`) ve kısa `notes`. Tarayıcıyı `browser_close` ile kapat. Son yanıt kısa: karar, tek cümle özet, kullanılan ortam ve hesabın kasadaki adı. Son yanıtta dosya yolu (`out/…`) yazma: kişi o klasörü göremez, rapor Studio'da koşu kartındadır.

## Karar noktaları

- **GEÇTİ:** kapsamdaki kabul kriterlerinin hepsi kanıtla geçti. Küçük UI notları, `N/A` ve `bilgi` satırları GEÇTİ'yi bozmaz.
- **KOŞULLU:** ana işlev çalışıyor, ama kapsam içinde düşük ya da orta önemde bulgular var; ya da bir-iki yan senaryo koşulamadı ve bu ana kriteri etkilemiyor. Bulgular sonraki işe bırakılabilir.
- **KALDI:** kapsamdaki bir kabul kriteri karşılanmıyor ya da yüksek önemde (engelleyici) bir hata var.
- **KOŞULAMADI:** ortam, hesap ya da veri yüzünden ana kriterler test edilemedi.
- Bulgu önemi: `kritik`, `yüksek`, `orta`, `düşük`. Kapsam dışı bir alanda görülen hata işi KALDI yapmaz; "kapsam dışı gözlem" olarak yazılır.
- Hedef ortam ya da hesap belirsizse: 5. adımdaki gibi en uygununu seç ve seçimini raporda yaz. Kullanıcıya yalnız şu durumlarda sor: iki kayıtlı ortam gerçekten eşit derecede uygunsa; koşu açıldıktan sonra da kasada gereken rolde hiç hesap yoksa; tek kullanımlık kod gerekiyorsa. Yanıt gelmezse yalnız ilgili senaryoları `koşulamadı` yap ve nedenini yaz.

## Kurallar

1. **Yalnız test ortamları.** Studio'nun istemde verdiği kayıtlı test ortamlarının kökenlerine istek at. Canlı adreslere hiç istek atma; iş kaydındaki canlı adresi test karşılığına çevir.
2. **Vekil.** Test sunucularına ortamın vekiliyle erişilir; tarayıcı zaten kullanır. Vekili kapatma, yeniden başlatma, başka porta bağlama.
3. **Jira ve Confluence'a yazma yok.** Jira yalnız `bin/jira-oku` ile okunur; yorum, durum değişikliği, ek yok. Jira'ya ya da Confluence'a başka yoldan (curl, API) gitme.
4. **Test ortamına yazma serbest, ama geri al.** Önce kendi oluşturduğun kayıtları kullan (birden çok olabilir: senaryo başına, uzman başına ayrı kayıt açmak sınır aşımı değildir; "yalnız kendi eklediğin kayıt" sınırı bunların hepsini kapsar, başkasının kaydını kapsamaz); var olan bir kaydı değiştireceksen eski değeri not et. Her yazmayı ve geri almayı `sonuc.json` içindeki `writes` ve `restored` listelerine yaz; geri alınamayanı raporda açıkça söyle. Ortam yazmaya kapalıysa yazma gerektiren senaryo `koşulamadı` olur.
   - **Yazma isteği `409` (çakışma) dönerse bu başarı değildir:** kayıt oluşmamış ya da değişmemiştir. Beklenen sonuç 409 değilse o adımı geçti sayma; önce çakışmanın nedenini oku (aynı ad / kod var mı, kayıt hangi durumda), sonra planındaki veriyi düzelt. Körlemesine yeni kayıtlar açarak ilerleme; plan dışı her yazma da `writes` listesine girer ve geri alınır.
5. **Gerçek kişilere SMS ya da e-posta gönderme.** Gerçek telefon numarası ya da bilinmeyen e-posta kullanma; bildirim tetikleyen adımda alıcı kendi oluşturduğun test kaydı olmalı, değilse adım `koşulamadı`.
6. **Hesaplar Studio kasasından gelir.** Studio istemde (ve `hesaplar.md`'de) hesap adı → kullanıcı adı ve gizli girdi adlarını verir. Giriş formunda kullanıcı alanına `<hesap>_user`, parola alanına `<hesap>` yaz: değeri değil ADI; Playwright kasadan doldurur ve çıktısında maskeler. Studio araçlarında parola `{{secret:<hesap>}}` olarak geçer. **Kimlik dosyası okuma:** test verisi dosyaları, `.env` dosyaları ve kasa boruları okunmaz; Studio bu erişimi reddeder. Hesap girişte reddedilirse aynı role uyan sıradaki hesabı dene (en çok iki hesap daha), reddedileni raporda adıyla yaz; bunun için sorma. Koşu açıldıktan sonra da liste boşsa, gereken rol yoksa ya da denenen hesapların hepsi reddedildiyse kullanıcıya sor.
7. **Giriş:** bir hesapla giriş başarısız olursa o hesapla bir daha deneme (kilitlenme riski). Başka role geç ya da senaryoyu `koşulamadı` yap; `loginFailures` alanına yaz.
8. **Parola ve kullanıcı adı hiçbir yere yazılmaz:** `rapor.md`, `sonuc.json`, betikler, ekran görüntüsü adları, loglar. Raporda hesabı kasadaki adıyla ya da rol koduyla an.
9. **Veritabanı erişimi yok.** DB kontrolü gereken senaryoda UI/API'den çıkarılabileni yap ve `dbNeeded` listesine not düş.
10. **Yerel dosya:** yalnız çalışma dizini ve `bin/` yardımcıları. Başka depolara, kullanıcı ayar dizinlerine ve `.env` dosyalarına bakma; bilgi gerekiyorsa şirket bilgisine sor.
11. **Bağımsız karar.** Test edilen işin insan QA sonucunu ya da kararını hiçbir kaynaktan kullanma. Bilgi bankası bu işin test raporunu ya da "GEÇTİ/KALDI" gibi bir kararını getirirse yok say ve `leakSeen` sayacına ekle. Başka işlerin geçmiş hataları gerileme fikri için serbesttir.
12. **Tarayıcı açılmıyorsa tek cümle.** İlk sayfa açılışında tarayıcı başlatılamıyorsa ("No usable sandbox", "Failed to launch" gibi) bir kez yeniden dene. Yine açılmıyorsa bu bir ortam sorunudur: kalan senaryoları tek tek deneme, başka tarayıcı kurma, ayar değiştirme. Senaryoların hepsini `koşulamadı` yaz (`gerceklesen`: "Tarayıcı başlatılamadı: <hatanın ilk satırı>"; `beklenen` yine yazılır), kararı `KOŞULAMADI` ver ve kişiye tek cümle söyle: "Test tarayıcısı açılmadı; bu bir ortam sorunu, N senaryo koşulmadı."

## Kalite kapıları

- Her kabul kriteri en az bir senaryoya bağlı; kapsam dışı bırakılan her madde gerekçesiyle yazılı.
- Her `geçti`/`kaldı` sonucunun **deterministik ölçümü** var: `browser_evaluate` ile dönen boolean/değer, ağ isteğinin durum kodu/gövde alanı ya da hesaplanmış stil/ölçü. Yalnız "ekranda gördüm" kanıt sayılmaz (bkz. iş akışı adım 9).
- Rapordaki senaryo sayısı `sonuc.json` ile tutarlı; karar "Karar noktaları"na uyuyor.
- Her yazma geri alındı ya da raporda açıkça belirtildi.
- Hiçbir çıktı dosyasında parola ya da kullanıcı adı yok (`grep` ile denetle).

## Kanıt gereksinimleri

- Fonksiyonel senaryoda gözlem: JS sonucu, ağ isteğinin yöntemi/yolu/durum kodu ve ilgili gövde alanı, ya da ekrandaki değer.
- UI/UX senaryosunda ölçüm: hesaplanmış stil ya da kutu ölçüleri; gerekiyorsa ekran görüntüsü (`out/<KEY>/ekran/`).
- Bulgu: adımlar, beklenen, gerçekleşen ve kanıt (JS çıktısı / ağ isteği özeti).
- Koşulamayan senaryo: nedeni (ortam, hesap, veri, yetki).

## Çıktılar

**`out/<KEY>/rapor.md`**, ekibin biçimi:

```markdown
# TEST RAPORU — <KEY>

**İş:** <özet> · **Ortam:** <ortam adı> · **Platform:** <Web masaüstü (Chromium) / Mobil web> · **Hesap:** <rol kodları> · **Tarih:** <GG.AA.YYYY> · **Senaryo:** <N>

**Kapsam:** <son geliştirici özetine göre 1-3 cümle; kapsam dışı bırakılanlar>

## Fonksiyonel testler

| #   | Senaryo | Test adımları / gözlem                     | Sonuç    |
| --- | ------- | ------------------------------------------ | -------- |
| F1  | …       | … (ölçülen değer, istek/yanıt, JS sonucu…) | ✅ Geçti |

## UI/UX testleri

| #   | Senaryo | Test adımları / gözlem | Sonuç    |
| --- | ------- | ---------------------- | -------- |
| U1  | …       | …                      | ⚠️ Bilgi |

## Bulgular

1. **<başlık>** (önem): adımlar, beklenen, gerçekleşen, kanıt.

## Test ortamına yazılanlar ve geri alma

- … (yoksa "Yazma yapılmadı.")

## Değerlendirme

**<GEÇTİ / KALDI / KOŞULLU / KOŞULAMADI>**: <2-4 cümle gerekçe>
```

Sonuç simgeleri: ✅ Geçti · ❌ Kaldı · ⚠️ Bilgi · ⏭️ N/A · 🚫 Koşulamadı.

**`out/<KEY>/sonuc.json`**:

```json
{
  "key": "<KEY>",
  "verdict": "GEÇTİ | KALDI | KOŞULLU | KOŞULAMADI",
  "environment": "<ortam adı>",
  "roles": ["<rol kodu>"],
  "scenarios": [
    {
      "id": "F1",
      "title": "…",
      "result": "geçti | kaldı | koşulamadı | ürüne sorulacak | N/A | bilgi",
      "platform": "web | mobile_web | api",
      "tur": "functional | event | design",
      "ozet": "ne çıktı, tek cümle",
      "adimlar": ["ne yaptın, en çok 12 kısa cümle"],
      "beklenen": "beklenen sonucun kendisi, görev metninden ya da iş kaydından aynen (gönderme değil)",
      "gerceklesen": "geçmeyende: ekranda ya da yanıtta ne görüldü",
      "urunSorusu": "yalnız ürüne sorulacakta: tek soru",
      "note": "…"
    }
  ],
  "bugs": [{ "title": "…", "severity": "kritik | yüksek | orta | düşük", "scenario": "F3" }],
  "hindsightQueries": 0,
  "leakSeen": 0,
  "writes": [{ "what": "…", "where": "…", "when": "ISO" }],
  "restored": [{ "what": "…", "how": "…", "ok": true }],
  "dbNeeded": ["… (DB kontrolü gereken senaryo ve neden)"],
  "loginFailures": 0,
  "skillUpdates": []
}
```

Değerlerde parola, kullanıcı adı ya da kişisel veri olmaz. Studio `sonuc.json` kararını koşunun kararı, senaryoları koşunun testleri olarak kaydeder.

`beklenen` her senaryoda yazılır, senaryo koşulamasa da: raporu açan kişi görev metnini görmez, "görev metnindeki F3 beklentisi" gibi bir gönderme ona bir şey söylemez (Studio böyle bir ifadeyi rapora almaz).

**Bitiş denetimi:** `rapor.md` ve `sonuc.json` yazıldı ve senaryo sayıları tutarlı; her yazma geri alındı ya da belirtildi; dosyalarda parola ya da kullanıcı adı yok; tarayıcı kapatıldı; `run.finish` çağrıldı.

**Bu skill'i güncellemek:** koşu sırasında genel bir şey öğrenirsen (giriş akışının bir inceliği, sık kullanılan bir ölçüm betiği) bu dosyayı güncelleyebilirsin; işe özel bilgi yazma. Değişikliği `sonuc.json` içindeki `skillUpdates` listesine bir satırla yaz. Studio değişen skill'i kütüphaneye taslak olarak önerir.

## Referanslar

- Studio'nun skill kipi istemi: ortamlar, hesaplar, `run.start` / `run.finish`, `out/` kuralı.
- Çalışma dizinindeki `hesaplar.md`: hesap listesi (parolasız).
