---
name: boundary-value-analysis
description: Sıralı bir girdi ya da çıktı alanını denklik sınıflarına böler ve her sınırın iki yanındaki değerleri hesaplayarak sınır değer tablosu üretir. Sayı, uzunluk, tarih, adet, tutar, sayfa boyutu gibi alt ve üst sınırı olan her değer için, iki değerli ya da üç değerli yöntemle hangi değerlerin sınanacağı belirlenecekse kullanılır.
metadata:
  studio-title: Boundary Value Analysis
  studio-version: 1.0.0
  studio-author: JARQA Studio
  studio-domain: qa-general
  studio-tags: "sınır değer, denklik sınıfı, BVA, aralık, negatif"
  studio-task-types: "test_scenario_generation, ui_test, api_test"
  studio-supported-agents: "ui-test-expert, api-test-expert"
  studio-required-capabilities: "test_design"
---

# Boundary Value Analysis

## Amaç

Kusurların yoğunlaştığı sınır noktalarını (karşılaştırma işlecinin yanlış yazılması, bir eksik ya da bir fazla hatası) en az sayıda değerle sınar. Çıktı, her değişken için denklik sınıfı tablosu ve hesaplanmış sınır değerleridir.

## Ne zaman kullanılır

- Değişken sıralıysa ve kuralı bir aralık tanımlıyorsa: yaş 18–65, ad 2–50 karakter, adet 1–99, tutar ≥ 500,00, tarih bugünden en çok 30 gün sonra.
- Çıktı sınıflara ayrılıyorsa: puana göre kademe, tutara göre kargo ücreti.
- Kullanılmaz: sırasız değerler için (ülke listesi, renk); orada yalnız denklik sınıfı uygulanır. Birden çok koşulun birleşimi için karar tablosu (`test-scenario-design`) kullanılır.

## Girdiler

- Değişkenin adı, türü ve kuralı (aralığın alt ve üst sınırı, sınırların dahil olup olmadığı).
- Değişkenin en küçük artımı (tam sayı için 1, para için 0,01, tarih için 1 gün, uzunluk için 1 karakter).
- Kuralın kaynağı.

## Ön koşullar

- Sınırın dahil mi hariç mi olduğu bilinmeli ("18 yaşından büyük" 18'i içerir mi?). Bilinmiyorsa değerler yine hesaplanır, sınırın kendisine ait beklenen sonuç "bilgi bekliyor" olur.
- En küçük artım bilinmeli; bilinmiyorsa türün olağan artımı varsayılır ve bu yazılır.

## İş akışı

1. **Değişkeni ve kuralı yaz** (zorunlu) — Kuralı matematiksel gösterimle ifade et: `18 ≤ yaş ≤ 65`, `2 ≤ uzunluk(ad) ≤ 50`, `tutar ≥ 500,00`. Sözel kural ("en fazla", "-den az", "-e kadar") gösterime çevrilirken dahil ya da hariç yorumu açıkça belirtilir.
2. **Denklik sınıflarını çıkar** (zorunlu) — Değer alanını, sistemin aynı davrandığı aralıklara böl. Her sınıf geçerli ya da geçersiz olarak etiketlenir ve beklenen davranışı yazılır.
   - Tek aralıklı kural üç sınıf üretir: altı (geçersiz), içi (geçerli), üstü (geçersiz).
   - Kademeli kural her kademe için bir sınıf üretir.
   - Türün kendi sınırları da sınıftır: boş, sıfır, negatif, sayı olmayan, türün en büyük değeri.
3. **Sınırları belirle** (zorunlu) — Komşu iki sınıfı ayıran her nokta bir sınırdır. Tek aralıkta iki sınır (alt, üst), n kademede n − 1 iç sınır ve iki dış sınır vardır.
4. **Yöntemi seç** (zorunlu) — [Sınır tabloları](references/boundary-tables.md) belgesindeki ölçüte göre:
   - **İki değerli:** her sınır için sınırın kendisi ve komşu sınıftaki en yakın değer. Olağan seçim.
   - **Üç değerli:** her sınır için sınırın bir altı, kendisi, bir üstü. Risk düzeyi Kritik ya da Yüksek olan değişkenlerde.
5. **Değerleri hesapla** (zorunlu) — Her sınır için değerleri en küçük artımı kullanarak hesapla ve tabloya yaz: değer, ait olduğu sınıf, beklenen sonuç (kabul ya da ret ve varsa ileti ya da çıktı sınıfı).
6. **Sınıf temsilcilerini ekle** — Her sınıfın içinden, sınırdan uzak bir tipik değer ekle. Sınır değerleri sınıfın davranışını değil, sınırın yerini sınar; ikisi birlikte gerekir.
7. **Özel değerleri ekle** — Türün köşe değerleri: boş, 0, negatif, ondalık (tam sayı beklenirken), çok büyük değer, baştaki sıfır, yerel ondalık ayracı. Tarihte 29 Şubat, ay ve yıl sonu, gün dönümü.
8. **Senaryoya dönüştür** — Tablonun her satırı bir senaryodur. Çok değişkenli formda sınır değeri sınanan değişken dışındakiler geçerli tipik değerde tutulur (tek hata varsayımı).

## Karar noktaları

- Eğer sınırın dahil ya da hariç olduğu belirsizse, iki yorumun da ürettiği beklenen sonuç yan yana yazılır ve soru sorulur; ajan yorumlardan birini seçip kesinmiş gibi sunmaz.
- Eğer değişken ondalıksa ve artım bilinmiyorsa, arayüzün ve API'nin kabul ettiği basamak sayısı sorulur; yanıt yoksa para için 0,01 varsayılır.
- Eğer aralığın bir ucu açıksa (yalnız alt sınır var), açık uç için türün ya da saklama alanının en büyük değeri sınır kabul edilir; bilinmiyorsa "çok büyük değer" senaryosu yazılır ve beklenen sonuç sorulur.
- Eğer uzunluk sınırı karakter sayısıyla tanımlıysa, çok baytlı karakterlerle (ş, ğ, emoji) sınır ayrıca sınanır; arayüzün saydığı ile sunucunun saydığı farklı olabilir.
- Eğer iki değişkenin sınırları birbirine bağlıysa (bitiş ≥ başlangıç), her değişken için ayrı tablo ve ek olarak eşitlik durumu (bitiş = başlangıç) sınanır.
- Eğer aynı sınır hem arayüzde hem API'de uygulanıyorsa, tablo iki katman için ayrı ayrı senaryolaştırılır.

## Kurallar

- Sınır değeri tahmin edilmez, hesaplanır: sınır ± en küçük artım.
- Her değerin yanında beklenen sonuç bulunur; yalnız değer listesi çıktı değildir.
- Geçersiz sınıftan seçilen değer başka hiçbir kuralı ihlal etmez.
- Kuralın dahil ya da hariç yorumu kaynağıyla birlikte yazılır.
- Aynı sınıftan birden çok tipik değer sınanmaz; ek değer yeni bilgi üretmez.

## Kalite kapıları

- Her değişken için: kuralın gösterimi, sınıf tablosu, sınır listesi, hesaplanmış değerler.
- Her sınır için iki değerli yöntemde 2, üç değerli yöntemde 3 değer mevcut; eksik sınır sayısı 0.
- Her denklik sınıfı en az bir değerle temsil ediliyor.
- Beklenen sonucu boş olan satır sayısı 0 ("bilgi bekliyor" işaretliler ayrı sayılır).
- Artım değeri her değişken için yazılı.

## Kanıt gereksinimleri

- Tasarımda: kuralın kaynağı (gereksinim kimliği, sözleşme alanı, kullanıcı beyanı) her değişkenin başında.
- Yürütmede: her değer için girilen değerin ve sistemin tepkisinin kaydı; kabul edilen değerlerde saklanan değerin girilenle aynı olduğunun kanıtı (sessiz kırpma ve yuvarlama denetimi). Yürütme aracı sunulmuyorsa tablo tasarım çıktısıdır ve hiçbir satır "doğrulandı" sayılmaz; ayrıntı için [yürütme durumu](references/execution-status.md).

## Çıktılar

Her değişken için:

- **Kural:** gösterim, dahil ya da hariç yorumu, artım, kaynak.
- **Denklik sınıfları:**

  | Sınıf | Aralık | Geçerli mi | Beklenen davranış |
  | --- | --- | --- | --- |
  | EC1 | yaş < 18 | Hayır | Ret: "18 yaşından küçükler kayıt olamaz" |
  | EC2 | 18 ≤ yaş ≤ 65 | Evet | Kabul |
  | EC3 | yaş > 65 | Hayır | Ret: "Yaş sınırı 65" |

- **Sınır değer tablosu:**

  | Sınır | Değer | Sınıf | Beklenen |
  | --- | --- | --- | --- |
  | Alt (18) | 17 | EC1 | Ret |
  | Alt (18) | 18 | EC2 | Kabul |
  | Üst (65) | 65 | EC2 | Kabul |
  | Üst (65) | 66 | EC3 | Ret |

- **Tipik ve özel değerler:** değer, sınıf, beklenen.
- **Senaryolar:** tablonun satırlarından, [senaryo şablonu](references/scenario-template.md) biçiminde, türü `boundary` ya da `negative`.
- **Açık sorular:** belirsiz sınırlar ve artımlar.

## Referanslar

- [Sınır tabloları ve yöntem seçimi](references/boundary-tables.md)
- [Senaryo şablonu](references/scenario-template.md)
- [Yürütme durumu ve dürüstlük kuralları](references/execution-status.md)
