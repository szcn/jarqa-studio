# Senaryo şablonu

Kütüphanedeki bütün skill'ler senaryoyu bu yapıyla yazar. Alanlar Studio'nun test planı şemasıyla (`plan.submit`) aynıdır; plana aktarılan senaryo dönüştürme gerektirmez.

## Alanlar

| Alan | Kural |
| --- | --- |
| Kimlik | `<ALAN>-<NNN>`; örnek `LOGIN-003`, `API-ORD-012`. Bir kez verilen kimlik değişmez, silinen senaryonun kimliği yeniden kullanılmaz. |
| Başlık | "Koşul + beklenen davranış" kalıbı: "Süresi dolmuş kuponla ödeme reddedilir". "Kupon testi" gibi başlıklar kabul edilmez. |
| Tür | `positive`, `negative`, `boundary`, `security`, `accessibility`, `regression` değerlerinden biri. |
| Öncelik | `critical`, `high`, `medium`, `low`. Öncelik risk düzeyinden türetilir; gerekçesi tek tümceyle yazılır. |
| Karşıladığı | Gereksinim ya da kabul ölçütü kimlikleri (`REQ-2`, `AC-2.1`). Boş bırakılan senaryo "izlenemez" sayılır. |
| Ön koşullar | Başlangıç durumu: kullanıcı rolü, veri, yapılandırma, ortam. Başka senaryonun çıktısına bağımlılık açıkça yazılır. |
| Test verisi | Somut değerler. "Geçerli bir e-posta" değil `ayse.kaya@example.com`. Sır ve gerçek kişisel veri yazılmaz. |
| Adımlar | Her adım tek eylemdir, emir kipiyle yazılır, en az bir adım vardır. Adım içinde doğrulama yapılacaksa "Doğrula:" ile başlar. |
| Beklenen sonuç | Gözlemlenebilir ve ikili (oldu / olmadı) karar verilebilir. "Düzgün çalışır", "hata vermez" kabul edilmez. |
| Durum | `designed`, `pending`, `blocked`. Anlamları için yürütme durumu belgesine bakılır. |
| Durum nedeni | `pending` ve `blocked` için zorunlu: hangi bilgi ya da hangi araç eksik. |

## Örnek

```
Kimlik: LOGIN-003
Başlık: Beş hatalı parola denemesinden sonra hesap 15 dakika kilitlenir
Tür: negative · Öncelik: high (hesap ele geçirme riski, etki yüksek)
Karşıladığı: AC-1.4
Ön koşullar: Etkin kullanıcı test.kilit@example.com; hatalı deneme sayacı 0
Test verisi: Parola "Yanlis!123" (geçersiz), doğru parola test kasasında
Adımlar:
  1. Giriş sayfasını aç.
  2. E-posta alanına test.kilit@example.com yaz.
  3. Hatalı parolayla beş kez giriş yapmayı dene.
  4. Doğrula: beşinci denemeden sonra kilit iletisi görünür.
  5. Doğru parolayla giriş yapmayı dene.
Beklenen sonuç: 5. adımda giriş reddedilir; ileti kalan süreyi belirtir; ileti
  hesabın var olup olmadığını açığa çıkarmaz.
Durum: blocked · Neden: bu çalıştırmada tarayıcı yürütme aracı sunulmuyor
```

## Yazım denetimi

- Senaryo tek bir davranışı doğrular; "ve" ile bağlanan iki beklenen sonuç iki senaryodur (aynı adımların zorunlu sonucu olmadıkça).
- Senaryo başka birine verildiğinde soru sormadan yürütülebilir.
- Negatif senaryoda yalnız bir girdi geçersizdir; birden çok geçersiz girdi hangi kuralın tetiklendiğini gizler.
- Beklenen sonuç bir kaynağa dayanır (gereksinim, sözleşme, kullanıcı beyanı). Kaynak yoksa "Varsayım:" ile başlar.
