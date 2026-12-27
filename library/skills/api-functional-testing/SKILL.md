---
name: api-functional-testing
description: Bir API uç noktasının davranışını sınayan pozitif ve negatif senaryoları tasarlar. Durum kodu, yanıt içeriği, iş kuralı, kimlik doğrulama ve yetki, idempotency, sayfalama ve sıralama, eşzamanlılık, hata işleme ve yan etki doğrulamasını kapsar. Bir uç noktanın ya da birkaç uç noktadan oluşan iş akışının işlevsel doğruluğu test edilecekse kullanılır.
metadata:
  studio-title: API Functional Testing
  studio-version: 1.0.0
  studio-author: JARQA Studio
  studio-domain: api
  studio-tags: "api, rest, durum kodu, yetki, idempotency, sayfalama, negatif test"
  studio-task-types: "api_test, test_scenario_generation"
  studio-supported-agents: "api-test-expert"
  studio-required-capabilities: "api_testing, test_design"
---

# API Functional Testing

## Amaç

Bir uç noktanın, geçerli ve geçersiz her istek sınıfı için doğru durum kodunu, doğru gövdeyi ve doğru yan etkiyi ürettiğini sınayan senaryoları üretir. Şemanın biçimsel doğruluğu değil, davranışın doğruluğu sınanır.

## Ne zaman kullanılır

- Yeni ya da değişen bir uç nokta sınanacaksa.
- Birden çok çağrıdan oluşan bir iş akışı (oluştur → oku → güncelle → sil) uçtan uca sınanacaksa.
- Arayüz olmadan iş kuralı doğrulanacaksa.
- Kullanılmaz: yalnız şema ve sözleşme uyumu için (`api-contract-validation`); arayüzle karşılaştırma için (`ui-api-consistency`).

## Girdiler

- Uç nokta tanımı: yöntem, yol, parametreler, gövde, yanıtlar.
- İş kuralları ve kabul ölçütleri.
- Kimlik doğrulama yöntemi, roller ve her rolün yetkisi.
- Varsa: veri modeli, kaynak durumları, hız sınırı, bağımlı servisler.

## Ön koşullar

- Her rol için test kimliği ve test verisinin nasıl hazırlanacağı biliniyor olmalı (hazırlık uç noktası, tohum verisi).
- Sınamanın yapılacağı ortam adlandırılmış olmalı; üretimde yazma işlemi içeren senaryo tasarlanmaz.

## İş akışı

1. **Uç noktayı modelle** (zorunlu) — Her işlem için yaz: girdiler (yol, sorgu, başlık, gövde alanları), ön durum (kaynağın var olması, durumu, sahibi), sonuç (durum kodu, gövde) ve yan etki (oluşan, değişen, silinen kayıt; gönderilen bildirim; tetiklenen iş).
2. **Pozitif senaryoları yaz** (zorunlu) — Her işlem için: en az zorunlu alanla istek, bütün alanlarla istek, her geçerli `enum` değeri ve seçimlik parametrelerin temsilî birleşimleri. Her senaryo yanıtı ve yan etkiyi doğrular (oluşturulan kaynak ardından GET ile okunur ve gönderilenle karşılaştırılır).
3. **Girdi doğrulama senaryolarını yaz** (zorunlu) — Her girdi alanı için [API denetim kataloğu](references/api-check-catalog.md) belgesindeki geçersiz sınıfları uygula. Senaryo başına tek geçersiz alan; beklenen: 4xx, alan düzeyinde hata ayrıntısı ve yan etki yok.
4. **Kimlik doğrulama ve yetkiyi sına** (zorunlu) — Her işlem için yetki matrisini doldur ve her hücreyi senaryolaştır:
   - Kimlik yok, bozuk belirteç, süresi dolmuş belirteç → 401.
   - Geçerli kimlik, yetersiz rol → 403.
   - Geçerli kimlik, başka kullanıcının ya da kiracının kaynağı → 403 ya da 404 (nesne düzeyi yetki).
   - Geçerli kimlik, yetkili rol → başarı.
5. **İş kurallarını ve durumu sına** (zorunlu) — Her iş kuralı için kuralın sağlandığı ve ihlal edildiği senaryolar; kaynak durumu varsa her geçerli geçiş ve riskli geçersiz geçişler (iptal edilmiş siparişi ödeme). Kural ihlalinde beklenen kod 409 ya da 422 ve durum değişmez.
6. **Yineleme ve eşzamanlılığı sına** — Yazma işlemleri için: aynı isteğin iki kez gönderilmesi (çift kayıt oluşuyor mu), `Idempotency-Key` varsa aynı anahtarla aynı yanıt, farklı gövdeyle aynı anahtarın reddi; aynı kaynağın iki istemciden eşzamanlı güncellenmesi (`If-Match` ya da sürüm alanı, kayıp güncelleme).
7. **Liste işlemlerini sına** — Sayfalama (ilk, orta, son sayfa; son sayfadan sonrası; sayfa boyutu sınırları), sıralama (her alan, iki yön, eşit değerlerde kararlı sıra), filtre (tek, birleşik, sonuçsuz, geçersiz değer), toplam sayının tutarlılığı ve sayfalar arasında yinelenen ya da atlanan kayıt olmaması.
8. **Hata davranışını sına** — Var olmayan kaynak (404), desteklenmeyen yöntem (405), yanlış `Content-Type` (415), çok büyük gövde (413), hız sınırı (429 ve `Retry-After`). Hata gövdesinin yapısı ve iç bilgi sızdırmadığı [HTTP durum kodu kılavuzu](references/http-status-guide.md) ile denetlenir.
9. **Yürütülebilirliği işaretle** (zorunlu) — Her senaryo [yürütme durumu](references/execution-status.md) belgesine göre durum alır. HTTP aracı sunulmuyorsa senaryolar tasarım çıktısıdır: istekler tam yazılır (yöntem, yol, başlıklar, gövde) ki kullanıcı kendisi yürütebilsin; ajan yanıt uydurmaz ve hüküm vermez.

## Karar noktaları

- Eğer bir işlemin beklenen durum kodu sözleşmede ya da gereksinimde yoksa, kılavuzdaki olağan kod "Varsayım" olarak yazılır ve soru eklenir.
- Eğer istemci girdisiyle 500 yanıtı alınabiliyorsa, girdi ne kadar anlamsız olursa olsun bu bir kusur adayıdır.
- Eğer 2xx yanıtı geldiyse ama yan etki doğrulanamıyorsa (okuma uç noktası yok, veriye erişim yok), hüküm "doğrulanamadı"dır; yalnız durum koduna bakarak "geçti" denmez.
- Eğer başka kullanıcının kaynağına erişim senaryosu 200 dönüyorsa, önem derecesi en az S2'dir ve diğer senaryoları beklemeden bildirilir.
- Eğer işlem geri alınamaz bir dış etki yapıyorsa (ödeme, e-posta, SMS), senaryo yalnız dış bağımlılığın test kipinde olduğu ortam için tasarlanır; ön koşula yazılır.
- Eğer hız sınırı ya da kilitleme senaryosu paylaşılan ortamı etkileyebilecekse, yürütme için açık onay ön koşul olarak eklenir.
- Eğer senaryolar birbirinin verisine bağlıysa (oluşturulan kimliği sonraki istek kullanıyor), zincir tek bir akış senaryosu olarak yazılır ve her adımın kendi doğrulaması olur.

## Kurallar

- Durum kodu, gövde ve yan etki birlikte doğrulanır; hiçbiri tek başına hüküm vermeye yetmez.
- Negatif senaryonun beklenen sonucu "yan etki yok" doğrulamasını içerir.
- Yetki senaryoları yalnız test için ayrılmış hesaplarla ve yetkili kapsamdaki ortamda tasarlanır; başkasına ait gerçek veriye erişim denenmez.
- Kimlik bilgisi senaryo metnine yazılmaz; yer tutucu kullanılır (`{{UYE_BELIRTECI}}`).
- Her senaryo kendi verisini hazırlar ve bıraktığı veriyi tanımlar; sıraya bağlı gizli bağımlılık olmaz.
- Güvenlik denetimleri savunma amaçlıdır: erişim kuralının uygulandığı doğrulanır; istismar zinciri kurulmaz.

## Kalite kapıları

- Her işlem için en az: bir pozitif, bir girdi doğrulama, bir kimliksiz (401), bir yetkisiz (403 ya da 404) senaryo.
- Yetki matrisindeki her (rol, işlem) hücresinin senaryosu var; boş hücre 0.
- Her zorunlu girdi alanı için "eksik" ve "yanlış tür" senaryosu var.
- Her yazma senaryosunda yan etki doğrulama adımı var.
- Her liste işlemi için ilk sayfa, son sayfa, sayfa sonrası ve en büyük sayfa boyutu senaryosu var.
- Belgelenmiş her hata kodu en az bir senaryoyla tetikleniyor ya da "tetiklenemiyor, çünkü…" notu var.

## Kanıt gereksinimleri

- Her senaryo için tam istek ve tam yanıt: yöntem, adres, başlıklar, gövde, durum kodu, süre; kimlik bilgileri maskeli.
- Yan etki doğrulamasının kanıtı: ardından yapılan okuma isteği ve yanıtı ya da veri kaydı.
- Eşzamanlılık senaryolarında iki isteğin zaman damgaları ve iki yanıt.
- Kanıt biçimi ve yeterlilik ölçütleri: [kanıt standartları](references/evidence-standards.md).

## Çıktılar

- **Uç nokta modeli:** işlem, girdiler, ön durum, sonuç, yan etki.
- **Yetki matrisi:**

  | İşlem | Kimliksiz | Üye (kendi) | Üye (başkasının) | Yönetici |
  | --- | --- | --- | --- | --- |
  | `GET /orders/{id}` | 401 | 200 | 404 | 200 |
  | `DELETE /orders/{id}` | 401 | 403 | 404 | 204 |

- **Senaryolar:** [senaryo şablonu](references/scenario-template.md) biçiminde; adımlarda tam istek, beklenen sonuçta durum kodu, gövde ölçütleri ve yan etki.
- **Kapsam özeti:** işlem × senaryo sınıfı (pozitif, doğrulama, kimlik, yetki, iş kuralı, yineleme, liste, hata).
- **Varsayımlar ve açık sorular.**
- **Yürütme sonucu** (yalnız yürütüldüyse ya da kullanıcı kanıtı incelendiyse): hüküm ve kanıt kimlikleri.

## Referanslar

- [API denetim kataloğu](references/api-check-catalog.md)
- [HTTP durum kodu kılavuzu](references/http-status-guide.md)
- [Senaryo şablonu](references/scenario-template.md)
- [Kanıt standartları](references/evidence-standards.md)
- [Yürütme durumu ve dürüstlük kuralları](references/execution-status.md)
