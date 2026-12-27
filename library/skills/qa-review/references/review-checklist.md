# İnceleme denetim listesi

Her madde için sonuç: karşılandı, karşılanmadı (bulgu kimliğiyle) ya da uygulanamaz.

## Her çıktı türü için ortak

- [ ] Çıktının neyi kapsadığı ve neyi kapsamadığı yazılı.
- [ ] Varsayımlar ayrı bir başlıkta ve her biri etiketli.
- [ ] Açık sorular listelenmiş ve kime yöneltildiği belli.
- [ ] Tasarlanan, yürütülen ve doğrulanan ayrı sayılmış.
- [ ] Özet ile ayrıntı arasında sayısal tutarsızlık yok.
- [ ] Kimlikler benzersiz ve atıflar var olan kimliklere gidiyor.
- [ ] Sır ya da gerçek kişi verisi içermiyor.
- [ ] Sunulmayan bir araçla yapılmış gibi görünen iş yok.

## Gereksinim analizi

- [ ] Her gereksinim tek davranış içeriyor ve kaynağına izlenebiliyor.
- [ ] Ölçülemeyen ifadeler ("hızlı", "uygun") test edilemez olarak işaretlenmiş ya da ölçüte bağlanmış.
- [ ] Hata, boş, sınır, yetkisiz ve eşzamanlı durumlar için eksik durum taraması yapılmış.
- [ ] Çelişen gereksinimler iki alıntıyla gösterilmiş.
- [ ] Analizin eklediği "öneriler" gereksinimlerden ayrı tutulmuş.
- [ ] Eşik değerleri kaynaktan geliyor; analiz tarafından uydurulmamış.

## Test planı

- [ ] Görev anlayışı test nesnesini ve amacı adlandırıyor.
- [ ] Kapsam içi ve kapsam dışı ikisi de dolu; kapsam dışının nedenleri var.
- [ ] Riskler gerekçeli düzey taşıyor; test derinliği risk düzeyiyle uyumlu.
- [ ] Her gereksinim en az bir senaryoyla karşılanıyor ya da karşılanmadığı açıkça yazılı.
- [ ] Giriş ve çıkış ölçütleri sayılabilir.
- [ ] Her adım ve senaryo yürütülebilirlik durumu taşıyor (hazır, bilgi bekliyor, engelli) ve engelin nedeni yazılı.
- [ ] Seçilen ajan ve skill'ler gerekçeli; var olmayan ajan ya da skill anılmıyor.
- [ ] Kanıt gereksinimleri senaryo düzeyinde tanımlı.

## Senaryo seti

- [ ] Her senaryonun kimliği, türü, önceliği, karşıladığı ölçüt, ön koşulu, adımları ve beklenen sonucu var.
- [ ] Beklenen sonuçlar gözlemlenebilir; "düzgün çalışır" türü ifade yok.
- [ ] Test verisi somut.
- [ ] Negatif senaryolarda tek geçersiz girdi var.
- [ ] Kural içeren her ölçüt için negatif senaryo, sınır içeren her ölçüt için sınır senaryosu var.
- [ ] Senaryolar birbirinden bağımsız ya da bağımlılık ön koşulda yazılı.
- [ ] Aynı koşulu aynı değerle sınayan yinelenen senaryo yok.
- [ ] Beklenen sonucun kaynağı var ya da "Varsayım" etiketli.

## Kusur kaydı

- [ ] Tek kusur anlatıyor.
- [ ] Başlık koşulu ve gerçekleşeni söylüyor.
- [ ] Adımlar ön koşuldan başlıyor, somut değer içeriyor, gözlem adımında bitiyor.
- [ ] Beklenen (kaynağıyla) ve gerçekleşen ayrı; gerçekleşende yorum yok.
- [ ] Ortam, sürüm ve yeniden üretim oranı yazılı.
- [ ] Önem derecesi ve öncelik ayrı ve gerekçeli; derece kanıtlanan etkiye dayanıyor.
- [ ] En az bir kanıt bağlı ve kusurun gözlendiği adımı gösteriyor.
- [ ] Kusur doğrulanmış; doğrulanmamışsa öyle etiketli.

## Test raporu

- [ ] Rapor bir sürüme ve ortama bağlı.
- [ ] Senaryo sayıları durum başına verilmiş: tasarlandı, yürütüldü, geçti, kaldı, doğrulanamadı, yürütülmedi, engelli.
- [ ] Her "geçti" ve "kaldı" hükmünün kanıt kimliği var.
- [ ] Yürütülmeyen senaryoların nedeni yazılı.
- [ ] Açık kusurlar önem derecesiyle listelenmiş.
- [ ] Sonuç tümcesi (ör. "sürüme hazır") çıkış ölçütlerine dayanıyor ve her ölçütün durumu gösterilmiş.
- [ ] Artık riskler ve test edilmeyen alanlar yazılı.
- [ ] Kullanıcının sağladığı kanıt ile ajanın topladığı kanıt ayrı etiketli.

## Skill ya da ajan tanımı

- [ ] Amaç tek ve başka bir tanımla örtüşmüyor.
- [ ] İş akışı adımları uygulanabilir eylemler; her adımın çıktısı belli.
- [ ] Karar noktaları koşul ve sonuç içeriyor.
- [ ] Kalite kapıları ölçülebilir.
- [ ] Çıktı yapısı tanımlı.
- [ ] Tanım, sunulmayan araçla iş yapılmasını istemiyor ya da o adımları "yürütme bekliyor" olarak işaretliyor.
- [ ] Biçim doğrulamasında hata yok.

## Eksik senaryo taraması

Her özellik için şu soruların her biri sorulur; karşılığı olmayan her soru bir eksik senaryo adayıdır.

| Boyut | Soru |
| --- | --- |
| Negatif | Her kuralın ihlal edildiği durum sınanıyor mu? |
| Sınır | Her sayısal, uzunluk ve tarih sınırının iki yanı sınanıyor mu? |
| Boş ve ilk kullanım | Hiç veri yokken davranış sınanıyor mu? |
| Hacim | Çok veriyle (sayfalama, uzun liste, büyük dosya) davranış sınanıyor mu? |
| Rol ve yetki | Her rol için izinli ve izinsiz durum sınanıyor mu? Başkasının verisine erişim sınanıyor mu? |
| Durum geçişi | Geçersiz geçişler (iptal edilmişi ödeme, tamamlanmışı düzenleme) sınanıyor mu? |
| Yineleme | Çift gönderim, yenileme, geri tuşu sınanıyor mu? |
| Eşzamanlılık | İki kullanıcının ya da iki sekmenin aynı kaydı değiştirmesi sınanıyor mu? |
| Kesinti | İşlem ortasında ağ kopması, oturum dolması, sayfadan ayrılma sınanıyor mu? |
| Bağımlılık hatası | Bağımlı servis yanıt vermediğinde kullanıcının gördüğü sınanıyor mu? |
| Hata kurtarma | Hatadan sonra kullanıcının devam edebildiği ve verinin tutarlı kaldığı sınanıyor mu? |
| Yerelleştirme | Türkçe karakter, tarih, sayı ve para biçimi sınanıyor mu? |
| Zaman | Saat dilimi, gün dönümü, ay sonu, süre dolması sınanıyor mu? |
| Erişilebilirlik | Ana görev klavyeyle ve yardımcı teknolojiyle tamamlanabiliyor mu? |
| Görünüm | En küçük desteklenen genişlikte ana görev tamamlanabiliyor mu? |
| Gerileme | Değişikliğin dokunduğu mevcut akışlar sınanıyor mu? |
| Kalıcılık | İşlemin sonucu yenilemeden sonra ve başka ekranda doğrulanıyor mu? |
| Veri bütünlüğü | Başarısız işlem yarım kayıt bırakıyor mu? |
