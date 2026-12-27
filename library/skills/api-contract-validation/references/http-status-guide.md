# HTTP durum kodu kılavuzu

Bir uç noktanın hangi durumda hangi kodu döndürmesi gerektiğini ve sık görülen yanlış kullanımları özetler. Sözleşme (OpenAPI, ürün belgesi) farklı bir kod tanımlıyorsa sözleşme geçerlidir; kılavuzdan sapma "gözlem" olarak not edilir, kusur sayılmaz.

## Başarı

| Kod | Kullanım | Denetim |
| --- | --- | --- |
| 200 | Okuma, güncelleme, gövde dönen işlem | Gövde şemaya uyar |
| 201 | Kaynak oluşturuldu | `Location` başlığı ya da gövdede yeni kimlik; kaynak ardından okunabilir |
| 202 | İş kabul edildi, eşzamansız işlenecek | Durum sorgulama yolu verilir |
| 204 | Başarılı, gövde yok | Gövde gerçekten boş; `Content-Length: 0` ya da başlık yok |
| 206 | Kısmi içerik | `Content-Range` doğru |

## İstemci hatası

| Kod | Kullanım | Sık yanlış |
| --- | --- | --- |
| 400 | Biçimi bozuk istek: ayrıştırılamayan JSON, yanlış tür | İş kuralı ihlali için kullanılması |
| 401 | Kimlik doğrulanmamış: belirteç yok, geçersiz, süresi dolmuş | 403 yerine kullanılması; `WWW-Authenticate` eksikliği |
| 403 | Kimlik belli, yetki yok | Kaynağın varlığını yetkisiz kişiye açıklaması (gerekirse 404) |
| 404 | Kaynak yok | Boş liste için kullanılması (boş liste 200 + `[]`) |
| 405 | Yöntem desteklenmiyor | `Allow` başlığı eksikliği |
| 409 | Durum çakışması: yinelenen benzersiz alan, eşzamanlı güncelleme | 400 ya da 500 dönmesi |
| 410 | Kaynak kalıcı olarak kaldırıldı | — |
| 412 | Ön koşul (`If-Match`) sağlanmadı | Koşulun yok sayılıp üzerine yazılması |
| 413 | Gövde çok büyük | 500 dönmesi |
| 415 | Desteklenmeyen `Content-Type` | 400 ya da 500 dönmesi |
| 422 | Biçim doğru, doğrulama ya da iş kuralı ihlali | Alan düzeyinde hata ayrıntısı verilmemesi |
| 429 | Hız sınırı aşıldı | `Retry-After` eksikliği |

## Sunucu hatası

| Kod | Kullanım | Not |
| --- | --- | --- |
| 500 | Beklenmeyen sunucu hatası | İstemci girdisiyle tetiklenebilen her 500 kusurdur |
| 502 / 503 / 504 | Bağımlılık ya da kapasite sorunu | Ortam kaynaklı olabilir; kusur demeden önce yinelenir |

## Hata gövdesi denetimi

- Biçim bütün uç noktalarda aynıdır (ör. RFC 9457 `application/problem+json`: `type`, `title`, `status`, `detail`, `instance`).
- Doğrulama hatasında alan adı ve neden makinece okunur biçimde verilir.
- Yığın izi, SQL metni, dosya yolu, iç sunucu adı, sürüm bilgisi sızmaz.
- İleti kimlik doğrulama hatalarında hesabın varlığını açığa çıkarmaz.
- Korelasyon kimliği gövdede ya da başlıkta bulunur.

## Yöntem özellikleri

| Yöntem | Güvenli | Idempotent | Denetim |
| --- | --- | --- | --- |
| GET, HEAD | Evet | Evet | Durum değiştirmez; yinelenince aynı sonuç |
| PUT | Hayır | Evet | Aynı istek iki kez gönderilince tek kaynak, aynı durum |
| DELETE | Hayır | Evet | İkinci çağrı 204 ya da 404; 500 değil |
| POST | Hayır | Hayır | Yinelenen gönderimde çift kayıt riski; `Idempotency-Key` varsa aynı yanıt döner |
| PATCH | Hayır | Tanıma bağlı | Kısmi güncelleme gönderilmeyen alanlara dokunmaz |

## Her 2xx'i başarı sayma

Durum kodu tek başına hüküm vermeye yetmez. 200 dönen ama gövdesinde `{"error": …}` taşıyan, ya da 201 dönüp kaynağı oluşturmayan yanıt kusurdur. Kod, gövde ve yan etki birlikte doğrulanır.
