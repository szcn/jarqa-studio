---
name: evidence-collection
description: Test hükümlerini destekleyecek kanıtın planlanmasını, toplanmasını, adlandırılmasını ve yeterliliğinin değerlendirilmesini tanımlar. Her senaryo için hangi kanıtın gerektiğini belirler, eldeki kanıtı envanterler, güç düzeyini verir, eksik ve çelişen kanıtı işaretler ve hassas veriyi maskeler. Yürütme öncesinde kanıt planı yapılacaksa ya da var olan kanıt yığını hükme bağlanacaksa kullanılır.
metadata:
  studio-title: Evidence Collection
  studio-version: 1.0.0
  studio-author: JARQA Studio
  studio-domain: reporting
  studio-tags: "kanıt, ekran görüntüsü, log, HAR, izlenebilirlik, maskeleme, kanıt envanteri"
  studio-task-types: "evidence_analysis, reporting, ui_test, api_test"
  studio-supported-agents: "evidence-report-analyst, ui-test-expert, api-test-expert, security-qa-expert"
  studio-required-capabilities: "evidence_analysis"
---

# Evidence Collection

## Amaç

Her hükmün, onu doğrulayan somut bir kayda bağlanmasını sağlar. İki kipte çalışır: yürütmeden önce "hangi senaryo için ne toplanacak" planını çıkarır; yürütmeden sonra eldeki kanıtı envanterler, senaryolara bağlar ve hükme yetip yetmediğini değerlendirir.

## Ne zaman kullanılır

- Senaryolar yürütülmeden önce, toplanacak kanıtı tanımlamak için.
- Kullanıcı ekran görüntüsü, log, HAR, yanıt gövdesi ya da test çıktısı verdiğinde ve bunların ne kanıtladığı sorulduğunda.
- Rapor yazılmadan önce her hükmün dayanağı denetlenecekse.
- Kullanılmaz: başarısız sonucun gerçek kusur olup olmadığına karar vermek için (`failure-verification`); bu skill kanıtın kendisini ele alır, kusur hükmünü değil.

## Girdiler

- Senaryo listesi (beklenen sonuçlarıyla).
- Varsa: eldeki kanıt dosyaları ya da içerikleri ve geldikleri kaynak.
- Ortam ve sürüm bilgisi.

## Ön koşullar

- Kanıtın bağlanacağı senaryo ya da bulgu kimlikleri var olmalı; yoksa önce kimlik verilir.
- Kanıtın hangi ortam ve sürümden geldiği öğrenilebilir olmalı; öğrenilemiyorsa kanıt "üst verisi eksik" olarak işlenir.

## İş akışı

1. **Kanıt planını çıkar** (zorunlu) — Her senaryonun beklenen sonucunu parçalara ayır ve her parça için gereken kanıt türünü yaz: görsel durum → ekran görüntüsü; davranış sırası → kayıt ya da görüntü dizisi; API sonucu → istek ve yanıt; kalıcılık → ardından okuma ya da veri kaydı; hata → log ve konsol. Tür başına en az içerik: [kanıt standartları](references/evidence-standards.md).
   - "Kaldı" olasılığı için ek kanıt önceden planlanır: beklenen ile gerçekleşenin yan yana gösterimi, hatadan önceki adımlar.
2. **Toplama noktalarını belirle** (zorunlu) — Senaryonun hangi adımında, hangi kanıtın alınacağını adım numarasıyla yaz. Yalnız son adımda alınan kanıt, ara doğrulamaları kanıtlamaz.
3. **Kimlik ve adlandırma ver** (zorunlu) — Her kanıta `EV-<sıra>` kimliği ve şu kalıpta ad: `<senaryo>_<adım>_<tür>_<zaman>` (ör. `LOGIN-003_s4_ekran_20261219T1432`). Aynı kanıt birden çok senaryoyu destekliyorsa tek kimlikle, her senaryoya ayrı bağlanır.
4. **Eldeki kanıtı envanterle** (zorunlu) — Her kanıt için kayıt aç: kimlik, tür, kaynak (ajan aracı, kullanıcı, otomasyon), zaman, ortam, sürüm, bağlı senaryo ve adım, ham mı işlenmiş mi. Eksik üst veri alanı boş bırakılmaz, "bilinmiyor" yazılır.
5. **Hassas veriyi maskele** (zorunlu) — Kanıtı rapora ya da sohbete taşımadan önce parola, belirteç, anahtar, çerez, kart ve kimlik numarası ile gerçek kişi verisini maskele. Maskelenen alanlar kayıtta belirtilir. Maskelenmemiş sır içeren kanıt alıntılanmaz; kullanıcı uyarılır.
6. **Yeterliliği değerlendir** (zorunlu) — Her (senaryo, beklenen sonuç parçası) için kanıtı dört ölçütle sına: ilgili mi, bütün mü, güncel mi (doğru sürüm), yeniden üretilebilir mi. Güç düzeyini ver: güçlü, orta, zayıf.
7. **Boşlukları ve çelişkileri listele** — Kanıtı olmayan beklenen sonuç parçaları; birbiriyle çelişen kanıt çiftleri; hiçbir senaryoya bağlanamayan kanıtlar. Her boşluk için hangi kanıtın nasıl toplanacağı yazılır.
8. **Hükme bağla** (zorunlu) — Her senaryo için "bu kanıtla hangi hüküm savunulabilir" sonucunu yaz: geçti, kaldı, doğrulanamadı ya da yürütülmedi. Kanıt toplamak yürütme gerektirir; [yürütme durumu](references/execution-status.md) belgesine göre yürütme aracı sunulmuyorsa ajan kanıt üretmez, yalnız planı çıkarır ve kullanıcının sağladığı kanıtı değerlendirir.

## Karar noktaları

- Eğer kanıt beklenen sonucun yalnız bir parçasını gösteriyorsa, savunulabilir hüküm "doğrulanamadı"dır; eksik parça ve gereken kanıt yazılır.
- Eğer kanıtın sürümü ya da ortamı bilinmiyorsa, güç düzeyi en çok "orta" olur ve hükme tek başına dayanak yapılmaz.
- Eğer kanıt ekran görüntüsünün sözlü tarifinden ibaretse (görüntünün kendisi yok), "zayıf" sayılır ve tarifi verenin beyanı olarak kaydedilir.
- Eğer iki kanıt çelişiyorsa, hüküm "doğrulanamadı" olur; fark önce sürüm, ortam, veri, rol ve zaman açısından açıklanmaya çalışılır, açıklanamazsa çelişkinin kendisi bulgu olarak yazılır.
- Eğer kanıt maskelenmemiş sır içeriyorsa, içerik yanıtta yinelenmez; kullanıcıya sırrın açığa çıktığı ve değiştirilmesi gerektiği söylenir.
- Eğer otomatik test çıktısı "geçti" diyorsa ama testin neyi doğruladığı görülemiyorsa, kanıt yalnız "test yürütüldü ve çıkış kodu 0" olgusunu destekler; senaryonun beklenen sonucunu desteklediği varsayılmaz.
- Eğer kanıt kırpılmış ya da düzenlenmişse, ham hali istenir; gelmezse güç düzeyi düşürülür ve neden yazılır.

## Kurallar

- Kanıt, hükümden önce gelir: önce ne görüldüğü yazılır, sonra bundan ne sonuç çıktığı.
- Ajan görmediği kanıtı betimlemez. Dosya adı ya da kullanıcının özeti, içeriğin görülmesi yerine geçmez.
- Kanıt hiçbir zaman "temsilî" ya da "örnek" olarak üretilmez; uydurma ekran görüntüsü tarifi, log satırı ya da yanıt gövdesi yazılmaz.
- Kullanıcının sağladığı kanıt, ajanın topladığı kanıttan ayrı etiketlenir.
- Yorum ile kayıt ayrılır: "sunucu 500 döndü" kayıttır; "veritabanı bağlantısı kopmuş olmalı" yorumdur.
- Bir kanıt, gösterdiğinden fazlasını kanıtlamaz: tek kullanıcı, tek veri, tek an.

## Kalite kapıları

- Her senaryonun her beklenen sonuç parçası için planlı kanıt türü ve toplama adımı yazılı.
- Envanterdeki her kanıtın kimliği, kaynağı, zamanı, ortamı ve sürümü dolu ya da "bilinmiyor".
- Hiçbir senaryoya bağlı olmayan kanıt ve hiç kanıtı olmayan hüküm sayıları raporda; ikincisi 0 olmalı.
- "Geçti" ve "kaldı" hükümlerinin tümü en az bir "güçlü" kanıta dayanıyor.
- Maskeleme denetimi yapılmış: rapora giren kanıtlarda açık sır sayısı 0.

## Kanıt gereksinimleri

- Bu skill'in kendi çıktısı da izlenebilir olmalıdır: envanter satırı → kanıt dosyası ya da içeriği → senaryo ve adım.
- Yeterlilik değerlendirmesinde her güç düzeyinin gerekçesi bir tümceyle yazılır.
- Çelişki bildiriminde iki kanıtın ilgili bölümleri yan yana alıntılanır.

## Çıktılar

- **Kanıt planı** (yürütme öncesi):

  | Senaryo | Adım | Doğrulanan | Kanıt türü | En az içerik |
  | --- | --- | --- | --- | --- |
  | LOGIN-003 | 4 | Kilit iletisi görünür | Ekran görüntüsü | İleti metni, adres, zaman |
  | LOGIN-003 | 5 | Giriş reddedilir | İstek ve yanıt | Durum kodu, gövde; parola maskeli |

- **Kanıt envanteri** (yürütme sonrası): kimlik, tür, kaynak, zaman, ortam, sürüm, senaryo ve adım, güç düzeyi.
- **Yeterlilik tablosu:** senaryo, beklenen sonuç parçası, kanıt kimlikleri, güç, savunulabilir hüküm.
- **Boşluklar:** eksik kanıt ve nasıl toplanacağı.
- **Çelişkiler:** kanıt çifti, fark, olası açıklama.
- **Maskeleme kaydı:** hangi kanıtta ne maskelendi.

## Referanslar

- [Kanıt standartları](references/evidence-standards.md)
- [Yürütme durumu ve dürüstlük kuralları](references/execution-status.md)
