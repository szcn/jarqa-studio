---
name: accessibility-review
description: Bir web ekranını ya da bileşenini WCAG 2.2 AA başarı ölçütlerine göre inceler. Klavye erişimi, odak yönetimi, erişilebilir ad ve rol, form etiketleri ve hata bildirimi, renk karşıtlığı, yeniden akış ve durum iletisi duyuruları için denetim planı ve bulgu kaydı üretir. Erişilebilirlik uygunluğu değerlendirilecekse, yeni bir bileşen yardımcı teknolojilerle kullanılabilirlik açısından gözden geçirilecekse kullanılır.
metadata:
  studio-title: Accessibility Review
  studio-version: 1.0.0
  studio-author: JARQA Studio
  studio-domain: accessibility
  studio-tags: "erişilebilirlik, wcag, klavye, ekran okuyucu, karşıtlık, aria, odak"
  studio-task-types: "accessibility_review, ui_test"
  studio-supported-agents: "ui-test-expert"
  studio-required-capabilities: "accessibility_review, ui_testing"
---

# Accessibility Review

## Amaç

Görme, işitme, hareket ve bilişsel engeli olan kullanıcıların ekrandaki her görevi tamamlayabildiğini, WCAG 2.2 A ve AA ölçütlerine bağlanmış denetimlerle sınar. Her bulgu bir başarı ölçütüne, etkilenen kullanıcı grubuna ve kanıta dayanır.

## Ne zaman kullanılır

- Yeni ya da değişen ekran, bileşen ya da akış yayımlanmadan önce.
- Özel etkileşimli bileşen (açılır liste, kalıcı pencere, sekme, tarih seçici, sürükle-bırak) geliştirildiğinde.
- Uygunluk beyanı ya da denetim öncesi durum saptaması istendiğinde.
- Kullanılmaz: yalnız görünüm boyutu davranışı için (`responsive-web-testing`); genel işlev doğruluğu için.

## Girdiler

- İncelenecek ekranlar ve her ekranda kullanıcının tamamlaması gereken görevler.
- Hedef uygunluk düzeyi (belirtilmemişse WCAG 2.2 AA).
- Varsa: ekranın HTML'i ya da bileşen kodu, tasarım (renk değerleri), otomatik tarama çıktısı, ekran görüntüleri.

## Ön koşullar

- İnceleme kapsamı ekran ve görev olarak adlandırılmış olmalı.
- Renk karşıtlığı için ön plan ve arka plan renk değerleri bilinmeli ya da ölçülebilmeli.

## İş akışı

1. **Kapsamı ve görevleri yaz** (zorunlu) — Her ekran için kullanıcı görevlerini listele (ör. "ürün ara", "adres ekle", "siparişi onayla"). Denetim sayfa öğelerine değil, görevin baştan sona tamamlanabilirliğine göre yapılır.
2. **Yapıyı ve anlamı incele** (zorunlu) — Kod ya da DOM üzerinde: sayfa başlığı ve dili (2.4.2, 3.1.1); yer işaretleri (`main`, `nav`, `header`); başlık hiyerarşisi (tek `h1`, atlanmayan düzeyler); liste ve tablo işaretlemesi (1.3.1); DOM sırası ile görsel sıra (1.3.2).
3. **Klavye erişimini sına** (zorunlu) — Her görev yalnız klavyeyle baştan sona:
   - Her etkileşimli öğeye Tab ile ulaşılıyor, Enter ya da Boşluk ile etkinleşiyor (2.1.1).
   - Sekme sırası mantıklı (2.4.3); odak her öğede görünür (2.4.7) ve yapışkan katmanlarca tümüyle örtülmüyor (2.4.11).
   - Kalıcı pencere: açılınca odak içine girer, Tab pencere içinde döner, Esc kapatır, kapanınca odak tetikleyen öğeye döner (2.1.2).
   - Özel bileşenler beklenen tuşlarla çalışır: menü ve sekmede ok tuşları, açılır listede yazarak seçim.
   - "İçeriğe geç" bağı ilk Tab durağıdır ve çalışır (2.4.1).
4. **Ad, rol ve durumu denetle** (zorunlu) — Her etkileşimli öğe için erişilebilirlik ağacındaki ad, rol ve durum (4.1.2): simge düğmenin adı var; özel bileşenin rolü doğru; `aria-expanded`, `aria-selected`, `aria-checked`, `aria-current` gerçek durumu yansıtıyor; görünen etiket erişilebilir adın içinde (2.5.3). Anlamlı görsellerin alternatif metni amacı anlatıyor, süs görselleri gizli (1.1.1).
5. **Formları ve hata bildirimini denetle** (zorunlu) — Her alanın görünür ve programatik olarak bağlı etiketi (1.3.1, 3.3.2); zorunluluk yalnız renk ya da yıldızla değil metinle belirtilmiş; hata metinle tanımlı ve alanla ilişkili (3.3.1), düzeltme önerisi var (3.3.3); hata oluşunca duyuruluyor ya da odak hataya taşınıyor (4.1.3); kişisel veri alanlarında `autocomplete` (1.3.5); kimlik doğrulamada yapıştırma engellenmiyor (3.3.8).
6. **Görsel ölçütleri ölç** (zorunlu) — Karşıtlık: metin 4,5:1, büyük metin 3:1 (1.4.3); denetim sınırı, odak göstergesi ve anlamlı simge 3:1 (1.4.11). Durumların her biri ölçülür: olağan, üzerine gelme, odak, devre dışı olmayan pasif, hata. Bilgi yalnız renkle verilmiyor (1.4.1). %200 yakınlaştırma (1.4.4), 320 CSS px yeniden akış (1.4.10), metin aralığı (1.4.12), hedef boyutu 24×24 CSS px (2.5.8).
7. **Devingen içeriği denetle** — Odak almadan değişen içerik (kaydedildi bildirimi, sonuç sayısı, yükleniyor, sepet sayacı) canlı bölgeyle duyuruluyor (4.1.3); odakta ya da girdide beklenmedik bağlam değişikliği yok (3.2.1, 3.2.2); üzerine gelince açılan içerik kapatılabilir ve kalıcı (1.4.13); hareketli içerik durdurulabilir, azaltılmış hareket tercihi gözetiliyor; zaman sınırı uzatılabilir.
8. **Bulguları sınıflandır** (zorunlu) — Her bulgu için: ihlal edilen ölçüt ve düzeyi, öğe, etkilenen kullanıcı grubu, görevi engelliyor mu, [önem derecesi](references/severity-priority.md), düzeltme önerisi. Bir görevi bir kullanıcı grubu için olanaksız kılan bulgu "engelleyici" olarak işaretlenir.
9. **Yöntemi ve sınırı bildir** (zorunlu) — Hangi denetimin nasıl yapıldığını (kod incelemesi, kullanıcı kanıtı, otomatik tarama çıktısı, yürütme) ve neyin yapılamadığını yaz. [Yürütme durumu](references/execution-status.md) belgesine göre tarayıcı aracı sunulmuyorsa 3, 6 ve 7. adımların etkileşim gerektiren denetimleri "yürütme bekliyor" olarak kalır; ajan yalnız verilen kod, işaretleme ve görüntü üzerinden saptayabildiğini raporlar.

## Karar noktaları

- Eğer yerel HTML öğesi işi görüyorsa (`button`, `a`, `select`, `dialog`), özel ARIA bileşeni yerine onun kullanılması önerilir; yanlış ARIA, ARIA'sız durumdan kötüdür.
- Eğer yalnız otomatik tarama çıktısı varsa, sonuç "otomatik denetimlerde ihlal bulunmadı" diye bildirilir; "erişilebilir" ya da "WCAG uyumlu" denmez.
- Eğer karşıtlık oranı eşiğe çok yakınsa (ör. 4,48:1), ölçülen renk değerleri ve oran yazılır; yuvarlanarak "geçti" denmez.
- Eğer bir ölçüt ekranda uygulanamıyorsa (ör. ses ve video yok), "uygulanamaz" olarak işaretlenir; "geçti" sayılmaz.
- Eğer bir bulgu görevi klavye ya da ekran okuyucu kullanıcısı için tümüyle engelliyorsa, önem derecesi en az S2'dir ve uygunluk düzeyinden bağımsız olarak listenin başına alınır.
- Eğer metin görsel içinde gömülüyse ya da arka plan görsel ya da gradyansa, karşıtlık en kötü noktadan ölçülür.
- Eğer ekran okuyucu ile sınama yapılamadıysa, ad, rol ve durum bulguları "erişilebilirlik ağacına göre" notuyla verilir; gerçek ekran okuyucu davranışı "doğrulanmadı" kalır.

## Kurallar

- Her bulgu bir WCAG başarı ölçütü numarasına bağlanır; ölçüte bağlanamayan gözlem "iyi uygulama önerisi" olarak ayrı listelenir.
- "Uyumlu" hükmü yalnız kapsamdaki bütün A ve AA ölçütleri denetlenip her biri geçti ya da uygulanamaz çıktığında verilir; aksi halde "kısmi inceleme" denir ve denetlenmeyenler listelenir.
- Yer tutucu metin, `title` özniteliği ve yalnız simge, görünür etiketin yerini tutmaz.
- Devre dışı öğeler karşıtlık ölçütünden muaftır; salt okunur ve pasif görünen ama etkin öğeler muaf değildir.
- Ölçülen değerler (oran, piksel) raporlanır; "düşük karşıtlık" gibi nitelemeler tek başına yazılmaz.

## Kalite kapıları

- Kapsamdaki her görev için klavye akışı denetimi yapılmış ya da "yürütme bekliyor" olarak işaretlenmiş.
- Her etkileşimli öğe için ad, rol ve durum denetlenmiş; denetlenmeyen öğe sayısı 0 ya da listelenmiş.
- Her bulguda ölçüt numarası, öğe, etkilenen grup, önem derecesi ve kanıt var.
- [WCAG hızlı başvuru](references/wcag-quick-reference.md) belgesindeki her ölçüt için sonuç verilmiş: geçti, kaldı, uygulanamaz ya da denetlenmedi.
- Raporda otomatik, elle ve yapılamayan denetimlerin sayısı ayrı ayrı.

## Kanıt gereksinimleri

- Ad, rol, durum ve yapı bulguları: öğenin HTML kesiti ve erişilebilirlik ağacındaki karşılığı.
- Karşıtlık: ön plan ve arka plan renk değerleri, hesaplanan oran, öğenin durumu.
- Klavye ve odak: tuş sırası ve her adımda odağın nerede olduğunu gösteren kayıt ya da görüntü dizisi.
- Duyuru: canlı bölgenin işaretlemesi ve değişen içerik; mümkünse ekran okuyucu çıktısının dökümü (ekran okuyucu ve tarayıcı sürümüyle).
- Kanıt üst verisi: [kanıt standartları](references/evidence-standards.md).

## Çıktılar

- **Kapsam ve yöntem:** ekranlar, görevler, hedef düzey, kullanılan yöntemler, yapılamayanlar.
- **Ölçüt tablosu:** ölçüt, düzey, sonuç (geçti, kaldı, uygulanamaz, denetlenmedi), bulgu kimlikleri.
- **Bulgular:**

  | Kimlik | Ölçüt | Öğe | Sorun | Etkilenen | Önem | Öneri |
  | --- | --- | --- | --- | --- | --- | --- |
  | A11Y-004 | 4.1.2 (A) | Sepet simge düğmesi | Erişilebilir ad yok; ekran okuyucu "düğme" okuyor | Ekran okuyucu kullanıcıları | S2 | `aria-label="Sepet (3 ürün)"` |

- **Engelleyici bulgular:** hangi görev, hangi kullanıcı grubu için tamamlanamıyor.
- **İyi uygulama önerileri** (ölçüt ihlali olmayanlar).
- **Sonuç tümcesi:** "kısmi inceleme" ya da "kapsamdaki ölçütlerde uygun"; hiçbir koşulda yürütülmemiş denetime dayanmaz.

## Referanslar

- [WCAG 2.2 AA hızlı başvuru](references/wcag-quick-reference.md)
- [Önem derecesi ve öncelik](references/severity-priority.md)
- [Kanıt standartları](references/evidence-standards.md)
- [Yürütme durumu ve dürüstlük kuralları](references/execution-status.md)
