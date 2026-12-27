---
name: acceptance-criteria-coverage
description: Kabul ölçütleri ile test senaryoları arasında izlenebilirlik matrisi kurar; kapsanmayan, zayıf kapsanan ve hiçbir ölçüte bağlanmayan kalemleri ortaya çıkarır. Bir senaryo setinin kabul ölçütlerini gerçekten karşılayıp karşılamadığı ölçülecekse ya da kabul ölçütleri yazılıp senaryoya bağlanacaksa kullanılır.
metadata:
  studio-title: Acceptance Criteria Coverage
  studio-version: 1.0.1
  studio-author: JARQA Studio
  studio-domain: qa-general
  studio-tags: "kabul ölçütü, kapsam, izlenebilirlik, boşluk analizi, Given-When-Then"
  studio-task-types: "requirement_analysis, test_scenario_generation, qa_review"
  studio-supported-agents: "requirement-analyst, qa-reviewer, business-domain-expert"
  studio-required-capabilities: "acceptance_criteria, test_design"
---

# Acceptance Criteria Coverage

## Amaç

Her kabul ölçütünün hangi senaryolarla, hangi derinlikte kapsandığını gösteren bir matris üretir ve kapsam boşluklarını sayıyla bildirir. "Senaryo var" ile "ölçüt kapsanıyor" arasındaki farkı görünür kılar.

## Ne zaman kullanılır

- Senaryolar yazıldıktan sonra, plan onaya gitmeden önce.
- Kabul ölçütleri değiştiğinde mevcut senaryoların hâlâ yeterli olup olmadığını görmek için.
- Gereksinimler var ama kabul ölçütü yazılmamışsa: önce ölçütler yazılır, sonra kapsam ölçülür.
- Kullanılmaz: gereksinimlerin kendisi belirsizse; önce `requirement-analysis` uygulanır.

## Girdiler

- Numaralı gereksinimler ve varsa kabul ölçütleri.
- Senaryo listesi (her senaryonun kimliği, türü ve beklenen sonucuyla).
- Varsa: yürütme sonuçları ve risk düzeyleri.

## Ön koşullar

- Gereksinimlerin kimliği olmalı (`REQ-n`). Kimlik yoksa bu skill içinde verilir ve kullanıcıya bildirilir.
- Senaryoların beklenen sonucu yazılı olmalı; beklenen sonucu olmayan senaryo kapsam sayımına girmez.

## İş akışı

1. **Kabul ölçütlerini normalleştir** (zorunlu) — Her ölçütü `AC-<gereksinim>.<sıra>` kimliğiyle (ör. `AC-2.1`) ve "Verildiğinde (ön durum) – Olduğunda (tetikleyici) – O zaman (gözlemlenebilir sonuç)" yapısıyla yaz.
   - Bir ölçüt tek bir "O zaman" sonucu taşır; birden çok sonuç ayrı ölçütlere bölünür.
   - Ölçüt yoksa gereksinimden türetilir ve "türetilmiş, onay bekliyor" olarak işaretlenir.
2. **Her ölçüt için gereken kapsam biçimini belirle** (zorunlu) — Ölçütün yapısına bakarak en az hangi senaryo türlerinin gerektiğini yaz:
   - Koşullu kural ("ise") → koşulun doğru ve yanlış olduğu en az iki senaryo.
   - Sayısal ya da uzunluk sınırı → sınırın altı, üstü ve tam kendisi.
   - Rol ya da yetki → izinli ve izinsiz rol.
   - Durum geçişi → geçerli geçiş ve en az bir geçersiz geçiş.
   - Hata davranışı → hatayı tetikleyen en az bir senaryo.
3. **Senaryoları eşle** (zorunlu) — Her senaryoyu doğruladığı ölçütlere bağla. Bağlama, senaryonun beklenen sonucuna göre yapılır; başlığına ya da adımlarının ölçütün ekranından geçmesine göre değil.
4. **Kapsam düzeyini ver** (zorunlu) — Her ölçüt için düzey ata:
   - **Tam:** 2. adımda belirlenen bütün türler mevcut.
   - **Kısmi:** en az bir senaryo var, gereken türlerden biri eksik; eksik olan yazılır.
   - **Yok:** hiçbir senaryonun beklenen sonucu ölçütü doğrulamıyor.
5. **Yetim senaryoları bul** — Hiçbir ölçüte bağlanamayan senaryoları listele. Her biri için karar: eksik bir ölçüte mi işaret ediyor, gereksiz mi, keşif amaçlı mı.
6. **Boşlukları kapatacak senaryoları öner** (zorunlu) — "Yok" ve "Kısmi" düzeyindeki her ölçüt için eksik senaryoyu başlık ve beklenen sonuç düzeyinde yaz; ayrıntılı tasarım `test-scenario-design` ile yapılır.
7. **Ölçümleri hesapla** — Tasarım kapsamı = Tam düzeyindeki ölçüt sayısı / toplam ölçüt. Yürütme sonuçları varsa doğrulanmış kapsam = bütün senaryoları yürütülüp geçen ölçüt sayısı / toplam ölçüt. İkisi ayrı ayrı bildirilir.

## Karar noktaları

- Eğer bir senaryonun adımları ölçütün alanından geçiyor ama beklenen sonucu ölçütü doğrulamıyorsa, eşleme yapılmaz; "dokunuyor ama doğrulamıyor" notu düşülür.
- Eğer bir ölçüt yalnız pozitif senaryoyla kapsanıyorsa ve ölçüt bir kural ya da sınır içeriyorsa, düzey "Kısmi"dir.
- Eğer bir ölçüt test edilemez biçimde yazılmışsa, kapsam düzeyi verilmez; "ölçülemez" olarak ayrı sayılır ve gereksinim sahibine soru yazılır.
- Eğer yetim senaryo gerçek bir davranışı doğruluyorsa, eksik ölçüt önerisi yazılır; senaryo silinmesi önerilmez.
- Eğer kritik ya da yüksek riskli bir ölçütün düzeyi "Yok" ise, bu rapor özetinin ilk satırında belirtilir.
- Eğer yürütme sonucu yoksa, doğrulanmış kapsam "0 (yürütme yapılmadı)" olarak yazılır; tasarım kapsamı onun yerine kullanılmaz.

## Kurallar

- Kapsam yüzdesi tek başına bildirilmez; yanında "Yok" ve "Kısmi" ölçütlerin listesi bulunur.
- Bir senaryo birden çok ölçütü kapsayabilir; ancak bir ölçütün "Tam" sayılması için gereken her tür ayrı bir senaryoda bulunur.
- Tasarım kapsamı ile doğrulanmış kapsam aynı sayı gibi sunulmaz.
- Türetilmiş kabul ölçütleri, onaylanana kadar "türetilmiş" etiketini taşır.

## Kalite kapıları

- Her kabul ölçütünün bir kapsam düzeyi ya da "ölçülemez" kararı var; düzeysiz ölçüt sayısı 0.
- "Tam" verilen her ölçüt için gereken türlerin her birine karşılık gelen senaryo kimliği matriste görünüyor.
- Kritik ve yüksek riskli ölçütlerde "Yok" düzeyi 0 ya da her biri için önerilen senaryo yazılmış.
- Yetim senaryoların her biri için karar yazılmış.
- Matris satır sayısı kabul ölçütü sayısına eşit.

## Kanıt gereksinimleri

- Her eşlemede senaryo kimliği ve o senaryonun beklenen sonucundan ölçütü doğrulayan ifade alıntılanır.
- Doğrulanmış kapsam hesabına giren her senaryonun yürütme kanıtı kimliği verilir; kanıtı olmayan senaryo hesaba girmez.
- Türetilmiş ölçütün dayandığı gereksinim tümcesi alıntılanır.

## Çıktılar

- **Kabul ölçütleri:** kimlik, Verildiğinde – Olduğunda – O zaman, kaynak ya da "türetilmiş".
- **İzlenebilirlik matrisi:**

  | Ölçüt | Gereken türler | Senaryolar | Düzey | Eksik |
  | --- | --- | --- | --- | --- |
  | AC-2.1 | pozitif, negatif, sınır | CART-001, CART-004 | Kısmi | sınır (stok = adet) |

- **Ölçümler:** toplam ölçüt, Tam / Kısmi / Yok / ölçülemez sayıları, tasarım kapsamı, doğrulanmış kapsam.
- **Boşluklar ve önerilen senaryolar:** ölçüt, eksik tür, önerilen başlık, beklenen sonuç.
- **Yetim senaryolar** ve kararları.
- **Açık sorular.**
