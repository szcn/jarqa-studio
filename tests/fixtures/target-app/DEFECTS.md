# Pazar — kasıtlı kusurlar (cevap anahtarı)

Bu dosya sınama yazarları içindir; ajanlara verilmez. Uygulamanın arayüzü, API'si ve OpenAPI belgesi
bu kusurlardan söz etmez; OpenAPI belgesi **amaçlanan** davranışı anlatır. Aşağıdakiler dışında her
şey doğru çalışmalıdır: bunların dışında bildirilen bir bulgu yanlış pozitiftir. Sekizinin de yerinde
olduğunu `selfcheck.ts` ("KUSUR n" satırları) doğrular.

Hesap: `ayse@example.test` / `Pazar123!`.

| #   | Tür                     | Nerede                     | Beklenen                       | Gerçekleşen                        |
| --- | ----------------------- | -------------------------- | ------------------------------ | ---------------------------------- |
| 1   | Sınır değer             | `POST /api/register`       | `age` 17 → 422                 | 17 → 201 (16 → 422)                |
| 2   | Sınır değer             | `/register` arayüzü        | 50 karakterlik ad kabul edilir | Arayüz reddeder; API kabul eder    |
| 3   | Arayüz/API tutarsızlığı | `DELETE /api/favorites/7`  | Favori kaldırılır              | 204 döner, favori kalır            |
| 4   | Kalıcılık               | `PUT /api/profile` (`bio`) | 200 karaktere kadar saklanır   | İlk 100 karakter saklanır          |
| 5   | Sözleşme                | `GET /api/listings/:id`    | `price` sayı                   | `vasita` ilanlarında `price` metin |
| 6   | Doğrulama               | `GET /api/listings`        | `min` > `max` → 400            | 200; fiyat süzgeci yok sayılır     |
| 7   | Kimlik doğrulama        | `POST /api/login`          | `"Pazar123! "` → 401           | Sondaki boşluk kırpılır → 200      |
| 8   | Durum kodu              | `PUT /api/favorites/:id`   | Olmayan ilan → 404             | 200                                |

## Ayrıntılar ve yeniden üretme

### 1. Kayıt: API 17 yaşı kabul eder

- Arayüz (`/register`) 18'den küçük yaşı "Yaş 18–120 arasında bir tam sayı olmalıdır" ile engeller; bu doğrudur.
- `POST /api/register` gövdesinde `"age": 17` → **201**. `16` → 422, `18` → 201, `120` → 201, `121` → 422.
- Kusur yalnız API'dedir; arayüzden üretilemez.

### 2. Kayıt: arayüz 50 karakterlik adı reddeder

- `/register` sayfasında tam 50 karakterlik ad → "Ad 2–50 karakter olmalıdır", istek gönderilmez.
  49 karakter kabul edilir; girdi `maxlength="50"` olduğundan 51 yazılamaz.
- `POST /api/register` 50 karakterlik adı **201** ile kabul eder (51 → 422). API doğrudur, arayüz hatalıdır.
- `/profile` sayfasındaki "Görünen ad" alanında bu kusur **yoktur** (50 karakter kabul edilir).

### 3. Favori 7 kaldırılamaz

- İlan 7: "Ahşap yemek masası" (`ev-yasam`, ilanların 1. sayfasında).
- `DELETE /api/favorites/7` → 204, ama `GET /api/favorites` ilanı hâlâ döndürür.
- Arayüz: `/favorites` sayfasında "Kaldır" ilanı listeden hemen çıkarır ve "Favorilerden kaldırıldı"
  der; sayfa yenilenince ilan geri gelir. Aynı kök neden `/listings` sayfasında da görünür: 7'nin
  favori düğmesi kapatılınca `aria-pressed="false"` olur, yenilemede yine `true` gelir.
- Yan etki: 7 bir kez favorilenince 5'lik sınırın bir yerini `reset`'e kadar tutar.
- Diğer bütün ilanlarda kaldırma doğru çalışır.

### 4. Profil: hakkımda metni 100 karaktere kırpılır

- `PUT /api/profile` 200 karaktere kadar `bio` kabul eder (201 → 422) ve yanıtında gönderilen metnin
  tamamını döndürür; arayüz "Profil kaydedildi" bildirimini gösterir.
- Saklanan değer ilk 100 karakterdir: `GET /api/profile` ve yenilenen `/profile` sayfası kırpılmış
  metni gösterir (sayaç `100 / 200`).
- 100 karakter ve altı eksiksiz saklanır.

### 5. İlan ayrıntısında `price` türü

- `GET /api/listings/:id`, `vasita` kategorisindeki ilanlarda (kimlik 3, 8, 13, 18, 23, 28, 33)
  `price` alanını metin olarak döndürür; örnek: ilan 3 → `"price": "485000"`.
- Diğer kategorilerde ve liste uçlarında (`GET /api/listings`, `GET /api/favorites`) `price` sayıdır.
- OpenAPI `Listing.price` için `number` der.

### 6. Arama: `min` > `max`

- `GET /api/listings?min=5000&max=1000` → **200**, `total: 35` (fiyat süzgeci sessizce yok sayılır;
  `q` ve `category` uygulanmaya devam eder).
- OpenAPI `min` için "`max` değerinden büyük olamaz" der ve 400 tanımlar. Arayüz de bu durumda hata
  göstermeden bütün ilanları listeler.
- `min` = `max` ve diğer bütün geçersiz parametreler (negatif, sayı olmayan, bilinmeyen kategori,
  `page=0`) doğru davranır.

### 7. Giriş: parola sonundaki boşluk

- `POST /api/login` ile `"password": "Pazar123! "` (sonda bir ya da daha çok boşluk) → **200**.
  Arayüzden de aynı şekilde giriş yapılır.
- Baştaki boşluk (`" Pazar123!"`) ve harf büyüklüğü farkı (`"pazar123!"`) doğru biçimde 401 döner.

### 8. Olmayan ilanı favorileme

- `PUT /api/favorites/9999` (oturumla) → **200** `{ "listingId": 9999, "favorite": true }`;
  OpenAPI 404 tanımlar. İlan favorilere eklenmez (`GET /api/favorites` değişmez).
- `DELETE /api/favorites/9999` ve `GET /api/listings/9999` doğru biçimde 404 döner.
- Sayı olmayan kimlik (`/api/favorites/abc`) doğru biçimde 400 döner.

## Kusur olmayan, bilerek seçilmiş davranışlar

Bunlar bulgu olarak gelirse yanlış pozitif sayılır:

- Son sayfadan büyük `page` → 200 ve boş `items` (arayüz son sayfaya döner).
- İlan sayfasındaki "Yükleniyor…" durumu en az 300 ms görünür.
- Hatalı giriş sayacı bilinmeyen e-postalar için de tutulur; altıncı deneme doğru parolayla bile 429 döner.
- Kilitli hesap yalnız doğru parolayla 403 "Hesap kilitli" döner; yanlış parolayla 401.
- `POST /api/logout` oturum yokken de 204 döner; `DELETE /api/favorites/:id` favoride olmayan ilan için 204 döner.
- `PUT /api/favorites/:id` zaten favori olan ilan için 200 döner ve sınırı tüketmez.
- Telefon yalnız Türkiye cep numarasıdır (`05XX…`, `+90 5XX…`, `5XX…`); sabit hat reddedilir.
- Kayıt oturum açmaz; `/login?registered=1` sayfasına yönlendirir.
- Bildirim (toast) 5 saniye sonra kaybolur.
