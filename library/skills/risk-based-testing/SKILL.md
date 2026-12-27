---
name: risk-based-testing
description: Ürün risklerini olasılık ve etki ölçekleriyle puanlar, test derinliğini ve sırasını bu puana göre dağıtır ve bilinçli olarak test edilmeyen alanları artık risk olarak bildirir. Süre ya da kaynak bütün kapsamı sınamaya yetmediğinde, test önceliği tartışmalı olduğunda ya da sürüm kararı için risk görünümü istendiğinde kullanılır.
metadata:
  studio-title: Risk-Based Testing
  studio-version: 1.0.1
  studio-author: JARQA Studio
  studio-domain: qa-general
  studio-tags: "risk, önceliklendirme, olasılık, etki, artık risk, test derinliği"
  studio-task-types: "test_plan_generation, requirement_analysis, qa_review"
  studio-supported-agents: "qa-orchestrator, requirement-analyst, security-qa-expert, qa-reviewer, historical-defect-analyst, impact-analysis-agent"
  studio-required-capabilities: "risk_analysis, test_planning"
---

# Risk-Based Testing

## Amaç

Test çabasını, kusurun en olası ve en pahalı olduğu yere yönlendirir. Çıktısı bir risk kütüğüdür: her risk kalemi puanlanmış, bir test derinliğine bağlanmış ve kapsanmayan bölümü artık risk olarak yazılmıştır.

## Ne zaman kullanılır

- Kapsam, eldeki süreden büyükse.
- Hangi senaryoların önce yazılacağı ya da yürütüleceği belirlenecekse.
- Sürüm kararında "neyi test etmedik ve bunun bedeli ne" sorusu yanıtlanacaksa.
- Kullanılmaz: proje riskleri (takvim, kadro) için; bu skill yalnız ürün riskini ele alır.

## Girdiler

- Kapsamdaki özellikler, gereksinimler ya da değişiklik listesi.
- Varsa: değişikliğin büyüklüğü, kusur geçmişi, kullanım sıklığı, mevcut otomatik test kapsamı, iş sahibinin öncelikleri.

## Ön koşullar

- Risk kalemleri adlandırılabilir ayrıntıda olmalı ("ödeme" değil "kart ile ödeme onayı").
- Etkiyi değerlendirebilecek iş bilgisi kullanıcıdan alınabilmeli; alınamıyorsa etki puanları "Varsayım" olarak işaretlenir.

## İş akışı

1. **Risk kalemlerini belirle** (zorunlu) — Kapsamı, her biri ayrı ayrı başarısız olabilecek kalemlere böl (özellik, akış, iş kuralı, bütünleşme noktası, veri dönüşümü). Her kaleme `R-1`, `R-2` kimliği ver ve "ne ters gidebilir" tümcesini yaz.
   - Riski "X çalışmayabilir" diye değil, sonucuyla yaz: "İndirim iki kez uygulanır ve tutar eksik tahsil edilir."
2. **Olasılığı puanla** (zorunlu) — [Risk matrisi](references/risk-matrix.md) ölçeğiyle 1–5 ver. Dayanak yazılır: değişiklik büyüklüğü, karmaşıklık, yenilik, kusur geçmişi, belirsiz gereksinim, dış bağımlılık.
3. **Etkiyi puanla** (zorunlu) — Aynı belgedeki ölçekle 1–5 ver. Dayanak yazılır: etkilenen kullanıcı oranı, veri ve para kaybı, yasal sonuç, geçici çözüm.
4. **Puanı ve düzeyi hesapla** (zorunlu) — Puan = olasılık × etki; düzey matristen okunur. Kalemleri puana göre sırala; eşit puanda etkisi yüksek olan öne alınır.
5. **Derinliği ata** (zorunlu) — Her düzey için matristeki test derinliğini uygula ve kalem başına hangi senaryo türlerinin yazılacağını listele.
6. **Sırayı belirle** — Tasarım ve yürütme sırası risk sırasıdır. Bağımlılık nedeniyle sıra bozuluyorsa (ör. giriş olmadan ödeme sınanamaz) bağımlılık yazılır.
7. **Artık riski yaz** (zorunlu) — Atanan derinliğin altında kalan ya da hiç sınanmayan her kalem için: neyin sınanmadığı, neden, kusur çıkarsa olası etki ve kimin kabul etmesi gerektiği.
8. **Yeniden değerlendir** — Kusur bulunduğunda, kapsam değiştiğinde ya da varsayım çürüdüğünde ilgili kalemlerin puanı güncellenir; önceki puan ve değişiklik nedeni korunur.

## Karar noktaları

- Eğer olasılık için hiçbir veri yoksa, puan 3 alınır, "Varsayım" işaretlenir ve hangi bilginin puanı değiştireceği yazılır.
- Eğer etki 5 ise, olasılık ne olursa olsun kalem en az bir senaryoyla kapsanır ve "Düşük" olarak sınıflanmaz.
- Eğer iki paydaş etki konusunda ayrışıyorsa, yüksek olan puan kullanılır ve ayrışma not edilir.
- Eğer bir alanda kusur kümelenmesi görülürse (aynı kalemde iki ya da daha çok doğrulanmış kusur), olasılık en az bir puan artırılır ve derinlik yeniden atanır.
- Eğer süre Kritik ve Yüksek kalemleri bile kapsamıyorsa, bu durum planın başında "engel" olarak bildirilir; derinlik sessizce düşürülmez.
- Eğer kalem "Düşük" çıkar ve test dışı bırakılırsa, karar ve gerekçesi artık risk listesine girer.

## Kurallar

- Puan gerekçesiz yazılmaz; her puanın yanında en az bir somut dayanak bulunur.
- Risk düzeyi kusurun önem derecesi değildir; risk henüz gerçekleşmemiş olasılıktır.
- Bütün kalemlere aynı puanı vermek analiz değildir: kalemlerin en az üç farklı düzeye dağılması beklenir; dağılmıyorsa ölçütler yeniden uygulanır.
- Artık risk "yok" denemez; en azından sınanmayan birleşimler ve ortamlar yazılır.
- Test derinliği puandan türetilir, uzmanın o alana ilgisinden değil.

## Kalite kapıları

- Her risk kaleminin olasılık, etki, puan, düzey ve iki puanın dayanağı yazılı.
- Kritik ve Yüksek her kalem için atanan senaryo türleri ve en az bir senaryo kimliği ya da "tasarlanacak" notu var.
- Varsayıma dayanan puanların oranı raporda verilmiş; %50'yi aşıyorsa uyarı yazılmış.
- Artık risk listesi boş değil ve her kalemin kabul edecek sahibi belirtilmiş.
- Kapsamdaki her özellik en az bir risk kalemine dahil.

## Kanıt gereksinimleri

- Olasılık dayanağı izlenebilir olmalı: değişiklik listesi, kusur kaydı, kullanıcı beyanı.
- Etki dayanağı iş sahibinin beyanına ya da belgeye bağlanır; ajanın tahmini ise "Varsayım" yazılır.
- Puan güncellemelerinde tetikleyen olay (kusur kimliği, kapsam değişikliği) belirtilir.

## Çıktılar

- **Risk kütüğü:**

  | Kimlik | Risk | Olasılık (dayanak) | Etki (dayanak) | Puan | Düzey | Test derinliği |
  | --- | --- | --- | --- | --- | --- | --- |
  | R-3 | Kupon iki kez uygulanır, tutar eksik tahsil edilir | 4 (yeni kod, çok dallı) | 5 (mali kayıp) | 20 | Kritik | pozitif, negatif, sınır, eşzamanlılık |

- **Öncelik sırası:** tasarım ve yürütme için.
- **Artık riskler:** kalem, sınanmayan, neden, olası etki, kabul edecek kişi.
- **Varsayımlar:** hangi puanlar veriye değil kabule dayanıyor.
- **Plan için risk listesi:** `high` / `medium` / `low` düzeyleriyle (matristeki dönüşüm kuralına göre).

## Referanslar

- [Risk matrisi](references/risk-matrix.md)
