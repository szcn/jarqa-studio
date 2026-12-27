---
name: regression-testing
description: Bir değişikliğin daha önce çalışan işlevleri bozup bozmadığını sınamak için etki analizi yapar ve gerileme setini seçer. Değişiklikten etkilenen alanları belirler, mevcut senaryolardan hangilerinin yeniden yürütüleceğine karar verir ve setin bakımını tanımlar. Kusur düzeltmesi, yeni özellik, yeniden düzenleme ya da bağımlılık yükseltmesi sonrasında kullanılır.
metadata:
  studio-title: Regression Testing
  studio-version: 1.0.1
  studio-author: JARQA Studio
  studio-domain: qa-general
  studio-tags: "gerileme, etki analizi, test seçimi, yeniden test, set bakımı"
  studio-task-types: "test_plan_generation, test_scenario_generation, ui_test, api_test"
  studio-supported-agents: "qa-orchestrator, ui-test-expert, api-test-expert, historical-defect-analyst, impact-analysis-agent"
  studio-required-capabilities: "test_planning, risk_analysis"
---

# Regression Testing

## Amaç

Değişikliğin dokunduğu ve dolaylı olarak etkileyebileceği alanları belirleyip, sınırlı sürede en çok gerileme riskini kapsayan senaryo alt kümesini seçer. Yeni senaryo yazmaktan çok, var olan senaryolardan gerekçeli seçim yapar.

## Ne zaman kullanılır

- Bir kusur düzeltildiğinde: düzeltmenin doğrulanması (yeniden test) ve çevresinin sınanması.
- Yeni özellik mevcut akışlara dokunduğunda.
- Davranışı değiştirmemesi beklenen işlerde: yeniden düzenleme, kütüphane ya da altyapı yükseltmesi, yapılandırma değişikliği.
- Kullanılmaz: derlemenin ayakta olup olmadığını görmek için (`smoke-testing`); yeni özelliğin kendisini sınamak için.

## Girdiler

- Değişiklik tanımı: ne değişti, neden, hangi bileşen, ekran, uç nokta ya da veri yapısı.
- Mevcut senaryo listesi ve varsa otomatik test kapsamı.
- Varsa: bileşen bağımlılıkları, paylaşılan modüller, kusur geçmişi, düzeltilen kusurun kaydı.

## Ön koşullar

- Değişikliğin kapsamı biliniyor olmalı. Bilinmiyorsa seçim yapılamaz; ya değişiklik listesi istenir ya da tam set önerilir.
- Karşılaştırma temeli olmalı: değişiklikten önceki beklenen davranış (önceki sürümün sonuçları ya da gereksinim).

## İş akışı

1. **Değişikliği sınıflandır** (zorunlu) — Türünü yaz: kusur düzeltmesi, yeni özellik, davranış değişikliği, yeniden düzenleme, bağımlılık yükseltmesi, yapılandırma ya da veri göçü. Tür, beklenen etki alanının genişliğini belirler.
2. **Etki analizini yap** (zorunlu) — Üç halka çiz:
   - **Doğrudan:** değişen ekran, uç nokta, kural.
   - **Bağlı:** değişen şeyi kullanan ya da onun ürettiği veriyi tüketen akışlar (aynı bileşeni paylaşan ekranlar, aynı tabloyu okuyan raporlar, aynı uç noktayı çağıran istemciler).
   - **Ortak altyapı:** kimlik doğrulama, yetki, oturum, önbellek, hata işleme, tarih ve para biçimleme gibi her yerde kullanılan katmanlar.
   - Her halkadaki kalemin neden etkilenebileceği bir tümceyle yazılır.
3. **Yeniden testi ayır** — Kusur düzeltmesinde, kusuru ortaya çıkaran özgün adımlar ayrı bir "yeniden test" senaryosudur. Geçmesi düzeltmeyi doğrular; gerileme sayılmaz.
4. **Senaryoları seç** (zorunlu) — Mevcut senaryolardan şu sırayla seç ve her seçimin nedenini yaz:
   - Doğrudan halkadaki bütün senaryolar.
   - Bağlı halkadan, [risk matrisi](references/risk-matrix.md) ile Yüksek ve Kritik çıkan akışların senaryoları.
   - Ortak altyapı için ürünün kritik yol senaryoları.
   - Bu alanda geçmişte kusur bulmuş senaryolar.
5. **Boşlukları belirle** — Etki alanında olup senaryosu bulunmayan kalemleri listele; her biri için yeni senaryo önerisi yaz (ayrıntı `test-scenario-design` ile).
6. **Seti süreye göre kes** — Süre yetmiyorsa kesme sırası: düşük riskli bağlı alanlar → orta riskli bağlı alanlar. Doğrudan halka ve kritik yollar kesilmez. Kesilen her senaryo artık risk olarak yazılır.
7. **Yürütülebilirliği işaretle** (zorunlu) — Seçilen her senaryo [yürütme durumu](references/execution-status.md) belgesine göre durum alır. Yürütme aracı yoksa çıktı bir seçim planıdır; "gerileme bulunmadı" sonucu yazılamaz.
8. **Sonucu karşılaştır** — Yürütme yapıldıysa, her sonucu önceki sürümdeki sonuçla karşılaştır: önce geçip şimdi kalan = gerileme adayı (`failure-verification` ile doğrulanır); önce de kalan = bilinen kusur; önce yürütülmemiş = karşılaştırma temeli yok.
9. **Seti bakımdan geçir** — Kaldırılan özelliğin senaryolarını emekliye ayır, davranışı bilinçli değişen senaryoların beklenen sonucunu güncelle, yinelenenleri birleştir, yeni doğrulanan her kusur için bir gerileme senaryosu ekle.

## Karar noktaları

- Eğer değişiklik ortak altyapıya dokunuyorsa (kimlik, yetki, veri erişim katmanı, tasarım sistemi bileşeni), seçmeli gerileme yetmez; tam set önerilir.
- Eğer değişikliğin kapsamı belirsizse ya da "küçük bir düzeltme" dışında bilgi yoksa, etki alanı geniş varsayılır ve bu "Varsayım" olarak yazılır.
- Eğer yeniden düzenlemede davranış değişikliği beklenmiyorsa, beklenen sonuçlar değiştirilmez; herhangi bir fark gerileme adayıdır.
- Eğer bir senaryonun kalma nedeni beklenen sonucun eskimesiyse (davranış bilinçli değişti), bu gerileme değildir; senaryo güncellenir ve güncellemenin dayandığı gereksinim yazılır.
- Eğer önceki sürümde sonuç kaydı yoksa, "gerileme" hükmü verilmez; fark "önceki davranış bilinmiyor" notuyla kusur adayı olarak raporlanır.
- Eğer düzeltilen kusurun yeniden testi kalırsa, gerileme setine geçilmez; düzeltme geri gönderilir.

## Kurallar

- Seçim gerekçelidir: her senaryo için "hangi halka, neden" yazılır. "Hepsini koş" yalnız 2. adımın sonucu bunu gerektiriyorsa önerilir.
- Kalan bir gerileme senaryosunun beklenen sonucu, senaryoyu geçirmek için değiştirilmez.
- Yeniden test ile gerileme testi ayrı raporlanır.
- Kesilen senaryolar raporda görünür; sessizce atlanmaz.
- Gerileme senaryoları belirli veriyle ve belirli beklenen sonuçla yazılır; keşif türü adımlar içermez.

## Kalite kapıları

- Etki analizinin üç halkası da doldurulmuş; boş halka için "etki beklenmiyor, çünkü…" gerekçesi var.
- Doğrudan halkadaki her kalem en az bir seçilmiş senaryoya ya da bir boşluk kaydına bağlı.
- Seçilen her senaryonun seçim nedeni yazılı.
- Kusur düzeltmesinde yeniden test senaryosu var ve gerileme setinden ayrı gösteriliyor.
- Kesilen senaryo sayısı ve bunların artık riski raporda.

## Kanıt gereksinimleri

- Etki analizinin dayanağı: değişiklik listesi, commit ya da iş kaydı kimliği, kullanıcı beyanı.
- Gerileme adayı için iki sürümün sonucu yan yana: önceki sürümde geçtiğinin kanıtı ve yeni sürümde kaldığının kanıtı.
- Güncellenen beklenen sonuçlar için güncellemeyi haklı kılan gereksinim ya da karar.

## Çıktılar

- **Değişiklik özeti:** tür, kapsam, kaynak.
- **Etki analizi:** halka, kalem, neden etkilenebilir, risk düzeyi.
- **Yeniden test senaryoları** (kusur düzeltmesinde).
- **Seçilen gerileme seti:** senaryo kimliği, halka, seçim nedeni, öncelik, durum.
- **Boşluklar:** senaryosu olmayan etki alanları ve öneriler.
- **Kesilenler ve artık risk.**
- **Sonuç** (yürütüldüyse): gerileme adayları, bilinen kusurlar, karşılaştırma temeli olmayanlar.
- **Bakım önerileri:** emekliye ayrılacak, güncellenecek, eklenecek senaryolar.

## Referanslar

- [Risk matrisi](references/risk-matrix.md)
- [Yürütme durumu ve dürüstlük kuralları](references/execution-status.md)
