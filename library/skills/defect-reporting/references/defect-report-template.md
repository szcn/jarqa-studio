# Kusur kaydı şablonu ve örnek

## Alanlar

| Alan | Zorunlu | İçerik |
| --- | --- | --- |
| Kimlik | Evet | `DEF-<sıra>` |
| Başlık | Evet | `[Alan] Koşul → gerçekleşen`; en çok 120 karakter |
| Tür | Evet | Kusur / inceleme bulgusu / doğrulanmamış gözlem / soru / iyileştirme önerisi |
| Durum | Evet | Doğrulanmış / aralıklı / yeniden üretilemedi / doğrulanmamış |
| Önem derecesi | Evet | S1–S4 ve gerekçe |
| Öncelik (öneri) | Evet | P1–P4 ve gerekçe |
| Ortam | Evet | Ortam adı, sürüm ya da commit, istemci ya da tarayıcı ve sürümü, işletim sistemi, görünüm boyutu, rol |
| Ön koşullar | Evet | Hesap, veri durumu, yapılandırma, özellik bayrağı |
| Yeniden üretim adımları | Evet | Numaralı, tek eylemli, somut değerli |
| Beklenen sonuç | Evet | Davranış ve kaynağı |
| Gerçekleşen sonuç | Evet | Gözlenen olgu; tam ileti metni ve sayılar |
| Yeniden üretim oranı | Evet | Başarısız / toplam ve koşul |
| Kanıt | Evet | Kanıt kimlikleri ve hangi adıma ait oldukları |
| Kapsam | Hayır | Etkilenen ve etkilenmeyen yakın koşullar |
| Gerileme | Hayır | Son çalışan sürüm; bozulduğu sürüm |
| Geçici çözüm | Hayır | Varsa adımları; yoksa "yok" |
| İlgili kayıtlar | Hayır | Senaryo, gereksinim, ilişkili kusurlar |
| Olası neden | Hayır | Yorum olarak işaretli; doğrulanmadıysa belirtilir |
| Risk notu | Hayır | Kanıtlanmamış ama olası daha ağır etki |

## Örnek

```
Kimlik: DEF-012
Başlık: [Sepet] Kupon uygulanmış sepette adet artırılınca indirim ikinci kez uygulanıyor
Tür: Kusur · Durum: Doğrulanmış

Önem derecesi: S1 — Tutar eksik tahsil ediliyor (mali kayıp); geçici çözüm yok.
Öncelik (öneri): P1 — Kupon kampanyası yayında; her kuponlu sepeti etkiliyor.

Ortam: test-2 · sürüm 4.18.0 (commit a41c9e7) · Chrome 131 / macOS 15 ·
  1440×900 · rol: kayıtlı üye

Ön koşullar:
  - Üye hesabı: test.sepet@example.com
  - Etkin kupon: YILBASI10 (%10, en az sepet tutarı 500,00 TL)
  - Ürün: "Masa lambası", birim fiyat 300,00 TL, stok ≥ 5

Yeniden üretim adımları:
  1. Üye hesabıyla giriş yap.
  2. "Masa lambası" ürününden 2 adet sepete ekle (ara toplam 600,00 TL).
  3. Sepet sayfasında kupon alanına YILBASI10 yaz ve "Uygula"ya bas.
  4. Doğrula: indirim 60,00 TL, ödenecek 540,00 TL.
  5. Ürün adedini 2'den 3'e çıkar.

Beklenen sonuç (AC-3.2 "indirim sepete bir kez uygulanır"):
  Ara toplam 900,00 TL, indirim 90,00 TL, ödenecek 810,00 TL.

Gerçekleşen sonuç:
  Ara toplam 900,00 TL, indirim 180,00 TL, ödenecek 720,00 TL.
  Sepet özetinde "YILBASI10" satırı iki kez görünüyor.

Yeniden üretim oranı: 3/3 (Chrome), 3/3 (Firefox 133)

Kanıt:
  - EV-031: 4. adım ekran görüntüsü (indirim 60,00)
  - EV-032: 5. adım ekran görüntüsü (indirim 180,00; çift kupon satırı)
  - EV-033: 5. adımdaki PATCH /cart/items/{id} isteği ve yanıtı
    (yanıtta discounts dizisinde aynı kupon iki kez)

Kapsam: Adet azaltılınca oluşmuyor. Kupon adet değiştirildikten SONRA
  uygulanırsa oluşmuyor. Sabit tutarlı kuponla (INDIRIM50) da oluşuyor.
Gerileme: 4.17.2'de oluşmuyor (EV-034).
Geçici çözüm: Yok (kullanıcı kuponu kaldırıp yeniden uygularsa tutar düzeliyor,
  ancak kullanıcının bunu yapması beklenemez).
İlgili kayıtlar: CART-014, AC-3.2
Olası neden (doğrulanmadı): Adet güncellemesi kuponları yeniden hesaplarken
  var olan indirimi kaldırmadan ekliyor olabilir.
Risk notu: Adet birden çok kez artırılırsa indirimin her seferinde yeniden
  eklenip eklenmediği sınanmadı.
```

## Yazım denetimi

- Başlığı okuyan, kaydı açmadan neyin, hangi koşulda yanlış olduğunu söyleyebiliyor mu?
- Adımlar, sistemi hiç görmemiş biri tarafından uygulanabilir mi?
- Beklenen sonucun kaynağı yazılı mı?
- Gerçekleşen alanında yorum ya da neden tahmini var mı? (Olmamalı.)
- Sayılar ve ileti metinleri tam mı?
- Kanıtların her biri bir adıma bağlı mı; sır maskeli mi?
- Önem derecesi gözlenen etkiye mi dayanıyor; risk notu ayrı mı?

## Sık yapılan hatalar

| Hata | Sonuç | Düzeltme |
| --- | --- | --- |
| Birden çok kusur tek kayıtta | Biri düzelince kayıt kapanır, diğeri kaybolur | Ayır |
| "Bazen oluyor" | Geliştirici yeniden üretemez, kayıt kapanır | Oran ve koşul yaz |
| Ortam bilgisi yok | "Bende çalışıyor" | Sürüm, tarayıcı, rol ekle |
| Beklenen = "doğru çalışmalı" | Tartışma çıkar | Kaynaklı, somut beklenen yaz |
| Önem derecesini önceliğe göre şişirmek | Derecelere güven kalmaz | İkisini ayrı gerekçelendir |
| Kırpılmış ekran görüntüsü | Bağlam ve adres görünmez | Tam görünüm, adres ve zamanla |
