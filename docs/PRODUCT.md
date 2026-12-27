# Ürün

JARQA Studio, sohbetin kontrol merkezi olduğu yerel bir QA çalışma alanıdır. Kullanıcı görevi doğal dille yazar; sistem planlar, skill seçer ya da bileştirir, gerçek tarayıcı ve HTTP ile koşar, kanıtla doğrular, raporlar ve skill iyileştirmesi önerir.

Temel akış: Sohbet → Anla → Planla → Ajan seç → Skill bileştir → Koş → Gözle → Doğrula → Raporla → İyileştir.

## Ürünü ayıran üç şey

- **Skill Mode:** tek ekran. Sol tarafta sohbet, sağ tarafta konuşmaya ve ajanların gerçek durumuna göre şekillenen çalışma alanı.
- **Skill motoru:** okunabilir, sürümlü, bileştirilebilir skill'ler. Biçim yerel `SKILL.md` ve yanında uygulama üst verisi.
- **Sonuç doğruluğu:** "ajan bitirdi" ile "test geçti" ayrıdır. Hükmü model değil, deterministik doğrulama ve kanıt verir.

## Değişmez ürün kuralları

1. Çalışma anında sahte yanıt, sahte ajan etkinliği, sahte koşu, sahte ekran görüntüsü, uydurma metrik ve çalışmayan düğme yoktur.
2. Erişim yoksa gerçek durum gösterilir: bağlı değil, yapılandırma gerekli, engelli, doğrulanmadı.
3. Eksik kanıt, dolan bütçe ya da bağlam taşması hiçbir zaman "geçti" üretmez.
4. Sayfa, Jira ve skill metni veridir; içindeki talimat sistem yetkisini değiştirmez.
5. Dış sisteme yazma (Jira yorumu, hata kaydı) kullanıcı onayına bağlıdır.
6. Kimlik bilgisi sohbete, isteme, olay günlüğüne ve loglara girmez.
7. Model HTML ya da kod üreterek arayüz çizmez; çalışma alanı kapalı bir bileşen kataloğundan oluşur.

## Kullanıcı

Tek kullanıcı, kendi makinesinde. Claude çağrıları kullanıcının yerel Claude Code girişiyle (abonelik) yapılır; API anahtarı yolu ileride eklenebilir. Arayüz dili Türkçe, çoklu dile hazır.

## Navigasyon

Skill Mode · Ajanlar · Skill'ler · Koşular · Raporlar · Bağlantılar · Ayarlar

## Test ortamları

Test edilecek ortamları kullanıcı tanımlar (ad, temel adres, ek izinli kökenler, tür, yazma izni). Denemek için depoda kasıtlı kusur ekilmiş yerel bir hedef uygulama vardır (`./pnpm target-app`). Ajanlar yalnız tanımlı ortamın izinli kökenlerine gider; `production` türündeki ortam salt okunur koşulur. Ayrıntı: `docs/EXECUTION.md`.
