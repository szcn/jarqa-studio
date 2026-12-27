# WCAG 2.2 AA hızlı başvuru

WCAG 2.2'nin A ve AA düzeyindeki, web uygulamalarında en sık ihlal edilen başarı ölçütleri. Tam liste değildir; uygunluk beyanı için ölçütlerin tamamı W3C metninden denetlenir.

## Algılanabilir

| Ölçüt | Düzey | Denetim |
| --- | --- | --- |
| 1.1.1 Metin dışı içerik | A | Anlam taşıyan görselin metin alternatifi var; süs görseli yardımcı teknolojiden gizli (`alt=""`); simge düğmenin erişilebilir adı var |
| 1.3.1 Bilgi ve ilişkiler | A | Başlıklar gerçek başlık öğesi ve sıralı; tablo başlık hücreleri işaretli; form alanı etiketiyle programatik olarak bağlı; liste gerçek liste |
| 1.3.2 Anlamlı sıra | A | DOM sırası görsel okuma sırasıyla aynı |
| 1.3.4 Yönelim | AA | İçerik dikey ve yatay yönelimde çalışır |
| 1.3.5 Girdi amacını belirleme | AA | Kişisel veri alanlarında doğru `autocomplete` değeri |
| 1.4.1 Renk kullanımı | A | Bilgi yalnız renkle verilmez (hata alanı: renk + simge ya da metin) |
| 1.4.3 Karşıtlık (en az) | AA | Metin 4,5:1; büyük metin (≥ 24 px ya da ≥ 18,66 px kalın) 3:1 |
| 1.4.4 Metni yeniden boyutlandırma | AA | %200 yakınlaştırmada içerik ve işlev kaybı yok |
| 1.4.10 Yeniden akış | AA | 320 CSS px genişlikte yatay kaydırma yok (veri tablosu, harita gibi iki boyutlu içerik hariç) |
| 1.4.11 Metin dışı karşıtlık | AA | Denetim sınırları, odak göstergesi, anlamlı grafik öğeleri 3:1 |
| 1.4.12 Metin aralığı | AA | Satır yüksekliği 1,5, paragraf aralığı 2, harf aralığı 0,12, sözcük aralığı 0,16 katına çıkarıldığında kırpılma yok |
| 1.4.13 Üzerine gelince ya da odakta içerik | AA | İpucu kapatılabilir, üzerine gelinebilir, kalıcı |

## İşletilebilir

| Ölçüt | Düzey | Denetim |
| --- | --- | --- |
| 2.1.1 Klavye | A | Her işlev yalnız klavyeyle yapılabilir |
| 2.1.2 Klavye tuzağı yok | A | Odak her bileşenden klavyeyle çıkabilir; kalıcı pencere Esc ile kapanır |
| 2.4.1 Blokları atlama | A | "İçeriğe geç" bağı ya da yer işaretleri |
| 2.4.2 Sayfa başlığı | A | `<title>` sayfayı ve durumu tanımlar |
| 2.4.3 Odak sırası | A | Sekme sırası mantıksal; pencere açılınca odak içine, kapanınca tetikleyene döner |
| 2.4.4 Bağ amacı | A | Bağ metni bağlamıyla birlikte hedefi anlatır ("tıklayın" değil) |
| 2.4.6 Başlıklar ve etiketler | AA | Başlık ve etiket içeriği tanımlar |
| 2.4.7 Odak görünür | AA | Klavye odağı her öğede görünür |
| 2.4.11 Odak örtülmez (en az) | AA | Odaklanan öğe yapışkan başlık, çerez şeridi gibi katmanlarca tümüyle örtülmez |
| 2.5.3 Addaki etiket | A | Görünen etiket metni erişilebilir adın içinde geçer |
| 2.5.7 Sürükleme hareketleri | AA | Sürükleyerek yapılan işin tek işaretçiyle yapılan bir alternatifi var |
| 2.5.8 Hedef boyutu (en az) | AA | Etkileşimli hedef en az 24×24 CSS px ya da çevresinde eşdeğer boşluk (satır içi bağ hariç) |

## Anlaşılabilir

| Ölçüt | Düzey | Denetim |
| --- | --- | --- |
| 3.1.1 Sayfanın dili | A | `<html lang>` doğru |
| 3.2.1 / 3.2.2 Odakta ve girdide | A | Odak ya da değer değişimi beklenmedik bağlam değişikliği yapmaz |
| 3.2.6 Tutarlı yardım | A | Yardım düzeneği sayfalar arasında aynı göreli konumda |
| 3.3.1 Hata belirleme | A | Hatalı alan metinle belirtilir ve hata alanla programatik olarak ilişkilidir |
| 3.3.2 Etiketler ya da yönergeler | A | Her girdi alanının görünür etiketi var; yer tutucu etiket değildir |
| 3.3.3 Hata önerisi | AA | Düzeltme biliniyorsa önerilir |
| 3.3.4 Hata önleme (yasal, mali, veri) | AA | Geri alınabilir, denetlenebilir ya da onaylanabilir |
| 3.3.7 Yinelenen giriş | A | Aynı süreçte önceden girilen bilgi yeniden istenmez ya da otomatik doldurulur |
| 3.3.8 Erişilebilir kimlik doğrulama (en az) | AA | Bilişsel işlev sınaması (parola ezberleme, bulmaca) tek yol değil; yapıştırma ve parola yöneticisi engellenmez |

## Sağlam

| Ölçüt | Düzey | Denetim |
| --- | --- | --- |
| 4.1.2 Ad, rol, değer | A | Özel bileşenin rolü, erişilebilir adı ve durumu (`aria-expanded`, `aria-checked`, `aria-selected`) programatik olarak belirlenebilir |
| 4.1.3 Durum iletileri | AA | Odak almayan durum iletisi (kaydedildi, 3 sonuç, hata) canlı bölgeyle duyurulur |

## Otomatik araçların sınırı

Otomatik tarayıcılar (axe-core ve benzerleri) ihlallerin yalnız bir bölümünü yakalar: karşıtlık, eksik ad, eksik etiket, yanlış ARIA. Klavye akışı, odak yönetimi, okuma sırası, alternatif metnin anlamlılığı, hata iletisinin anlaşılırlığı elle denetlenir. "Otomatik taramada ihlal yok" sonucu uygunluk kanıtı değildir.
