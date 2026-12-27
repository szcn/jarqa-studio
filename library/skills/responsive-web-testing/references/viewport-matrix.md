# Görünüm matrisi ve olağan değerler

Projenin kendi kırılma noktaları her zaman önceliklidir. Aşağıdaki değerler, proje değerleri bilinmediğinde başlangıç için kullanılır ve "Varsayım" olarak işaretlenir.

## Olağan kırılma noktaları

| Ad | En az genişlik | Tipik yerleşim |
| --- | --- | --- |
| Dar (telefon) | 0 | Tek sütun, çekmece menü |
| Küçük | 640 px | Tek sütun, geniş kenar boşluğu |
| Orta (tablet dikey) | 768 px | İki sütun, bazı yan paneller açık |
| Geniş (tablet yatay, dizüstü) | 1024 px | Tam gezinme çubuğu, çok sütun |
| Çok geniş | 1280 px | En büyük içerik genişliği |
| En geniş | 1536 px | İçerik ortalanır, genişlemez |

## Olağan test matrisi

| Genişlik × yükseklik (CSS px) | Neden | Yönelim |
| --- | --- | --- |
| 320 × 568 | Desteklenen en küçük; WCAG 1.4.10 yeniden akış ölçüsü | Dikey |
| 360 × 800 | Yaygın Android telefon | Dikey ve yatay |
| 390 × 844 | Yaygın iPhone | Dikey ve yatay |
| 639 × 800 / 640 × 800 | "Küçük" sınırının iki yanı | Dikey |
| 767 × 1024 / 768 × 1024 | "Orta" sınırının iki yanı | Dikey |
| 834 × 1194 | Tablet tipik | Dikey ve yatay |
| 1023 × 768 / 1024 × 768 | "Geniş" sınırının iki yanı | Yatay |
| 1279 × 800 / 1280 × 800 | "Çok geniş" sınırının iki yanı | Yatay |
| 1440 × 900 | Dizüstü tipik | Yatay |
| 1920 × 1080 | Masaüstü tipik | Yatay |
| 2560 × 1440 | En geniş; içerik sınırı denetimi | Yatay |

Sınırın hangi yanında yerleşimin değiştiği, medya sorgusunun `min-width` mi `max-width` mi kullandığına bağlıdır; bu yüzden iki değer de sınanır. Ondalıklı genişlikler (ör. tarayıcı yakınlaştırmasıyla 767,5 px) iki sorgunun arasında kalabilir; `max-width: 767px` ile `min-width: 768px` birlikte kullanılıyorsa bu aralık ayrıca sınanır.

## Yüksekliğin önemli olduğu durumlar

- Yatay yönelimde telefon (ör. 844 × 390): yapışkan başlık ve alt çubuk içeriğe yer bırakıyor mu?
- Ekran klavyesi açıkken kalan yükseklik (yaklaşık yarısı): odaklanan alan görünür mü?
- Kalıcı pencereler: içerik yükseklikten uzunsa pencere içinde kayıyor mu?
- `100vh` kullanan tam ekran bölümler: mobil tarayıcının adres çubuğu açılıp kapanınca taşma oluyor mu?

## Giriş yöntemi ve ortam

| Değişken | Değerler | Denetlenen |
| --- | --- | --- |
| İşaretçi | Fare (ince), dokunma (kaba) | Hedef boyutu, üzerine gelme alternatifi |
| Cihaz piksel oranı | 1, 2, 3 | Görsel keskinliği, ince çizgi kalınlığı |
| Tarayıcı yakınlaştırması | %100, %200, %400 | Yeniden akış, içerik kaybı |
| İşletim sistemi yazı boyutu | Olağan, büyük | Metin kırpılması, sabit yükseklikli kaplar |
| Renk şeması | Açık, koyu | Kırılma noktasına özgü stillerde renk tutarlılığı |
| Azaltılmış hareket | Açık, kapalı | Çekmece ve geçiş animasyonları |

## Ölçüm yöntemleri

- **Yatay taşma:** belgenin kaydırma genişliği görünümün istemci genişliğinden büyükse taşma vardır. Taşan öğe, sağ kenarı görünüm genişliğini aşan öğeler aranarak bulunur.
- **Hedef boyutu:** öğenin sınır kutusunun genişliği ve yüksekliği CSS pikseli olarak ölçülür; 24×24'ten küçükse, merkezine yerleştirilen 24 px çaplı dairenin başka bir hedefle ya da onun dairesiyle kesişmediği denetlenir.
- **Örtüşme:** iki öğenin sınır kutuları kesişiyor ve ikisi de görünürse örtüşme vardır; kalıcı pencere ve bilinçli katmanlar hariç.
- **Kırpılma:** öğenin kaydırma genişliği ya da yüksekliği istemci boyutundan büyük ve taşma gizliyse içerik kırpılıyordur; bilinçli tek satır kısaltmada tam metne erişim yolu aranır.

## Gerçek cihaz gerektirenler

Tarayıcı öykünmesi görünüm boyutunu ve dokunma olaylarını taklit eder; şunları taklit etmez ve bunlar gerçek cihazda doğrulanmadan "geçti" sayılmaz: ekran klavyesinin yerleşime etkisi, güvenli alan girintileri, mobil tarayıcı araç çubuğunun açılıp kapanması, gerçek dokunma isabeti, işletim sistemi yazı ölçeği, başarım kaynaklı yerleşim kaymaları.
