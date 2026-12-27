---
name: failure-verification
description: Başarısız görünen bir test sonucunun gerçek bir ürün kusuru olup olmadığını, kusur olarak bildirilmeden önce doğrular. Yeniden üretme, yalıtma, ortam, test verisi, test hatası ve kararsızlık olasılıklarını eleme ve en küçük yeniden üretim adımlarını çıkarma protokolünü tanımlar. Bir senaryo kaldığında, beklenmeyen bir davranış gözlendiğinde ya da kullanıcı bir hata bildirdiğinde kullanılır.
metadata:
  studio-title: Failure Verification
  studio-version: 1.0.0
  studio-author: JARQA Studio
  studio-domain: qa-general
  studio-tags: "başarısızlık doğrulama, yeniden üretme, yalıtma, kararsız test, sahte pozitif, kök neden"
  studio-task-types: "evidence_analysis, qa_review, ui_test, api_test"
  studio-supported-agents: "evidence-report-analyst, ui-test-expert, api-test-expert, qa-reviewer"
  studio-required-capabilities: "evidence_analysis"
---

# Failure Verification

## Amaç

"Kaldı" sonucunu altı olası açıklamadan birine indirger: ürün kusuru, test hatası, test verisi sorunu, ortam sorunu, kararsızlık ya da gereksinim belirsizliği. Yalnız diğer beşi elendikten ve davranış yeniden üretildikten sonra "doğrulanmış kusur" denir.

## Ne zaman kullanılır

- Bir senaryo beklenen sonucu vermediğinde, kusur kaydı açılmadan önce.
- Aynı senaryo bazen geçip bazen kaldığında.
- Kullanıcı "şurası çalışmıyor" dediğinde ve elde yalnız tek bir gözlem olduğunda.
- Kullanılmaz: doğrulanmış kusurun kaydını yazmak için (`defect-reporting`).

## Girdiler

- Başarısız senaryo: adımlar, test verisi, beklenen sonuç ve dayandığı kaynak.
- Gözlenen sonuç ve eldeki kanıt (ekran görüntüsü, yanıt, log).
- Ortam, sürüm, zaman, kullanılan hesap.
- Varsa: senaryonun geçmiş sonuçları, son değişiklikler.

## Ön koşullar

- Beklenen sonuç ile gözlenen sonuç ayrı ayrı yazılabiliyor olmalı. Yazılamıyorsa elde bir başarısızlık değil, bir izlenim vardır; önce o netleştirilir.
- Yeniden üretim için ortama ve aynı veri durumuna erişim gerekir; erişim yoksa bu, sonuca "doğrulanamadı" olarak yansır.

## İş akışı

1. **Gözlemi sabitle** (zorunlu) — Beklenen, gözlenen ve aradaki farkı birer tümceyle yaz. İlk gözlemin kanıtını, ortam ve sürüm bilgisini kaydet. Yorum ekleme ("giriş bozuk" değil, "5. adımda 200 beklenirken 500 döndü").
2. **Beklenen sonucu sorgula** (zorunlu) — Beklenen sonucun kaynağına dön: gereksinim hâlâ geçerli mi, senaryo güncel mi, kaynak bu davranışı gerçekten söylüyor mu? Kaynak belirsizse ya da değişmişse sınıf "gereksinim belirsizliği" ya da "test hatası"dır ve protokol burada biter.
3. **Yeniden üret** (zorunlu) — Aynı adımları, aynı veriyle, aynı ortamda en az 3 kez yinele ve her denemenin sonucunu kaydet.
   - 3/3 aynı başarısızlık → belirlenimci; 4. adıma geç.
   - 1/3 ya da 2/3 → aralıklı; deneme sayısı 10'a çıkarılır, oran kaydedilir ve [kararsızlık belirtileri](references/flake-signals.md) uygulanır.
   - 0/3 → yeniden üretilemedi; ilk gözlemin koşulları (zaman, veri durumu, eşzamanlı işler) araştırılır.
4. **Test hatasını ele** (zorunlu) — Adımların doğru uygulandığını ve senaryonun kendisinin hatalı olmadığını denetle: yanlış öğe ya da uç nokta, eskimiş seçici, zamanlama varsayımı, yanlış doğrulama, önceki adımdan kalan durum. Senaryoyu elle ya da farklı bir yoldan (arayüz yerine API, farklı istemci) yinele.
5. **Test verisini ele** (zorunlu) — Verinin ön koşulu karşıladığını doğrula: hesap etkin mi, yetkisi doğru mu, kayıt beklenen durumda mı, veri başka testçe değiştirilmiş mi, benzersizlik çakışması var mı. Taze oluşturulmuş veriyle yinele.
6. **Ortamı ele** (zorunlu) — Sürümün beklenen sürüm olduğunu, bağımlı servislerin ayakta olduğunu, yapılandırma ve özellik bayraklarının doğru olduğunu, ortamın o sırada dağıtım ya da bakımda olmadığını doğrula. Olanak varsa ikinci bir ortamda ya da tarayıcıda yinele.
7. **Yalıt ve küçült** — Başarısızlığı tetikleyen en küçük koşulu bul: adımları tek tek çıkar, veriyi sadeleştir, değişkenleri teker teker değiştir (rol, tarayıcı, veri değeri, sıra). Kusurun görüldüğü ve görülmediği sınırı belirle (ör. "yalnız ad 50 karakteri aşınca").
8. **Karşılaştırma temelini bul** — Aynı senaryo önceki sürümde geçiyor muydu? Geçiyorduysa gerileme; hangi sürümde bozulduğu biliniyorsa yazılır. Benzer alanlarda aynı belirti var mı diye bakılır (kapsamı belirlemek için).
9. **Sınıflandır ve sonucu yaz** (zorunlu) — Aşağıdaki sınıflardan birini, dayandığı adım ve kanıtla birlikte ver. Yalnız "doğrulanmış kusur" sınıfı `defect-reporting`e gider.

### Sonuç sınıfları

| Sınıf | Koşul | Sonraki adım |
| --- | --- | --- |
| Doğrulanmış kusur | Yeniden üretildi (3/3 ya da ölçülmüş oranla); 2, 4, 5, 6. adımlar elendi | `defect-reporting` |
| Aralıklı kusur | Oranla yeniden üretiliyor; ürün kaynaklı olduğuna dair kanıt var (yarış durumu, önbellek) | `defect-reporting`, oran ve koşullarla |
| Test hatası | Senaryo, doğrulama ya da otomasyon hatalı | Senaryoyu düzelt; önceki "kaldı" hükmünü geri al |
| Test verisi sorunu | Veri ön koşulu karşılamıyor | Veriyi düzelt, yeniden yürüt |
| Ortam sorunu | Sürüm, bağımlılık ya da yapılandırma kaynaklı | Ortam sahibine bildir; ürün hakkında hüküm yok |
| Gereksinim belirsizliği | Beklenen sonucun dayanağı yok ya da çelişkili | Gereksinim sahibine soru |
| Doğrulanamadı | Yeniden üretilemedi ya da eleme adımları yapılamadı | Eksik bilgi ve yapılamayan adımlar yazılır; izlemeye alınır |

## Karar noktaları

- Eğer başarısızlık veri kaybı, yetkisiz erişim ya da para hatası içeriyorsa, ilk gözlem doğrulama bitmeden "doğrulanmamış, yüksek etki" notuyla hemen bildirilir; doğrulama paralel sürer.
- Eğer 0/3 yeniden üretiliyorsa ama ilk gözlemin kanıtı güçlüyse, sınıf "test hatası" değil "doğrulanamadı"dır; gözlem silinmez, koşullarıyla kaydedilir.
- Eğer başarısızlık yalnız otomasyonda oluyor, elle olmuyorsa, önce test hatası ve zamanlama araştırılır; ancak gerçek kullanıcının erişemeyeceği hızda oluşan yarış durumu da ürün kusuru olabilir, bu ayrıca not edilir.
- Eğer ortam sorunu kullanıcıya açıklamasız hata ya da veri bozulması olarak yansıyorsa, ortam sorunu sınıfına ek olarak "hata işleme" kusuru ayrı bir bulgu olarak değerlendirilir.
- Eğer eleme adımlarından biri yapılamıyorsa (ortama erişim yok, veri yenilenemiyor), o olasılık "elenemedi" olarak yazılır ve sınıf en çok "doğrulanamadı" ya da "olası kusur" olur.
- Eğer yürütme aracı sunulmuyorsa, ajan 3–8. adımları kendisi yapamaz: [yürütme durumu](references/execution-status.md) belgesine göre adımları kullanıcının uygulayacağı bir denetim listesi olarak verir ve yalnız kullanıcının getirdiği sonuçlarla sınıflandırma yapar.
- Eğer aynı kök nedenden doğduğu düşünülen birden çok başarısızlık varsa, her biri ayrı doğrulanır; "aynı kusur" yargısı ancak yalıtma sonucu aynı tetikleyiciyi gösterirse verilir.

## Kurallar

- Tek gözlem kusur değildir. "Doğrulanmış" sıfatı yalnız yeniden üretim sayısı ve eleme sonuçlarıyla birlikte kullanılır.
- Kök neden tahmini, gözlemden ayrı ve "olası neden" başlığıyla yazılır; kod ya da log kanıtı olmadan kesin dille yazılmaz.
- Kalan bir senaryo, geçene kadar yeniden çalıştırılıp "geçti" diye raporlanmaz; bütün denemelerin sonucu kaydedilir.
- Aralıklı başarısızlık "kararsız test" denip kapatılmaz; kaynağı (test mi, ürün mü) belirlenene kadar açık kalır.
- Önceki "kaldı" hükmü geri alınıyorsa, nedeniyle birlikte açıkça yazılır.
- Önem derecesi bu skill'de kesinleştirilmez; yalnız gözlenen etki yazılır ([önem derecesi ve öncelik](references/severity-priority.md) ölçütleri kusur kaydında uygulanır).

## Kalite kapıları

- Yeniden üretim oranı sayıyla yazılı (ör. 3/3, 4/10).
- Dört eleme (beklenen sonuç, test, veri, ortam) için ayrı ayrı sonuç var: elendi, elenemedi ya da neden bu.
- "Doğrulanmış kusur" sınıfında elenemeyen olasılık sayısı 0.
- En küçük yeniden üretim adımları özgün senaryodan kısa ya da eşit ve bağımsız yürütülebilir.
- Sonuç sınıfı tablodaki yedi sınıftan biri; sınıfsız sonuç yok.

## Kanıt gereksinimleri

- Her yeniden üretim denemesinin kaydı: zaman, sonuç, kanıt kimliği.
- Eleme adımlarının her biri için ne denetlendiği ve ne görüldüğü (ör. sürüm uç noktasının yanıtı, taze veriyle yapılan denemenin sonucu).
- Yalıtmada, kusurun görüldüğü ve görülmediği en yakın iki koşulun kanıtı.
- Kanıtın en az içeriği: [kanıt standartları](references/evidence-standards.md).

## Çıktılar

- **Gözlem:** beklenen, gözlenen, fark, ilk kanıt, ortam ve sürüm.
- **Yeniden üretim:** deneme tablosu ve oran.
- **Eleme tablosu:** olasılık (beklenen sonuç, test, veri, ortam, kararsızlık), yapılan denetim, sonuç.
- **Yalıtma:** en küçük adımlar, tetikleyen koşul, etkilenmeyen yakın koşullar.
- **Karşılaştırma temeli:** önceki sürümdeki sonuç; gerileme mi.
- **Sınıf** ve gerekçesi; **gözlenen etki**.
- **Olası neden** (varsa, yorum olarak işaretli).
- **Yapılamayan adımlar** ve nedenleri.

## Referanslar

- [Kararsızlık belirtileri ve ayırt etme](references/flake-signals.md)
- [Kanıt standartları](references/evidence-standards.md)
- [Önem derecesi ve öncelik](references/severity-priority.md)
- [Yürütme durumu ve dürüstlük kuralları](references/execution-status.md)
