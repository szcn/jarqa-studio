# Kanıt standartları

Kanıt, bir hükmü üçüncü bir kişinin ajanla konuşmadan doğrulayabilmesini sağlayan kayıttır. Kanıtı olmayan hüküm iddiadır.

## Kanıt türleri ve en az içerik

| Tür | En az içerik | Tek başına yeterli mi |
| --- | --- | --- |
| Ekran görüntüsü | Tam görünüm ya da ilgili bölge, URL görünür ya da ayrıca yazılı, görünüm boyutu, zaman | Görsel durum için evet; davranış sırası için hayır |
| Ekran kaydı | Tetikleyici eylemden sonuca kadar kesintisiz | Zamanlama ve geçiş hataları için evet |
| HTTP alışverişi | Yöntem, URL, istek başlıkları ve gövdesi, durum kodu, yanıt başlıkları ve gövdesi, süre | API hükmü için evet |
| HAR / ağ kaydı | İlgili isteklerin tamamı, sırasıyla | UI–API tutarlılığı için evet |
| Konsol / sunucu logu | Zaman damgalı satırlar, hatadan önceki ve sonraki bağlam, korelasyon kimliği | Kök neden ipucu; kullanıcıya görünen etki için hayır |
| DOM / erişilebilirlik ağacı kesiti | Öğe, rolü, erişilebilir adı, durumu | Erişilebilirlik hükmü için evet |
| Veri kaydı | Sorgu ve sonuç, işlem öncesi ve sonrası | Kalıcılık hükmü için evet |
| Otomatik test çıktısı | Komut, sürüm, tam çıktı, çıkış kodu | Yürütüldüğünü kanıtlar; neyi doğruladığı testin kendisinden okunur |

## Her kanıt kaydında bulunacak üst veri

- Kimlik (`EV-001`) ve bağlı olduğu senaryo ya da bulgu kimliği
- Elde edilme zamanı (saat dilimiyle) ve elde eden (ajan aracı, kullanıcı, otomasyon)
- Ortam: adres ya da ortam adı, uygulama sürümü ya da commit, tarayıcı ve sürümü ya da istemci
- Kullanılan hesap rolü ve test verisi (parola, belirteç, anahtar yazılmaz)
- Ham mı, kırpılmış ya da maskelenmiş mi; maskelendiyse ne maskelendi

## Yeterlilik ölçütleri

- **İlgililik:** kanıt hükmün konusu olan beklenen sonucu doğrudan gösterir. Sayfanın açıldığını gösteren görüntü, kaydın veritabanına yazıldığını kanıtlamaz.
- **Bütünlük:** beklenen sonucun her parçası için en az bir kanıt vardır.
- **Yeniden üretilebilirlik:** kanıt, onu üreten adımlarla birlikte verilir.
- **Güncellik:** kanıt hükmün verildiği sürüme aittir. Başka sürümden gelen kanıt "eski" olarak işaretlenir ve hükme dayanak olmaz.
- **Bağımsızlık:** "kaldı" hükmünde beklenen ile gerçekleşen yan yana gösterilir; yalnız gerçekleşen yetmez.

## Güç düzeyleri

| Düzey | Tanım | Kullanım |
| --- | --- | --- |
| Güçlü | Ham kayıt, üst verisi tam, beklenen sonuçla doğrudan eşleşiyor | Hüküm verilebilir |
| Orta | Kayıt var ama üst veri eksik ya da dolaylı gösteriyor | Hüküm "doğrulanamadı"; eksik belirtilir |
| Zayıf | Sözlü beyan, özet, kırpılmış görüntü, tarihsiz log | Hükme dayanak olmaz; yalnız ipucu |

## Gizlilik

- Parola, erişim belirteci, API anahtarı, oturum çerezi, kart numarası, kimlik numarası kanıta girmeden maskelenir (`Authorization: Bearer ***`).
- Gerçek kişilere ait veri içeren kanıt yerine test verisiyle yeniden üretim istenir.
- Maskeleme hükmü etkileyen bilgiyi silmez: belirtecin var olduğu ve türü görünür kalır, değeri görünmez.

## Çelişen kanıt

İki kanıt aynı beklenen sonuç için farklı şey gösteriyorsa hüküm "doğrulanamadı" olur. Fark önce ortam, sürüm, veri, zaman ve rol açısından karşılaştırılır; fark açıklanamıyorsa çelişki bulgu olarak ayrıca yazılır.
