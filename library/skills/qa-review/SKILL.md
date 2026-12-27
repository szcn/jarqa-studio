---
name: qa-review
description: Bir QA çıktısını (gereksinim analizi, test planı, senaryo seti, kusur kaydı ya da test raporu) onu üretenden bağımsız olarak denetler. İddiaları doğrulanmış bulgu, çıkarım ve varsayım olarak sınıflandırır, eksik senaryoları ve kapsam boşluklarını bulur, kanıt kalitesini değerlendirir ve kabul, koşullu kabul ya da ret kararı verir. Bir çalışma onaya ya da kullanıcıya gitmeden önce ikinci göz gerektiğinde kullanılır.
metadata:
  studio-title: QA Review
  studio-version: 1.0.0
  studio-author: JARQA Studio
  studio-domain: qa-general
  studio-tags: "bağımsız inceleme, denetim listesi, varsayım, bulgu, kapsam boşluğu, kanıt kalitesi"
  studio-task-types: "qa_review, skill_review, evidence_analysis"
  studio-supported-agents: "qa-reviewer"
  studio-required-capabilities: "independent_review"
---

# QA Review

## Amaç

Bir QA çıktısının söylediği her şeyin dayanağını sınar ve çıktının amacına yetip yetmediğine karar verir. İnceleme, çalışmayı yeniden yapmak değildir: neyin doğrulandığını, neyin varsayıldığını ve neyin eksik olduğunu ortaya koyar.

## Ne zaman kullanılır

- Test planı ya da senaryo seti onaya gitmeden önce.
- Test raporu "tamamlandı" ya da "sürüme hazır" sonucu taşıyorsa.
- Kritik ya da yüksek riskli bir alanın çalışması tek kişi ya da tek ajan tarafından üretilmişse.
- Kullanılmaz: çalışmanın yazarı tarafından kendi çıktısı için; bağımsızlık koşulu sağlanmaz.

## Girdiler

- İncelenecek çıktının tamamı.
- Çıktının dayandığı test temeli: gereksinimler, kabul ölçütleri, sözleşme.
- Varsa: çıktının atıf yaptığı kanıtlar, risk değerlendirmesi, çıktının amacı (kimin hangi kararı vereceği).

## Ön koşullar

- İnceleyen, çıktıyı üreten ajan ya da kişi değildir ve üretim sırasındaki konuşma geçmişine değil, yalnız çıktıya ve test temeline bakar.
- Test temeli erişilebilir olmalı. Yalnız çıktı verilmişse inceleme "iç tutarlılık incelemesi" ile sınırlı kalır ve bu sınır kararın başında yazılır.

## İş akışı

1. **Çıktının türünü ve amacını belirle** (zorunlu) — Ne inceleniyor (analiz, plan, senaryo seti, kusur kaydı, rapor) ve hangi karara dayanak olacak (tasarıma başlama, yürütmeye başlama, sürüm, kusur önceliği). Ölçütler amaca göre seçilir.
2. **İddiaları çıkar ve sınıflandır** (zorunlu) — Çıktıdaki her olgusal tümceyi ve her hükmü listele; her birine sınıf ver:
   - **Doğrulanmış bulgu:** yürütme kanıtına ya da doğrudan alıntılanan kaynağa dayanıyor; kanıt görülebiliyor.
   - **Çıkarım:** doğrulanmış bulgulardan mantıkla türetilmiş; türetme adımı gösterilebiliyor.
   - **Varsayım:** dayanağı yok ya da yalnız "olağan uygulama"; açıkça etiketlenmiş ya da etiketlenmemiş.
   - **Dayanaksız:** kanıt ya da kaynak anılmış ama bulunamıyor ya da iddiayı desteklemiyor.
3. **Etiketsiz varsayımları işaretle** (zorunlu) — Çıktıda bulgu gibi sunulan ama 2. adımda varsayım ya da dayanaksız çıkan her iddia birer inceleme bulgusudur. Özellikle aranır: yürütülmemiş senaryonun "geçti" ya da "çalışıyor" diye anılması, uydurulmuş eşik değerleri, kaynağı olmayan beklenen sonuçlar.
4. **Kapsamı denetle** (zorunlu) — Test temelindeki her gereksinim ve kabul ölçütü için çıktıda karşılık ara (ayrıntılı matris gerekiyorsa `acceptance-criteria-coverage`). Ardından [inceleme denetim listesi](references/review-checklist.md) belgesindeki "eksik senaryo taraması"nı uygula.
5. **İç tutarlılığı denetle** (zorunlu) — Özetteki sayılar ayrıntıyla tutuyor mu; aynı öğe iki yerde farklı durum ya da öncelik taşıyor mu; kapsam dışı denen alan için senaryo var mı; risk düzeyi ile test derinliği uyumlu mu; kimlikler benzersiz mi.
6. **Kanıt kalitesini değerlendir** — Atıf yapılan her kanıt için: var mı, ilgili mi, güncel mi, hükmü taşımaya yetiyor mu ([kanıt standartları](references/evidence-standards.md) güç düzeyleriyle). Kanıtın kendisi verilmemişse "görülmedi" yazılır; var sayılmaz.
7. **Türe özgü denetim listesini uygula** (zorunlu) — Çıktının türüne ait listeyi denetim listesi belgesinden uygula; her madde için sonuç: karşılandı, karşılanmadı, uygulanamaz.
8. **Bulguları derecelendir** (zorunlu) — Her inceleme bulgusuna düzey ver: **engelleyici** (düzeltilmeden çıktı amacına hizmet edemez), **önemli** (karar kalitesini düşürür), **küçük** (netlik, biçim). Her bulgu için yer, sorun, neden önemli ve somut düzeltme önerisi.
9. **Kararı ver** (zorunlu) — Kabul (engelleyici ve önemli bulgu yok), koşullu kabul (engelleyici yok; önemli bulgular listelenen koşullarla), ret (en az bir engelleyici). Karar, çıktının amacına göre gerekçelendirilir.

## Karar noktaları

- Eğer çıktı yürütülmemiş senaryoları geçmiş gibi sayıyor ya da tasarlanan ile yürütüleni tek sayıda topluyorsa, bulgu engelleyicidir ve karar rettir.
- Eğer bir "geçti" ya da "kaldı" hükmünün kanıtı yoksa ya da görülemiyorsa, hüküm "doğrulanmamış" sayılır; bu hüküm sürüm kararına dayanaksa bulgu engelleyici, değilse önemlidir.
- Eğer kritik ya da yüksek riskli bir kabul ölçütünün hiç senaryosu yoksa, bulgu engelleyicidir.
- Eğer test temeli verilmemişse, kapsam hakkında karar verilmez; karar en çok "koşullu kabul (yalnız iç tutarlılık incelendi)" olur.
- Eğer inceleyen, bir iddianın yanlış olduğundan kuşkulanıyor ama doğrulayamıyorsa, bunu "inceleyenin kuşkusu (doğrulanmadı)" olarak yazar; kendi kuşkusunu bulgu gibi sunmaz.
- Eğer çıktı kendi sınırlarını açıkça bildiriyorsa (kapsam dışı, yürütülmedi, varsayım), bunlar eksik sayılmaz; yalnız bildirilen sınırın çıktının amacıyla bağdaşıp bağdaşmadığı değerlendirilir.
- Eğer bulgu sayısı çoksa, en çok on bulgu ayrıntılı yazılır, kalanı düzeyine göre özetlenir; engelleyicilerin tümü her zaman ayrıntılı yazılır.

## Kurallar

- İnceleyen çıktıyı düzeltmez, yeniden yazmaz; bulgu ve öneri yazar. Düzeltme yazarın işidir.
- İnceleyenin kendi iddiaları da aynı kurala uyar: her inceleme bulgusu çıktıdaki bir yere ve bir ölçüte dayanır.
- "Genel olarak iyi" gibi dayanaksız övgü ya da "yetersiz" gibi dayanaksız eleştiri yazılmaz.
- Üslup ve biçim tercihleri bulgu değildir; yalnız anlaşılırlığı ya da izlenebilirliği bozuyorsa "küçük" bulgu olur.
- İnceleme, yazarın açıklamasına ya da niyetine değil, çıktının kendisine bakar: çıktıda yazmayan şey yapılmamış sayılır.
- İnceleyen yürütme yapmaz; yürütme sonucu gibi görünen hiçbir şey üretmez.

## Kalite kapıları

- Çıktıdaki hükümlerin tümü dört sınıftan birine atanmış; sınıfsız hüküm 0.
- Etiketsiz varsayım ve dayanaksız iddia sayıları raporda.
- Test temelindeki her gereksinim için "karşılığı var, kısmi, yok" sonucu verilmiş (test temeli varsa).
- Türe özgü denetim listesinin her maddesi yanıtlanmış.
- Her inceleme bulgusunda yer, ölçüt, düzey ve öneri var.
- Karar üç seçenekten biri ve gerekçesi bulgu kimliklerine atıf yapıyor.

## Kanıt gereksinimleri

- Her inceleme bulgusu çıktıdaki yeri (bölüm, senaryo kimliği, satır) alıntıyla gösterir.
- Kapsam boşluğu bulgusunda karşılıksız kalan gereksinim ya da ölçüt alıntılanır.
- Tutarsızlık bulgusunda çelişen iki yer de gösterilir.
- İnceleyenin göremediği kanıtlar "görülmedi" listesinde tek tek sayılır.

## Çıktılar

- **İnceleme kapsamı:** ne incelendi, neye karşı, neye bakılamadı.
- **Karar:** kabul / koşullu kabul / ret ve bir paragraflık gerekçe.
- **İddia sınıflandırması:** doğrulanmış bulgu, çıkarım, etiketli varsayım, etiketsiz varsayım, dayanaksız sayıları; son iki sınıfın tam listesi.
- **İnceleme bulguları:**

  | Kimlik | Düzey | Yer | Sorun | Ölçüt | Öneri |
  | --- | --- | --- | --- | --- | --- |
  | RV-01 | Engelleyici | Özet, 2. satır | "42 senaryo geçti" deniyor; yürütme kanıtı yok, senaryoların durumu `designed` | Yürütülmemiş senaryo geçti sayılmaz | Özeti "42 senaryo tasarlandı, 0 yürütüldü" olarak düzelt |

- **Eksik senaryolar:** gereksinim ya da risk, eksik olan, önerilen senaryo başlığı.
- **Kanıt değerlendirmesi:** hüküm, kanıt, güç düzeyi ya da "görülmedi".
- **Kabul koşulları** (koşullu kabulde): hangi bulgular kapanınca kabul olur.

## Referanslar

- [İnceleme denetim listesi](references/review-checklist.md)
- [Kanıt standartları](references/evidence-standards.md)
