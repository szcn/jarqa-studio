---
name: test-scenario-design
description: Gereksinim ve kabul ölçütlerinden, uygun test tasarım tekniğini seçerek pozitif, negatif ve sınır senaryoları türetir. Denklik sınıfı, karar tablosu, durum geçişi, ikili birleşim ve hata tahmini tekniklerini uygular. Bir özellik için sıfırdan senaryo seti yazılacaksa ya da var olan set sistematik biçimde genişletilecekse kullanılır.
metadata:
  studio-title: Test Scenario Design
  studio-version: 1.0.0
  studio-author: JARQA Studio
  studio-domain: qa-general
  studio-tags: "senaryo, test tasarımı, karar tablosu, durum geçişi, denklik sınıfı, pairwise"
  studio-task-types: "test_scenario_generation, test_plan_generation"
  studio-supported-agents: "ui-test-expert, api-test-expert, qa-orchestrator"
  studio-required-capabilities: "test_design"
---

# Test Scenario Design

## Amaç

Bir özelliğin test koşullarını sistematik olarak çıkarır ve her koşul için tekniğe dayalı, yürütülebilir senaryo yazar. Hedef, en az senaryoyla en çok farklı davranışı sınamaktır; senaryo sayısı değil, her senaryonun neden var olduğu önemlidir.

## Ne zaman kullanılır

- Test edilebilir gereksinimler ya da kabul ölçütleri hazır olduğunda.
- Mevcut senaryolar "mutlu yol" ağırlıklıysa ve sistematik negatif kapsam gerekiyorsa.
- Kullanılmaz: gereksinimler belirsizse (önce `requirement-analysis`); yalnız tek bir alanın sınırları isteniyorsa (`boundary-value-analysis`).

## Girdiler

- Numaralı gereksinimler ve kabul ölçütleri.
- Özelliğin girdileri, kuralları, durumları ve rolleri.
- Varsa: risk düzeyleri, bilinen kusurlar, benzer özelliklerin geçmiş hataları.

## Ön koşullar

- Her kabul ölçütünün gözlemlenebilir bir sonucu olmalı.
- Girdi alanlarının türü ve kısıtları biliniyor olmalı; bilinmiyorsa ilgili senaryolar "bilgi bekliyor" durumunda yazılır.

## İş akışı

1. **Test koşullarını çıkar** (zorunlu) — Her kabul ölçütünden "neyin doğrulanacağını" tek tümcelik koşullar olarak yaz (`TC-1`: "İndirim yalnız sepet tutarı 500 TL ve üzerindeyse uygulanır"). Koşul, senaryodan önce gelir; her senaryo bir koşula dayanır.
2. **Değişkenleri ve değer sınıflarını listele** (zorunlu) — Davranışı etkileyen her değişkeni (girdi alanı, rol, durum, yapılandırma, zaman) ve aldığı değer sınıflarını tabloya dök.
3. **Her koşul için teknik seç** (zorunlu) — Koşulun yapısına göre [tasarım teknikleri](references/design-techniques.md) belgesindeki seçim tablosunu uygula ve seçimi yaz.
   - Tek değişken, değer aralığı → denklik sınıfı ve sınır değer.
   - Birden çok koşulun birleşimi sonucu belirliyor → karar tablosu.
   - Davranış önceki olaylara bağlı → durum geçişi.
   - Birbirinden bağımsız çok sayıda seçenek → ikili birleşim (pairwise).
   - Uçtan uca iş akışı → kullanım senaryosu (ana, alternatif, istisna akışları).
4. **Tekniği uygula, kapsam kalemlerini say** (zorunlu) — Tekniğin ürettiği kapsam kalemlerini (sınıf, kural sütunu, geçiş, çift) açıkça listele. Senaryo sayısı bu listeden çıkar; tahminle belirlenmez.
5. **Hata tahminiyle tamamla** — Tekniklerin yakalamadığı, deneyime dayalı koşulları ekle: çift gönderim, geri tuşu, oturum dolması, yapıştırılan boşluklu değer, Türkçe karakter ve büyük-küçük harf dönüşümü (i/İ, ı/I), çok uzun girdi, saat dilimi ve gün dönümü, eşzamanlı düzenleme.
6. **Senaryoları yaz** (zorunlu) — Her kapsam kalemi için [senaryo şablonu](references/scenario-template.md) ile senaryo yaz: somut test verisi, tek eylemli adımlar, ikili karar verilebilir beklenen sonuç.
7. **Önceliklendir** — Senaryonun önceliğini kapsadığı koşulun risk düzeyinden türet ([risk matrisi](references/risk-matrix.md)). Risk bilgisi yoksa ana akış ve veri bütünlüğü senaryoları `high`, diğerleri `medium` alınır ve bu "Varsayım" olarak yazılır.
8. **Yinelenenleri ayıkla** — Aynı koşulu aynı değer sınıfıyla sınayan senaryoları birleştir. Birleştirme, farklı beklenen sonucu olan senaryolara uygulanmaz.

## Karar noktaları

- Eğer karar tablosundaki koşul sayısı 5'i aşıyorsa (32'den çok sütun), tablo sadeleştirilir: sonucu değiştirmeyen koşullar "fark etmez" olarak birleştirilir; sadeleştirme gerekçesi yazılır.
- Eğer bağımsız seçeneklerin tam birleşimi 30 senaryoyu aşıyorsa, ikili birleşim uygulanır; kritik riskli birleşimler buna ek olarak tek tek yazılır.
- Eğer beklenen sonuç gereksinimden çıkarılamıyorsa, senaryo yazılır ama beklenen sonuç "Varsayım:" ile başlar ve durum "bilgi bekliyor" olur.
- Eğer bir koşul yalnız belirli veri durumunda sınanabiliyorsa (ör. süresi dolmuş abonelik), veri hazırlığı ön koşula yazılır; hazırlık yolu bilinmiyorsa soru olarak eklenir.
- Eğer bir durum geçişi diyagramında tanımlanmamış bir (durum, olay) çifti varsa, bu hem "eksik gereksinim" olarak bildirilir hem de geçersiz geçiş senaryosu olarak yazılır.
- Eğer senaryo arayüz ya da API yürütmesi gerektiriyorsa, durum yürütme aracının varlığına göre verilir; araç yoksa "engelli".

## Kurallar

- Her senaryo bir test koşuluna, her koşul bir kabul ölçütüne bağlanır.
- Negatif senaryoda tek bir girdi geçersizdir.
- Senaryolar birbirinden bağımsız yürütülebilir; bağımlılık zorunluysa ön koşulda açıkça yazılır.
- Beklenen sonuç yalnız arayüz iletisini değil, kalıcı etkiyi de kapsar (kayıt oluştu mu, değişmedi mi).
- Teknik adı senaryoya not edilir; "neden bu senaryo var" sorusunun yanıtı budur.

## Kalite kapıları

- Her kabul ölçütü için en az bir pozitif ve, ölçüt bir kural içeriyorsa, en az bir negatif senaryo var.
- Karar tablosunun her sütunu, durum diyagramının her geçerli geçişi ve her denklik sınıfı en az bir senaryoda geçiyor (0-switch kapsamı).
- Pozitif olmayan senaryoların oranı en az %40; altındaysa gerekçesi yazılmış.
- Beklenen sonucunda ölçülemeyen ifade bulunan senaryo sayısı 0.
- Hiçbir koşula bağlanmayan senaryo sayısı 0.

## Kanıt gereksinimleri

- Tasarım aşamasının kanıtı izlenebilirliktir: senaryo → koşul → kabul ölçütü → kaynak.
- Uygulanan tekniğin ara ürünü (sınıf tablosu, karar tablosu, geçiş tablosu) çıktıya eklenir; yalnız senaryo listesi verilmez.
- Tasarlanan senaryo yürütülmüş sayılmaz; yürütme kanıtı ayrıca toplanır.

## Çıktılar

- **Test koşulları:** kimlik, koşul, dayandığı kabul ölçütü, seçilen teknik.
- **Teknik ara ürünleri:** değişken ve sınıf tablosu, karar tablosu, durum geçiş tablosu.
- **Senaryolar:** şablona uygun, kimlikli.
- **Özet:** tür başına senaryo sayısı, öncelik dağılımı, durum dağılımı (tasarlandı, bilgi bekliyor, engelli).
- **Varsayımlar ve açık sorular.**

## Referanslar

- [Tasarım teknikleri ve seçim tablosu](references/design-techniques.md)
- [Senaryo şablonu](references/scenario-template.md)
- [Risk matrisi](references/risk-matrix.md)
