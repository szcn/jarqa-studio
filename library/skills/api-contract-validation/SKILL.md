---
name: api-contract-validation
description: Bir API'nin sözleşmesini (OpenAPI, JSON Schema ya da yazılı belge) hem kendi içinde tutarlılık ve test edilebilirlik açısından inceler hem de gerçek yanıtların sözleşmeye uyup uymadığını denetleyecek sözleşme testlerini tanımlar. Geriye dönük uyumsuz değişiklikleri sınıflandırır. Yeni ya da değişen bir uç noktanın sözleşmesi gözden geçirilecekse, iki sürüm karşılaştırılacaksa ya da yanıt şeması doğrulanacaksa kullanılır.
metadata:
  studio-title: API Contract Validation
  studio-version: 1.0.0
  studio-author: JARQA Studio
  studio-domain: api
  studio-tags: "api, sözleşme, openapi, json schema, şema doğrulama, geriye dönük uyumluluk"
  studio-task-types: "api_test, test_scenario_generation, requirement_analysis"
  studio-supported-agents: "api-test-expert"
  studio-required-capabilities: "api_testing"
---

# API Contract Validation

## Amaç

Sözleşmeyi API'nin test temeli olarak güvenilir kılar. İki ayrı soruyu yanıtlar: sözleşme kendi içinde eksiksiz ve tutarlı mı (belge incelemesi), ve uygulama sözleşmeye uyuyor mu (uyum testi). İş kurallarının doğruluğu bu skill'in konusu değildir; yalnız biçim, yapı ve söz verilen arayüz ele alınır.

## Ne zaman kullanılır

- Yeni bir uç nokta ya da yeni bir API sürümü yayımlanmadan önce.
- İstemci ile sunucu ekipleri sözleşme üzerinden anlaşacaksa.
- Sözleşme değiştiğinde, değişikliğin mevcut istemcileri kırıp kırmayacağı sorulduğunda.
- Kullanılmaz: iş kuralı, yetki ve veri durumu davranışı için (`api-functional-testing`).

## Girdiler

- Sözleşme belgesi: OpenAPI 3.x, JSON Schema ya da yazılı uç nokta tanımı.
- Karşılaştırma yapılacaksa önceki sözleşme sürümü.
- Varsa: örnek istek ve yanıtlar, kullanıcının sağladığı gerçek yanıt gövdeleri.

## Ön koşullar

- Sözleşmenin metni elde olmalı. Yalnız örnek yanıt varsa sözleşme çıkarımı yapılır ve "örnekten çıkarılmış, doğrulanmamış" olarak işaretlenir.
- Sözleşmenin sürümü ya da tarihi biliniyor olmalı.

## İş akışı

1. **Uç nokta envanterini çıkar** (zorunlu) — Her işlem için: yöntem, yol, yol ve sorgu parametreleri, istek gövdesi şeması, belgelenmiş her durum kodu ve yanıt şeması, kimlik doğrulama gereksinimi.
2. **Sözleşmeyi belge olarak incele** (zorunlu) — Her işlem için aşağıdaki "Sözleşme inceleme listesi"ni uygula. Her eksik bir "sözleşme bulgusu"dur ve uygulama kusurundan ayrı raporlanır.
3. **Şemaları ayrıntıda incele** (zorunlu) — Her alan için: tür, `format`, `required`, `nullable`, `enum` değerleri, `minimum` ve `maximum`, `minLength` ve `maxLength`, `pattern`, dizi için `minItems` ve `maxItems`, nesne için `additionalProperties`. Kısıtı olmayan alan "sınırsız" sayılır ve işaretlenir.
4. **Tutarlılığı denetle** — Uç noktalar arasında: adlandırma biçimi (camelCase ya da snake_case tek biçim), tarih biçimi (ISO 8601, saat dilimli), kimlik türü, para gösterimi (ondalık dizge ya da en küçük birim tam sayı), sayfalama parametreleri, hata gövdesi yapısı. Sapmalar listelenir.
5. **Uyum testlerini tanımla** (zorunlu) — Her işlem ve belgelenmiş her durum kodu için bir sözleşme testi yaz: o kodu üreten en yalın istek ve yanıtın şemaya göre doğrulanması.
   - Doğrulanacaklar: durum kodu, `Content-Type`, zorunlu alanların varlığı, alan türleri, `enum` dışı değer olmaması, belgelenmemiş alan olmaması (sıkı kipte), `null` yalnız `nullable` alanlarda.
   - Zorunlu olmayan alanlar için alanın bulunduğu ve bulunmadığı iki yanıt da sınanır.
6. **İstek tarafını sına** — Sözleşmenin reddetmesi gereken istekler: zorunlu alan eksik, yanlış tür, `enum` dışı değer, kısıt dışı değer, bilinmeyen alan, yanlış `Content-Type`. Beklenen kod için [HTTP durum kodu kılavuzu](references/http-status-guide.md).
7. **Sürüm farkını sınıflandır** — İki sürüm varsa her farkı aşağıdaki tabloyla "kırıcı", "kırıcı olabilir" ya da "uyumlu" olarak sınıflandır.
8. **Yürütülebilirliği işaretle** (zorunlu) — 2–4 ve 7. adımlar belge üzerinde yapılır ve tamamlanır. 5 ve 6. adımın testleri [yürütme durumu](references/execution-status.md) belgesine göre durum alır: HTTP aracı sunulmuyorsa "engelli"dir. Kullanıcı gerçek yanıt gövdesi verdiyse şema uyumu o gövde üzerinde denetlenir ve kaynak "kullanıcı kanıtı" olarak yazılır.

### Sözleşme inceleme listesi

- Her işlemin en az bir başarı ve ilgili hata yanıtları (400 ya da 422, 401, 403, 404, 409, 429, 5xx) belgelenmiş mi?
- Her yanıtın şeması var mı; yalnız "200 OK" yazıp gövdeyi tanımsız bırakıyor mu?
- Hata gövdesi bütün işlemlerde aynı şemayı mı kullanıyor?
- Kimlik doğrulama şeması ve hangi işlemin hangi yetkiyi gerektirdiği yazılı mı?
- Liste dönen işlemlerde sayfalama, sıralama ve filtre parametreleri ile varsayılan ve en büyük sayfa boyutu tanımlı mı?
- Yazma işlemlerinde yinelenen istek davranışı (idempotency) belirtilmiş mi?
- Örnekler şemaya uyuyor mu? Şemaya uymayan örnek sözleşme bulgusudur.
- Kullanımdan kalkan alan ve işlemler `deprecated` işaretli mi; kaldırılma zamanı belirtilmiş mi?
- Alan açıklamaları birimi ve anlamı veriyor mu (tutar hangi para biriminde, süre saniye mi milisaniye mi)?

### Değişiklik sınıflandırması

| Değişiklik | Sınıf |
| --- | --- |
| İşlem ya da yol kaldırıldı; yöntem değişti | Kırıcı |
| Yanıttan alan kaldırıldı ya da adı değişti | Kırıcı |
| Alan türü ya da biçimi değişti | Kırıcı |
| İsteğe yeni zorunlu alan ya da parametre eklendi | Kırıcı |
| İstek alanının kısıtı daraltıldı (en çok uzunluk küçüldü, `enum` değeri çıkarıldı) | Kırıcı |
| Başarı durum kodu değişti (200 → 204) | Kırıcı |
| Yanıt `enum`'una yeni değer eklendi | Kırıcı olabilir (istemci bilinmeyen değeri işleyebiliyor mu) |
| Yanıt alanı `nullable` oldu ya da zorunluluktan çıktı | Kırıcı olabilir |
| Varsayılan değer, sıralama ya da sayfa boyutu değişti | Kırıcı olabilir |
| Yanıta yeni alan eklendi | Uyumlu (istemci bilinmeyen alanı yok sayıyorsa) |
| İsteğe yeni seçimlik alan eklendi | Uyumlu |
| İstek alanının kısıtı genişletildi | Uyumlu |
| Yeni işlem eklendi | Uyumlu |

## Karar noktaları

- Eğer yanıt, sözleşmede olmayan bir alan içeriyorsa, sıkı kipte bulgu olarak yazılır; alan iç veri sızdırıyorsa (parola özeti, iç kimlik, başka kullanıcının verisi) önem derecesi yükseltilir.
- Eğer uygulama ile sözleşme ayrışıyorsa, hangisinin doğru olduğuna ajan karar vermez; fark "sözleşme–uygulama uyumsuzluğu" olarak raporlanır ve hangisinin düzeltileceği sorulur.
- Eğer sözleşme hiç yoksa, örnek yanıtlardan çıkarılan şema "taslak" olarak sunulur; bir örnekte görülmeyen alan "zorunlu değil" diye varsayılmaz, "bilinmiyor" yazılır.
- Eğer bir alanın kısıtı yoksa (sınırsız dizge, sınırsız dizi), bu hem sözleşme bulgusudur hem de `api-functional-testing` için çok büyük girdi senaryosu önerisidir.
- Eğer sürüm farkında "kırıcı" değişiklik varsa ve sürüm numarası ana sürüm olarak artmamışsa, bu ayrı bir bulgudur.
- Eğer hata yanıtlarının şeması belgelenmemişse, hata yolları için uyum testi yazılamaz; bu bir kapsam boşluğu olarak raporlanır.

## Kurallar

- Sözleşme bulgusu ile uygulama bulgusu ayrı listelerde tutulur.
- Şema uyumu örnek gövdeye bakarak "uygun görünüyor" diye değil, alan alan denetlenerek bildirilir.
- Bir durum kodu için gerçek yanıt görülmediyse o kod "doğrulanmadı" olarak kalır.
- Sözleşmede olmayan davranış tahmin edilmez; "belgelenmemiş" olarak yazılır.
- Örnek ve test verisinde gerçek belirteç, anahtar ya da kişisel veri bulunmaz.

## Kalite kapıları

- Envanterdeki her işlem için inceleme listesinin her maddesi yanıtlanmış (evet, hayır ya da uygulanamaz).
- Her işlemin belgelenmiş her durum kodu için bir uyum testi tanımlı; testsiz (işlem, kod) çifti 0 ya da gerekçeli.
- Her şema alanı için tür ve zorunluluk belirlenmiş; "bilinmiyor" kalan alanlar listelenmiş.
- Sürüm karşılaştırmasında her fark sınıflandırılmış; sınıfsız fark 0.
- Sözleşme bulguları ile uygulama bulguları ayrı başlıklarda.

## Kanıt gereksinimleri

- Sözleşme bulgusu: sözleşmedeki yer (yol, işlem, şema adı, alan) ve ilgili kesit.
- Uyum bulgusu: tam istek, tam yanıt (durum, başlıklar, gövde) ve ihlal edilen şema kuralı; kimlik bilgileri maskeli.
- Sürüm farkı: iki sürümden karşılık gelen kesitler yan yana.

## Çıktılar

- **Uç nokta envanteri.**
- **Sözleşme bulguları:** yer, eksik ya da tutarsızlık, etkisi, öneri.
- **Şema tablosu:** alan, tür, zorunlu, nullable, kısıtlar, not.
- **Uyum testleri:** işlem, durum kodu, istek özeti, doğrulanacak şema kuralları, durum (tasarlandı, bilgi bekliyor, engelli).
- **Değişiklik raporu** (iki sürüm varsa): fark, sınıf, etkilenen istemci davranışı.
- **Uygulama bulguları** (yalnız gerçek yanıt incelendiyse): kanıt kimliğiyle.
- **Açık sorular.**

## Referanslar

- [HTTP durum kodu kılavuzu](references/http-status-guide.md)
- [Yürütme durumu ve dürüstlük kuralları](references/execution-status.md)
