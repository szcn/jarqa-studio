---
name: requirement-analysis
description: Ham gereksinimleri, kullanıcı hikâyelerini ve iş kurallarını test edilebilir, numaralı gereksinimlere dönüştürür; belirsizlik, çelişki, eksik durum ve bağımlılıkları ortaya çıkarır. Test tasarımına başlamadan önce gereksinim metni belirsiz, dağınık ya da doğrulanamaz olduğunda kullanılır.
metadata:
  studio-title: Requirement Analysis
  studio-version: 1.0.1
  studio-author: JARQA Studio
  studio-domain: qa-general
  studio-tags: "gereksinim, belirsizlik, test edilebilirlik, bağımlılık, kullanıcı hikâyesi"
  studio-task-types: "requirement_analysis, test_plan_generation"
  studio-supported-agents: "requirement-analyst, qa-orchestrator, business-domain-expert"
  studio-required-capabilities: "requirement_analysis, risk_analysis"
---

# Requirement Analysis

## Amaç

Gereksinim metnini, her biri tek bir doğrulanabilir davranışı anlatan numaralı gereksinimlere ayırır ve test edilemeyenleri, neden test edilemediğiyle birlikte işaretler. Çıktısı, kabul ölçütü ve senaryo çalışmalarının test temelidir.

## Ne zaman kullanılır

- Gereksinim serbest metin, toplantı notu ya da tek tümcelik kullanıcı hikâyesi olarak gelmişse.
- Metinde "hızlı", "kullanıcı dostu", "uygun şekilde", "gerektiğinde" gibi ölçülemeyen ifadeler varsa.
- Farklı kaynaklar (belge, tasarım, API sözleşmesi) aynı davranışı farklı anlatıyorsa.
- Kullanılmaz: kabul ölçütleri zaten numaralı ve ölçülebilirse; doğrudan `acceptance-criteria-coverage` uygulanır.

## Girdiler

- Gereksinim kaynağı: belge, kullanıcı hikâyesi, iş kuralı listesi, ekran tasarımı açıklaması, API sözleşmesi.
- Varsa: alan sözlüğü, roller ve yetkiler, mevcut sistem davranışı.

## Ön koşullar

- Kaynak metnin kendisi elde olmalı; "hatırlanan" gereksinim analiz edilmez, kullanıcıdan metin istenir.
- Kaynağın sürümü ya da tarihi biliniyor olmalı; bilinmiyorsa çıktıya "kaynak sürümü bilinmiyor" notu düşülür.

## İş akışı

1. **Kaynakları kaydet** (zorunlu) — Her kaynağa kısa bir kimlik ver (`K1`, `K2`) ve adını, sürümünü, tarihini yaz. Sonraki her gereksinim satırı bir kaynak kimliğine dayanır.
2. **Atomik gereksinimlere ayır** (zorunlu) — Metni, her biri tek davranış anlatan tümcelere böl ve `REQ-1`, `REQ-2` diye numarala.
   - "ve", "ayrıca", "aynı zamanda" ile bağlanan davranışlar ayrı gereksinimdir.
   - Her gereksinim "aktör + koşul + eylem + gözlemlenebilir sonuç" yapısına getirilir.
   - Kaynaktaki özgün tümce yanında tutulur; yeniden yazım anlamı değiştirmemelidir.
3. **Türünü belirle** — Her gereksinimi işaretle: işlevsel, iş kuralı, veri, arayüz, yetki, işlevsel olmayan (başarım, güvenlik, erişilebilirlik, uyumluluk).
4. **Kalite denetiminden geçir** (zorunlu) — Her gereksinimi [gereksinim kalite denetim listesi](references/requirement-quality-checklist.md) ile sına ve `testable: evet/hayır` kararını ver.
   - "Hayır" kararının nedeni ve test edilebilir olması için sorulacak soru yazılır.
5. **Eksik durumları ara** (zorunlu) — Her gereksinim için yazılmamış olanı sor: hata durumu, boş durum, sınır, yetkisiz kullanıcı, eşzamanlı kullanım, iptal ve geri alma, zaman aşımı, yeniden deneme.
   - Bulunan her boşluk "Eksik durum" olarak listelenir; ajan boşluğu kendi tahminiyle doldurmaz.
6. **Çelişkileri ve bağımlılıkları çıkar** — Birbirini dışlayan gereksinimleri ve bir gereksinimin dayandığı başka gereksinim, sistem, veri ya da yapılandırmayı listele.
7. **Riskleri not et** — Belirsizliği, karmaşıklığı ya da etkisi yüksek gereksinimleri işaretle; puanlama gerekiyorsa `risk-based-testing` uygulanır.
8. **Soruları öncelikle ve sor** (zorunlu) — Açık soruları "yanıt gelmeden test tasarlanamaz" ve "varsayımla ilerlenebilir" diye ikiye ayır. İlk gruptakiler kullanıcıya en çok altı soruluk tek bir turda sorulur.

## Karar noktaları

- Eğer bir gereksinim ölçülemeyen bir nitelik içeriyorsa ("hızlı açılır"), gereksinim `testable: hayır` işaretlenir ve ölçüt önerisi soruya dönüştürülür ("Hangi koşulda, kaç saniye içinde?"). Ajan eşik değeri kendisi uydurmaz.
- Eğer iki kaynak çelişiyorsa, ikisi de alıntılanır, hangisinin geçerli olduğu sorulur; yanıt gelene kadar ilgili gereksinim "çelişkili" durumunda kalır.
- Eğer kullanıcı yanıt veremiyor ve iş beklemiyorsa, en olası yorum "Varsayım" olarak yazılır, varsayımın yanlış çıkması durumunda etkilenecek gereksinimler listelenir.
- Eğer bir gereksinim çözüm dayatıyorsa ("açılır liste kullanılacak") ve arkasındaki ihtiyaç belli değilse, ihtiyaç ayrıca sorulur; gereksinim olduğu gibi korunur.
- Eğer gereksinimlerin yarısından fazlası test edilemez çıkıyorsa, senaryo tasarımına geçilmesi önerilmez; önce gereksinim sahibiyle netleştirme istenir.
- Eğer güvenlik ya da kişisel veriyle ilgili bir gereksinim hiç yoksa ama özellik kimlik, ödeme ya da kişisel veri işliyorsa, bu "eksik gereksinim alanı" olarak raporlanır.

## Kurallar

- Kaynakta olmayan gereksinim eklenmez. Ajanın gerekli gördüğü davranış "Öneri" başlığında, gereksinimlerden ayrı yazılır.
- Yeniden yazılan her gereksinim özgün tümcesine geri izlenebilir.
- "Sistem", "kullanıcı" gibi genel aktörler somut role çevrilir (misafir, kayıtlı üye, yönetici); rol belli değilse sorulur.
- Olumsuz gereksinimler ("sistem çökmemeli") gözlemlenebilir olumlu davranışa çevrilir ya da test edilemez işaretlenir.
- Soru sayısı sınırlıdır: yanıtı senaryoyu değiştirmeyecek soru sorulmaz.

## Kalite kapıları

- Her gereksinim tek davranış içeriyor; içinde birden çok doğrulanabilir sonuç olan gereksinim sayısı 0.
- Her gereksinimin kaynak kimliği ve `testable` kararı var.
- Test edilemez her gereksinimin nedeni ve sorusu yazılmış.
- Ölçülemeyen ifade içeren ve `testable: evet` işaretli gereksinim sayısı 0.
- Her gereksinim için eksik durum taraması yapılmış; "eksik durum yok" sonucu da açıkça yazılmış.

## Kanıt gereksinimleri

- Her gereksinim satırında kaynak kimliği ve özgün metin alıntısı bulunur.
- Çelişki bildiriminde çelişen iki metin de alıntılanır.
- Kullanıcının sözlü verdiği netleştirmeler "kullanıcı beyanı (tarih)" olarak kaydedilir; belge kaynağıyla karıştırılmaz.

## Çıktılar

- **Kaynaklar:** kimlik, ad, sürüm ya da tarih.
- **Gereksinim tablosu:** kimlik, gereksinim (yeniden yazılmış), özgün metin, tür, kaynak, test edilebilir mi, belirsizlik ya da soru.
- **Eksik durumlar:** ilgili gereksinim, eksik olan, neden önemli.
- **Çelişkiler:** gereksinim çifti, alıntılar.
- **Bağımlılıklar:** gereksinim, neye bağlı, bağımlılığın durumu.
- **Varsayımlar:** varsayım, yanlış çıkarsa etkilenen gereksinimler.
- **Açık sorular:** engelleyici olanlar önce.
- **Riskler:** gereksinim, risk, düzey; puanlama ölçeği için [risk matrisi](references/risk-matrix.md).

## Referanslar

- [Gereksinim kalite denetim listesi](references/requirement-quality-checklist.md)
- [Risk matrisi](references/risk-matrix.md)
