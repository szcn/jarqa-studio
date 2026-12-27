# Alan türü kataloğu

Her alan türü için sınanacak geçerli ve geçersiz değer sınıfları. Somut değerler, alanın belgelenmiş kısıtlarına göre üretilir; aşağıdaki sınıflar başlangıç noktasıdır, kuralın yerini tutmaz.

## Serbest metin

| Sınıf | Örnek | Beklenti |
| --- | --- | --- |
| Tipik | `Ayşe Kaya` | Kabul |
| Türkçe karakter | `Çağrı Öztürk İğdır` | Kabul; kayıtta bozulmaz |
| Baş ve son boşluk | `  Ayşe  ` | Kabul; kırpılarak kaydedilir |
| Yalnız boşluk | `   ` | Zorunluysa ret |
| En kısa, en uzun | kısıta göre | Kabul |
| Sınır dışı uzunluk | kısıt − 1, kısıt + 1 | Ret |
| Özel karakter | `O'Brien`, `Ali & Veli`, `<b>ad</b>` | Kabul ya da ret kurala göre; kabulse kaçışlı görüntülenir |
| Emoji ve birleşik karakter | `Deniz 🌊` | Kurala göre; uzunluk sayımı tutarlı |
| Çok satır | satır sonu içeren metin | Tek satır alanda ret ya da temizleme |

## E-posta

| Sınıf | Örnek | Beklenti |
| --- | --- | --- |
| Tipik | `ayse.kaya@example.com` | Kabul |
| Artı etiketi, alt alan | `ayse+test@posta.example.com` | Kabul |
| Büyük harf | `Ayse.Kaya@Example.com` | Kabul; karşılaştırma harf duyarsız |
| `@` yok, alan adı yok, kullanıcı yok | `aysekaya`, `ayse@`, `@example.com` | Ret |
| Boşluk içeren | `ayse kaya@example.com` | Ret |
| Çift nokta, baştaki nokta | `ayse..kaya@example.com` | Ret |
| Zaten kayıtlı | var olan adres | Benzersizlik kuralına göre ret; ileti hesap varlığını gereksiz açıklamaz |

## Parola

| Sınıf | Beklenti |
| --- | --- |
| Kuralı tam karşılayan en kısa | Kabul |
| Kural başına tek eksik (uzunluk, büyük harf, rakam, simge) | Ret; hangi kuralın eksik olduğu belirtilir |
| Çok uzun (ör. 128 karakter) | Kabul ya da açık üst sınır iletisi; sessiz kırpma yok |
| Boşluk ve Türkçe karakter içeren | Kurala göre; kabulse girişte de çalışır |
| Yapıştırma ve parola yöneticisi | Engellenmez |
| Yineleme alanı farklı | Ret; ileti yineleme alanında |

Alan değeri maskeli görünür; "göster" denetimi varsa çalışır; değer adres çubuğuna ve loglara yazılmaz.

## Sayı ve para

| Sınıf | Örnek | Beklenti |
| --- | --- | --- |
| Tipik, en az, en çok | kısıta göre | Kabul |
| Sınır dışı | en az − adım, en çok + adım | Ret |
| Sıfır, negatif | `0`, `-1` | Kurala göre |
| Ondalık | `10,5` ve `10.5` | Yerel biçim kuralına göre; yanlış ayraç sessizce farklı değere dönüşmez |
| Fazla ondalık basamak | `10,999` | Ret ya da belgelenmiş yuvarlama |
| Binlik ayraçlı | `1.000` | Yerel biçime göre tutarlı yorum |
| Sayı olmayan | `on`, `1e5`, `٣` | Ret |
| Baştaki sıfır | `007` | Kurala göre |

## Tarih ve saat

| Sınıf | Örnek | Beklenti |
| --- | --- | --- |
| Tipik | `19.12.2026` | Kabul |
| Var olmayan tarih | `31.04.2026`, `29.02.2027` | Ret |
| Artık yıl | `29.02.2028` | Kabul |
| Aralık dışı | en erken − 1 gün, en geç + 1 gün | Ret |
| Bitiş başlangıçtan önce | — | Ret; ileti bitiş alanında |
| Aynı gün | başlangıç = bitiş | Kurala göre |
| Elle yazılan yanlış biçim | `2026/19/12` | Ret ya da doğru ayrıştırma; sessiz yanlış tarih yok |
| Saat dilimi | gün dönümüne yakın saat | Kaydedilen ve görüntülenen gün aynı |

## Telefon

| Sınıf | Örnek | Beklenti |
| --- | --- | --- |
| Ulusal, uluslararası | `0532 000 00 00`, `+90 532 000 00 00` | Kabul; tek biçimde saklanır |
| Ayraçlı | `(532) 000-00-00` | Kurala göre |
| Eksik ya da fazla hane | — | Ret |
| Harf içeren | — | Ret |

## Seçim alanları

| Tür | Denetim |
| --- | --- |
| Açılır liste | Varsayılan "seçiniz" değeri zorunlu alanda geçerli sayılmaz; listede olmayan değer doğrudan istekle gönderilince sunucu reddeder |
| Radyo | Hiçbiri seçili değilken zorunluluk; tek seçim |
| Onay kutusu | Zorunlu onay işaretsizken gönderim engellenir; çoklu seçimde en az ve en çok sayı |
| Bağımlı liste | Üst seçim değişince alt seçim sıfırlanır; eski alt değer gönderilmez |

## Dosya yükleme

| Sınıf | Beklenti |
| --- | --- |
| İzinli tür ve boyut | Kabul |
| İzinli boyutun tam sınırı, sınır + 1 bayt | Kabul, ret |
| İzinsiz uzantı | Ret |
| Uzantısı izinli, içeriği farklı tür | Ret (içerik türü denetimi sunucuda) |
| Boş dosya (0 bayt) | Kurala göre |
| Çok uzun ve Türkçe karakterli dosya adı | Kabul; ad bozulmaz ya da güvenli biçimde yeniden adlandırılır |
| Yükleme yarıda kesilir | Yarım dosya kayda geçmez; kullanıcı bilgilendirilir |

## Arama ve filtre

| Sınıf | Beklenti |
| --- | --- |
| Boş arama | Belgelenmiş davranış (tümü ya da hiçbiri) |
| Sonuçsuz arama | Boş durum iletisi |
| Türkçe karakter ve harf duyarlılığı | `ISPARTA`, `ısparta`, `Isparta` aynı sonucu verir (kural buysa) |
| Özel karakterler | `%`, `_`, `*`, `'` hata üretmez; düz metin olarak aranır |
| Çok uzun sorgu | Belgelenmiş sınır; sunucu hatası yok |
