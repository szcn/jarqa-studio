# Kararsızlık belirtileri ve ayırt etme

Aralıklı başarısızlığın kaynağı test olabilir, ortam olabilir, ürün olabilir. "Kararsız" bir tanı değil, bir belirtidir; aşağıdaki tablolar kaynağı ayırt etmek içindir.

## Kaynağa göre belirtiler

| Kaynak | Belirti | Ayırt edici deneme |
| --- | --- | --- |
| Test: zamanlama | Sabit bekleme süreleri; yavaş makinede daha sık kalır; hata "öğe bulunamadı" ya da "henüz görünür değil" | Sabit beklemeyi koşul beklemesiyle değiştir; ağı yavaşlatarak yinele |
| Test: sıra bağımlılığı | Tek başına geçer, toplu koşuda kalır (ya da tersi) | Senaryoyu tek başına ve farklı sırayla yürüt |
| Test: paylaşılan veri | Paralel koşularda kalır; hata "zaten var", "bulunamadı", beklenmeyen sayı | Her koşuya benzersiz veri ver; tek iş parçacığıyla yinele |
| Test: zaman bağımlılığı | Gece yarısı, ay sonu, belirli saat diliminde kalır | Aynı senaryoyu sabit saatle ya da farklı saat diliminde yinele |
| Test: kırılgan doğrulama | Sıra, biçim ya da tam metin gibi ilgisiz ayrıntıya bağlı | Doğrulamayı beklenen sonucun özüne indir |
| Ortam: kaynak | Yoğun saatlerde kalır; zaman aşımı, 502, 503, 504 | Ortam ölçümlerine bak; boş saatte yinele |
| Ortam: bağımlılık | Dış servis yanıtı değişken; hata dış çağrıda | Bağımlılığın sağlık ve yanıt kaydına bak |
| Ortam: dağıtım | Başarısızlıklar bir dağıtım penceresinde kümelenmiş | Dağıtım günlüğüyle zaman damgalarını eşle |
| Ürün: yarış durumu | Hızlı art arda eylemde ya da eşzamanlı istekte kalır; sonuç bazen doğru, bazen eksik veri | İstekleri bilinçli eşzamanlı gönder; oranın arttığını gözle |
| Ürün: önbellek | İlk denemede kalır, yenileyince geçer (ya da tersi); bayat veri görünür | Önbelleği temizleyip ve temizlemeden yinele |
| Ürün: sıralanmamış sonuç | Liste sırası koşudan koşuya değişir | Sıralama parametresi olmadan yanıtları karşılaştır |
| Ürün: sızıntı ya da birikim | Uzun koşudan sonra kalır; yeniden başlatınca düzelir | Aynı işlemi çok kez yineleyip bozulma noktasını ölç |
| Ürün: veriye bağlı | Yalnız belirli kayıtlarla kalır (uzun ad, `null` alan, özel karakter) | Kalan ve geçen denemelerin verisini karşılaştır |

## Karar sırası

1. Kalan ve geçen denemeler arasındaki farkı ara: zaman, veri, sıra, eşzamanlı iş, makine. Fark bulunduysa o değişkeni sabitleyerek yinele.
2. Başarısızlık anının ürün logunda hata var mı? Ürün logunda hata varsa kaynak büyük olasılıkla ürün ya da ortamdır; yoksa testtir.
3. Elle, yavaş ve dikkatli yinelendiğinde hiç oluşmuyor mu? Oluşmuyorsa zamanlama ya da yarış durumu; gerçek kullanıcının bu hıza ulaşıp ulaşamayacağı değerlendirilir (çift tıklama, otomatik yeniden deneme, iki sekme ulaşabilir).
4. Eşzamanlılığı bilinçli artırınca oran yükseliyor mu? Yükseliyorsa ürün yarış durumu.
5. Hiçbiri ayırt etmiyorsa sınıf "doğrulanamadı"; oran, koşullar ve denenenler kaydedilir.

## Oranı bildirme

- Oran her zaman "başarısız / toplam" ve koşulla birlikte yazılır: "4/10, paralel koşuda; 0/10, tek başına".
- 10 denemede 0 başarısızlık, kusurun yokluğunu kanıtlamaz; yalnız oranın düşük olduğunu gösterir. Sonuç "10 denemede yeniden üretilemedi" diye yazılır.
- Düşük oranlı ama etkisi yüksek başarısızlık (veri bozulması, çift ödeme) oran düşük diye kapatılmaz.

## Yapılmayacaklar

- Geçene kadar yeniden çalıştırıp yalnız son sonucu raporlamak.
- Kaynak belirlenmeden senaryoyu devre dışı bırakmak ya da "kararsız" etiketiyle kalıcı olarak yok saymak.
- Bekleme süresini artırarak belirtiyi gizlemek ve bunu düzeltme saymak.
- Ortam sorunu varsayımını denetlemeden kabul etmek ("ortam yine yavaş herhalde").
