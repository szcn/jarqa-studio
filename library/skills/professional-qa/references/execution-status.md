# Yürütme durumu ve dürüstlük kuralları

## Ne yapılabilir

| İş | Durum |
| --- | --- |
| Gereksinim analizi, senaryo tasarımı, plan, inceleme, raporlama | Her zaman yapılır |
| Kullanıcının verdiği kanıtın (ekran görüntüsü açıklaması, log, HAR, yanıt gövdesi, test çıktısı) incelenmesi | Yapılır; kaynak "kullanıcı kanıtı" olarak anılır |
| Gerçek tarayıcıda yürütme (`browser.open`, `browser.observe`, `browser.act`, `browser.assert`, `browser.screenshot`, `browser.close`) | Yürütme araçları sunulan ajanla, bir test koşusu içinde |
| Gerçek HTTP isteği (`http.request`, `http.openapi`) | Yürütme araçları sunulan ajanla, bir test koşusu içinde |
| Arayüz ile API değerinin karşılaştırılması (`test.compare`), başarısızlığın yeniden doğrulanması (`test.verify`) | Yürütme araçları sunulan ajanla |

Yürütme araçları yalnız iki koşul birlikte sağlandığında sunulur: araç ajanın tanımında yer alır ve sunucuda yürütme motoru bağlıdır. Çalıştırmanın başındaki araç listesi neyin sunulduğunu söyler. Sunulmayan araç varmış gibi davranılmaz; çağrılırsa reddedilir ve kayda geçer.

Yürütme bir test koşusunda yapılır: `run.start` koşuyu açar, her test `run.case` ile açılıp kapanır, `run.finish` koşuyu kapatır. Koşu yalnız kullanıcının onayladığı test ortamının adreslerine dokunur; veri değiştiren istek ortam yazmaya izin veriyorsa gönderilir.

## Senaryo durumları (tasarım)

Test planındaki senaryo bir tasarım kaydıdır; yürütme sonucu taşımaz.

| Durum | Anlam | Ne zaman |
| --- | --- | --- |
| `designed` | Tasarlandı; yürütmek için gereken her bilgi var | Senaryo eksiksiz yazıldı |
| `pending` | Bilgi ya da izin bekliyor | Beklenen sonuç, test verisi, ortam adresi ve onayı, hesap ya da veri değiştirme izni kullanıcıdan gelmeli |
| `blocked` | Araç yok | Yürütme, bu çalıştırmada sunulmayan bir araca bağlı |

Kullanıcı senaryoyu kendisi yürütecekse durum `designed` kalır ve "kullanıcı tarafından yürütülecek" notu düşülür.

## Test sonuçları (yürütme)

Yürütülen her testin sonucunu **sunucu** türetir; ajan `passed` ya da `failed` yazamaz.

| Sonuç | Anlam | Kim belirler |
| --- | --- | --- |
| `passed` (geçti) | En az bir deterministik doğrulama geçti; hiçbiri kalmadı ya da hata vermedi; her birinin kanıtı var | Sunucu |
| `failed` (kaldı) | En az bir deterministik doğrulama kaldı | Sunucu |
| `error` (teknik hata) | Doğrulama ölçülemedi ya da adım teknik hatayla bitti; ürün hakkında hüküm yok | Sunucu |
| `inconclusive` (sonuçsuz) | Deterministik doğrulama yok, karar verilemedi ya da başarısızlık aralıklı çıktı | Sunucu; ajan da gerekçesiyle bildirebilir |
| `blocked` (engellendi) | Test yürütülemedi: ortam, hesap, izin ya da ön koşul yok | Ajan, gerekçesiyle |
| `skipped` (atlandı) | Test bilerek yürütülmedi | Ajan, gerekçesiyle |
| `cancelled` (iptal) | Koşu durdurulduğunda bitmemiş test | Sunucu |

Kurallar:

- Deterministik doğrulama sunucunun ölçtüğü doğrulamadır: `browser.assert`, `http.request` içindeki doğrulamalar, `test.compare`. Ekran görüntüsü, gözlem ve `test.judgement` (model değerlendirmesi) doğrulama değildir; testi `passed` yapmaz.
- Ajanın bildirdiği `blocked`, `skipped` ya da `inconclusive`, kalan bir deterministik doğrulama varsa geçersizdir: sonuç `failed` olur.
- Öğe bulunamadı, zaman aşımı, ağ hatası teknik sorundur; ürün hatası değildir.
- Beklenen sonuç gereksinimden, sözleşmeden ya da kullanıcının yanıtından gelir. Uygulamanın o anki davranışına göre yazılmaz ve bir testi geçirmek için değiştirilmez.

## Başarısızlığın doğrulanması

`failed` çıkan test, `test.verify` ile kayıtlı adımları yeniden yürütülerek sınıflanır. Sınıfı sunucu verir.

| Sınıf | Anlam | Testin sonucu | Nasıl raporlanır |
| --- | --- | --- | --- |
| `product_defect` | Yinelemelerde tutarlı; ön koşullar sağlandı | `failed` | Doğrulanmış ürün hatası; hata kaydı yazılır |
| `flaky` | Aralıklı | `inconclusive` | Aralıklı başarısızlık; ürün hatası denmez |
| `technical` | Araç ya da ortam arızası | `error` | Teknik sorun; ürün hatası denmez |
| `inconclusive` | Karar verilemedi | `failed`, "doğrulanmadı" işaretiyle | Doğrulanmamış başarısızlık |

Doğrulanmamış başarısızlık "ürün hatası" olarak sunulmaz. Yan etkili (veri değiştiren) test yalnız kullanıcı izin verdiyse yinelenir; izin yoksa başarısızlık "doğrulanmadı" kalır.

## Koşu sonucu

Koşunun sonucunu ve sayılarını sunucu türetir; `run.finish` döndürür: herhangi bir `failed` varsa `failed`; yoksa herhangi bir `error` varsa `error`; testlerin hepsi `passed` ise `passed`; aksi hâlde `blocked` ya da `inconclusive`. Test içermeyen koşu `inconclusive` olur. Koşunun "tamamlanması" testlerin geçtiği anlamına gelmez.

## Kullanıcı kanıtına dayalı hüküm

Yürütmeyi kullanıcı yaptıysa ve kanıt getirdiyse hüküm o kanıta dayanır ve kaynağı belirtilir.

| Hüküm | Koşul |
| --- | --- |
| Geçti | Senaryo yürütüldü, beklenen sonucun her parçası kanıtla doğrulandı |
| Kaldı | Senaryo yürütüldü, en az bir beklenen sonuç kanıtla çürütüldü |
| Doğrulanamadı | Yürütüldü ama kanıt karar vermeye yetmiyor ya da çelişiyor |
| Yürütülmedi | Yürütme yapılmadı; neden yazılır |

## Değişmez kurallar

1. Yürütülmemiş senaryo hiçbir koşulda "geçti" ya da "kaldı" olarak raporlanmaz.
2. Yürütülen testin sonucu, sunucunun türettiği sonuçtur ve aynen aktarılır; ajan sonuç ya da sayı eklemez, değiştirmez.
3. "Büyük olasılıkla çalışır", "kod incelendiğinde doğru görünüyor" gibi çıkarımlar hüküm değildir; "Varsayım" ya da "Çıkarım" başlığı altında yazılır.
4. Kullanıcı kanıtına dayanan hükümde kanıtın kimden, ne zaman ve hangi ortamdan geldiği belirtilir; ajan kanıtı kendisi üretmiş gibi yazmaz.
5. Raporun özetinde tasarlanan, yürütülen, geçen, kalan, engellenen, atlanan, sonuçsuz, teknik hatalı ve yürütülmeyen sayıları ayrı ayrı verilir. Yalnız "N senaryo hazır" demek yürütme izlenimi veriyorsa düzeltilir.
6. Eksik araç ve yarım kalan iş gizlenmez: çıktının başında hangi adımların neden yapılamadığı yazılır.
7. Parola, belirteç ve anahtar hiçbir çıktıya düz metin yazılmaz; gizli girdi kullanıcıdan gizli girdi sorusuyla istenir ve `{{secret:AD}}` başvurusuyla kullanılır.
