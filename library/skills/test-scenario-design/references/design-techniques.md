# Tasarım teknikleri ve seçim tablosu

## Hangi teknik ne zaman

| Koşulun yapısı | Teknik | Kapsam kalemi | En az senaryo |
| --- | --- | --- | --- |
| Tek değişken, değerler gruplanabiliyor | Denklik sınıfı | Her geçerli ve geçersiz sınıf | Sınıf başına 1 |
| Sıralı değer aralığı | Sınır değer | Her sınırın iki yanı | Sınır başına 2–3 |
| Birden çok koşul birlikte sonucu belirliyor | Karar tablosu | Her kural sütunu | Sütun başına 1 |
| Davranış geçmişe ve duruma bağlı | Durum geçişi | Her geçiş; her geçersiz (durum, olay) çifti | Geçiş başına 1 |
| Çok sayıda bağımsız seçenek | İkili birleşim | Her değer çifti | Araçla hesaplanır |
| Uçtan uca kullanıcı hedefi | Kullanım senaryosu | Ana, alternatif, istisna akışları | Akış başına 1 |
| Tekniklerin kaçırdığı | Hata tahmini | Bilinen hata kalıpları | Kalıp başına 1 |

## Karar tablosu

1. Koşulları (doğru/yanlış ya da sınıflı) ve eylemleri listele.
2. Bütün birleşimleri sütun olarak yaz (n ikili koşul için 2ⁿ).
3. Her sütunun eylemini gereksinimden doldur. Doldurulamayan sütun eksik gereksinimdir.
4. Eylemi aynı olan ve tek koşulda ayrışan sütunları "–" (fark etmez) ile birleştir.
5. Olanaksız birleşimleri işaretle ve çıkar.

Örnek (kargo ücreti):

| | K1 | K2 | K3 | K4 |
| --- | --- | --- | --- | --- |
| Üye mi | E | E | H | H |
| Tutar ≥ 500 TL | E | H | E | H |
| **Kargo ücretsiz** | E | H | E | H |
| **Üye indirimi uygulanır** | E | E | H | H |

Dört sütun, dört senaryo. Tutar koşulu ayrıca sınır değerle (499,99 / 500,00) sınanır.

## Durum geçişi

1. Durumları, olayları ve geçişleri tabloya dök: satır = durum, sütun = olay, hücre = yeni durum ve eylem.
2. Boş hücreler geçersiz geçiştir; her biri için "sistem olayı reddeder ve durum değişmez" senaryosu yazılır.
3. Kapsam düzeyi: her geçiş en az bir kez (0-switch). Kritik akışlarda art arda iki geçişin her birleşimi (1-switch).

Örnek (sipariş):

| Durum \ Olay | Öde | İptal et | Kargola | Teslim et |
| --- | --- | --- | --- | --- |
| Oluşturuldu | Ödendi | İptal | — | — |
| Ödendi | — | İptal + iade | Kargoda | — |
| Kargoda | — | — | — | Teslim edildi |
| Teslim edildi | — | — | — | — |
| İptal | — | — | — | — |

Geçerli geçiş 5, geçersiz çift 15. Geçersiz çiftlerden riski yüksek olanlar (Kargoda + İptal et, İptal + Öde, Teslim edildi + İptal et) öncelikle yazılır.

## İkili birleşim

Bağımsız parametrelerin her değer çifti en az bir senaryoda birlikte geçer. Kusurların büyük bölümü tek parametreden ya da iki parametrenin etkileşiminden doğduğu için tam birleşime göre çok daha az senaryoyla yüksek yakalama sağlar.

- Uygun: tarayıcı × dil × rol × ödeme yöntemi gibi birbirini kısıtlamayan seçenekler.
- Uygun değil: parametreler arasında iş kuralı varsa (o zaman karar tablosu).
- Olanaksız çiftler kısıt olarak tanımlanır ve üretimden çıkarılır.
- Üretilen küme elle değil bir araçla hesaplanır; ajan aracı yoksa bunu söyler ve kümeyi "yaklaşık, araçla doğrulanmalı" diye işaretler.

## Kullanım senaryosu

- **Ana akış:** hedefe en kısa geçerli yol.
- **Alternatif akışlar:** hedefe farklı yoldan ulaşma (kayıtlı adres yerine yeni adres).
- **İstisna akışları:** hedefe ulaşılamayan durumlar (ödeme reddi, stok tükenmesi, oturum dolması).

Her akış ayrı senaryodur; istisna akışında sistemin bıraktığı durum (sepet korunuyor mu, stok ayrımı geri alındı mı) beklenen sonucun parçasıdır.

## Hata tahmini kalıpları

| Alan | Kalıp |
| --- | --- |
| Metin | Baştaki ve sondaki boşluk, yalnız boşluk, emoji, çok uzun değer, sağdan sola yazı, satır sonu karakteri |
| Türkçe | i/İ ve ı/I büyük-küçük dönüşümü, ş ğ ü ö ç ile arama ve sıralama, ondalık ayracı virgül |
| Sayı | 0, negatif, ondalık, çok büyük, baştaki sıfırlar, binlik ayracı |
| Tarih | 29 Şubat, ay sonu, gün dönümü, saat dilimi farkı, geçmiş ve çok ileri tarih |
| Etkileşim | Çift tıklama, geri ve ileri tuşu, yenileme, iki sekme, işlem sürerken sayfadan ayrılma |
| Oturum | İşlem ortasında oturum dolması, başka cihazdan çıkış, yetkinin işlem sırasında değişmesi |
| Veri | Boş liste, tek öğe, sayfa sınırında öğe sayısı, silinmiş kayda bağ |
| Ağ | Yavaş yanıt, yanıtsız istek, yinelenen istek, sırası bozuk yanıt |
