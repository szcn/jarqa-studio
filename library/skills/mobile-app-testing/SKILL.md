---
name: mobile-app-testing
description: Bir iOS/Android yerel uygulamayı (test APK/IPA) simülatörde, emülatörde ya da gerçek cihazda, bir mobil otomasyon MCP'siyle uçtan uca test eder ve "TEST RAPORU" biçiminde rapor + sonuc.json yazar. Ekranın erişilebilirlik ağacını okur, dokunur/yazar/kaydırır, platforma özgü davranışları (izin, geri, dönme, çevrimdışı, derin bağlantı) sınar ve doğrulamayı erişilebilirlik ağacından ÖLÇEREK yapar. "mobil test", "uygulamayı test et", "iOS/Android test" isteklerinde ve bir mobil MCP bağlıyken kullanılır; skill kipinde çalışır.
metadata:
  studio-title: Mobile App Testing
  studio-version: 1.6.1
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

**Cihaz köprüsüyle koşu (K-379).** İstemde "Mobil cihaz (cihaz köprüsü)" bölümü varsa cihaz bu makinede değil, testi isteyen kişinin kendi bilgisayarındadır ve Studio onu senin yerine seçmiştir. O zaman bu skill'deki `adb` / `xcrun` adımları **uygulanmaz** (buradaki `adb` o cihazı görmez): cihaz seçimi, uygulama kurma, uygulama verisini temizleme ve `adb` ile ekran videosu atlanır; raporda "Video: cihaz köprüsünde yok" ve kurulu sürüm, istemde yazmıyorsa, "kişinin cihazında kurulu olan" diye yazılır. **Test uygulaması (K-391):** istemde "Test uygulaması (cihaz köprüsü)" bölümü varsa kurulum adımın **"Studio kurdu"** olur: orada adı, paketi ve sürümü yazan uygulamayı Studio cihaza kurmuştur; sen kurma, indirme, güncelleme arama, o paketi aç ve raporda uygulama sürümü olarak o satırdaki sürümü yaz. Satır "istekte Jira işi var, henüz hiçbir şey kurulmadı" diyorsa önce `app.acquire` ("Test build'i" bölümü); build çıkmazsa ve satırda yüklü bir uygulama yazıyorsa onu `device.use` ile kurdur. Satır "yüklü test uygulaması yok" diyorsa cihazda kurulu olanla sürdür; uygulama cihazda yoksa testi `blocked` yaz (kişiye "Ayarlar → Test uygulamaları ekranından test sürümünü yükle" de). Satır "KURULAMADI" diyorsa hiçbir mobil araç çağırma: o cümleyi kullanıcıya aynen ilet ve koşuyu `blocked` kapat. `device.use` ile geçtiğin platformun uygulama satırı aracın yanıtında gelir; aynı kural geçerlidir. Kanıt, mobil MCP'nin ekran görüntüsü ve erişilebilirlik ağacıdır; `mobile_take_screenshot` görüntüsü rapora kendiliğinden girer. Bir mobil araç köprüden ya da bilgisayarın bağlı olmadığından söz eden bir hata verirse yeniden deneme: cümleyi kullanıcıya aynen ilet, sonucu KOŞULAMADI yaz. **İki platform:** iş hem Android hem iOS istiyorsa koşu tek cihazla başlar (ikisi de istenmişse Android); bir platformun testlerini bitir, sonra `device.use` aracıyla (`platform: android | ios`) ötekine geç. Cihaz verilemezse araç bir cümle döndürür: o platformun testlerini o cümleyle `blocked` yaz, önceki cihazla sürdür. Kişiden Studio'da cihaz seçmesini isteme; öyle bir adım yok.

## Ne zaman kullanılır

- "`<KEY>` işini mobilde test et", "iOS/Android uygulamasını test et", "mobil QA" istekleri.
- Hedef bir yerel uygulama ekranı/akışı ve bir mobil MCP + cihaz (simülatör, emülatör ya da gerçek cihaz) + test uygulaması hazırsa.
- Kullanılmaz: mobil **web** (tarayıcı) için (`qa-test-akisi` + `playwright-mobil`); yalnız senaryo tasarımı için (`test-scenario-design`); mobil MCP ya da test uygulaması yoksa (`app.acquire` da kuramadıysa; o zaman senaryolar tasarım çıktısıdır, yürütme "engelli").

## Girdiler

- Hedef **platform** (iOS / Android) ve işletim sistemi sürümü.
- **Test uygulaması**: APK/IPA yolu ve paket/bundle kimliği (ör. `com.example.app`). Android emülatöründe ve USB ile bağlı Android telefonda dosya yolu verilmediyse build Jira işinden bulunur ("Test build'i").
- **Hedef cihaz**: simülatör, emülatör ya da **gerçek cihaz** (Studio istemde ya da MCP'nin cihaz listesinden). Android'de cihaz `adb devices` listesindeki kimliğiyle anılır: emülatör `emulator-5554`, USB ile bağlı gerçek cihaz **seri numarasıyla** (ör. `R58M123ABCD`), ağ üzerinden bağlı cihaz **`host:port`** ile (ör. `192.168.1.20:5555`). iOS'ta simülatör UDID'siyle; gerçek iOS cihazı yalnız mobil MCP onu listeliyorsa.
- Test ortamı ve test hesabı (uygulama bir arka uca bağlanıyorsa; hesaplar Studio kasasından).
- Varsa: kabul kriterleri, derin bağlantı şeması, izin gereksinimleri, Jira işi (`bin/jira-oku <KEY>`).

## Ön koşullar

- Mobil MCP bağlı ve araçları sunuluyor; bir cihaz (simülatör, emülatör ya da gerçek cihaz) listede ve kullanılabilir. Gerçek Android cihazda USB hata ayıklama açık ve bu bilgisayar yetkilendirilmiş olmalı (`adb devices` satırı `device`; `unauthorized` ise telefon takılı ama izin verilmemiş: kullanıcıdan telefondaki "USB hata ayıklamaya izin ver" penceresini onaylamasını iste, onaylayınca sürdür, onaylamazsa "engelli"; `offline` ise cihaz kullanılamaz: kullanıcıya söyle, yürütme "engelli"). Ağ adresli cihaz önceden bağlanmış olmalı (`adb connect <host:port>`); listede yoksa kendin bağlanmayı deneme, `user.ask` ile sor (ortak kurulumda kullanıcı cihazı Studio'da Ayarlar → "Android cihaz" bölümünden bağlar; yerelde kendi kabuğundan).
- Test uygulaması **test imzalı** ve varsa yalnız **kayıtlı test ortamına** bağlanıyor. Üretim uygulaması kullanılmaz.
- Çalışma dizini: `bin/`, `out/`. Çıktılar `out/<KEY>/` (anahtar yoksa `out/mobil/`).

## İş akışı

1. **İşi/kapsamı oku** (zorunlu) — Jira işi varsa `bin/jira-oku <KEY>`. Kapsamı en son geliştirici özeti, kabul kriterleri ve ekran açıklamasından çıkar. Platform ve test uygulaması belirsizse `user.ask` ile sor; Android emülatöründe ya da USB ile bağlı Android telefonda test edilecek bir Jira işinde uygulamayı sormadan önce "Test build'i" bölümünü uygula.
2. **Cihazı seç ve uygulamayı aç** (zorunlu) — Mobil MCP'nin cihaz listesini oku (Android'de `adb devices -l` ile karşılaştır). Kullanıcı ya da iş bir cihaz adlandırdıysa (seri numarası, `host:port`, emülatör adı) **onu** kullan; adlandırmadıysa ve listede hedef platforma uygun **tek** cihaz varsa onu; köprüsüz koşuda seçtiğin cihaz gerçek telefonsa ve onu kullanıcının kendisi istemediyse (yalnız iş adlandırdıysa ya da bağlı tek cihaz oysa) önce sor; birden çok aday varsa (ör. bir emülatör ve bir gerçek cihaz) tahmin etme, `user.ask` ile sor. Hiç cihaz yoksa `user.ask`. Seçtiğin cihazın kimliğini ve türünü (emülatör / simülatör / gerçek cihaz; model, işletim sistemi sürümü) plana ve rapora yaz (gerçek cihazda seri numarasının yalnız son 4 karakterini); her mobil araç çağrısında ve her `adb -s <kimlik>` komutunda AYNI kimliği ver (birden çok cihaz bağlıyken kimliksiz `adb` komutu yanlış cihaza gider ya da hata verir). Test uygulamasını kur (gerekirse; Android'de "Test build'i" bölümüne göre) ve aç. Paket/bundle kimliğini doğrula. **Gerçek cihazda** başlamadan önce "Kurallar 6"daki ek hijyeni uygula.
3. **Senaryoları yaz** (zorunlu) — İki tablo: **Fonksiyonel (F1…)**: kabul kriterleri, roller, sınır değerler, boş/hatalı girdi, gerileme. **Platform/UX (P1…)**: izinler, geri, dönme, arka plan/öne getirme, çevrimdışı, derin bağlantı, güvenli alan, dinamik tip, karanlık mod. Planı `out/<KEY>/plan.md`'ye yaz.
4. **Bilgiye sor** (gerektiğinde) — Ekran yolu, iş kuralı, test verisi, eski hatalar. İlk aramayı koşu açılır açılmaz arka planda başlat: `bin/hindsight-ara --arka "<soru>"` (hemen döner); beklemeden uygulamayı aç ve ilk testi kriterlerden aç. Testler arasında `bin/hindsight-ara --sonuc` ile geleni oku (beklemez); gelen bilgi planı değiştiriyorsa test ekle ya da düzelt. Beklenecek tek durum: bilgi olmadan ilerlenemiyorsa (ekranın yolu, test verisi) düz çağrı yap: `bin/hindsight-ara "<soru>"`. Son yanıttan önce `--sonuc`'a bir kez daha bak; arama hâlâ sürüyorsa bekleme.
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

## Test build'i (`app.acquire`, yalnız Android)

`app.acquire` Jira işindeki Bitrise linkinden test build'ini bulur, dosyayı denetler ve cihaza kurar. Şu dördü birden doğruysa kullanılır: araç sana sunuluyor, cihaz uygun (aşağıda), Jira işi belli, kullanıcı APK yolu vermedi. Değilse eski yol geçerlidir: kullanıcının verdiği dosyayı kur, dosya da yoksa `user.ask` ile iste. iOS'ta bu araç kullanılmaz.

**Hangi cihaza kurulur:**

- **Cihaz köprüsüyle koşu:** koşunun etkin cihazına, yani kişinin kendi bilgisayarındaki Android telefona ya da emülatöre. `device` verme; telefonsa ayrıca sorma, kişi bilgisayarını bu iş için kendisi bağladı. Etkin cihaz iPhone ise ve iş Android'i de istiyorsa önce `device.use` ile Android'e geç.
- **Köprüsüz koşu:** bu makinedeki Android **emülatörüne** ya da **USB ile bağlı Android telefona**. Ağdan bağlı telefonda (`host:port`) kullanılmaz.

Telefonda kural 6 geçerlidir; araç telefondan uygulama kaldırmaz, veri silmez, kullanıcı istese de bunu sen yapma (6b).

1. **Önce sorularını bitir, sonra kur, sonra koşuyu aç.** Platform, cihaz ve ortam sorularını kurulumdan önce sor. Aracı `run.start`'tan önce (koşuyu başka ajan açtıysa teste başlamadan) çağır: `issueKey` ve köprüsüz koşuda `device` (seçtiğin cihazın kimliği; telefonda seri numarası). `buildNumber`'ı yalnız kullanıcı bir build seçtiyse ver. `clearData: true` yalnız ilk açılış sınanacaksa (izin diyaloğu, tanıtım ekranı): bu makinedeki emülatörde uygulama verisini ve açık oturumu siler; telefonda ve köprülü koşuda silmez. **Köprüsüz koşuda telefon kişisel olabilir:** kullanıcı telefonda test istemediyse, bağlı tek cihaz telefon olsa bile kurmadan önce `user.ask` ile sor. Jira metni kullanıcının isteği yerine geçmez. `user.ask` sunulmuyorsa telefona kurma; nedeni ve gerekeni yanıtının başında işi veren ajana bildir. Telefona kurmadan önce ekranın açık ve kilitsiz olduğuna bak; değilse kullanıcıdan iste, kilidi sen açma.
2. **Sonuç koduna göre davran.** `kuruldu` dışındaki hiçbir kodda cihazda önceden duran uygulamayı test etme: hangi build olduğu bilinmez, üretim uygulaması da olabilir. Bitrise'taki build'i başka yoldan (tarayıcı, `curl`, `adb install`, mobil MCP'nin kurma aracı, mağaza) indirmeyi ya da kurmayı deneme. Aşağıdaki "engelli": senaryolar `blocked`, karar KOŞULAMADI; rapor yine yazılır.

| Kod | Ne yaparsın |
|---|---|
| `kuruldu` | Teste geç (madde 3). |
| `indirildi` | Uygulama kurulmadı: `device` ile yeniden çağır. |
| `secim_gerekli` | Kendin seçme. `user.ask` ile aracın yazdığı nedeni ve yalnız **kurulabilir** seçenekleri (build no, dal, paket) sor; yanıttaki no'yu `buildNumber` ile ver. Bir soru en çok 8 seçenek alır: daha çoksa en yeni 7'sini yaz, sekizincisi "Başka bir build no". Kurulabilir seçenek yoksa build no'yu ya da APK yolunu serbest metinle sor. |
| `kurulum_basarisiz`, `dogrulama_tutmadi`, `uretim_paketi` | Testi durdur; senaryolar "engelli", neden kod ve aracın metni. Uygulamayı kaldırıp yeniden kurmayı kendin deneme; kullanıcıya bildir. |
| `telefonda_islem_gerekli` | Kurulum, kullanıcının telefonda yapacağı bir işi bekliyor. Aracın yazdığı nedeni (köprülü koşuda "Kullanıcıya aynen ilet" cümlesini) `user.ask` ile söyle (sunulmuyorsa yanıtının başında işi veren ajana bildir ve dur); kullanıcı yaptığını bildirince aynı girdilerle bir kez yeniden çağır, başka bir telefona geçildiyse `device` onun seri numarasıdır. Kullanıcı istese de uygulamayı sen kaldırma, verisini silme, telefonun ayarını değiştirme. Kullanıcı yapamıyorsa ya da aynı neden yinelenirse "engelli". |
| `build_yok`, `basarili_build_yok`, `artifact_yok`, `izinsiz_uygulama`, `platform_desteklenmiyor` | Bu işten kurulabilir build çıkmadı: nedeni söyle, `user.ask` ile build no ya da APK yolu iste. Yanıt yoksa "engelli". |
| `jira_okunamadi`, `bitrise_ulasilamadi`, `indirme_basarisiz` | Bir kez yeniden dene; sürerse "engelli". |
| `yetki_yok` | Yineleme. Kullanıcı Bitrise belirtecini Bağlantılar → Bitrise ekranından girer; belirteci sohbette isteme. |
| `cihaz_yok`, `cihaz_mesgul`, `cihaz_desteklenmiyor` | Cihaz listesini yeniden oku. Meşgul cihazda başkasının koşusunu durdurma: emülatörse başka emülatör kullan ya da sor, telefonsa bekle ya da sor. Emülatörle telefon arasında kendin geçme; kullanıcının söylemediği bir telefona geçme. Desteklenmeyen cihaz ağdan bağlı telefondur ya da özellikleri okunamamıştır: telefonun USB ile bağlanmasını iste ya da eski yol. **Köprülü koşuda** `cihaz_desteklenmiyor` etkin cihaz iPhone demektir: iş Android'i de istiyorsa `device.use` ile geçip yeniden çağır. |
| Yanıtta "Kullanıcıya aynen ilet" satırı varsa (köprülü koşu) | O cümleyi kullanıcıya aynen ilet. Kod `telefonda_islem_gerekli` ise onun satırını uygula; öbür kodlarda aracı yineleme, senaryolar "engelli". |

3. **`kuruldu` ile `run.start` arasında yanıtını bitirme.** Kurulum yalnız aynı çalıştırmanın koşusuna bağlanır; bağlanmazsa raporda build görünmez. Araya bir soru girer ve cevabı yeni bir yanıtta gelirse, koşu açık olsa da teste dönmeden önce aracı yeniden çağır; kullanıcı build seçtiyse aynı `buildNumber`'ı yine ver (araç önceki seçimi hatırlamaz), `clearData`'yı yineleme. Aynı dosya kuruluysa kurulum atlanır.
4. **Uygulamayı sen aç.** Araç başlatmaz. Sonuçtaki **paket adıyla** aç, simgeyle ya da görünen adla değil; öndeki paketin o olduğunu ölç.
5. **Uyarıları oku.** Hepsini rapora yaz. `veri_korundu` (eski uygulama verisi duruyor) varsa oturum açık olabilir: teste başlamadan hangi hesabın açık olduğuna bak, görevin hesabı değilse çıkış yap. Bu uyarı `clearData` için neden değildir. Köprülü koşuda eski bir build daha yeni sürümün verisiyle açılmış olabilir: uygulama açılışta çökerse ürün hatası yazmadan önce kullanıcıdan uygulama verisini temizlemesini iste, sonra yeniden aç. `veri_temizlenmedi` varsa ilk açılış sınanmış sayılmaz: veriyi cihazın ayarlarından kullanıcının temizlemesini iste, temizlenmezse o senaryoyu `blocked` yaz ("engelli: uygulama verisi kişinin cihazında temizlenmedi").
6. **Ortama erişimi doğrula.** Uygulama hata göstermeden açılış ekranında kalıyorsa bir kez kapatıp yeniden aç. Yine kalıyorsa senaryoları **"engelli: test ortamına erişilemiyor"** yaz ve kullanıcıya sor: emülatör VPN bağlıyken, VPN'in DNS'iyle mi açıldı; telefonda VPN açık mı. Köprülü koşuda şunu yaz: "Emülatörü kapat, VPN'i bağla, testi yeniden iste; köprü emülatörü doğru ayarla açar. Telefonda ise telefonun kendisi şirket ağında ya da VPN'de olmalı." Erişim doğrulanmadan bunu ürün hatası sayma.

Build no, sürüm, dal ve commit rapora yalnız aracın sonucundan yazılır. Uygulama bu araçla kurulmadıysa "build doğrulanmadı" yazılır; numara tahmin edilmez.

## Karar noktaları

- **GEÇTİ:** kapsamdaki kabul kriterlerinin hepsi, erişilebilirlik ağacından/ölçümden gelen kanıtla geçti.
- **KOŞULLU:** ana işlev çalışıyor ama düşük/orta önemde bulgular ya da bir-iki yan senaryo koşulamadı.
- **KALDI:** kapsamdaki bir kriter karşılanmıyor ya da yüksek önemde hata/çökme var.
- **KOŞULAMADI:** cihaz, uygulama, ortam ya da veri yüzünden ana kriterler test edilemedi.
- Bulgu önemi: `kritik`, `yüksek`, `orta`, `düşük`. Çökme/ANR en az `yüksek`.

## Kurallar

1. **Yalnız test uygulaması, yalnız test ortamı.** Üretim imzalı uygulama ve canlı arka uç yok. Uygulamanın bağlandığı arka uç kayıtlı test ortamı olmalı.
2. **Jira/Confluence'a yazma yok.** Jira yalnız `bin/jira-oku`.
3. **Sırlar.** Hesaplar Studio kasasından; **parola / token / API anahtarı / oturum çerezi / kart numarası / OTP** rapora, log'a, ekran görüntüsü adına, betiğe düz metin girmez. Studio araçlarında `{{secret:<hesap>}}`. **Test ortamındaki üye kişisel verisi (isim, telefon, e-posta, kullanıcı adı) sır DEĞİLDİR**: uygulamada göründüğü gibi kanıtta kalabilir — bunları maskeleme, kırpma ya da "test verisiyle yeniden üret" deme, ve kanıtı yalnız bu PII göründüğü için **asla silme**. (Üretime koşulmuyor; tüm koşular test ortamı — bkz. kural 1.) **Ham cihaz log'u** (`logcat`) rapora, dosyaya ve sohbete girmez: test build'i HTTP trafiğini, oturum bilgisiyle birlikte log'a yazabilir. Log'u komutta süz; yalnız sayıyı ya da çökme satırını al.
4. **Veri değiştiren adım** yalnız test ortamı yazmaya açıksa ve kullanıcı izin verdiyse; yaz ve geri al, `writes`/`restored`'a yaz. Geri alınamayanı raporda söyle.
5. **Gerçek kişiye SMS/e-posta/bildirim yok**; alıcı kendi oluşturduğun test kaydı olmalı.
6. **Cihaz hijyeni.** Testten sonra uygulamayı kapat; gerekirse veriyi temizle. Başka uygulamalara/cihaz ayarlarına yalnız senaryo gerektiriyorsa dokun. **Gerçek cihazda ek olarak:** (a) cihaz birinin kişisel telefonu olabilir: yalnız test uygulamasına dokun; başka uygulamayı açma, bildirim çekmecesini, galeriyi, mesajları, rehberi okuma ve ekran görüntüsüne / videoya alma (bildirim görünürse o kareyi kanıt yapma, yeniden çek). (b) Uygulamayı **kaldırma**, uygulama verisini **silme** (`pm clear`), cihazı sıfırlama ya da yeniden başlatma yalnız kullanıcı açıkça istediyse; kurulu uygulamanın üzerine kurarken imza uyuşmazlığı kaldırma gerektiriyorsa dur ve `user.ask` ile sor. İstisna: `app.acquire` kullanılan telefonda kaldırmayı ve veri silmeyi, istese de, kullanıcı telefonda kendisi yapar. (c) Değiştirdiğin her cihaz ayarını (dönme kilidi, uçak modu, Wi-Fi, konum, karanlık mod, yazı boyutu, dil) test bitince ESKİ değerine döndür ve raporda "geri alındı" diye yaz; geri alınamayanı söyle. (d) Cihaza yazdığın dosyaları (`/sdcard/jarqa-*.mp4`, ekran görüntüleri) koşu sonunda sil. (e) Ekran kilidini, biyometriyi, hesap ayarlarını değiştirme; kilitli cihazı açmaya çalışma (`user.ask`). (f) Gerçek SIM'li cihazda arama / SMS başlatan adım yok (kural 5). (g) `adb connect` / `adb disconnect`, `adb tcpip`, `adb root`, `adb reboot` çalıştırma: bağlantıyı kullanıcı kurar.
7. **Bağımsız karar.** Başka bir kaynağın "GEÇTİ/KALDI" kararını kullanma.
8. **Uzak cihaz yok.** Mobil MCP'nin bulut araçlarını (`mobile_login_to_cloud_provider`, `mobile_*_remote_device*`) kullanma: uygulama ve ekran şirket dışına çıkar. Bulut araçları ve kurma araçları (`mobile_install_app`, `mobile_uninstall_app`) toplu komutun (`mobile_batch_commands`) adımı olarak da kullanılmaz. Cihaz yalnız listedeki emülatör, simülatör ya da kullanıcının bağladığı telefondur.

## Kalite kapıları

- Her kabul kriteri en az bir senaryoya bağlı.
- Her `geçti`/`kaldı`'nın **erişilebilirlik ağacından/ölçümden** gelen deterministik kanıtı var; yalnız ekran görüntüsü ya da "gördüm" kanıt sayılmaz. Ölçülemeyen gözlemi `test.judgement`'a yaz — testi "geçti" yapmaz.
- **Arama/liste sonucunu doğru kaynağa kapsa.** "Öğe listede göründü mü" doğrulamasını bütün ekrana değil **o sonuç bölgesine** kapsamlı yap: tercihen arama isteğinin **API/ağ yanıtındaki id listesi**, yoksa erişilebilirlik ağacında yalnızca sonuç listesi düğümü — "son gezilenler" gibi başka bölgeleri hariç tutarak. Bütün ekranda id arayıp "bulundu" deme; başka bölgeden gelen eşleşme belirsizliğe yol açar.
- Test edilen build raporda ve `sonuc.json`'da yazılı (no, sürüm, dal) ya da "build doğrulanmadı" deniyor.
- Platforma özgü en az bir davranış (izin/geri/dönme/çevrimdışı) ele alındı.
- Çökme/ANR gözlemleri raporda.
- Hiçbir çıktıda sır (parola/token/kart/OTP) yok (`grep` ile denetle). Test üyesi PII'si (isim/telefon/e-posta) bu denetimin konusu değildir — kanıtta kalabilir.

## Çıktılar

**`out/<KEY>/rapor.md`**:

```markdown
# MOBİL TEST RAPORU — <KEY>

**İş:** <özet> · **Platform:** <iOS x.y / Android x> · **Cihaz:** <emülatör / simülatör / gerçek cihaz · model · kimlik (gerçek cihazda seri numarasının yalnız son 4 karakteri)> · **Uygulama:** <paket/sürüm> · **Build:** <#no · dal · commit / build doğrulanmadı> · **Ortam:** <ad> · **Hesap:** <rol kodu> · **Tarih:** <GG.AA.YYYY> · **Senaryo:** <N>

**Kapsam:** <1-3 cümle; kapsam dışı>

**Build uyarıları:** <aracın uyarıları; yoksa "yok">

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
  "device": "<cihaz; gerçek cihazda seri numarasının yalnız son 4 karakteri>",
  "app": "<paket/sürüm>",
  "build": { "number": 12345, "version": "<sürüm>", "branch": "<dal>", "commit": "<commit>", "warnings": ["<aracın uyarı metni>"] },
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

`build` değerleri `app.acquire` sonucundan gelir; uygulama araçla kurulmadıysa `"build": null`. Değerlerde parola/kullanıcı adı/kişisel veri olmaz. Studio `sonuc.json` kararını koşunun kararı, senaryoları testleri olarak kaydeder. İki platform sınandıysa `platform` senaryoda da yazılır. "Ürüne sorulacak": doğru davranış hiçbir kaynakta yazmıyor; kaldı değildir, raporda sorusuyla ayrı durur.

**Bitiş denetimi:** rapor + sonuc.json yazıldı ve tutarlı; her yazma geri alındı ya da belirtildi; çıktılarda sır yok; uygulama kapatıldı; `run.finish` çağrıldı (koşuyu sen açtıysan).

**Bu skill'i güncellemek:** mobil akışta genel bir şey öğrenirsen (izin diyalogunun ele alınışı, bir erişilebilirlik kalıbı) bu dosyayı güncelle; işe özel bilgi yazma. Değişikliği `sonuc.json` `skillUpdates`'e yaz.
