---
name: ui-functional-testing
description: Web arayüzündeki kullanıcı akışlarını, ekran durumlarını ve durum geçişlerini sınayan senaryolar tasarlar. Yükleniyor, boş, hata ve başarı durumlarını, gezinmeyi, geri bildirimi, oturum ve yetki davranışını ve çoklu sekme ile geri tuşu gibi tarayıcı etkileşimlerini kapsar. Bir ekranın ya da uçtan uca akışın işlevsel doğruluğu test edilecekse kullanılır.
metadata:
  studio-title: UI Functional Testing
  studio-version: 1.2.1
  studio-author: JARQA Studio
  studio-domain: web-ui
  studio-tags: "arayüz, kullanıcı akışı, ekran durumu, durum geçişi, gezinme"
  studio-task-types: "ui_test, test_scenario_generation"
  studio-supported-agents: "ui-test-expert"
  studio-required-capabilities: "ui_testing, test_design"
---

# UI Functional Testing

## Amaç

Bir ekranın ya da akışın, kullanıcının gördüğü ve yaptığı her şey açısından doğru davrandığını sınayan senaryoları üretir. Odak, tek tek alanların doğrulama kuralları değil; ekranın durumları, eylemlerin sonuçları ve ekranlar arası geçişlerdir.

## Ne zaman kullanılır

- Yeni ya da değişen bir ekran, bileşen ya da uçtan uca kullanıcı akışı sınanacaksa.
- Ekranın yalnız "mutlu yol"u sınanmış, diğer durumları sınanmamışsa.
- Kullanılmaz: alan düzeyinde doğrulama kuralları için (`form-validation`); görünüm boyutu davranışı için (`responsive-web-testing`); yardımcı teknoloji erişimi için (`accessibility-review`).

## Girdiler

- Ekranın ya da akışın tanımı: amaç, roller, giriş noktası, bitiş noktası.
- Kabul ölçütleri, tasarım ya da ekran açıklaması.
- Varsa: ekranın çağırdığı uç noktalar, yetki kuralları, özellik bayrakları.

## Ön koşullar

- Ekrandaki etkileşimli öğeler ve beklenen sonuçları biliniyor olmalı; bilinmeyen öğe için senaryo "bilgi bekliyor" durumunda yazılır.
- Her rol için test hesabı ve başlangıç verisi tanımlanabilir olmalı.

## İş akışı

1. **Ekran envanterini çıkar** (zorunlu) — Akıştaki her ekran için listele: görüntülenen veri, etkileşimli öğeler (düğme, bağ, girdi, menü, sekme, sürükle-bırak), her öğenin tetiklediği eylem ve giriş ile çıkış yolları.
2. **Ekran durumlarını çıkar** (zorunlu) — Her ekran için şu durumların her birinde ne görünmesi gerektiğini yaz:
   - Yükleniyor (iskelet ya da gösterge; etkileşim kilitli mi)
   - Boş (hiç veri yok; yönlendirici ileti ve eylem)
   - Dolu (tek öğe, tipik, çok öğe; sayfalama ya da sonsuz kaydırma)
   - Kısmi (bir bölüm yüklendi, biri yüklenemedi)
   - Hata (sunucu hatası, ağ yok, zaman aşımı; yeniden dene yolu)
   - Yetkisiz (oturum yok, rol yetersiz)
   - Başarı (işlem sonrası geri bildirim)
   - Tasarımda tanımı olmayan durum "eksik gereksinim" olarak not edilir.
3. **Akışları haritala** (zorunlu) — Ana akışı, alternatif akışları ve istisna akışlarını adım adım yaz. Durum taşıyan akışlarda (çok adımlı sihirbaz, sepet, taslak) durum geçiş tablosu çıkar.
4. **Eylem–sonuç senaryolarını yaz** (zorunlu) — Her etkileşimli öğe için [senaryo şablonu](references/scenario-template.md) ile senaryo yaz. Beklenen sonuç üç katmanı kapsar:
   - Anlık geri bildirim (düğme durumu, gösterge, ileti)
   - Ekran durumu (yeni içerik, gezinme, URL)
   - Kalıcı etki (yenilemeden sonra da geçerli mi; başka ekranda görünüyor mu)
5. **Tarayıcı ve oturum davranışlarını ekle** (zorunlu) — Her akış için aşağıdaki denetim listesinden uygulanabilir olanları senaryolaştır.
6. **Rol ve yetki farklarını sına** — Her rol için: öğe görünür mü, etkin mi, eylem sunucuda da reddediliyor mu. Yalnız arayüzde gizlenmiş bir eylemin doğrudan adresle ya da istekle çalışması ayrı senaryodur.
7. **Yürütülebilirliği işaretle** (zorunlu) — Her senaryoya [yürütme durumu](references/execution-status.md) belgesine göre durum ver. Tarayıcı araçları sunulmuyorsa bütün senaryolar tasarım çıktısıdır.
8. **Yürüt ve gözlemle** — Yürütme aracı sunulduğunda: adımları sırayla uygula, her doğrulama adımında kanıt al, beklenmeyen konsol hatası ve başarısız ağ isteğini senaryo geçse bile "gözlem" olarak kaydet. Araç sunulmuyorsa bu adım yapılmaz ve çıktıda "yürütme bekliyor" olarak belirtilir.

### Tarayıcı ve oturum denetim listesi

- Sayfa yenileme: girilen veri, seçili sekme, filtre ve sayfa numarası korunuyor mu; korunması bekleniyor mu?
- Geri ve ileri tuşu: önceki ekran doğru durumda mı; form yeniden gönderiliyor mu?
- Derin bağ: akışın ortasındaki adres doğrudan açılınca ne oluyor (ön koşul sağlanmamışsa yönlendirme)?
- Çift tıklama ve hızlı yineleme: işlem iki kez yapılıyor mu; düğme işlem sürerken kilitleniyor mu?
- İki sekme: bir sekmede yapılan değişiklik diğerinde eski veriyle üzerine yazılıyor mu?
- Oturum dolması: işlem ortasında oturum biterse veri kaybı oluyor mu; giriş sonrası kaldığı yere dönüyor mu?
- Yavaş ağ ve yanıtsız istek: gösterge görünüyor mu; zaman aşımında kullanıcı bilgilendiriliyor mu?
- Kaydedilmemiş değişiklik: sayfadan ayrılırken uyarı var mı?
- Uzun ve sıra dışı içerik: çok uzun ad, Türkçe karakter, emoji, HTML özel karakterleri düzgün ve kaçışlı görüntüleniyor mu?
- Sıralama, filtre, arama ve sayfalama birlikte: filtre değişince sayfa 1'e dönüyor mu; toplam sayı tutarlı mı?

## Karar noktaları

- Eğer ekranda bir form varsa, alan kuralları bu skill'de ayrıntılandırılmaz; form için yalnız "geçerli gönderim" ve "geçersiz gönderim engellenir" senaryoları yazılır ve `form-validation` önerilir.
- Eğer bir ekran durumu için tasarım ya da gereksinim yoksa, beklenen sonuç uydurulmaz; senaryo "bilgi bekliyor" olur ve soru yazılır.
- Eğer işlem geri alınamaz ya da para ve veri yazıyorsa, çift gönderim ve yarıda kesilme senaryoları `critical` öncelikle zorunludur.
- Eğer ekranın gösterdiği veri bir API'den geliyorsa ve doğruluğu önemliyse, `ui-api-consistency` önerilir.
- Eğer yürütme sırasında senaryo geçiyor ama konsolda hata ya da başarısız istek varsa, hüküm "geçti" kalır, gözlem ayrı bulgu olarak raporlanır.
- Eğer yürütme sırasında adım uygulanamıyorsa (öğe yok, ekran farklı), hüküm "kaldı" değil "doğrulanamadı"dır; önce senaryonun güncelliği denetlenir.

## Kurallar

- Senaryo adımları kullanıcının gördüğü adlarla yazılır ("Kaydet düğmesine bas"), teknik seçiciyle değil.
- Beklenen sonuç iletinin tam metnini ya da metnin kaynağını içerir; "bir hata iletisi görünür" yeterli değildir.
- Yalnız arayüzde görünen sonuç kalıcılık kanıtı değildir; kalıcı etki yenileme ya da ikinci bir ekranla doğrulanır.
- Tasarlanan senaryo, yürütülmeden "geçti" ya da "çalışıyor" olarak anılmaz.
- Zamanlamaya bağlı adımlarda sabit bekleme yazılmaz; beklenen koşul yazılır ("gösterge kaybolana kadar").
- **Deterministik kanıtı doğru kaynağa kapsa.** Her doğrulamanın hükmünü sunucunun ölçtüğü bir iddia verir: `browser.assert` (text/value/count/state), `http.request` + assertions (API yanıtı), `test.compare` (UI değeri ↔ API alanı). **Skill kipinde** (bu araçlar yokken, Playwright MCP ile çalışırken) aynı hüküm `run.case` `check` ile verilir: önce değeri `browser_evaluate` ya da `browser_network_requests` ile ölç, sonra `check` (`equals` / `contains` / `notContains`) çağır; sunucu ölçülen çıktıyı kendisi karşılaştırır. Ekran görüntüsü ve sözel gözlem hüküm değildir; ölçülemeyeni `test.judgement`'a yaz (testi "geçti" yapmaz). **Arama/liste sonucunu bütün sayfada değil o sonuç kaynağına kapsamlı sına:** tercihen arama isteğinin **API/ağ yanıtındaki id/sonuç listesi** (`http.request`, gerekiyorsa `useBrowserSession: true`) — bu "son gezilenler" gibi UI bölgelerinden bağımsızdır; yoksa yalnız **sonuç konteynerinin** DOM düğümü (`browser.assert` + `within`), başka bölgeleri hariç tutarak. Böylece "öğe listede göründü mü" her senaryoda ölçülmüş geçti/kaldı olur, belirsiz kalmaz.

## Kalite kapıları

- Envanterdeki her etkileşimli öğe en az bir senaryoda geçiyor; kapsanmayan öğe sayısı 0 ya da gerekçeli.
- Her ekran için yedi durumdan uygulanabilir olanların tümü senaryoya ya da "eksik gereksinim" kaydına bağlı.
- Her akışın ana akışı, en az bir alternatif ve en az bir istisna akışı senaryosu var.
- Yazma işlemi içeren her akışta çift gönderim ve yenileme senaryosu var.
- Rol sayısı birden çoksa her rol için en az bir izinli ve bir izinsiz senaryo var.

## Kanıt gereksinimleri

- Her doğrulama adımı için ekran görüntüsü; görüntüde adres ve görünüm boyutu belli.
- Durum geçişi ve zamanlama içeren senaryolarda ekran kaydı ya da adım adım görüntü dizisi.
- "Kaldı" hükmünde beklenen ile gerçekleşen yan yana, ilgili konsol ve ağ kaydıyla.
- Kanıtın en az içeriği ve güç düzeyleri: [kanıt standartları](references/evidence-standards.md).
- **Sırlar vs test PII.** Yalnız **sır** (parola / token / API anahtarı / oturum çerezi / kart numarası / OTP) maskelenir. **Test ortamındaki üye kişisel verisi (isim, telefon, e-posta, kullanıcı adı) sır değildir**: uygulamada göründüğü gibi kanıtta kalabilir — maskeleme, kırpma ya da "test verisiyle yeniden üret" deme, ve kanıtı yalnız bu PII göründüğü için **asla silme**. (Tüm koşular test ortamı; üretime koşulmuyor.) Bu, kanıt standartlarındaki "gerçek kişi verisi" hükmünü test ortamı için geçersiz kılar.

## Çıktılar

- **Ekran envanteri:** ekran, öğeler, eylemler.
- **Durum tablosu:** ekran × durum, beklenen görünüm, kaynak ya da "eksik gereksinim".
- **Akış haritası** ve varsa durum geçiş tablosu.
- **Senaryolar:** şablona uygun; tür, öncelik, durum.
- **Özet:** senaryo sayıları (tür ve durum başına), kapsanmayan öğe ve durumlar.
- **Açık sorular ve varsayımlar.**
- **Yürütme sonucu** (yalnız yürütüldüyse): senaryo başına hüküm, kanıt kimlikleri, gözlemler.

## Referanslar

- [Senaryo şablonu](references/scenario-template.md)
- [Yürütme durumu ve dürüstlük kuralları](references/execution-status.md)
- [Kanıt standartları](references/evidence-standards.md)
