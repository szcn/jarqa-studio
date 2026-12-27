---
name: form-validation
description: Form alanlarının doğrulama kurallarını sınar. Zorunlu alan, biçim, uzunluk, alanlar arası bağımlılık, hata iletisinin içeriği ve konumu, istemci ile sunucu doğrulamasının uyumu ve gönderim davranışı için senaryolar üretir. Bir formun girdi kabul ve reddetme davranışı test edilecekse kullanılır.
metadata:
  studio-title: Form Validation
  studio-version: 1.0.0
  studio-author: JARQA Studio
  studio-domain: web-ui
  studio-tags: "form, doğrulama, negatif, hata iletisi, zorunlu alan, girdi"
  studio-task-types: "ui_test, test_scenario_generation"
  studio-supported-agents: "ui-test-expert"
  studio-required-capabilities: "ui_testing, test_design"
---

# Form Validation

## Amaç

Bir formun her alanı için "neyi kabul eder, neyi reddeder, reddedince kullanıcıya ne söyler" sorularını kurala dayalı senaryolarla yanıtlar. Çıktı bir alan–kural matrisi ve ondan türeyen senaryolardır.

## Ne zaman kullanılır

- Kayıt, giriş, ödeme, profil, arama, filtre gibi kullanıcı girdisi alan her formda.
- Doğrulama kuralları değiştiğinde ya da yeni alan eklendiğinde.
- Kullanılmaz: formun parçası olduğu akışın tamamı için (`ui-functional-testing`); yalnız sayısal aralıkların sınır hesabı için (`boundary-value-analysis` ayrıntıyı verir, bu skill onu çağırır).

## Girdiler

- Formun alan listesi: ad, tür, zorunluluk, kısıtlar, varsayılan değer.
- Doğrulama kuralları ve hata iletisi metinleri (gereksinim, tasarım ya da API sözleşmesinden).
- Varsa: formun gönderdiği uç nokta ve sunucu tarafı kuralları.

## Ön koşullar

- Her alanın kuralı bir kaynağa dayanmalı. Kaynağı olmayan kural için senaryo yazılır, beklenen sonuç "Varsayım" olarak işaretlenir.
- Formun gönderim sonucu (başarıda ne olur) biliniyor olmalı.

## İş akışı

1. **Alan envanterini çıkar** (zorunlu) — Her alan için satır aç: etiket, tür, zorunlu mu, en az ve en çok uzunluk ya da değer, izinli karakter ya da biçim, varsayılan, bağımlı olduğu alan, hata iletisi metni, kuralın kaynağı.
   - Gizli alanlar, devre dışı alanlar ve koşullu görünen alanlar da envantere girer.
2. **Alan başına değer sınıflarını belirle** (zorunlu) — [Alan türü kataloğu](references/field-type-catalog.md) belgesinden alanın türüne ait geçerli ve geçersiz sınıfları al; envanterdeki kısıtlarla somut değerlere çevir.
   - Sayısal ve uzunluk sınırlarının değerleri `boundary-value-analysis` yöntemiyle hesaplanır.
3. **Alan–kural matrisini kur** (zorunlu) — Satır = alan, sütun = kural (zorunlu, biçim, en az, en çok, benzersizlik, bağımlılık). Her dolu hücre en az bir negatif senaryo üretir.
4. **Alan düzeyi senaryoları yaz** (zorunlu) — Her geçersiz sınıf için bir senaryo: yalnız o alan geçersiz, diğerleri geçerli. Beklenen sonuç dört şeyi belirtir: gönderim engellenir, hata iletisinin tam metni, iletinin konumu (hangi alanın yanında), diğer alanların değerinin korunduğu.
5. **Alanlar arası kuralları sına** — Bağımlı alanlar (parola ve parola yineleme, başlangıç ve bitiş tarihi, ülke ve posta kodu biçimi, onay kutusuna bağlı zorunluluk) için geçerli ve geçersiz birleşimleri karar tablosuyla çıkar.
6. **Gönderim davranışını sına** (zorunlu) — Aşağıdaki denetimler için senaryo yaz:
   - Bütün alanlar geçerli: gönderim başarılı, kayıt gönderilen değerlerle oluşur (baştaki ve sondaki boşluklar kırpılmış mı).
   - Birden çok alan geçersiz: bütün hatalar birlikte mi, yalnız ilki mi gösteriliyor; odak ilk hatalı alana gidiyor mu.
   - Hata düzeltilince ileti kayboluyor mu; ne zaman (yazarken, alandan çıkınca, yeniden gönderince).
   - Enter tuşuyla gönderim; çift tıklamada tek kayıt.
   - Sunucu hatasında (ör. benzersizlik ihlali) form değerleri korunuyor ve hata ilgili alana bağlanıyor mu.
7. **İstemci–sunucu uyumunu sına** (zorunlu) — İstemci doğrulaması atlanarak (doğrudan istekle) gönderilen geçersiz değerin sunucuda da reddedildiğini doğrulayan senaryoları yaz. Sunucu kuralı istemciden gevşekse kusurdur; sıkıysa kullanıcı açıklamasız hata alır, o da kusurdur.
8. **Hata iletilerinin erişilebilirliğini denetle** — Her alanın görünür etiketi var mı, hata metni alanla programatik olarak ilişkili mi, hata yalnız renkle mi belirtiliyor, hata oluşunca duyuruluyor mu. Ölçütler: [WCAG hızlı başvuru](references/wcag-quick-reference.md) 1.3.1, 1.4.1, 3.3.1, 3.3.2, 3.3.3, 4.1.3.
9. **Yürütülebilirliği işaretle** (zorunlu) — Senaryolar [yürütme durumu](references/execution-status.md) belgesine göre durum alır. Arayüz adımları tarayıcı aracına, 7. adımın senaryoları HTTP aracına bağlıdır; araç yoksa "engelli" yazılır ve hiçbir alan "doğrulandı" olarak raporlanmaz.

## Karar noktaları

- Eğer bir alanın kuralı belgelenmemişse, kural tahmin edilmez; alan türünün olağan sınıflarıyla senaryo yazılır, beklenen sonuç "Varsayım" olur ve soru eklenir.
- Eğer alan serbest metinse ve değer başka bir ekranda görüntüleniyorsa, HTML ve betik özel karakterleri içeren değerin kaçışlı görüntülendiğini doğrulayan senaryo eklenir (savunma amaçlı çıktı kodlama denetimi; saldırı yükü üretilmez).
- Eğer hata iletisi hesabın ya da kaydın varlığını açığa çıkarıyorsa (ör. "bu e-posta kayıtlı değil"), giriş ve parola sıfırlama formlarında bu bir bulgu olarak yazılır.
- Eğer form çok adımlıysa, her adım ayrı form gibi envanterlenir; ayrıca adımlar arası geri dönüşte değerlerin korunması sınanır.
- Eğer istemci doğrulaması yoksa ve yalnız sunucu doğruluyorsa, bu kusur değildir; ancak hata iletisinin alan düzeyinde gösterildiği doğrulanır.
- Eğer alan sayısı 20'yi aşıyorsa, alanlar risk sırasına konur; kimlik, ödeme ve yetki alanları tam, diğerleri sınıf başına tek değerle sınanır ve bu kısıt raporlanır.

## Kurallar

- Negatif senaryoda yalnız bir alan, yalnız bir kuralı ihlal eder.
- Beklenen hata iletisi tam metniyle ya da metnin kaynağıyla yazılır.
- Test verisinde gerçek kişi verisi, gerçek kart numarası ve gerçek parola kullanılmaz; ödeme alanlarında sağlayıcının yayımladığı test numaraları kullanılır.
- Yer tutucu metin etiket sayılmaz.
- "İstemci engelliyor" gözlemi, sunucunun da reddettiğinin kanıtı değildir; ikisi ayrı doğrulanır.

## Kalite kapıları

- Envanterdeki her alanın en az bir geçerli ve, kuralı varsa, kural başına en az bir geçersiz senaryosu var.
- Matristeki dolu hücre sayısı ile alan düzeyi negatif senaryo sayısı tutuyor; karşılıksız hücre 0.
- Her zorunlu alan için üç boşluk biçimi sınanıyor: boş, yalnız boşluk karakteri, silinmiş varsayılan.
- Her negatif senaryonun beklenen sonucunda ileti metni ve konumu yazılı.
- Sunucuda uygulanan her kural için istemciyi atlayan bir senaryo var.

## Kanıt gereksinimleri

- Negatif senaryo: hatalı alanın ve iletisinin göründüğü ekran görüntüsü; gönderimin yapılmadığını gösteren ağ kaydı ya da değişmeyen veri.
- Pozitif senaryo: başarı durumu ve oluşan kaydın gönderilen değerlerle eşleştiğinin kanıtı.
- İstemci–sunucu uyumu: gönderilen istek ile sunucunun yanıtı (durum kodu, alan düzeyinde hata gövdesi).
- Erişilebilirlik denetimi: alanın erişilebilir adı ve hata ilişkisini gösteren DOM kesiti.

## Çıktılar

- **Alan envanteri:** 1. adımdaki sütunlarla.
- **Alan–kural matrisi:** her hücrede senaryo kimlikleri.
- **Senaryolar:** alan düzeyi, alanlar arası, gönderim, istemci–sunucu; [senaryo şablonu](references/scenario-template.md) biçiminde.
- **Hata iletisi tablosu:** alan, kural, beklenen metin, kaynak.
- **Varsayımlar ve açık sorular:** özellikle kaynağı olmayan kurallar.
- **Durum özeti:** tasarlanan, bilgi bekleyen, engelli; yürütüldüyse hükümler.

## Referanslar

- [Alan türü kataloğu](references/field-type-catalog.md)
- [Senaryo şablonu](references/scenario-template.md)
- [WCAG 2.2 AA hızlı başvuru](references/wcag-quick-reference.md)
- [Yürütme durumu ve dürüstlük kuralları](references/execution-status.md)
