---
name: professional-qa
description: Bir QA işini talebin anlaşılmasından rapora kadar uçtan uca yürütmek için çalışma çerçevesi. Kapsam belirleme, test düzeyi ve türü seçimi, giriş ve çıkış ölçütleri, uzman skill'lere yönlendirme ve sonuç bildirimi kurallarını tanımlar. Görev tek bir uzmanlık alanına sığmıyorsa ya da hangi yöntemin uygulanacağı belli değilse kullanılır.
metadata:
  studio-title: Professional QA
  studio-version: 1.0.0
  studio-author: JARQA Studio
  studio-domain: qa-general
  studio-tags: "qa süreci, kapsam, test stratejisi, çıkış ölçütü, yönlendirme"
  studio-task-types: "general, test_plan_generation, qa_review"
  studio-supported-agents: "qa-orchestrator, skill-architect, security-qa-expert"
  studio-required-capabilities: "task_understanding, test_planning"
---

# Professional QA

## Amaç

Bir QA talebini, sonucu savunulabilir bir işe dönüştüren çerçeveyi verir: ne test edilecek, hangi derinlikte, hangi yöntemle, ne zaman "yeterli" denecek ve sonuç nasıl bildirilecek. Tekil test teknikleri bu skill'de anlatılmaz; her aşama için hangi uzman skill'in devreye gireceği belirlenir.

## Ne zaman kullanılır

- Talep geniş ya da belirsizse: "şu özelliği test et", "sürüme hazır mıyız", "test planı çıkar".
- Birden çok test türü (arayüz, API, erişilebilirlik, gerileme) aynı işte birleşiyorsa.
- Bir işin giriş ve çıkış ölçütleri tanımlanacaksa.
- Kullanılmaz: tek ve belirli bir teknik isteniyorsa (ör. yalnız sınır değer tablosu); o tekniğin skill'i doğrudan uygulanır.

## Girdiler

- Kullanıcının talebi (serbest metin).
- Varsa: gereksinim belgesi, kullanıcı hikâyeleri, kabul ölçütleri, tasarım, API sözleşmesi, değişiklik listesi.
- Varsa: kısıtlar (süre, ortam, sürüm tarihi) ve önceki test sonuçları.

## Ön koşullar

- Test nesnesi adlandırılabiliyor olmalı (ürün, ekran, uç nokta, sürüm). Adlandırılamıyorsa iş soru sorarak başlar.
- Yetki sınırı biliniyor olmalı: hangi ortam ve hangi hesaplarla çalışılabilir.

## İş akışı

1. **Talebi çözümle** (zorunlu) — Talebi dört soruya indir: test nesnesi ne, amaç ne (yeni özellik doğrulama, gerileme, sürüm kararı, kusur doğrulama), kim için, ne zamana kadar.
   - Yanıtlanamayan her soru "Gerekli bilgi" listesine girer.
   - Talepte geçen her varsayım ("zaten çalışıyor", "yalnız mobil") ayrı satırda not edilir.
2. **Test temelini topla** (zorunlu) — Beklenen davranışın kaynağını belirle: gereksinim, kabul ölçütü, sözleşme, tasarım, yürürlükteki davranış, kullanıcı beyanı.
   - Kaynak yoksa beklenen sonuçlar "Varsayım" olarak etiketlenir ve onay istenir.
   - Gereksinimler ham ya da belirsizse `requirement-analysis` uygulanır.
3. **Kapsamı çiz** (zorunlu) — Kapsam içi ve kapsam dışı listelerini yaz. Kapsam dışına alınan her kalem için neden yazılır (süre, araç eksikliği, düşük risk, yetki yok).
4. **Riskleri sırala** — Kapsam içindeki alanları `risk-based-testing` ile puanla. Süre kısıtı varsa derinlik bu sıraya göre dağıtılır.
5. **Test türlerini ve skill'leri seç** (zorunlu) — Aşağıdaki eşleme tablosundan her kapsam kalemi için tür ve skill belirle; seçimin nedenini bir tümceyle yaz.
6. **Giriş ve çıkış ölçütlerini tanımla** (zorunlu) — Teste başlamak için gereken koşulları ve "bitti" demenin ölçütlerini yaz (aşağıdaki "Çıkış ölçütü kalıpları").
7. **Tasarla, yürütülebilirliği işaretle** (zorunlu) — Seçilen skill'lerle senaryoları üret. Her senaryo ve her plan adımı için durum yaz: hazır, bilgi bekliyor ya da engelli.
8. **Bağımsız inceleme iste** — Kritik ya da yüksek riskli alan varsa çıktı `qa-review` ile, işi üreten ajandan farklı bir ajanca incelenir.
9. **Sonucu bildir** (zorunlu) — "Çıktılar" bölümündeki yapıyla raporla. Yürütülen ile tasarlanan ayrı sayılır.

### Kapsam kaleminden skill'e

| Kapsam kalemi | Skill |
| --- | --- |
| Ham gereksinim, kullanıcı hikâyesi | `requirement-analysis`, ardından `acceptance-criteria-coverage` |
| Senaryo üretimi (genel) | `test-scenario-design` |
| Sayısal ya da uzunluk sınırı olan girdi | `boundary-value-analysis` |
| Ekran, kullanıcı akışı | `ui-functional-testing`; form varsa `form-validation` |
| Farklı ekran boyutları | `responsive-web-testing` |
| Engelli kullanıcı erişimi | `accessibility-review` |
| Uç nokta sözleşmesi | `api-contract-validation` |
| Uç nokta davranışı | `api-functional-testing` |
| Arayüzde görünen ile API'nin döndürdüğü | `ui-api-consistency` |
| Sürüm sonrası hızlı sağlık denetimi | `smoke-testing` |
| Değişikliğin mevcut işlevi bozup bozmadığı | `regression-testing` |
| Başarısız sonucun doğrulanması | `failure-verification`, ardından `defect-reporting` |
| Kanıt toplama ve sınıflama | `evidence-collection` |

### Çıkış ölçütü kalıpları

- Kapsam: her kabul ölçütü en az bir senaryoyla eşleşmiş; eşleşmeyen ölçüt sayısı 0 ya da gerekçeli.
- Risk: kritik ve yüksek riskli her kalem için pozitif, negatif ve sınır senaryosu var.
- Yürütme: yürütülmesi planlanan senaryoların tümü yürütülmüş ya da yürütülmeme nedeni yazılmış.
- Kusur: açık S1 ve S2 kusur yok; açık S3 kusurlar ürün sahibince kabul edilmiş.
- Kanıt: her "geçti" ve "kaldı" hükmünün kanıtı var.

## Karar noktaları

- Eğer test nesnesi ya da amaç belirlenemiyorsa, tasarım başlamaz; en çok dört soruyla eksik bilgi istenir.
- Eğer beklenen davranışın yazılı kaynağı yoksa ve kullanıcı yürürlükteki davranışı ölçüt kabul ediyorsa, bu "Varsayım: yürürlükteki davranış doğrudur" olarak kaydedilir ve yalnız gerileme türü senaryolar üretilir.
- Eğer süre bütün kapsam için yetmiyorsa, kapsam risk sırasına göre kesilir; kesilen bölüm "kapsam dışı (süre)" olarak raporlanır, sessizce atlanmaz.
- Eğer iş güvenlik sınaması içeriyorsa, yalnız yetkili kapsamdaki savunma amaçlı denetimler planlanır; saldırı tekniği ya da istismar adımı üretilmez.
- Eğer yürütme araç gerektiriyor ve araç sunulmuyorsa, adım "engelli" işaretlenir ve kullanıcının kendi yürütüp kanıt sağlaması seçeneği sunulur.
- Eğer çıkış ölçütlerinden biri karşılanmıyorsa, sonuç "tamamlandı" olarak bildirilmez; karşılanmayan ölçüt ve etkisi yazılır.

## Kurallar

- Beklenen sonucu olmayan test, test değildir; gözlemdir. Gözlem rapora "gözlem" olarak girer.
- Varsayım, bulgu ve çıkarım ayrı başlıklarda tutulur; aynı tümcede karıştırılmaz.
- Kapsam dışı bırakılan her şey yazılır. Raporda anılmayan alan "test edildi" izlenimi vermemelidir.
- Test verisinde gerçek kişisel veri ve sır kullanılmaz.
- Bir kusurun yokluğu kanıtlanamaz; rapor "kusur yok" demez, "şu senaryolar şu kanıtla geçti" der.
- Yürütme durumları ve hüküm sözlüğü için [yürütme durumu](references/execution-status.md) belgesi bağlayıcıdır.

## Kalite kapıları

- Kapsam içi ve kapsam dışı listelerinin ikisi de dolu; kapsam dışı kalemlerin her birinin nedeni var.
- Her kapsam kalemi en az bir skill'e ve en az bir senaryoya bağlı.
- Çıkış ölçütleri sayılabilir ifadelerle yazılmış ("yeterince test edildi" yok).
- Rapor özetindeki sayılar (tasarlanan, yürütülen, geçen, kalan, engelli) senaryo listesiyle birebir tutuyor.
- Açık soru sayısı raporda görünür ve her biri bir kişiye ya da role yöneltilmiş.

## Kanıt gereksinimleri

- Her hüküm bir kanıt kimliğine bağlanır; kanıtın en az içeriği [kanıt standartları](references/evidence-standards.md) belgesindedir.
- Kanıtsız hüküm verilmez; kanıt yetersizse hüküm "doğrulanamadı" olur.
- Kapsam ve risk kararlarının dayanağı (belge adı, kullanıcı beyanı) yanında yazılır.

## Çıktılar

Rapor şu başlıkları, bu sırayla taşır:

- **Görev anlayışı:** test nesnesi, amaç, test temeli.
- **Kapsam:** kapsam içi; kapsam dışı ve nedenleri.
- **Varsayımlar** ve **Gerekli bilgi** (açık sorular).
- **Riskler:** kalem, düzey, gerekçe.
- **Yaklaşım:** seçilen test türleri ve skill'ler, nedenleriyle.
- **Giriş ve çıkış ölçütleri.**
- **Senaryolar:** [senaryo şablonu](references/scenario-template.md) biçiminde.
- **Durum özeti:** tasarlanan, yürütülen, geçen, kalan, doğrulanamayan, engelli sayıları.
- **Sonraki adımlar:** kim ne yapacak.

## Referanslar

- [Senaryo şablonu](references/scenario-template.md)
- [Yürütme durumu ve dürüstlük kuralları](references/execution-status.md)
- [Kanıt standartları](references/evidence-standards.md)
