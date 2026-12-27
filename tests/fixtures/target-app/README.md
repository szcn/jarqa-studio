# Pazar — denetimli hedef uygulama

Studio ajanlarının gerçek tarayıcı ve gerçek HTTP ile sınadığı küçük bir ilan sitesi ve JSON API'si.
Studio'dan bağımsızdır: `apps/` ya da `packages/` içinden hiçbir şey içe aktarmaz, yalnız Node çekirdek
modüllerini kullanır. Durum süreç belleğindedir; süreç yeniden başlayınca tohum verisine döner.

## Çalıştırma

```sh
./pnpm target-app                                  # http://127.0.0.1:8890
TARGET_APP_PORT=8893 ./pnpm target-app             # başka port (8890–8899 aralığı)
TARGET_APP_CONTROL=1 ./pnpm target-app             # /__control uçları açık
node tests/fixtures/target-app/selfcheck.ts        # öz denetim (8891 ve 8892'yi kullanır)
```

Programdan:

```ts
import { startTargetApp } from './tests/fixtures/target-app/server.ts';

const app = await startTargetApp({ port: 8890, faults: true }); // host varsayılanı 127.0.0.1
app.url; // 'http://127.0.0.1:8890'
app.reset(); // tohum durumuna dön, arızaları kaldır
await app.close(); // sunucuyu kapat ("ortam erişilemez" senaryosu)
```

## Hesaplar

| E-posta                | Parola      | Durum                                    |
| ---------------------- | ----------- | ---------------------------------------- |
| `ayse@example.test`    | `Pazar123!` | Olağan kullanıcı (Ayşe Yılmaz)           |
| `kilitli@example.test` | `Pazar123!` | Kilitli; doğru parolayla "Hesap kilitli" |

Ayşe'nin tohum profili: telefon `0532 123 45 67`, hakkımda `Merhaba, ben Ayşe.`, favorisi yok.

Giriş kuralları: e-posta büyük/küçük harf duyarsızdır. Hatalı giriş, hangi alanın yanlış olduğunu
söylemeden "E-posta ya da parola hatalı" der. Bir e-posta için art arda 5 hatalı denemeden sonra o
e-posta 60 saniye kilitlenir (sonraki denemeler 429); başarılı giriş sayacı sıfırlar.

## Tohum veri

35 ilan, kimlikleri 1–35, kimliğe göre sıralı, sayfa başına 10 (4 sayfa; son sayfada 5 ilan).
Kategoriler kimliğe göre döner: `elektronik` (1, 6, 11, …), `ev-yasam` (2, 7, 12, …),
`vasita` (3, 8, 13, …), `giyim` (4, 9, 14, …), `hobi` (5, 10, 15, …); her kategoride 7 ilan.
Fiyatlar 120–835000 TL arasındadır; 11 numaralı ilanın fiyatı kesirlidir (23999,5).
Tam liste `store.ts` içindedir.

## Sayfalar

| Yol          | İçerik                                                                                                                         |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `/`          | `/listings` sayfasına yönlendirir                                                                                              |
| `/login`     | E-posta, parola, "Beni hatırla". Başarıda `next` parametresine ya da `/listings`'e gider                                       |
| `/register`  | Ad (2–50), e-posta, parola (8–64, harf + rakam), yaş (18–120), cep telefonu (isteğe bağlı), şartlar                            |
| `/listings`  | Arama (metin, en düşük/en yüksek fiyat, kategori), "Yükleniyor…" durumu, boş durum, sayfalama, favori düğmesi (`aria-pressed`) |
| `/favorites` | Oturum sahibinin favorileri, "Kaldır" düğmesi, boş durum. En çok 5 favori                                                      |
| `/profile`   | Görünen ad, cep telefonu, hakkımda (en çok 200 karakter, canlı sayaç); kayıtta bildirim                                        |
| `/logout`    | Yalnız POST; oturumu kapatır, `/login`'e yönlendirir                                                                           |

`/favorites` ve `/profile` oturum ister; oturumsuz istek `/login?next=…` adresine yönlenir. Oturumsuz
favori tıklaması da aynı şekilde girişe götürür. 480 px ve altında gezinme "Menü" düğmesinin arkasına
katlanır. Arama ölçütleri ve sayfa numarası adres çubuğunda tutulur (`/listings?q=…&page=2`).

Erişilebilirlik: her girdinin `label`'ı vardır; alan hataları `#<alan>-error` içinde (`aria-live`),
form düzeyi hatalar `role="alert"` bölgesinde, bildirimler `role="status"` bölgesinde gösterilir.
Başlıca `data-testid` değerleri: `login-form`, `register-form`, `profile-form`, `search-form`,
`<alan>-input`, `<alan>-error`, `form-error`, `list-error`, `loading`, `results`, `results-summary`,
`empty-state`, `listing-item` (ayrıca `data-listing-id`), `favorite-toggle`, `favorite-remove`,
`favorites-list`, `pagination`, `page-prev`, `page-next`, `page-indicator`, `bio-counter`, `toast`,
`nav-toggle`, `site-nav`, `nav-user`, `logout-button`.

## API

Ayrıntılı sözleşme: `GET /api/openapi.json` (OpenAPI 3.1). Kimlik doğrulama `pazar_session` çerezi
(HttpOnly, SameSite=Lax) ya da `Authorization: Bearer <token>` ile; belirteç `POST /api/login`
yanıtında döner. Hatalar `{ "error": { "code", "message", "fields"? } }` biçimindedir.

| Uç                          | Başarı | Hatalar                 |
| --------------------------- | ------ | ----------------------- |
| `GET /api/health`           | 200    |                         |
| `POST /api/login`           | 200    | 400, 401, 403, 422, 429 |
| `POST /api/logout`          | 204    |                         |
| `GET /api/me`               | 200    | 401                     |
| `POST /api/register`        | 201    | 400, 409, 422           |
| `GET /api/listings`         | 200    | 400                     |
| `GET /api/listings/:id`     | 200    | 400, 404                |
| `GET /api/favorites`        | 200    | 401                     |
| `PUT /api/favorites/:id`    | 200    | 400, 401, 404, 409      |
| `DELETE /api/favorites/:id` | 204    | 400, 401, 404           |
| `GET /api/profile`          | 200    | 401                     |
| `PUT /api/profile`          | 200    | 400, 401, 422           |

400 bozuk JSON ya da geçersiz sorgu/yol parametresi, 422 gövde alan doğrulaması, 409 çakışma
(kayıtlı e-posta, favori sınırı) içindir. Bilinmeyen `/api` yolu 404, desteklenmeyen yöntem 405
(`Allow` başlığıyla) döner.

## Denetim uçları (yalnız sınama altyapısı)

Yalnız `faults: true` ya da `TARGET_APP_CONTROL=1` ile başlatıldığında açıktır; aksi halde 404 döner.

| Uç                      | Gövde                                                              | Etki                                      |
| ----------------------- | ------------------------------------------------------------------ | ----------------------------------------- |
| `POST /__control/reset` | yok                                                                | Tohum durumuna döner, arızaları kaldırır  |
| `POST /__control/fault` | `{ "kind": "api_timeout" \| "api_500" \| "slow", "path"?, "ms"? }` | Arıza ekler                               |
| `POST /__control/clear` | yok                                                                | Arızaları kaldırır, asılı istekleri keser |

`path` bir yol önekidir (varsayılan `/api/`); arıza bu önekle başlayan isteklere uygulanır.
`api_timeout` eşleşen isteklere hiç yanıt vermez, `api_500` 500 döndürür, `slow` yanıtı `ms`
(varsayılan 2000) kadar geciktirir. Arayüz API isteklerini 8 saniyede zaman aşımına uğratır ve ileti
gösterir.
