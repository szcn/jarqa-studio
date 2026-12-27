---
name: defect-reporting
description: Doğrulanmış bir kusuru, geliştiricinin soru sormadan yeniden üretebileceği ve ürün sahibinin önceliklendirebileceği bir kusur kaydına dönüştürür. Başlık kalıbı, en küçük yeniden üretim adımları, beklenen ve gerçekleşen sonuç, ortam, kanıt, önem derecesi ile öncelik ayrımı ve yinelenen kayıt denetimini tanımlar. Bir kusur kaydı yazılacaksa ya da var olan bir kaydın kalitesi iyileştirilecekse kullanılır.
metadata:
  studio-title: Defect Reporting
  studio-version: 1.0.0
  studio-author: JARQA Studio
  studio-domain: reporting
  studio-tags: "kusur kaydı, hata raporu, önem derecesi, öncelik, yeniden üretim adımları"
  studio-task-types: "reporting, evidence_analysis"
  studio-supported-agents: "evidence-report-analyst, ui-test-expert, api-test-expert"
  studio-required-capabilities: "reporting"
---

# Defect Reporting

## Amaç

Bir kusuru tek başına okunabilir, yeniden üretilebilir ve önceliklendirilebilir bir kayda dönüştürür. İyi bir kusur kaydının ölçütü: kusuru hiç görmemiş biri, kaydı yazanla konuşmadan aynı sonucu elde eder ve ne kadar acil olduğuna karar verebilir.

## Ne zaman kullanılır

- `failure-verification` sonucu "doğrulanmış kusur" ya da "aralıklı kusur" olduğunda.
- Var olan bir kusur kaydı eksik, belirsiz ya da yeniden üretilemez bulunduğunda.
- Birden çok bulgu rapora kusur listesi olarak girecekse.
- Kullanılmaz: başarısızlık henüz doğrulanmadıysa; doğrulanmamış gözlem kusur kaydı olarak yazılmaz, "gözlem" olarak yazılır.

## Girdiler

- Doğrulama sonucu: en küçük yeniden üretim adımları, yeniden üretim oranı, elenen olasılıklar.
- Beklenen sonuç ve dayandığı kaynak (gereksinim, kabul ölçütü, sözleşme).
- Kanıtlar, ortam ve sürüm bilgisi.
- Varsa: mevcut kusur kayıtları (yineleme denetimi için), etkilenen kullanıcı ve iş bilgisi.

## Ön koşullar

- Kusur en az bir kez yeniden üretilmiş ve kanıtı var olmalı. Değilse kayıt "doğrulanmamış gözlem" etiketiyle ve eksikleri belirtilerek yazılır.
- Beklenen sonucun bir kaynağı olmalı; kaynak yoksa kayıt kusur değil "soru" ya da "iyileştirme önerisi" türündedir.

## İş akışı

1. **Tek kusur, tek kayıt** (zorunlu) — Kaydın tek bir kusuru anlattığını doğrula. Farklı tetikleyicisi ya da farklı beklenen sonucu olan belirtiler ayrı kayıtlardır; aynı kök nedenin farklı yerlerdeki belirtileri tek kayıtta "etkilenen yerler" olarak listelenir.
2. **Yineleneni ara** (zorunlu) — Mevcut kayıtlar verilmişse aynı tetikleyici ve aynı belirtiyle açık kayıt var mı diye bak. Varsa yeni kayıt açılmaz; mevcut kayda yeni bilgi (ortam, oran, kanıt) eklenmesi önerilir. Kapalı bir kayıtla aynıysa "yeniden açılma" olarak işaretlenir.
3. **Başlığı yaz** (zorunlu) — Kalıp: `[Alan] Koşul → gerçekleşen (beklenen yerine)`. Başlık tek başına kusuru anlatır, 120 karakteri aşmaz, "çalışmıyor", "hatalı", "sorun" gibi içeriksiz sözcükle bitmez.
   - İyi: `[Sepet] Kupon uygulanmış sepette adet artırılınca indirim ikinci kez uygulanıyor`
   - Kötü: `Sepette indirim hatası`
4. **Yeniden üretim adımlarını yaz** (zorunlu) — Ön koşullar (hesap rolü, veri durumu, yapılandırma), ardından numaralı adımlar. Her adım tek eylem; kullanılan değerler somut; gereksiz adım yok. Son adım, kusurun gözlendiği adımdır.
5. **Beklenen ve gerçekleşeni ayır** (zorunlu) — İki ayrı alan. Beklenen: kaynağıyla birlikte ("AC-3.2: indirim sepete bir kez uygulanır"). Gerçekleşen: gözlenen olgu, sayılar ve tam ileti metinleriyle; yorum ve kök neden tahmini içermez.
6. **Ortamı ve sıklığı yaz** (zorunlu) — Ortam adı, sürüm ya da commit, tarayıcı ve sürümü ya da istemci, işletim sistemi, görünüm boyutu (arayüz kusurunda), hesap rolü. Yeniden üretim oranı sayıyla (3/3, 4/10) ve koşullarıyla.
7. **Kanıtı ekle** (zorunlu) — Kusurun gözlendiği adımın kanıtı ve beklenen ile gerçekleşeni birlikte gösteren kayıt. Sır ve kişisel veri maskeli. Ölçütler: [kanıt standartları](references/evidence-standards.md).
8. **Önem derecesini ve önceliği ver** (zorunlu) — [Önem derecesi ve öncelik](references/severity-priority.md) ölçütleriyle iki ayrı değer ve her biri için bir tümcelik gerekçe. Önem derecesi gözlenen etkiye göre; öncelik bir öneridir ve öyle etiketlenir.
9. **Kapsamı ve geçici çözümü yaz** — Etkilenen ve etkilenmeyen yakın koşullar (ör. "yalnız kuponlu sepette; kuponsuz sepette yok"), gerileme ise son çalışan sürüm, varsa geçici çözüm. Kök neden hakkında düşünce varsa "Olası neden (doğrulanmadı)" başlığı altında, ayrı.

## Karar noktaları

- Eğer kusur yeniden üretilemediyse ama kanıtı güçlüyse, kayıt "aralıklı ya da yeniden üretilemedi" etiketiyle, denenen koşullar ve deneme sayısıyla yazılır; yeniden üretim adımları "son gözlemdeki adımlar" diye adlandırılır.
- Eğer beklenen davranışın kaynağı yoksa ve davranış yalnızca testçinin beklentisine aykırıysa, kayıt türü "soru" ya da "iyileştirme önerisi"dir; kusur sayılarına girmez.
- Eğer kusur güvenlik açığıysa (yetkisiz erişim, veri açığa çıkması), kayıt yalnız yetkili kişilerin göreceği kanala yönlendirilir; genel rapora ayrıntısı değil yalnız varlığı ve önem derecesi yazılır; istismar adımları ayrıntılandırılmaz, yalnız doğrulama için gereken en az adım verilir.
- Eğer aynı kök nedenden kuşkulanılan birden çok kayıt varsa, kayıtlar birleştirilmez; "ilişkili" olarak bağlanır. Birleştirme kararı kök neden doğrulandıktan sonra verilir.
- Eğer önem derecesi ile öncelik belirgin biçimde ayrışıyorsa (S4/P1 ya da S1/P3), gerekçe özellikle açık yazılır; aksi halde kayıt hatalı sınıflandırılmış sanılır.
- Eğer kanıt yalnız kullanıcının beyanıysa, kayıt "doğrulanmamış gözlem" olarak kalır ve doğrulama için gereken adımlar listelenir.
- Eğer kusur test ortamına özgü görünüyorsa (test verisi, sahte servis), üretimi etkileyip etkilemediği açıkça "bilinmiyor" ya da "etkilemez, çünkü…" diye yazılır.

## Kurallar

- Kayıt olguyu anlatır, suçlamaz: "geliştirici unutmuş" değil, "alan doğrulanmıyor".
- "Bazen", "genellikle", "yavaş" gibi sözcükler sayıyla değiştirilir.
- Gerçekleşen alanında kök neden, çözüm önerisi ve yorum bulunmaz.
- Önem derecesi pazarlık konusu değildir; etki ölçütlerine göre verilir. Öncelik tartışılabilir ve ürün sahibi değiştirebilir.
- Önem derecesi kanıtlanan etkiye göre verilir; kanıtlanmamış daha kötü olasılık "Risk" notudur.
- Yürütülmemiş bir senaryodan kusur kaydı doğmaz. Kod ya da belge incelemesinden çıkan bulgu "inceleme bulgusu" olarak etiketlenir ve yürütmeyle doğrulanmadığı belirtilir.
- Kayıtta parola, belirteç, anahtar ya da gerçek kişi verisi bulunmaz.

## Kalite kapıları

- [Kusur kaydı şablonu](references/defect-report-template.md) belgesindeki zorunlu alanların tümü dolu; boş zorunlu alan 0.
- Başlık kalıba uyuyor ve 120 karakterin altında.
- Yeniden üretim adımları ön koşuldan başlayıp gözlem adımında bitiyor; her adımda somut değer var.
- Beklenen sonucun kaynağı yazılı.
- Önem derecesi ve öncelik ayrı alanlarda ve her birinin gerekçesi var.
- En az bir güçlü kanıt bağlı; kanıtta açık sır yok.
- Yeniden üretim oranı sayıyla yazılı.

## Kanıt gereksinimleri

- Arayüz kusuru: kusurun göründüğü ekran görüntüsü ya da kayıt; ilgili konsol ve ağ kaydı.
- API kusuru: tam istek ve yanıt; kimlik bilgileri maskeli.
- Veri kusuru: işlem öncesi ve sonrası kayıt.
- Gerileme: son çalışan sürümdeki sonucun kanıtı.
- Her kanıt, kaydın hangi adımına ait olduğu belirtilerek eklenir.

## Çıktılar

- **Kusur kaydı:** şablondaki alan sırası ve adlarıyla.
- **Sınıflandırma özeti** (birden çok kayıt varsa):

  | Kimlik | Başlık | Önem | Öncelik (öneri) | Oran | Durum |
  | --- | --- | --- | --- | --- | --- |
  | DEF-012 | [Sepet] Kupon uygulanmış sepette adet artırılınca indirim ikinci kez uygulanıyor | S1 | P1 | 3/3 | Doğrulanmış |

- **Doğrulanmamış gözlemler:** kusur sayısına girmeyen, doğrulama bekleyenler ve eksikleri.
- **İlişkili ve yinelenen kayıtlar.**

## Referanslar

- [Kusur kaydı şablonu ve örnek](references/defect-report-template.md)
- [Önem derecesi ve öncelik](references/severity-priority.md)
- [Kanıt standartları](references/evidence-standards.md)
