# API denetim kataloğu

## Girdi alanı başına geçersiz sınıflar

| Sınıf | Örnek | Beklenen |
| --- | --- | --- |
| Zorunlu alan yok | alan gövdede hiç yok | 400 ya da 422; alan adı hata ayrıntısında |
| Alan `null` | `"name": null` | Alan nullable değilse ret |
| Boş değer | `""`, `[]`, `{}` | Kurala göre ret |
| Yanlış tür | sayı yerine dizge, nesne yerine dizi | 400 ya da 422 |
| Tür zorlaması | `"5"` (sayı beklenirken), `"true"` | Belgelenmiş davranış; sessiz dönüşüm tutarlı olmalı |
| `enum` dışı | bilinmeyen durum değeri | Ret |
| Aralık dışı | en az − 1, en çok + 1 | Ret |
| Uzunluk dışı | en çok + 1 karakter; çok büyük değer (ör. 1 MB dizge) | Ret; 500 ya da zaman aşımı değil |
| Biçim dışı | geçersiz e-posta, UUID, tarih | Ret |
| Bilinmeyen alan | sözleşmede olmayan ek alan | Yok sayılır ya da reddedilir; belgelenmiş olan hangisiyse |
| Salt okunur alan gönderimi | `id`, `createdAt`, `role`, `ownerId`, `price` | Yok sayılır ya da reddedilir; değer ASLA uygulanmaz |
| Yinelenen anahtar | aynı JSON anahtarı iki kez | Tutarlı davranış |
| Bozuk gövde | kapanmamış JSON | 400 |
| Kodlama | Türkçe karakter, emoji, sıfır genişlikli karakter | Kabul edilirse aynen saklanır ve döner |

Salt okunur alanların istekle değiştirilebilmesi (toplu atama) yetki kusurudur; her yazma işleminde en az bir senaryoyla sınanır.

## Yol ve sorgu parametreleri

| Durum | Beklenen |
| --- | --- |
| Var olmayan kimlik | 404 |
| Biçimi bozuk kimlik (`abc`, çok uzun, negatif) | 400 ya da 404; 500 değil |
| Silinmiş kaynağın kimliği | 404 ya da 410 |
| Bilinmeyen sorgu parametresi | Yok sayılır ya da 400; belgelenmiş olan |
| Aynı parametre iki kez | Tutarlı davranış |
| Sondaki eğik çizgi, büyük-küçük harf farkı | Tutarlı davranış |

## Kimlik doğrulama

| Durum | Beklenen |
| --- | --- |
| `Authorization` başlığı yok | 401 |
| Şema yanlış, belirteç boş ya da bozuk | 401 |
| Süresi dolmuş belirteç | 401 |
| İptal edilmiş belirteç (çıkış ya da parola değişimi sonrası) | 401 |
| Başka ortam ya da başka hedef için üretilmiş belirteç | 401 |
| Yenileme belirtecinin ikinci kullanımı | Ret |

Hata yanıtı hangi denetimin başarısız olduğunu gereğinden ayrıntılı açıklamaz.

## Yetki

| Denetim | Nasıl |
| --- | --- |
| İşlev düzeyi | Düşük yetkili rol, yüksek yetki gerektiren işlemi çağırır → 403 |
| Nesne düzeyi | A kullanıcısı, B'nin kaynağının kimliğiyle okuma, güncelleme, silme dener → 403 ya da 404 |
| Alan düzeyi | Düşük yetkili rolün yanıtında yalnız görmesi gereken alanlar var |
| Liste süzme | Liste yanıtı yalnız çağıranın görebileceği kayıtları içerir; toplam sayı da öyle |
| Kiracı yalıtımı | Bir kiracının kimliği, başka kiracının kaynağına hiçbir yoldan erişmez |
| Dolaylı erişim | Alt kaynak yolu (`/users/{b}/orders`) ve filtre parametresi (`?userId=b`) üzerinden de aynı kural geçerli |

Bütün yetki senaryoları test için ayrılmış iki ayrı hesapla, yetkili ortamda tasarlanır.

## Idempotency ve yineleme

| Durum | Beklenen |
| --- | --- |
| Aynı PUT iki kez | Aynı son durum, tek kaynak |
| Aynı DELETE iki kez | İkincisi 204 ya da 404 |
| Aynı POST iki kez, anahtar yok | Belgelenmiş davranış; çift kayıt riskse bulgu |
| Aynı `Idempotency-Key`, aynı gövde | İlk yanıtın aynısı; tek yan etki |
| Aynı anahtar, farklı gövde | 409 ya da 422 |
| Zaman aşımından sonra yeniden deneme | Tek yan etki |

## Eşzamanlılık

| Durum | Beklenen |
| --- | --- |
| İki istemci aynı kaynağı okur, sırayla günceller | İkincisi eski sürümle 409 ya da 412; sessiz üzerine yazma yok |
| Sınırlı kaynağa eşzamanlı talep (son stok, tek kullanımlık kupon) | Yalnız biri başarılı |
| Güncelleme sırasında silme | Tutarlı son durum; yetim kayıt yok |

## Sayfalama, sıralama, filtre

| Denetim | Beklenen |
| --- | --- |
| Varsayılan sayfa boyutu | Belgelenmiş değer |
| `limit` = 0, negatif, en büyük + 1, sayı olmayan | 400 ya da belgelenmiş sınırlama |
| Son sayfadan sonraki sayfa | 200 ve boş liste |
| Sayfalar birleştirildiğinde | Her kayıt tam bir kez; toplam sayı ile eşit |
| Sayfalar arasında kayıt eklenir ya da silinir | İmleçli sayfalamada atlama ve yineleme yok; ofsetlide belgelenmiş davranış |
| Eşit sıralama değerleri | İkincil anahtarla kararlı sıra |
| Bilinmeyen sıralama alanı | 400 |
| Türkçe sıralama | Kural buysa ç, ğ, ı, ö, ş, ü alfabedeki yerinde |
| Birleşik filtre | Koşulların kesişimi; sonuçsuzda 200 ve boş liste |

## Yanıt denetimi

- Gövdedeki her değer, gönderilen ya da ön koşulda hazırlanan veriyle karşılaştırılır; yalnız alanın varlığına bakılmaz.
- Sunucunun ürettiği alanlar (kimlik, zaman damgası) biçim ve mantık açısından denetlenir (`updatedAt ≥ createdAt`).
- Tarihler saat dilimi bilgisi taşır; para değerleri kayan noktalı sayı yuvarlama hatası içermez.
- Yanıt, çağıranın görmemesi gereken alan içermez (parola özeti, iç notlar, başkasının kişisel verisi).
- Önbellek başlıkları kişiye özel yanıtlarda paylaşılan önbelleğe izin vermez.
