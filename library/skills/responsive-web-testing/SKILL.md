---
name: responsive-web-testing
description: Bir web arayüzünün farklı görünüm genişliklerinde, yönelimlerde ve giriş yöntemlerinde doğru yerleştiğini ve kullanılabildiğini sınar. Kırılma noktası sınırları, yeniden akış, taşma, dokunma hedefi boyutu, gezinme dönüşümü, ekran klavyesi ve yakınlaştırma denetimlerini kapsar. Bir ekranın mobil, tablet ve masaüstü davranışı test edilecekse kullanılır.
metadata:
  studio-title: Responsive Web Testing
  studio-version: 1.0.0
  studio-author: JARQA Studio
  studio-domain: web-ui
  studio-tags: "duyarlı tasarım, kırılma noktası, görünüm, mobil, dokunma hedefi, yeniden akış"
  studio-task-types: "ui_test, test_scenario_generation, accessibility_review"
  studio-supported-agents: "ui-test-expert"
  studio-required-capabilities: "ui_testing, responsive_review"
---

# Responsive Web Testing

## Amaç

Ekranın, desteklenen en dar genişlikten en genişe kadar içerik ve işlev kaybı olmadan çalıştığını doğrulayacak görünüm matrisini ve senaryoları üretir. Aranan şey "güzel görünüyor mu" değil, ölçülebilir kusurlardır: yatay taşma, örtüşme, kırpılma, erişilemeyen denetim, çok küçük hedef.

## Ne zaman kullanılır

- Yeni ya da değişen bir ekranın yerleşimi sınanacaksa.
- Tasarım sistemi bileşeni, ızgara ya da kırılma noktası değiştiğinde.
- Mobil kullanıcılardan yerleşim ya da kullanılabilirlik şikâyeti geldiğinde.
- Kullanılmaz: işlevin doğruluğu için (`ui-functional-testing`); bu skill aynı işlevin her genişlikte erişilebilir kaldığını sınar.

## Girdiler

- Sınanacak ekranlar ve her birindeki kritik içerik ve eylemler.
- Projenin kırılma noktaları (CSS ya da tasarım sistemi belirteçlerinden) ve desteklenen en küçük genişlik.
- Varsa: her kırılma noktası için tasarım, desteklenen tarayıcı ve cihaz listesi, kullanım istatistikleri.

## Ön koşullar

- Kırılma noktası değerleri bilinmeli. Bilinmiyorsa [görünüm matrisi](references/viewport-matrix.md) belgesindeki olağan değerler "Varsayım" olarak kullanılır.
- Her ekran için "her genişlikte erişilebilir olması gereken" içerik ve eylemler belirlenmiş olmalı.

## İş akışı

1. **Görünüm matrisini kur** (zorunlu) — Sınanacak genişlikleri seç:
   - Desteklenen en küçük genişlik (belirtilmemişse 320 CSS px).
   - Her kırılma noktası için sınırın 1 px altı ve tam sınır (ör. 767 ve 768).
   - Her aralığın içinden bir tipik genişlik (ör. 390, 834, 1440).
   - Tasarımın en geniş hedefi ve onun üstü (ör. 1920 ve 2560).
   - Mobil ve tablet genişlikleri için iki yönelim.
2. **Ekran başına kritik öğeleri belirle** (zorunlu) — Her genişlikte görünür ve kullanılabilir kalması gereken içerik ve eylemleri listele (ana eylem düğmesi, gezinme, fiyat, hata iletileri, form gönderimi). Dar görünümde bilinçli olarak gizlenen içerik ayrıca not edilir.
3. **Yerleşim denetimlerini senaryolaştır** (zorunlu) — Matristeki her genişlik için aşağıdaki "Yerleşim denetimleri"ni uygula. Aynı beklenen sonucu paylaşan genişlikler tek senaryoda birleştirilebilir; kırılma noktası sınırları birleştirilmez.
4. **Dönüşen bileşenleri sına** (zorunlu) — Genişliğe göre biçim değiştiren her bileşen için iki biçimde de işlev: gezinme çubuğu ↔ çekmece menü, tablo ↔ kart listesi ya da yatay kaydırma, yan panel ↔ alt sayfa, çok sütun ↔ tek sütun, üzerine gelince açılan ipucu ↔ dokunmayla açılan.
5. **Dokunma ve giriş yöntemini sına** (zorunlu) — Dokunmatik görünümlerde:
   - Hedef boyutu: WCAG 2.5.8 gereği en az 24×24 CSS px ya da çevresinde eşdeğer boşluk; birincil eylemler için önerilen 44×44 CSS px.
   - Yalnız üzerine gelince erişilen işlevin dokunmayla alternatifi var.
   - Sürükleme gerektiren işin tek dokunuşlu alternatifi var (2.5.7).
   - Ekran klavyesi açıldığında odaklanan alan ve gönderme düğmesi görünür kalıyor; girdi türü doğru klavyeyi açıyor (`type`, `inputmode`).
6. **Yakınlaştırma ve metin ölçeğini sına** — %200 tarayıcı yakınlaştırmasında içerik ve işlev kaybı yok (1.4.4); 320 CSS px eşdeğerinde (1280 px genişlikte %400) iki yönlü kaydırma yok (1.4.10); kullanıcının yakınlaştırması `user-scalable=no` ya da `maximum-scale` ile engellenmiyor. Ölçütler: [WCAG hızlı başvuru](references/wcag-quick-reference.md).
7. **Geçişleri sına** — Yönelim değişince ve pencere kırılma noktası üzerinden yeniden boyutlanınca: girilen veri, kaydırma konumu, açık pencere ve seçimler korunuyor; yerleşim bozuk ara durumda kalmıyor.
8. **Yürütülebilirliği işaretle** (zorunlu) — Görünüm boyutunu değiştirip ekranı gözlemlemek tarayıcı aracı gerektirir. [Yürütme durumu](references/execution-status.md) belgesine göre araç sunulmuyorsa matris ve senaryolar tasarım çıktısıdır; hiçbir genişlik "sorunsuz" olarak raporlanmaz. Kullanıcı ekran görüntüsü sağlarsa yalnız o görüntünün gösterdiği genişlik ve durum hakkında hüküm verilir.

### Yerleşim denetimleri

- Sayfa düzeyinde yatay kaydırma çubuğu yok (belge genişliği görünüm genişliğini aşmıyor).
- Hiçbir metin kırpılmıyor, kabının dışına taşmıyor ya da başka öğeyle örtüşmüyor; uzun sözcük ve uzun Türkçe ek zinciri satır kırıyor.
- 2. adımda belirlenen kritik öğelerin tümü görünür ya da tek eylemle erişilebilir.
- Yapışkan başlık, alt çubuk ve çerez şeridi içeriği ve odaklanan öğeyi tümüyle örtmüyor; birlikte görünüm yüksekliğinin makul bölümünden fazlasını kaplamıyor.
- Görseller oranını koruyor, kabından taşmıyor; yüksek yoğunluklu ekranda bulanık değil.
- Kalıcı pencere ve açılır menü görünüme sığıyor; içeriği kaydırılabiliyor; kapatma denetimi erişilebilir.
- Tablo ve kod bloğu gibi geniş içerik kendi kabında kayıyor, sayfayı genişletmiyor.
- Çentikli cihazlarda içerik güvenli alanın içinde (`safe-area-inset`).
- Okuma sırası tek sütuna inince mantıklı kalıyor (görsel sıra DOM sırasıyla aynı).
- En geniş görünümde satır uzunluğu okunabilir kalıyor; içerik sınırsız genişlemiyor.

## Karar noktaları

- Eğer proje kırılma noktalarını tanımlamamışsa, olağan değerler kullanılır ve çıktının başında "Varsayım" olarak yazılır; gerçek değerler gelince matris yeniden kurulur.
- Eğer bir içerik dar görünümde gizleniyorsa, önce bunun tasarım kararı olup olmadığı sorulur; karar değilse ve içerik kritikse kusurdur.
- Eğer ekran veri tablosu içeriyorsa, tablonun kendi içinde yatay kayması kabul edilir (1.4.10 istisnası); sayfanın kayması kabul edilmez.
- Eğer kusur yalnız tek bir genişlikte görülüyorsa, 1 px altı ve üstü de sınanır; kusurun başladığı ve bittiği genişlik aralığı raporlanır.
- Eğer gerçek cihaz yerine tarayıcı öykünmesi kullanıldıysa, bu kanıtta belirtilir; ekran klavyesi, güvenli alan ve dokunma davranışı öykünmeyle doğrulanmış sayılmaz.
- Eğer süre bütün matrise yetmiyorsa, öncelik sırası: en küçük genişlik → kırılma noktası sınırları → kullanım istatistiğinde en yaygın genişlikler → diğerleri.

## Kurallar

- Genişlikler CSS pikseli olarak ve yükseklikle birlikte yazılır (390×844); "mobil" tek başına ölçü değildir.
- Cihaz adı kullanılıyorsa yanında görünüm boyutu ve cihaz piksel oranı bulunur.
- Görsel beğeni yargısı bulgu değildir; bulgu ölçülebilir bir denetimin ihlalidir.
- Her bulguda kusurun görüldüğü tam genişlik ve yönelim yazılır.
- Tasarım olmayan genişlik için beklenen sonuç yerleşim denetimleriyle sınırlıdır; piksel düzeyinde tasarım uyumu iddia edilmez.

## Kalite kapıları

- Matris, en küçük genişliği, her kırılma noktasının iki yanını ve her aralıktan bir tipik genişliği içeriyor.
- Her (ekran, genişlik) hücresi bir senaryoya bağlı ya da gerekçeyle birleştirilmiş.
- Her dönüşen bileşen iki biçiminde de sınanıyor.
- Dokunmatik görünümlerdeki her etkileşimli öğe için hedef boyutu denetimi var.
- %200 yakınlaştırma ve 320 CSS px yeniden akış senaryoları her ekran için mevcut.

## Kanıt gereksinimleri

- Her (ekran, genişlik) için tam sayfa ekran görüntüsü; görünüm boyutu, cihaz piksel oranı, tarayıcı ve sürümü, gerçek cihaz mı öykünme mi yazılı.
- Taşma bulgusunda belge genişliği ile görünüm genişliğinin ölçülen değerleri.
- Hedef boyutu bulgusunda öğenin ölçülen boyutu ve komşu hedefe uzaklığı.
- Geçiş senaryolarında ekran kaydı.

## Çıktılar

- **Görünüm matrisi:** genişlik × yükseklik, yönelim, neden seçildi (sınır, tipik, en küçük).
- **Kritik öğe listesi:** ekran başına.
- **Dönüşen bileşenler:** bileşen, biçimler, dönüşüm genişliği.
- **Senaryolar:** [senaryo şablonu](references/scenario-template.md) biçiminde; ön koşulda görünüm boyutu ve giriş yöntemi.
- **Bulgular** (yalnız kanıt varsa): ekran, genişlik aralığı, ihlal edilen denetim, ölçülen değer, kanıt.
- **Varsayımlar:** kırılma noktaları, desteklenen en küçük genişlik.

## Referanslar

- [Görünüm matrisi ve olağan değerler](references/viewport-matrix.md)
- [WCAG 2.2 AA hızlı başvuru](references/wcag-quick-reference.md)
- [Senaryo şablonu](references/scenario-template.md)
- [Yürütme durumu ve dürüstlük kuralları](references/execution-status.md)
