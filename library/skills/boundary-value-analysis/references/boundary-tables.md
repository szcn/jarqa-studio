# Sınır tabloları ve yöntem seçimi

## İki değerli mi, üç değerli mi

| Ölçüt | İki değerli | Üç değerli |
| --- | --- | --- |
| Sınır başına değer | 2 (sınır, komşu sınıftaki en yakın) | 3 (sınır − artım, sınır, sınır + artım) |
| Yakaladığı hata | `<` yerine `<=` yazılması, bir eksik ya da fazla | Buna ek olarak `==` yerine `<=` ya da `>=` yazılması |
| Ne zaman | Olağan durum | Kritik ya da Yüksek riskli değişken; para, yetki, yasal sınır |
| Tek aralıkta toplam | 4 değer | 6 değer |

Örnek, `18 ≤ yaş ≤ 65`, artım 1:

- İki değerli: 17, 18, 65, 66
- Üç değerli: 17, 18, 19, 64, 65, 66

## Sözel kuraldan gösterime

| Sözel | Gösterim | Dikkat |
| --- | --- | --- |
| "en az 18" | `x ≥ 18` | 18 dahil |
| "18'den büyük" | `x > 18` | 18 hariç; günlük dilde çoğu kez "18 ve üzeri" kastedilir, sorulur |
| "en fazla 50", "50'ye kadar" | `x ≤ 50` | "kadar" belirsizdir, sorulur |
| "50'den az" | `x < 50` | 50 hariç |
| "18–65 arası" | `18 ≤ x ≤ 65` | Uçların dahil olduğu varsayılır ve doğrulatılır |
| "500 TL ve üzeri" | `x ≥ 500,00` | 499,99 ve 500,00 sınanır |
| "30 gün içinde" | `0 ≤ gün ≤ 30` | 30. gün dahil mi; gün sayımı saatle mi takvim günüyle mi |

## Tür başına artım ve sınır örnekleri

| Tür | Artım | Kural | Sınır değerleri (iki değerli) |
| --- | --- | --- | --- |
| Tam sayı | 1 | adet 1–99 | 0, 1, 99, 100 |
| Para | 0,01 | tutar ≥ 500,00 | 499,99, 500,00 |
| Yüzde | 1 ya da 0,01 | indirim %0–%100 | −1, 0, 100, 101 |
| Metin uzunluğu | 1 karakter | ad 2–50 | 1, 2, 50, 51 karakter |
| Tarih | 1 gün | bugün ≤ tarih ≤ bugün + 30 | dün, bugün, bugün + 30, bugün + 31 |
| Saat | 1 dakika | 09:00–18:00 | 08:59, 09:00, 18:00, 18:01 |
| Dosya boyutu | 1 bayt | ≤ 5 MB (5 242 880 bayt) | 5 242 880, 5 242 881 |
| Liste uzunluğu | 1 öğe | en çok 10 etiket | 0, 1, 10, 11 öğe |
| Sayfa boyutu | 1 | `limit` 1–100 | 0, 1, 100, 101 |
| Sayfa numarası | 1 | 1 – son sayfa | 0, 1, son, son + 1 |

5 MB'ın 5 000 000 bayt mı 5 242 880 bayt mı olduğu sorulur; arayüz ile sunucu farklı sayıyor olabilir.

## Kademeli kural örneği

Kural: sepet tutarı < 200,00 → kargo 49,90; 200,00–499,99 → kargo 24,90; ≥ 500,00 → ücretsiz.

| Sınıf | Aralık | Beklenen kargo |
| --- | --- | --- |
| EC1 | 0,01 ≤ tutar < 200,00 | 49,90 |
| EC2 | 200,00 ≤ tutar < 500,00 | 24,90 |
| EC3 | tutar ≥ 500,00 | 0,00 |

| Sınır | Değer | Sınıf | Beklenen kargo |
| --- | --- | --- | --- |
| 200,00 | 199,99 | EC1 | 49,90 |
| 200,00 | 200,00 | EC2 | 24,90 |
| 500,00 | 499,99 | EC2 | 24,90 |
| 500,00 | 500,00 | EC3 | 0,00 |
| Alt dış | 0,00 | geçersiz | Boş sepet; sipariş verilemez |
| Alt dış | 0,01 | EC1 | 49,90 |

Tipik değerler: 100,00 (EC1), 350,00 (EC2), 1 200,00 (EC3). Açık soru: tutar indirimden önce mi sonra mı hesaplanır; kargo eşiği KDV dahil mi?

## Çıktı sınırları

Sınır yalnız girdide aranmaz. Çıktı bir sınıra ulaşıyorsa onu üreten girdi hesaplanır:

- Sayfalama: tam sayfa boyutu kadar kayıt (ikinci sayfa boş mu, hiç yok mu), sayfa boyutu + 1 kayıt.
- Yuvarlama: sonucun x,005 olduğu girdiler (yukarı mı, aşağı mı, bankacı yuvarlaması mı).
- Metin kırpma: görüntüleme sınırına tam sığan ve bir karakter taşan değer.
- Toplam alan taşması: çok sayıda satırın toplamı alanın en büyük değerine ulaşırsa.

## Uzunlukta karakter sayımı

| Değer | Görünen karakter | UTF-16 birimi | UTF-8 bayt |
| --- | --- | --- | --- |
| `Ali` | 3 | 3 | 3 |
| `Çöğ` | 3 | 3 | 6 |
| `👍` | 1 | 2 | 4 |
| `👨‍👩‍👧` | 1 | 8 | 18 |

Arayüz (çoğu kez UTF-16 birimi), sunucu doğrulaması ve veritabanı sütunu (bayt ya da karakter) farklı ölçüyle sayabilir. Sınır, üç katmanda aynı değerle sınanır; kabul edilip kırpılarak saklanan değer kusurdur.
