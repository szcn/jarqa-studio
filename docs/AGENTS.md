# Ajanlar

Ajan tanımı diskteki `AGENT.md` dosyasıdır; skill'lerle aynı revizyonlu dosya deposunu kullanır (`docs/SKILLS.md` → dizin yapısı, sürüm, atomiklik, güvenlik). Sözleşme: `packages/contracts/src/agent.ts`.

```
library/agents/<kimlik>/AGENT.md        yerleşik ajanlar (salt okunur)
<veri dizini>/agents/<kimlik>/AGENT.md  kullanıcı ajanları ve yerleşiklerin kullanıcı kopyaları
<veri dizini>/agents/<kimlik>/.studio/  revizyonlar
```

## Dosya biçimi

```markdown
---
name: ui-test-expert
description: Web arayüzleri için kullanıcı akışı, form, durum geçişi ve erişilebilirlik testleri tasarlar.
model: null
tools:
  [
    skill.list,
    skill.read,
    user.ask,
    run.start,
    run.case,
    run.finish,
    browser.open,
    browser.observe,
    browser.act,
    browser.assert,
  ]
studio:
  title: UI Test Expert
  role: Web arayüzü test uzmanı
  version: 1.0.0
  status: enabled
  provider: null
  expertise: [Kullanıcı akışları, Form doğrulama]
  capabilities: [ui_testing, test_design]
  supported-tasks: [ui_test, test_scenario_generation]
  skills: [ui-functional-testing, form-validation]
  inputs: [Test edilecek ekran ya da akışın tanımı]
  output-format: [Senaryo tablosu, Varsayımlar, Açık sorular]
  quality-criteria: [Her senaryonun doğrulanabilir bir beklenen sonucu var]
  evidence-requirements: [Yürütülmemiş senaryo "tasarlandı" olarak işaretlenir]
  limits: { max-turns: 120, max-duration-ms: 1800000 }
---

(gövde = `instructions`: alan bilgisi, yöntem, denetim listeleri, doğrulama kuralları)
```

Örnek kısaltılmıştır; yerleşik `ui-test-expert` tanımının tamamı `library/agents/ui-test-expert/AGENT.md` içindedir.

`name` = ajan kimliği (`DefinitionName`), `studio.title` = görünen ad. `tools` yalnız `StudioTool` kataloğundan seçilir; başka ad doğrulamada hatadır (`tools.unknown`). Tanınmayan ön bilgi anahtarları, yorumlar ve anahtar sırası yazmada korunur (yazma YAML belgesi üzerinden yapılır).

| Alan (`AgentDefinition`)                                                         | Kaynak                                                                                     | Sınır / varsayılan                                                                         |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `id`, `name`                                                                     | `name`, `studio.title`                                                                     | kimlik dizin adıyla aynı olmalı                                                            |
| `description`, `role`                                                            | `description`, `studio.role`                                                               | ≤ 600, ≤ 200 karakter                                                                      |
| `instructions`                                                                   | gövde                                                                                      | ≤ 60.000 karakter; boş olamaz                                                              |
| `allowedTools`                                                                   | `tools`                                                                                    | katalogdan; izin tavanıdır                                                                 |
| `skills`                                                                         | `studio.skills`                                                                            | ≤ 20; var olan skill adları                                                                |
| `capabilities`, `supportedTasks`                                                 | `studio.capabilities`, `studio.supported-tasks`                                            | kapalı listeler (`AgentCapability`, `TaskType`)                                            |
| `provider`, `model`                                                              | `studio.provider`, `model`                                                                 | null = varsayılan sağlayıcı / sağlayıcının varsayılan modeli                               |
| `expertise`, `inputs`, `outputFormat`, `qualityCriteria`, `evidenceRequirements` | `studio.expertise`, `inputs`, `output-format`, `quality-criteria`, `evidence-requirements` | metin listeleri                                                                            |
| `limits`                                                                         | `studio.limits`                                                                            | `max-turns` 1–200 (varsayılan 20), `max-duration-ms` 10.000–3.600.000 (varsayılan 600.000) |
| `version`, `status`                                                              | `studio.version`, `studio.status`                                                          | semver; `enabled`, `disabled`, `archived`                                                  |

## Doğrulama

Hata (`error`) ajanı geçersiz kılar: kaydedilemez, çalıştırılamaz, seçime girmez.

| Kod                                                                                                              | Düzey | Koşul                                                            |
| ---------------------------------------------------------------------------------------------------------------- | ----- | ---------------------------------------------------------------- |
| `frontmatter.missing` / `frontmatter.invalid_yaml` / `studio.invalid`                                            | hata  | Ön bilgi yok, YAML ayrıştırılamıyor ya da `studio` harita değil  |
| `name.missing` / `name.invalid` / `name.mismatch`                                                                | hata  | Kimlik yok, kurala uymuyor ya da dizinle uyuşmuyor               |
| `description.missing` / `instructions.empty`                                                                     | hata  | Açıklama ya da gövde yok                                         |
| `tools.unknown`                                                                                                  | hata  | Katalogda olmayan araç adı (ör. `Bash`)                          |
| `capabilities.unknown` / `tasks.unknown`                                                                         | hata  | Kapalı listede olmayan yetenek ya da görev türü                  |
| `skills.invalid_name`                                                                                            | hata  | Skill adı kurala uymuyor                                         |
| `version.invalid` / `status.invalid` / `provider.invalid` / `model.invalid` / `limits.invalid` / `field.invalid` | hata  | Alan biçimi ya da değeri geçersiz                                |
| `skills.missing`                                                                                                 | uyarı | Atanmış skill yok, geçersiz ya da arşivde; çalıştırmada verilmez |

## Kayıt, revizyon, durum

Skill'lerle aynı depo kuralları geçerlidir (`docs/SKILLS.md` → "Sürüm ve revizyon"): her kayıt yeni revizyon, `baseRevision` ile iyimser eşzamanlılık, atomik yazma, geri dönüş yeni revizyon olarak. Çakışma 409 ile gelir ve türü `error.details[0] = { path: 'kind', message: <tür> }` içindedir: `stale_revision`, `name_conflict`, `builtin_read_only`.

- Yerleşik ajan dosyası hiç yazılmaz. Arayüz yerleşik ajanı salt okunur gösterir; düzenlemek için "çoğalt" ile yeni kimlikli bir kopya açılır. API düzeyinde yerleşik bir kimliğe yazmak aynı adlı kullanıcı kopyasını üretir (yerleşiği gölgeler); kopya silinince yerleşik yeniden görünür. Yerleşiğin kendisini silmek 409 `builtin_read_only` verir.
- Arayüz ajanı yapılandırılmış tanım olarak düzenler; `AGENT.md` metnini sunucu üretir (`POST /api/agents/preview`), böylece istemci YAML yazmaz.
- Geçersiz bir revizyona geri dönüş 400 ile reddedilir.
- `disabled` ve `archived` ajan çalıştırılamaz ve otomatik seçime girmez; `archived` ajan varsayılan listede görünmez.

## Çalışma zamanı

Bir çalıştırmada modele verilen sistem istemi şu parçalardan kurulur; ajanın davranışını tanımın tamamı belirler:

1. Platform çerçevesi (dil, dürüstlük kuralları: yürütülmemiş test "geçti" denmez, varsayım bulgudan ayrılır, olmayan araç varmış gibi davranılmaz).
2. Ajanın rolü, uzmanlığı, yönergesi (gövde).
3. Çıktı biçimi, kalite ölçütleri, kanıt gereksinimleri.
4. Atanmış ve geçerli her skill'in `SKILL.md` içeriğinin TAMAMI (`<skill name="…" revision="…">` içinde). Skill "seçili görünmez"; içeriği gerçekten verilir ve çalıştırma kaydına ad + revizyon olarak yazılır.
5. Bu çalıştırmada sunulan araçlar; tanımda olup bu sunucuda bulunmayanlar; bu bağlamda sunulmayanlar (nedeniyle); kayıt araçları sunulduysa kayıt sınırları.
6. Yürütme araçlarından biri sunulduysa yürütme protokolü: koşu açma ve ortam onayı, test açıp kapatma, sonucu sunucunun türettiği, beklentinin dayanağı, başarısızlığın `test.verify` ile doğrulanması, yanlış kurulmuş testin geri çekilmesi, sırların `{{secret:AD}}` ile kullanılması, yürütmeyi uzmana devretme.

Skill metinleri için toplam 300.000 karakter bütçesi vardır; sığmayan skill verilmez ve çalıştırma kaydında `skippedSkills` içinde `too_large` olarak görünür (öteki nedenler: `missing`, `invalid`, `archived`). Kayıttaki `skills` listesi yalnız isteme gerçekten giren skill'leri içerir.

- **Çalıştırma türleri:** sohbet turu (konuşmanın ajanı yanıtlar), bağımsız çalıştırma (`POST /api/agents/:id/runs`; deneme görevi, kaydedilmemiş ajan taslağı da `draftId` ile çalıştırılabilir), devredilen çalıştırma (`agent.run`). Hepsi `agent_runs` tablosuna yazılır.
- **Yalıtım:** her ajan kendi sağlayıcı oturumunda, kendi sistem istemiyle çalışır. Bağımsız ve devredilen çalıştırma geçici bir oturumda, geçmişsiz çalışır: yalnız görev metnini alır, çağıranın konuşma geçmişini almaz.
- **Araç izni (teknik güvence):** modele yalnız `tanımdaki araçlar ∩ bu sunucuda çalışanlar` sunulur. Yürütme araçları (`run.*`, `browser.*`, `http.*`, `test.*`) yalnız yürütme motoru bağlıyken çalışır. Araçlar sunucu sürecinde çalışan MCP araçlarıdır (`mcp__studio__<ad>`; noktalı ad alt çizgiyle sunulur: `skill.read` → `skill_read`). Her araç isteği sunucudaki izin kapısından (`canUseTool`) geçer; çalıştırmanın kümesinde olmayan bir çağrı reddedilir, araç çalışmaz, `tool.denied` olayı ve çalıştırma kaydında `denied` satırı oluşur. Claude'un yerleşik araçları (dosya, kabuk, ağ) hiçbir ajana verilmez.
- **Yürütme:** yürütme araçları taşıyan ajan bir test koşusunda gerçek tarayıcı ve HTTP ile yürütür; test sonucunu sunucu türetir, ajan "geçti" ya da "kaldı" yazamaz (`docs/EXECUTION.md`). Konuşmada aynı anda tek canlı koşu olur; koşu konuşmanın en üst düzey çalıştırmasına aittir ve `agent.run` ile iş verilen uzman aynı koşuyu kullanır. Ajan turu bittiğinde hâlâ canlı olan ve kullanıcı yanıtı beklemeyen koşu gerekçesiyle kapatılır. Motor bağlı değilken bu ajanlar yalnız tasarım ve analiz yapar ve bunu açıkça söyler.
- **Bağlama göre sunulmayan araçlar:** sohbet dışındaki (bağımsız) çalıştırmada `skill.draft`, `skill.save`, `agent.draft`, `agent.save`, `plan.submit`, `user.ask`, `conversation.handoff` sunulmaz. Devredilen çalıştırmada `agent.run`, `conversation.handoff`, `user.ask`, `skill.draft`, `skill.save`, `agent.draft`, `agent.save` sunulmaz (iş verme derinliği 1).
- **Kayıt sınırı:** ajan, tanımı izin verse de kendi tanımını ve yerleşik tanımları (kullanıcı kopyaları dahil) kaydedemez. Taslak durur; kullanıcı sağ paneldeki düzenleyiciden kaydeder. Yeni bir adla kayıt serbesttir.
- **Sınırlar:** `limits.max-turns` sağlayıcıya tur sınırı olarak verilir; `limits.max-duration-ms` aşılırsa çalıştırma `failed` (`timeout`) olur. Aynı anda en çok `STUDIO_MAX_AGENT_RUNS` (varsayılan 4) bağımsız ve devredilen çalıştırma yürür; fazlası 409 ile reddedilir, kuyruğa alınmaz.
- **Bitiş durumları:** `completed`, `failed`, `cancelled` (kullanıcı durdurdu), `interrupted` (sunucu kapandı ya da çöktü). Devredilen çalıştırma, işi veren çalıştırma hangi nedenle durduysa o durumla biter.
- **Varsayılan ajan:** ajan adı verilmeden açılan konuşma `qa-orchestrator` ile başlar. Yönlendirici kapalı ya da geçersizse veya sağlayıcı araç kullanamıyorsa varsayılan ajan yoktur; konuşma araçsız düz sohbet olur. Konuşmanın ajanı sonradan değiştirilebilir; yeni ajan görünür geçmişle başlar.
- **Araçsız sağlayıcı:** API anahtarı sağlayıcısında araç kullanımı yoktur; araç gerektiren ajan orada çalıştırılmaz, nedeni söylenir.

## Taslak, soru, iş verme, devir

- **Taslak (`skill.draft`, `agent.draft`):** konuşma + tür + ad başına tek taslak vardır; yeniden yazmak aynı taslağı günceller (yineleme artar, önceki içerik fark için saklanır; aynı içerik yeni yineleme sayılmaz). Taslak doğrulanır, sonucu modele döner; kayıtlı dosyaya dokunulmaz. Taslak başladığı revizyonu (`baseRevision`) korur; tanım arada değiştiyse kayıt `stale_revision` ile reddedilir ve ajan güncel içeriği okuyup taslağı yeniden yazar.
- **Kayıt (`skill.save`, `agent.save`, ya da kullanıcı panelden):** yalnız geçerli taslak kaydedilir; `newName` ile başka adla kaydedilebilir. Ad kullanılıyorsa `name_conflict`.
- **Kayıt onayı:** ajanın kaydı sunucuda kayıtlı kullanıcı onayı ister: bu turun kullanıcı iletisinde kayıt isteği ("kaydet") ya da `user.ask` kayıt onayı sorusuna (`approvesSave: { kind, name }`; seçenekleri sunucu koyar: Kaydet / Kaydetme) taslağın o yinelemesi için "Kaydet" yanıtı. Araç ekleyen ajan taslağında onay taslağın son yazımından sonra gelmelidir. Onaysız kayıt `Kaydedilmedi` hatasıyla reddedilir; panelden kayıt bu denetime tabi değildir.
- **Soru (`user.ask`):** 1–6 soru, soru başına en çok 8 seçenek ya da serbest metin. İki özel tür daha vardır: gizli girdi (`kind: 'secret'`; yanıt koşunun bellekteki kasasına girer, sohbete ve kayda yazılmaz) ve test ortamı onayı (`environment`; kullanıcı izin ya da salt okunur izin verir). Bu türler `POST /api/questions/:id/answer` ile yanıtlanır. Soru asistan iletisinde kart olarak görünür; kullanıcının yanıtı bir sonraki iletidir (`questionId` ile) ve soru `answered` olur. Yanıtsız kapatılabilir (`dismissed`).
- **İş verme (`agent.run`):** hedef ajan bağımsız bağlamda çalışır, sonucu araca döner; çalıştırma asistan iletisinde `agent_run` parçası olarak görünür ve açılabilir. Tamamlanmayan çalıştırma modele hata olarak bildirilir.
- **Devir (`conversation.handoff`):** devir yanıt tamamlanınca gerçekleşir; neden asistan iletisine `handoff` parçası olarak yazılır ve `conversation.handoff` olayı yayınlanır. İsteğe bağlı `continueWith` (en çok 2000 karakter) verilirse yeni ajan kullanıcı iletisi beklemeden o görevle başlar; görev `system` rolünde devir talimatı olarak kaydedilir. Kullanıcı iletisi başına en çok bir otomatik devam vardır; durdurulan, soru soran ya da kendisi devirle başlamış yanıt devam ettirmez (`f002bd7`). `skill-architect` işi bitince konuşmayı yönlendiriciye geri devredebilir (`ea37a99`).

## Otomatik seçim ve test planı

- **Seçim (`POST /api/orchestration/select`):** kural tabanlı sinyaller (görev türü, alan, etiket, yetenek, araç, desteklenen ajan, anahtar sözcük) hesaplanır; `qa-orchestrator` araçsız ve yapılandırılmış çıktıyla seçer; seçim katalogla denetlenir, uymuyorsa tek bir onarım çağrısı yapılır, yine uymuyorsa istek 502 olur. Sonuç (`TaskSelection`): ajanlar ve skill'ler gerekçeleriyle, eksik yetenekler ve skill'ler, adımlar (`ready`, `pending`, `blocked`), gereken bilgiler. Puan yoktur. Seçim hiçbir ajanı çalıştırmaz.
- **Plan (`plan.submit`):** `TestPlan` şemasıyla, sonra katalogla (seçilen ajan ve skill var mı, senaryo kapsamları planın gereksinim kimliklerinden mi) doğrulanır; bir çalıştırmada en çok 3 geçersiz deneme. Senaryo durumu `designed`, `pending` ya da `blocked` olabilir; `passed` şemada yoktur.

## Araç kataloğu

Kaynak: `apps/server/src/agents/tool-catalog.ts`. Katalog kapalıdır: yalnız sözleşmedeki `StudioTool` listesindeki araçlar vardır. Aşağıdaki tablo çekirdek araçları sayar; isteğe bağlı modüllerin kaydettiği araçlar (`jira.*`, `knowledge.*`, `graph.submit`, `skill.compose`, `review.*`, `run.read`) ilgili modül bağlıyken sunulur ve kendi belgelerinde anlatılır (`docs/JIRA.md`, `docs/KNOWLEDGE.md`, `docs/ARCHITECTURE.md`). "Değiştirir" sütunu katalogdaki `mutating` alanıdır (kalıcı değişiklik ya da hedef uygulamada veri değişikliği yapabilir).

| Araç                   | İş                                                                                                                                                                                                                    | Değiştirir | Bu sürümde      |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | --------------- |
| `skill.list`           | Skill kütüphanesini listeler                                                                                                                                                                                          | hayır      | var             |
| `skill.read`           | Bir skill'in `SKILL.md` içeriğini ya da başvuru dosyasını okur                                                                                                                                                        | hayır      | var             |
| `skill.draft`          | Konuşmanın skill taslağını yazar ya da günceller; doğrulama sonucunu döndürür. Kayıtlı dosyaya dokunmaz                                                                                                               | hayır      | var             |
| `skill.save`           | Geçerli skill taslağını kalıcı olarak kaydeder (yeni revizyon ya da yeni skill)                                                                                                                                       | evet       | var             |
| `agent.list`           | Ajan kataloğunu listeler                                                                                                                                                                                              | hayır      | var             |
| `agent.read`           | Bir ajanın `AGENT.md` içeriğini okur                                                                                                                                                                                  | hayır      | var             |
| `agent.draft`          | Konuşmanın ajan taslağını yazar ya da günceller. Kayıtlı dosyaya dokunmaz                                                                                                                                             | hayır      | var             |
| `agent.save`           | Geçerli ajan taslağını kalıcı olarak kaydeder                                                                                                                                                                         | evet       | var             |
| `agent.run`            | Başka bir ajana bağımsız bağlamda iş verir, sonucunu alır                                                                                                                                                             | hayır      | var             |
| `conversation.handoff` | Konuşmayı başka bir ajana devreder                                                                                                                                                                                    | evet       | var             |
| `plan.submit`          | Yapılandırılmış test planını (`TestPlan`) gönderir; şemayla doğrulanır                                                                                                                                                | hayır      | var             |
| `user.ask`             | Kullanıcıya yapılandırılmış soru sorar: metin, gizli girdi (parola, belirteç) ya da test ortamı onayı                                                                                                                 | hayır      | var             |
| `run.start`            | Test koşusu açar: ortamı doğrular, tarayıcı ayarını ve tavanları sabitler. Konuşmada aynı anda tek canlı koşu. `skills` ile kayıtlı skill adlarını yalnız o koşu için alır                                            | evet       | motor bağlıyken |
| `run.case`             | Koşuda bir testi başlatır ya da bitirir; sonucu sunucu türetir. Yanlış kurulmuş testin başarısızlığını gerekçeyle geri çeker (`retract`)                                                                              | evet       | motor bağlıyken |
| `run.finish`           | Açık testleri ve tarayıcıyı kapatır, özeti kaydeder; sunucunun türettiği sayıları döndürür                                                                                                                            | evet       | motor bağlıyken |
| `browser.open`         | Koşunun yalıtık tarayıcı bağlamında ortamın izinli bir adresini açar                                                                                                                                                  | hayır      | motor bağlıyken |
| `browser.observe`      | Erişilebilirlik ağacını, adresi, görünür uyarıları, form alanlarını, konsol ve ağ hatalarını okur                                                                                                                     | hayır      | motor bağlıyken |
| `browser.act`          | Tıklar, doldurur, seçer, bekler; her eylem yeniden yürütülebilir biçimde kaydedilir. Form gönderimi hedef uygulamada veri değiştirebilir                                                                              | evet       | motor bağlıyken |
| `browser.assert`       | Sayfa durumunu deterministik doğrular; sonucu sunucu ölçer ve ekran görüntüsü kanıtı alır                                                                                                                             | hayır      | motor bağlıyken |
| `browser.screenshot`   | Sayfanın ekran görüntüsünü kanıt olarak kaydeder                                                                                                                                                                      | hayır      | motor bağlıyken |
| `browser.close`        | Tarayıcı bağlamını kapatır; iz kaydını saklar                                                                                                                                                                         | hayır      | motor bağlıyken |
| `http.request`         | Ortamın izinli adreslerine gerçek HTTP isteği gönderir ve yanıtı deterministik doğrular. Yazma isteği, ortam izin vermiyorsa reddedilir                                                                               | evet       | motor bağlıyken |
| `http.openapi`         | OpenAPI belgesini okur; işlemleri listeler, şema doğrulamasına hazırlar                                                                                                                                               | hayır      | motor bağlıyken |
| `test.compare`         | Sayfadaki değeri bir HTTP yanıtındaki alanla karşılaştırır; iki değeri de sunucu okur                                                                                                                                 | hayır      | motor bağlıyken |
| `test.verify`          | Başarısız testi kayıtlı adımlarla modelsiz yeniden yürütür, tekrarlanabilirliği ölçer ve sınıflar. Yan etkili test yalnız açık izinle yinelenir                                                                       | evet       | motor bağlıyken |
| `test.judgement`       | Deterministik ölçülemeyen gözlemi model değerlendirmesi olarak kaydeder; testi "geçti" yapmaz                                                                                                                         | hayır      | motor bağlıyken |
| `app.acquire`          | Jira işinin Android test build'ini Bitrise'dan indirir, kişinin köprüdeki cihazına ya da bu makinedeki emülatöre / USB ile bağlı telefona kurar, doğrular; seçim gerekiyorsa adayları döndürür (`docs/APP-BUILDS.md`) | evet       | ayarlıysa var   |

"Motor bağlıyken": yürütme motoru ajan çalışma zamanına bağlı sunucuda araç vardır (`ToolCatalog.execution`; `buildApp()` gerçek tarayıcı ve HTTP motorlarıyla kurar); motorsuz kurulan sunucuda katalogda "yok" görünür ve hiçbir çalıştırmaya sunulmaz. Yürütme araçlarının girdi ve sonuç özetleri: `docs/EXECUTION.md` → "Araçlar".

## Yerleşik ajanlar

Tanımları `library/agents/` altındadır; ekleme kuralları `library/README.md`. Tablo tanım dosyalarındaki değerleri özetler; çelişki olursa dosya geçerlidir.

| Ajan                        | Rol                                    | Araçlar                                                                                                                                                                                                                                                                           | Atanmış skill'ler                                                                                                                                                                                                                                    | Tur / süre  |
| --------------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `qa-orchestrator`           | QA yönlendiricisi ve test planı sahibi | `skill.list`, `skill.read`, `agent.list`, `agent.read`, `agent.run`, `graph.submit`, `conversation.handoff`, `plan.submit`, `user.ask`, `run.start`, `run.finish`, `jira.issue.get`, `jira.issue.related`, `jira.criteria.propose`, `knowledge.recall`                            | `professional-qa`, `risk-based-testing`                                                                                                                                                                                                              | 60 / 45 dk  |
| `requirement-analyst`       | Gereksinim ve kabul ölçütü analisti    | `skill.list`, `skill.read`, `user.ask`, `knowledge.recall`, `knowledge.source`                                                                                                                                                                                                    | `requirement-analysis`, `acceptance-criteria-coverage`, `risk-based-testing`                                                                                                                                                                         | 20 / 10 dk  |
| `business-domain-expert`    | İş alanı ve iş kuralı uzmanı           | `skill.list`, `skill.read`, `user.ask`, `knowledge.recall`, `knowledge.source`, `jira.issue.get`, `jira.issue.related`                                                                                                                                                            | `requirement-analysis`, `acceptance-criteria-coverage`                                                                                                                                                                                               | 20 / 10 dk  |
| `impact-analysis-agent`     | Değişiklik etki analisti               | `skill.list`, `skill.read`, `user.ask`, `knowledge.recall`, `knowledge.source`, `jira.issue.get`, `jira.issue.related`                                                                                                                                                            | `risk-based-testing`, `regression-testing`                                                                                                                                                                                                           | 20 / 10 dk  |
| `historical-defect-analyst` | Geçmiş hata ve regresyon analisti      | `skill.list`, `skill.read`, `knowledge.recall`, `knowledge.source`, `jira.issue.get`, `jira.issue.related`, `run.read`                                                                                                                                                            | `regression-testing`, `risk-based-testing`                                                                                                                                                                                                           | 20 / 10 dk  |
| `skill-architect`           | Skill ve ajan tanımı mimarı            | `skill.list`, `skill.read`, `skill.draft`, `skill.save`, `skill.compose`, `agent.list`, `agent.read`, `agent.draft`, `agent.save`, `user.ask`, `conversation.handoff`, `knowledge.recall`, `knowledge.source`                                                                     | `professional-qa`                                                                                                                                                                                                                                    | 30 / 15 dk  |
| `ui-test-expert`            | Web arayüzü test uzmanı                | `skill.list`, `skill.read`, `user.ask`, `run.start`, `run.case`, `run.finish`, `browser.open`, `browser.observe`, `browser.act`, `browser.assert`, `browser.screenshot`, `browser.close`, `test.compare`, `test.verify`, `test.judgement`, `knowledge.recall`, `knowledge.source` | `ui-functional-testing`, `form-validation`, `boundary-value-analysis`, `responsive-web-testing`, `accessibility-review`, `regression-testing`, `smoke-testing`, `test-scenario-design`, `ui-api-consistency`, `evidence-collection`, `qa-test-akisi` | 120 / 30 dk |
| `api-test-expert`           | API test uzmanı                        | `skill.list`, `skill.read`, `user.ask`, `run.start`, `run.case`, `run.finish`, `browser.open`, `browser.observe`, `browser.act`, `http.request`, `http.openapi`, `test.verify`, `test.judgement`, `knowledge.recall`, `knowledge.source`                                          | `api-contract-validation`, `api-functional-testing`, `boundary-value-analysis`, `ui-api-consistency`, `test-scenario-design`, `regression-testing`, `evidence-collection`                                                                            | 100 / 30 dk |
| `mobile-test-expert`        | iOS/Android yerel uygulama test uzmanı | `skill.list`, `skill.read`, `user.ask`, `run.start`, `run.case`, `run.finish`, `knowledge.recall`, `knowledge.source`                                                                                                                                                             | `mobile-app-testing`, `test-scenario-design`, `boundary-value-analysis`, `regression-testing`, `smoke-testing`, `accessibility-review`, `evidence-collection`                                                                                        | 140 / 30 dk |
| `security-qa-expert`        | Savunma amaçlı güvenlik kalite uzmanı  | `skill.list`, `skill.read`, `user.ask`                                                                                                                                                                                                                                            | `professional-qa`, `risk-based-testing`, `evidence-collection`                                                                                                                                                                                       | 20 / 10 dk  |
| `qa-reviewer`               | Bağımsız QA inceleyicisi               | `skill.list`, `skill.read`, `knowledge.recall`, `knowledge.source`, `run.read`, `review.submit`, `review.reverify`                                                                                                                                                                | `qa-review`, `acceptance-criteria-coverage`                                                                                                                                                                                                          | 25 / 15 dk  |
| `evidence-report-analyst`   | Kanıt ve rapor analisti                | `skill.list`, `skill.read`                                                                                                                                                                                                                                                        | `evidence-collection`, `failure-verification`, `defect-reporting`                                                                                                                                                                                    | 15 / 10 dk  |

UI ve API uzmanları yürütme araçlarını taşır: yürütme motoru bağlıyken bir test koşusunda gerçek tarayıcı ve HTTP ile yürütürler, test sonucunu sunucu türetir. Yönlendirici testi kendisi yürütmez: koşuyu açar, yürütmeyi `agent.run` ile uzmanlara verir (uzmanlar aynı koşuyu kullanır) ve koşuyu kapatır. Arayüz–API tutarlılığı (`test.compare`) arayüz uzmanındadır; API uzmanı karşılaştırılacak adımın kimliğini bildirir.
