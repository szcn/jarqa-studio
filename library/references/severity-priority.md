# Önem derecesi ve öncelik

İkisi ayrı sorulara yanıt verir ve ayrı alanlarda tutulur.

- **Önem derecesi (severity):** kusur ortaya çıktığında etkisi ne kadar büyük? Teknik ve işlevsel etkiye bakar; test eden belirler.
- **Öncelik (priority):** ne kadar çabuk düzeltilmeli? İş değerine, takvime ve yaygınlığa bakar; test eden önerir, ürün sahibi karar verir.

## Önem derecesi

| Derece | Ölçüt | Örnek |
| --- | --- | --- |
| S1 Kritik | Veri kaybı ya da bozulması, güvenlik ihlali, yetkisiz erişim, ana akışın tümüyle durması; geçici çözüm yok | Ödeme alınıyor, sipariş oluşmuyor |
| S2 Yüksek | Ana işlev hatalı ya da kullanılamıyor; geçici çözüm zahmetli ya da yalnız bir kullanıcı grubu için var | Klavye kullanıcısı formu gönderemiyor |
| S3 Orta | İşlev kısmen hatalı; makul geçici çözüm var; ikincil akış etkileniyor | Filtre sıfırlanınca sıralama da sıfırlanıyor |
| S4 Düşük | Görsel ya da metinsel kusur; işlev etkilenmiyor | Düğme metninde yazım hatası |

## Öncelik

| Öncelik | Anlam |
| --- | --- |
| P1 | Hemen; sürümü durdurur |
| P2 | Bu sürümde düzeltilmeli |
| P3 | Planlanan bir sonraki sürümde |
| P4 | Fırsat olduğunda; birikime alınır |

## Öncelik önerirken bakılanlar

1. Etkilenen kullanıcı oranı (herkes / bir rol / bir tarayıcı / tek köşe durumu)
2. Sıklık (her denemede / belirli koşulda / nadiren)
3. İş etkisi (gelir, yasal yükümlülük, itibar, destek yükü)
4. Geçici çözümün varlığı ve maliyeti
5. Sürüm takvimi ve düzeltmenin gerileme riski

## İkisinin ayrıştığı durumlar

| Önem | Öncelik | Örnek |
| --- | --- | --- |
| S4 | P1 | Ana sayfada şirket adı yanlış yazılmış |
| S1 | P3 | Yalnız desteği biten bir tarayıcıda oluşan çökme |
| S2 | P2 | Dışa aktarma dosyası Türkçe karakterleri bozuyor |

## Kurallar

- Derece, kanıtlanan etkiye göre verilir; olası en kötü senaryoya göre değil. Daha kötü etki olasılığı "Risk" notu olarak ayrıca yazılır.
- Güvenlik ve veri bütünlüğü kusurları S2'nin altına inmez.
- WCAG 2.2 A düzeyi ihlali, bir kullanıcı grubunu ana akıştan tümüyle alıkoyuyorsa en az S2'dir.
- Derece ve öncelik için birer tümcelik gerekçe yazılır; gerekçesiz derece geçersizdir.
- Aynı kök nedenden doğan belirtiler tek kusurda toplanır; derece en ağır belirtiye göre verilir.
