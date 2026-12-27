---
name: ui-api-consistency
description: Arayüzde gösterilen ve arayüzden gönderilen verinin API'nin döndürdüğü ve kabul ettiği veriyle tutarlı olduğunu sınar. Alan eşlemesi, biçim dönüşümü, doğrulama kuralı eşliği, hata eşlemesi, önbellek ve bayat veri ile yetki görünürlüğü denetimlerini kapsar. Aynı bilginin iki katmanda farklı görünme riski olduğunda ya da arayüz ile API ayrı ekiplerce geliştirildiğinde kullanılır.
metadata:
  studio-title: UI/API Consistency
  studio-version: 1.0.0
  studio-author: JARQA Studio
  studio-domain: web-ui
  studio-tags: "arayüz, api, tutarlılık, veri eşleme, biçim dönüşümü, bayat veri"
  studio-task-types: "ui_api_consistency, ui_test, api_test"
  studio-supported-agents: "ui-test-expert, api-test-expert"
  studio-required-capabilities: "ui_testing, api_testing"
---

# UI/API Consistency

## Amaç

Arayüz ile API arasındaki dikişte oluşan kusurları bulur: yanlış eşlenen alan, hatalı biçim dönüşümü, ayrışan doğrulama kuralı, yutulan hata, bayat önbellek. Her katman tek başına doğru çalışırken ikisi birlikte yanlış sonuç verebilir; bu skill o farkı sınar.

## Ne zaman kullanılır

- Arayüzde görünen bir değerin (tutar, durum, tarih, sayı, yetki) doğruluğu kritikse.
- Arayüz ile API farklı sürümlerde ya da farklı ekiplerce yayımlanıyorsa.
- "API doğru dönüyor ama ekranda yanlış" ya da tersi yönde şikâyet varsa.
- Kullanılmaz: yalnız arayüz davranışı (`ui-functional-testing`) ya da yalnız API davranışı (`api-functional-testing`) sınanacaksa.

## Girdiler

- Ekranın tanımı ve gösterdiği ya da gönderdiği alanlar.
- Ekranın çağırdığı uç noktalar ve sözleşmeleri.
- Varsa: kullanıcının sağladığı ağ kaydı (HAR), ekran görüntüleri, yanıt gövdeleri.

## Ön koşullar

- Hangi ekranın hangi uç noktayı çağırdığı biliniyor olmalı. Bilinmiyorsa eşleme kullanıcıdan istenir ya da ağ kaydından çıkarılır.
- Doğruluk kaynağı belirlenmiş olmalı: bir değer için asıl kaynak API mi, arayüzde hesaplanan değer mi?

## İş akışı

1. **Veri eşleme tablosunu kur** (zorunlu) — Ekrandaki her veri öğesi için satır aç: arayüz etiketi, API alanı (uç nokta ve JSON yolu), yön (okuma, yazma, ikisi), dönüşüm (biçim, birim, hesap, çeviri), boş ve `null` durumunda beklenen görünüm.
   - Arayüzde hesaplanan değerler (toplam, kalan gün, yüzde) "türetilmiş" olarak işaretlenir ve formülü yazılır.
   - Eşlenemeyen arayüz öğesi ya da arayüzde hiç kullanılmayan API alanı ayrıca listelenir.
2. **Okuma yönünü sına** (zorunlu) — Her satır için senaryo: API yanıtındaki değer ile ekranda görünen değer, dönüşüm kuralı uygulanınca eşit. Aşağıdaki "Dönüşüm denetimleri" her uygun alana uygulanır.
3. **Yazma yönünü sına** (zorunlu) — Arayüzden girilen değer ile giden istek gövdesindeki değer ve kayıttan sonra API'nin döndürdüğü değer karşılaştırılır: girilen → gönderilen → saklanan → yeniden gösterilen dört noktada aynı değer.
4. **Doğrulama kuralı eşliğini sına** (zorunlu) — Her girdi alanı için arayüz kuralı ile API kuralını yan yana yaz (zorunluluk, uzunluk, biçim, aralık). Ayrışan her kural bir senaryodur: arayüzün kabul edip API'nin reddettiği ve API'nin kabul edip arayüzün engellediği değerler.
5. **Hata eşlemesini sına** (zorunlu) — API'nin döndürebileceği her hata sınıfı için arayüzün tepkisi: 400 ve 422 (alan hatası ilgili alanda mı), 401 (girişe yönlendirme, veri korunuyor mu), 403 (anlaşılır ileti), 404 (boş durum ya da bulunamadı sayfası), 409 (çakışma iletisi ve güncel veri), 429 ve 5xx (yeniden dene yolu), zaman aşımı ve ağ yok. Kodların anlamı için [HTTP durum kodu kılavuzu](references/http-status-guide.md).
   - Yutulan hata (API hata döner, arayüz başarı gösterir ya da hiçbir şey göstermez) en yüksek öncelikli denetimdir.
6. **Tazelik ve eşzamanlılığı sına** — Değişiklikten sonra liste ve ayrıntı ekranı güncel mi; iyimser güncelleme başarısız olunca geri alınıyor mu; başka sekmede ya da başka kullanıcı tarafından değiştirilen kayıt bayat veriyle üzerine yazılıyor mu; sayaç ve rozetler liste içeriğiyle tutuyor mu.
7. **Yetki görünürlüğünü sına** — Arayüzde gizlenen ya da devre dışı bırakılan her eylemin API'de de reddedildiği; API'nin role göre çıkardığı alanların arayüzde boş ya da hatalı yer bırakmadığı; API yanıtının arayüzde gösterilmeyen ama görülmemesi gereken veri taşımadığı.
8. **Yürütülebilirliği işaretle** (zorunlu) — Karşılaştırma iki katmandan gözlem ister: tarayıcı ve HTTP araçları. [Yürütme durumu](references/execution-status.md) belgesine göre, araçlar sunulmuyorsa senaryolar "engelli"dir. Kullanıcı aynı işleme ait ekran görüntüsü ve ağ kaydı verdiyse karşılaştırma bu kanıt üzerinde yapılır ve hükmün dayanağı "kullanıcı kanıtı" olarak belirtilir.

### Dönüşüm denetimleri

| Veri | Denetim |
| --- | --- |
| Tarih ve saat | API UTC, arayüz yerel saat: gün dönümüne yakın değerde gün kayması; yaz saati; "bugün" hesabı |
| Para | Ondalık ayracı ve binlik ayracı; yuvarlama (API 10.005 → arayüz?); para birimi simgesi ve konumu; kuruş birimiyle gelen tam sayının bölünmesi |
| Sayı | Büyük sayılarda duyarlılık kaybı (2⁵³ üstü kimlikler); yüzde 0,15 mi 15 mi; sıfır ile boşun ayrımı |
| Durum ve `enum` | Her API değerinin arayüzde karşılığı var mı; bilinmeyen yeni değerde arayüz ne gösteriyor |
| Metin | Kırpılan uzun metin; HTML kaçışı; satır sonları; baştaki ve sondaki boşluk |
| Boş ve `null` | `null`, alan yok, `""`, `0`, `[]` için arayüz ayrı ve anlamlı gösterim yapıyor mu ("—", "0", "Henüz yok") |
| Mantıksal | `false` ile alan yok ayrımı; üç durumlu onay kutusu |
| Sıralama | Arayüzdeki sıra API'nin sırası mı; istemci yeniden sıralıyorsa Türkçe kurallarıyla mı |
| Sayfalama ve toplam | Ekrandaki "N sonuç" API'nin toplamıyla eşit mi; son sayfada öğe sayısı doğru mu |
| Türetilmiş değer | Arayüzde hesaplanan toplam, API'nin hesapladığıyla kuruşu kuruşuna eşit mi |

## Karar noktaları

- Eğer arayüz ile API farklı değer gösteriyorsa, hangisinin doğru olduğu gereksinime göre belirlenir; gereksinim yoksa fark "tutarsızlık" olarak raporlanır ve doğruluk kaynağı sorulur. Ajan birini doğru ilan etmez.
- Eğer bir değer hem arayüzde hem API'de hesaplanıyorsa, çift hesaplama başlı başına risk olarak not edilir ve sınır değerlerde (yuvarlama eşiği) karşılaştırma senaryosu zorunludur.
- Eğer arayüz kuralı API kuralından gevşekse, kullanıcı açıklamasız hata alır (kullanılabilirlik kusuru); API kuralı gevşekse geçersiz veri sisteme girebilir (bütünlük kusuru, daha yüksek önem).
- Eğer API yanıtı arayüzün göstermediği hassas veri içeriyorsa, bu tutarsızlık değil veri açığa çıkması bulgusudur ve öncelikle raporlanır.
- Eğer yalnız tek katmandan kanıt varsa (yalnız ekran görüntüsü ya da yalnız yanıt), tutarlılık hükmü verilmez; "tek taraflı gözlem" olarak yazılır.
- Eğer fark yalnız belirli veriyle ortaya çıkıyorsa (uzun metin, `null`, sınır tarihi), o veri sınıfı senaryoya ön koşul olarak yazılır.

## Kurallar

- Karşılaştırılan iki gözlem aynı kayda, aynı kullanıcıya ve aynı ana aittir; farklı zamanlarda alınan gözlemler bayat veriyle karıştırılır.
- Karşılaştırma dönüşüm kuralı açıkça yazılarak yapılır ("`2026-12-19T21:30:00Z` → `20.12.2026 00:30` (UTC+3)").
- "Benzer görünüyor" hüküm değildir; değerler karakter karakter karşılaştırılır.
- Eşleme tablosunda olmayan alan sınanmış sayılmaz.

## Kalite kapıları

- Ekrandaki her veri öğesi eşleme tablosunda; eşlenmemiş öğe sayısı 0 ya da listelenmiş.
- Her tablo satırı için en az bir okuma ya da yazma senaryosu var.
- Tarih, para ve `enum` türündeki her alan için dönüşüm denetimi senaryosu var.
- API'nin belgelenmiş her hata sınıfı için arayüz tepkisi senaryosu var.
- Arayüz ile API kuralı ayrışan her alan listelenmiş ve senaryolaştırılmış.

## Kanıt gereksinimleri

- Her karşılaştırma için kanıt çifti: ekran görüntüsü ve aynı işleme ait istek ile yanıt; ikisinin zamanı ve kayıt kimliği eşleşir.
- Yazma yönünde dört nokta: girilen değer, giden istek gövdesi, API'nin döndürdüğü değer, yenilemeden sonra ekranda görünen değer.
- Yutulan hata bulgusunda: hata yanıtı ve aynı andaki ekran durumu.
- Kanıt üst verisi ve maskeleme: [kanıt standartları](references/evidence-standards.md).

## Çıktılar

- **Veri eşleme tablosu:** arayüz öğesi, API alanı, yön, dönüşüm, boş durumu.
- **Kural karşılaştırma tablosu:** alan, arayüz kuralı, API kuralı, fark.
- **Hata eşleme tablosu:** API hatası, beklenen arayüz tepkisi.
- **Senaryolar:** [senaryo şablonu](references/scenario-template.md) biçiminde; her birinde iki katmandan gözlem noktası belirtilir.
- **Tutarsızlıklar** (yalnız kanıt incelendiyse): alan, arayüz değeri, API değeri, dönüşüm, kanıt çifti, olası kaynak katman.
- **Eşlenemeyenler ve açık sorular.**

## Referanslar

- [HTTP durum kodu kılavuzu](references/http-status-guide.md)
- [Senaryo şablonu](references/scenario-template.md)
- [Kanıt standartları](references/evidence-standards.md)
- [Yürütme durumu ve dürüstlük kuralları](references/execution-status.md)
