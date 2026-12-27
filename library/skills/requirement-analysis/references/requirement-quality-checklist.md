# Gereksinim kalite denetim listesi

Her gereksinim aşağıdaki sekiz ölçütle sınanır. Bir ölçüt karşılanmıyorsa gereksinim o haliyle test edilemez; karşılanmayan ölçüt ve sorulacak soru yazılır.

| # | Ölçüt | Soru | Karşılanmadığının işareti |
| --- | --- | --- | --- |
| 1 | Atomik | Tek bir davranış mı anlatıyor? | "ve", "ayrıca", birden çok sonuç |
| 2 | Açık | Tek bir biçimde mi yorumlanır? | "uygun", "gerekirse", "vb.", "genellikle", edilgen ve öznesiz tümce |
| 3 | Ölçülebilir | Sonuç gözlemlenip sayılabilir mi? | "hızlı", "kolay", "güvenli", "kullanıcı dostu", "yeterli" |
| 4 | Tam | Aktör, koşul, eylem, sonuç var mı? | Kim yapıyor belli değil; hata durumu yok |
| 5 | Tutarlı | Başka gereksinimle çelişiyor mu? | Aynı alan için farklı sınır, farklı rol kuralı |
| 6 | Doğrulanabilir | Hangi kanıtla doğrulanacağı söylenebilir mi? | Sonuç yalnız sistemin içinde, gözlem yolu yok |
| 7 | Uygulanabilir | Verilen kısıtlar içinde mümkün mü? | "Her koşulda", "hiçbir zaman", "%100" |
| 8 | İzlenebilir | Kaynağı ve sahibi belli mi? | Kaynağı olmayan, "herkes bilir" türü kural |

## Belirsiz ifadeden soruya

| İfade | Sorulacak |
| --- | --- |
| "Hızlı yüklenir" | Hangi sayfa, hangi ağ ve veri koşulunda, hangi ölçüyle (ör. LCP), kaç saniye? |
| "Geçerli e-posta" | Hangi kural: biçim denetimi mi, alan adı denetimi mi, doğrulama iletisi mi? |
| "Yetkili kullanıcılar" | Hangi roller? Rol dışındaki kullanıcı ne görür: gizli mi, devre dışı mı, hata mı? |
| "Uygun hata iletisi" | Metin nedir, nerede görünür, alanla ilişkili mi, ne zaman kaybolur? |
| "Büyük dosyalar" | Üst sınır kaç bayt? Sınır aşılınca ne olur? |
| "Güvenli saklanır" | Hangi veri, hangi yöntemle (özetleme, şifreleme), kim erişebilir? |
| "Gerektiğinde bildirim gönderilir" | Hangi olaylarda, hangi kanalla, kime, ne kadar sürede? |
| "Mobil uyumlu" | Hangi en küçük genişlik, hangi yönelim, hangi tarayıcılar? |

## Eksik durum soruları

Her gereksinim için sırayla sorulur:

- Girdi boş, eksik ya da yanlış türdeyse ne olur?
- En küçük ve en büyük değer nedir; aşılırsa ne olur?
- Kullanıcının yetkisi yoksa ya da oturumu dolmuşsa ne olur?
- İşlem yarıda kesilirse (sayfa kapanır, ağ kopar) durum ne olur?
- Aynı işlem iki kez ya da iki kullanıcı tarafından aynı anda yapılırsa ne olur?
- Bağımlı sistem yanıt vermezse ne olur; kullanıcı ne görür?
- İşlem geri alınabilir mi; nasıl?
- Hiç veri yokken (ilk kullanım) ve çok veri varken ekran nasıl davranır?
- Zamanla ilgili kural var mı (son tarih, saat dilimi, yaz saati, ay sonu)?

## Yeniden yazım örneği

Özgün: "Kullanıcı sepete ürün ekleyebilmeli ve stokta yoksa uyarılmalı."

- `REQ-1`: Kayıtlı üye, stok miktarı en az 1 olan bir ürünün sayfasında "Sepete ekle"ye bastığında ürün sepete 1 adet eklenir ve sepet sayacı 1 artar.
- `REQ-2`: Stok miktarı 0 olan ürünün sayfasında "Sepete ekle" düğmesi devre dışıdır ve "Stokta yok" metni görünür.
- Açık soru: Misafir kullanıcı sepete ekleyebilir mi? Aynı ürün ikinci kez eklenirse adet mi artar, ayrı satır mı oluşur? Sepetteki adet stoku aşarsa ne olur?
