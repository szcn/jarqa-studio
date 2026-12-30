---
name: mobile-app-testing
description: Bir iOS/Android yerel uygulamayı (test APK/IPA) simülatörde, emülatörde ya da gerçek cihazda, bir mobil otomasyon MCP'siyle uçtan uca test eder ve "TEST RAPORU" biçiminde rapor + sonuc.json yazar. Ekranın erişilebilirlik ağacını okur, dokunur/yazar/kaydırır, platforma özgü davranışları (izin, geri, dönme, çevrimdışı, derin bağlantı) sınar ve doğrulamayı erişilebilirlik ağacından ÖLÇEREK yapar. "mobil test", "uygulamayı test et", "iOS/Android test" isteklerinde ve bir mobil MCP bağlıyken kullanılır; skill kipinde çalışır.
metadata:
  studio-title: Mobile App Testing
  studio-version: 1.5.4
  studio-author: JARQA Studio
  studio-domain: mobile
  studio-tags: "ios, android, native, mobil, erişilebilirlik, skill kipi, mobile-mcp"
  studio-task-types: "mobile_test"
  studio-supported-agents: "mobile-test-expert"
  studio-required-capabilities: "mobile_testing, test_design"
  studio-mode: skill
---

# Mobile App Testing

## Amaç

Bir iOS/Android **yerel uygulamanın** (test imzalı APK/IPA) bir akışının kabul edilip edilemeyeceğine kanıtla karar vermek. Deneyimli bir insan QA mühendisi gibi çalışılır: hedef cihaz (simülatör, emülatör ya da gerçek cihaz) seçilir, test uygulaması kurulup açılır, ekranın **erişilebilirlik ağacı** okunur, dokunma/yazma/kaydırma ile gezinilir, platforma özgü davranışlar sınanır. Doğrulama **gözle değil, erişilebilirlik ağacından ya da ölçümden** yapılır. Sonuç `out/<KEY>/rapor.md` ve `out/<KEY>/sonuc.json`.

Bu skill yalnız skill kipinde (`STUDIO_GUARDS=off`) ve bir **mobil otomasyon MCP'si** bağlıyken çalışır: Studio'nun yerel mobil `browser.*` karşılığı yoktur; cihazı mobil MCP sürer (araçlar `mcp__<ad>__*`). Claude'un yerleşik araçları (Bash, Read, Write), `bin/` yardımcıları ve `bin/jira-oku` da açıktır.

**Cihaz köprüsüyle koşu (K-379).** İstemde "Mobil cihaz (cihaz köprüsü)" bölümü varsa cihaz bu makinede değil, testi isteyen kişinin kendi bilgisayarındadır ve Studio onu senin yerine seçmiştir. O zaman bu skill'deki `adb` / `xcrun` adımları **uygulanmaz** (buradaki `adb` o cihazı görmez): cihaz seçimi, uygulama kurma, uygulama verisini temizleme ve `adb` ile ekran videosu atlanır; raporda "Video: cihaz köprüsünde yok" ve kurulu sürüm, istemde yazmıyorsa, "kişinin cihazında kurulu olan" diye yazılır. **Test uygulaması (K-391):** istemde "Test uygulaması (cihaz köprüsü)" bölümü varsa kurulum adımın **"Studio kurdu"** olur: orada adı, paketi ve sürümü yazan uygulamayı Studio cihaza kurmuştur; sen kurma, indirme, güncelleme arama, o paketi aç ve raporda uygulama sürümü olarak o satırdaki sürümü yaz. Satır "yüklü test uygulaması yok" diyorsa cihazda kurulu olanla sürdür; uygulama cihazda yoksa testi `blocked` yaz (kişiye "Ayarlar → Test uygulamaları ekranından test sürümünü yükle" de). Satır "KURULAMADI" diyorsa hiçbir mobil araç çağırma: o cümleyi kullanıcıya aynen ilet ve koşuyu `blocked` kapat. `device.use` ile geçtiğin platformun uygulama satırı aracın yanıtında gelir; aynı kural geçerlidir. Kanıt, mobil MCP'nin ekran görüntüsü ve erişilebilirlik ağacıdır; `mobile_take_screenshot` görüntüsü rapora kendiliğinden girer. Bir mobil araç köprüden ya da bilgisayarın bağlı olmadığından söz eden bir hata verirse yeniden deneme: cümleyi kullanıcıya aynen ilet, sonucu KOŞULAMADI yaz. **İki platform:** iş hem Android hem iOS istiyorsa koşu tek cihazla başlar (ikisi de istenmişse Android); bir platformun testlerini bitir, sonra `device.use` aracıyla (`platform: android | ios`) ötekine geç. Cihaz verilemezse araç bir cümle döndürür: o platformun testlerini o cümleyle `blocked` yaz, önceki cihazla sürdür. Kişiden Studio'da cihaz seçmesini isteme; öyle bir adım yok.

## Ne zaman kullanılır

- "`<KEY>` işini mobilde test et", "iOS/Android uygulamasını test et", "mobil QA" istekleri.
- Hedef bir yerel uygulama ekranı/akışı ve bir mobil MCP + cihaz (simülatör, emülatör ya da gerçek cihaz) + test uygulaması hazırsa.
- Kullanılmaz: mobil **web** (tarayıcı) için (`qa-test-akisi` + `playwright-mobil`); yalnız senaryo tasarımı için (`test-scenario-design`); mobil MCP ya da test uygulaması yoksa (o zaman senaryolar tasarım çıktısıdır, yürütme "engelli").

## Girdiler

- Hedef **platform** (iOS / Android) ve işletim sistemi sürümü.
- **Test uygulaması**: APK/IPA yolu ve paket/bundle kimliği (ör. `com.example.app`).
- **Hedef cihaz**: simülatör, emülatör ya da **gerçek cihaz** (Studio istemde ya da MCP'nin cihaz listesinden). Android'de cihaz `adb devices` listesindeki kimliğiyle anılır: emülatör `emulator-5554`, USB ile bağlı gerçek cihaz **seri numarasıyla** (ör. `R58M123ABCD`), ağ üzerinden bağlı cihaz **`host:port`** ile (ör. `192.168.1.20:5555`). iOS'ta simülatör UDID'siyle; gerçek iOS cihazı yalnız mobil MCP onu listeliyorsa.
- Test ortamı ve test hesabı (uygulama bir arka uca bağlanıyorsa; hesaplar Studio kasasından).
- Varsa: kabul kriterleri, derin bağlantı şeması, izin gereksinimleri, Jira işi (`bin/jira-oku <KEY>`).

## Ön koşullar

- Mobil MCP bağlı ve araçları sunuluyor; bir cihaz (simülatör, emülatör ya da gerçek cihaz) listede ve kullanılabilir. Gerçek Android cihazda USB hata ayıklama açık ve bu bilgisayar yetkilendirilmiş olmalı (`adb devices` satırı `device`; `unauthorized` / `offline` ise cihaz kullanılamaz: kullanıcıya söyle, yürütme "engelli"). Ağ adresli cihaz önceden bağlanmış olmalı (`adb connect <host:port>`); listede yoksa kendin bağlanmayı deneme, `user.ask` ile sor (ortak kurulumda kullanıcı cihazı Studio'da Ayarlar → "Android cihaz" bölümünden bağlar; yerelde kendi kabuğundan).
- Test uygulaması **test imzalı** ve varsa yalnız **kayıtlı test ortamına** bağlanıyor. Üretim uygulaması kullanılmaz.
- Çalışma dizini: `bin/`, `out/`. Çıktılar `out/<KEY>/` (anahtar yoksa `out/mobil/`).

## İş akışı

1. **İşi/kapsamı oku** (zorunlu) — Jira işi varsa `bin/jira-oku <KEY>`. Kapsamı en son geliştirici özeti, kabul kriterleri ve ekran açıklamasından çıkar. Platform ve test uygulaması belirsizse `user.ask` ile sor.
2. **Cihazı seç ve uygulamayı aç** (zorunlu) — Mobil MCP'nin cihaz listesini oku (Android'de `adb devices -l` ile karşılaştır). Kullanıcı ya da iş bir cihaz adlandırdıysa (seri numarası, `host:port`, emülatör adı) **onu** kullan; adlandırmadıysa ve listede hedef platforma uygun **tek** cihaz varsa onu; birden çok aday varsa (ör. bir emülatör ve bir gerçek cihaz) tahmin etme, `user.ask` ile sor. Hiç cihaz yoksa `user.ask`. Seçtiğin cihazın kimliğini ve türünü (emülatör / simülatör / gerçek cihaz; model, işletim sistemi sürümü) plana ve rapora yaz; her mobil araç çağrısında ve her `adb -s <kimlik>` komutunda AYNI kimliği ver (birden çok cihaz bağlıyken kimliksiz `adb` komutu yanlış cihaza gider ya da hata verir). Test uygulamasını kur (gerekirse) ve aç. Paket/bundle kimliğini doğrula. **Gerçek cihazda** başlamadan önce "Kurallar 6"daki ek hijyeni uygula.
3. **Senaryoları yaz** (zorunlu) — İki tablo: **Fonksiyonel (F1…)**: kabul kriterleri, roller, sınır değerler, boş/hatalı girdi, gerileme. **Platform/UX (P1…)**: izinler, geri, dönme, arka plan/öne getirme, çevrimdışı, derin bağlantı, güvenli alan, dinamik tip, karanlık mod. Planı `out/<KEY>/plan.md`'ye yaz.
4. **Bilgiye sor** (gerektiğinde) — `bin/hindsight-ara "<soru>"`: ekran yolu, iş kuralı, test verisi, eski hatalar.
5. **Yürüt** (zorunlu) — Her adımda **önce ekranı oku, sonra eyleme geç**:
   - **Oku:** mobil MCP'nin "ekrandaki öğeleri listele / erişilebilirlik ağacı / snapshot" aracıyla görünür öğeleri (etiket, erişilebilirlik kimliği, rol, değer, çerçeve) al. Koordinatla değil, **erişilebilirlik kimliği/etiketiyle** hedefle; koordinat son çaredir.
   - **Eyle:** dokun / yaz / kaydır / buton (geri, ana ekran) / döndür araçları. Klavye bir alanı kapatıyorsa kaydır. Sırları (`{{secret:<hesap>}}`) düz metin yazma.
   - **Giriş (parola):** Parolayı metin yazma aracına (ör. `mobile_type_keys`) **`{{secret:<hesap>}}`** olarak yaz; runtime değeri kasadan koyar, kayıtta maskeler. Yalnız bağlantının `vaultInputTools` listesindeki araç sırrı çözer; listede olmayan araca `{{secret:…}}` yazılırsa çağrı reddedilir. Parolanın düz metnini hiçbir araca/çıktıya yazma. Uygulama parola yerine SMS/OTP istiyorsa ve kodu meşru alamıyorsan girişi `blocked` işaretle; sahte giriş yapma.
   - **Ekran görüntüsü:** her anlamlı adımda MCP'nin screenshot aracıyla `out/<KEY>/ekran/` altına kısa adla (parola/kullanıcı adı yok).
   - **Ekran videosu (zorunlu, mümkünse):** Testin EN BAŞINDA ekran kaydını başlat; sonunda durdurup video kanıtı olarak ekle. **Android (emülatör ve gerçek cihaz; `<seri>` seçtiğin cihazın kimliği, `host:port` de olur):** `adb -s <seri> shell screenrecord --bit-rate 3000000 /sdcard/jarqa-<KEY>.mp4` arka planda; 180 sn sınırı yüzünden uzun koşuda parçalı kaydet (parça dolunca yeniden başlat, parçaları numarala), koşu sonunda `adb pull` ile `out/<KEY>/video/` altına al. **iOS:** `xcrun simctl io <udid> recordVideo out/<KEY>/video/<KEY>.mp4` arka planda, sonunda SIGINT ile durdur. Videoyu `run.finish`/ilgili `run.case` kanıtına **video** tipinde ekle. **Parola/OTP yazma ekranını kaydetme** (o anda kaydı duraklat); test üyesi PII'si videoda kalabilir (test ortamı). Cihaz/MCP ekran kaydını hiç desteklemiyorsa ekran görüntüleriyle yetin ve nedenini not et.
   - **Log/çökme:** MCP cihaz log'u/çökme raporu sunuyorsa adım sonunda tara; çökme/ANR senaryo geçse bile "gözlem".
6. **Doğrula — gözle değil, ölçerek (zorunlu).** Bir senaryoyu `geçti`/`kaldı` yaparken dayanağın "ekranda gördüm" değil, **erişilebilirlik ağacından ya da ölçümden** gelen bir değer olmalı: beklenen öğe ağaçta **var mı / görünür mü**, etiket/değer ne, hangi ekran/aktivite etkin, öğe çerçevesi/konumu ne (hizalama için). Dönen bu değeri (var/yok, metin, ölçü) o satırın kanıtı yap; ekran görüntüsünü de ekle. Birden çok sinyal uygunsa (öğe + ekran kimliği + değer) birkaçını birden ölç. "Gördüm" tek başına kanıt değildir.
7. **Platforma özgü davranışı sına** (zorunlu, uygulanabilir olanlar) — İzin diyalogu (ver/reddet ayrı), donanım/kaydırma geri, arka plana al→öne getir (durum korunuyor mu), dönme (dikey/yatay), çevrimdışı/uçak modu, uygulamayı öldür→yeniden aç (oturum korunuyor mu), derin bağlantı. iOS ve Android aynı akışta farklı davranıyorsa iki platformu da not et.
8. **Koşu ve kararlar** (zorunlu) — Teste başlamadan `run.start` (başlık + ortam). Her senaryoyu `run.case` `begin`/`end` ile aç/kapat; sonuç `passed | failed | blocked | skipped | inconclusive`, gerekçe ve kanıtla. **Sayılan doğrulama (mobil):** beklenen sonucu `mobile_list_elements_on_screen` ile ölç, çıktıyı gör, SONRAKİ çağrıda `run.case` (`action: 'check'`, `check.source: 'screen'`, `contains` ya da `notContains`) ile bağla; sunucu kaydettiği ekran listesini beklenenle karşılaştırır. Doğrulaması olmayan "geçti" için raporda "ölçülmüş doğrulama yok" uyarısı çıkar. Bu, cihaz köprüsünde de ortak telefonda da geçerlidir. Kapatırken raporun okuru için `summary` (ne çıktı, tek cümle), `steps` (ne yaptın, en çok 12 kısa cümle, ekrandaki adlarla), geçmeyende `actual` ve `testType` (`functional | event | design`) ver. Beklenti hiçbir kaynakta yoksa `inconclusive` + `productQuestion` (ürüne sorulacak tek soru). Koşu senin açtığınsa `run.finish` ile kapat.
9. **Raporu yaz** (zorunlu) — `out/<KEY>/rapor.md` ve `out/<KEY>/sonuc.json` ("Çıktılar"). Studio'da son yanıtta dosya yolu yazma: kişi o klasörü göremez, rapor koşu kartındadır; karar ve tek cümle özet yeter.

## Karar noktaları

- **GEÇTİ:** kapsamdaki kabul kriterlerinin hepsi, erişilebilirlik ağacından/ölçümden gelen kanıtla geçti.
- **KOŞULLU:** ana işlev çalışıyor ama düşük/orta önemde bulgular ya da bir-iki yan senaryo koşulamadı.
- **KALDI:** kapsamdaki bir kriter karşılanmıyor ya da yüksek önemde hata/çökme var.
- **KOŞULAMADI:** cihaz, uygulama, ortam ya da veri yüzünden ana kriterler test edilemedi.
- Bulgu önemi: `kritik`, `yüksek`, `orta`, `düşük`. Çökme/ANR en az `yüksek`.

## Kurallar

1. **Yalnız test uygulaması, yalnız test ortamı.** Üretim imzalı uygulama ve canlı arka uç yok. Uygulamanın bağlandığı arka uç kayıtlı test ortamı olmalı.
2. **Jira/Confluence'a yazma yok.** Jira yalnız `bin/jira-oku`.
3. **Sırlar.** Hesaplar Studio kasasından; **parola / token / API anahtarı / oturum çerezi / kart numarası / OTP** rapora, log'a, ekran görüntüsü adına, betiğe düz metin girmez. Studio araçlarında `{{secret:<hesap>}}`. **Test ortamındaki üye kişisel verisi (isim, telefon, e-posta, kullanıcı adı) sır DEĞİLDİR**: uygulamada göründüğü gibi kanıtta kalabilir — bunları maskeleme, kırpma ya da "test verisiyle yeniden üret" deme, ve kanıtı yalnız bu PII göründüğü için **asla silme**. (Üretime koşulmuyor; tüm koşular test ortamı — bkz. kural 1.)
4. **Veri değiştiren adım** yalnız test ortamı yazmaya açıksa ve kullanıcı izin verdiyse; yaz ve geri al, `writes`/`restored`'a yaz. Geri alınamayanı raporda söyle.
5. **Gerçek kişiye SMS/e-posta/bildirim yok**; alıcı kendi oluşturduğun test kaydı olmalı.
6. **Cihaz hijyeni.** Testten sonra uygulamayı kapat; gerekirse veriyi temizle. Başka uygulamalara/cihaz ayarlarına yalnız senaryo gerektiriyorsa dokun. **Gerçek cihazda ek olarak:** (a) cihaz birinin kişisel telefonu olabilir: yalnız test uygulamasına dokun; başka uygulamayı açma, bildirim çekmecesini, galeriyi, mesajları, rehberi okuma ve ekran görüntüsüne / videoya alma (bildirim görünürse o kareyi kanıt yapma, yeniden çek). (b) Uygulamayı **kaldırma**, uygulama verisini **silme** (`pm clear`), cihazı sıfırlama ya da yeniden başlatma yalnız kullanıcı açıkça istediyse; kurulu uygulamanın üzerine kurarken imza uyuşmazlığı kaldırma gerektiriyorsa dur ve `user.ask` ile sor. (c) Değiştirdiğin her cihaz ayarını (dönme kilidi, uçak modu, Wi-Fi, konum, karanlık mod, yazı boyutu, dil) test bitince ESKİ değerine döndür ve raporda "geri alındı" diye yaz; geri alınamayanı söyle. (d) Cihaza yazdığın dosyaları (`/sdcard/jarqa-*.mp4`, ekran görüntüleri) koşu sonunda sil. (e) Ekran kilidini, biyometriyi, hesap ayarlarını değiştirme; kilitli cihazı açmaya çalışma (`user.ask`). (f) Gerçek SIM'li cihazda arama / SMS başlatan adım yok (kural 5). (g) `adb connect` / `adb disconnect`, `adb tcpip`, `adb root`, `adb reboot` çalıştırma: bağlantıyı kullanıcı kurar.
7. **Bağımsız karar.** Başka bir kaynağın "GEÇTİ/KALDI" kararını kullanma.

## Kalite kapıları

- Her kabul kriteri en az bir senaryoya bağlı.
- Her `geçti`/`kaldı`'nın **erişilebilirlik ağacından/ölçümden** gelen deterministik kanıtı var; yalnız ekran görüntüsü ya da "gördüm" kanıt sayılmaz. Ölçülemeyen gözlemi `test.judgement`'a yaz — testi "geçti" yapmaz.
- **Arama/liste sonucunu doğru kaynağa kapsa.** "Öğe listede göründü mü" doğrulamasını bütün ekrana değil **o sonuç bölgesine** kapsamlı yap: tercihen arama isteğinin **API/ağ yanıtındaki id listesi**, yoksa erişilebilirlik ağacında yalnızca sonuç listesi düğümü — "son gezilenler" gibi başka bölgeleri hariç tutarak. Bütün ekranda id arayıp "bulundu" deme; başka bölgeden gelen eşleşme belirsizliğe yol açar.
- Platforma özgü en az bir davranış (izin/geri/dönme/çevrimdışı) ele alındı.
- Çökme/ANR gözlemleri raporda.
- Hiçbir çıktıda sır (parola/token/kart/OTP) yok (`grep` ile denetle). Test üyesi PII'si (isim/telefon/e-posta) bu denetimin konusu değildir — kanıtta kalabilir.

## Çıktılar

**`out/<KEY>/rapor.md`**:

```markdown
# MOBİL TEST RAPORU — <KEY>

**İş:** <özet> · **Platform:** <iOS x.y / Android x> · **Cihaz:** <emülatör / simülatör / gerçek cihaz · model · kimlik> · **Uygulama:** <paket/sürüm> · **Ortam:** <ad> · **Hesap:** <rol kodu> · **Tarih:** <GG.AA.YYYY> · **Senaryo:** <N>

**Kapsam:** <1-3 cümle; kapsam dışı>

## Fonksiyonel testler
| # | Senaryo | Adımlar / ölçülen kanıt (erişilebilirlik ağacı/ölçüm) | Sonuç |
|---|---|---|---|
| F1 | … | … | ✅ Geçti |

## Platform / UX testleri
| # | Senaryo | Adımlar / kanıt | Sonuç |
|---|---|---|---|
| P1 | İzin reddedilince akış | … | ✅ Geçti |

## Platform farkları (iOS vs Android)
- …

## Bulgular
1. **<başlık>** (önem): adımlar, beklenen, gerçekleşen, kanıt (erişilebilirlik ağacı/ölçüm + ekran görüntüsü).

## Değerlendirme
**<GEÇTİ / KALDI / KOŞULLU / KOŞULAMADI>**: <2-4 cümle>
```

Sonuç simgeleri: ✅ Geçti · ❌ Kaldı · ⚠️ Bilgi · ⏭️ N/A · 🚫 Koşulamadı.

**`out/<KEY>/sonuc.json`**:

```json
{
  "key": "<KEY>",
  "verdict": "GEÇTİ | KALDI | KOŞULLU | KOŞULAMADI",
  "platform": "ios | android",
  "device": "<cihaz>",
  "app": "<paket/sürüm>",
  "environment": "<ortam>",
  "roles": ["<rol>"],
  "scenarios": [
    {
      "id": "F1",
      "title": "…",
      "result": "geçti | kaldı | koşulamadı | ürüne sorulacak | N/A | bilgi",
      "tur": "functional | event | design",
      "ozet": "ne çıktı, tek cümle",
      "adimlar": ["ne yaptın, en çok 12 kısa cümle, ekrandaki adlarla"],
      "beklenen": "…",
      "gerceklesen": "geçmeyende: ekranda ne görüldü",
      "urunSorusu": "yalnız ürüne sorulacakta: tek soru",
      "evidence": "erişilebilirlik/ölçüm özeti",
      "note": "…"
    }
  ],
  "bugs": [{ "title": "…", "severity": "kritik | yüksek | orta | düşük", "scenario": "F3" }],
  "crashes": 0,
  "writes": [],
  "restored": [],
  "loginFailures": 0,
  "skillUpdates": []
}
```

Değerlerde parola/kullanıcı adı/kişisel veri olmaz. Studio `sonuc.json` kararını koşunun kararı, senaryoları testleri olarak kaydeder. İki platform sınandıysa `platform` senaryoda da yazılır. "Ürüne sorulacak": doğru davranış hiçbir kaynakta yazmıyor; kaldı değildir, raporda sorusuyla ayrı durur.

**Bitiş denetimi:** rapor + sonuc.json yazıldı ve tutarlı; her yazma geri alındı ya da belirtildi; çıktılarda sır yok; uygulama kapatıldı; `run.finish` çağrıldı (koşuyu sen açtıysan).

**Bu skill'i güncellemek:** mobil akışta genel bir şey öğrenirsen (izin diyalogunun ele alınışı, bir erişilebilirlik kalıbı) bu dosyayı güncelle; işe özel bilgi yazma. Değişikliği `sonuc.json` `skillUpdates`'e yaz.
