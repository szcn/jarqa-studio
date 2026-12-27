# Skill'ler

Skill, diskteki gerçek bir `SKILL.md` dosyasıdır. Tek doğruluk kaynağı dosyadır; veritabanı skill içeriği ya da üst verisi tutmaz. Sözleşme: `packages/contracts/src/skill.ts`, `definition.ts`.

## Dizin yapısı

```
library/skills/<ad>/            ürünle gelen (yerleşik) skill'ler; salt okunur, git'te
  SKILL.md
  references/  scripts/  assets/
library/references/             skill'lerin ortak başvuru belgeleri
<veri dizini>/skills/<ad>/      kullanıcının skill'leri ve yerleşiklerin kullanıcı kopyaları
  SKILL.md                      geçerli içerik
  references/  scripts/  assets/
  .studio/index.json            revizyon dizini, arşiv durumu, kaynak
  .studio/revisions/000001.md   her kaydın değişmez kopyası
```

- `<ad>`: küçük harf, rakam, tire (`DefinitionName`); dizin adı ile ön bilgideki `name` aynı olmalıdır.
- Aynı adda kullanıcı dizini varsa yerleşiği gölgeler. API düzeyinde yerleşik bir skill'e yazılınca içerik kullanıcı dizinine kopyalanır (revizyon 1 = yerleşik içerik, kaynağı `builtin`); `library/` altı hiç yazılmaz. Kullanıcı kopyası silinince yerleşik yeniden görünür; yerleşiğin kendisini silmek 409 `builtin_read_only` verir.
- Arayüz yerleşik skill'i salt okunur gösterir; düzenlemek için "çoğalt" ile yeni adlı bir kopya açılır.
- Aynı depo ajanlar için de kullanılır (`AGENT.md`; `docs/AGENTS.md`). Ortak başvuru belgelerinin kopya kuralı: `library/README.md`.
- `SKILL.md` Studio dışında değiştirilmişse (özeti son revizyonla uyuşmuyorsa) keşifte yeni revizyon olarak benimsenir; dosya ile dizin ayrışmaz.
- Betikler (`scripts/`) Studio tarafından ASLA çalıştırılmaz; yalnız listelenir.

## Dosya biçimi

Claude'un yerel skill biçimiyle uyumludur (kaynak: code.claude.com/docs/en/skills). Ön bilgide yalnız taşınabilir anahtarlar yazılır: `name`, `description`, `license`, `compatibility`, `allowed-tools`, `metadata`. Studio'ya özgü üst veri `metadata` haritasında `studio-` önekli dizge değerlerdir; liste değerleri virgülle ayrılır. Tanınmayan anahtarlar korunur ve `unknownFrontmatterKeys` içinde bildirilir.

```markdown
---
name: form-validation
description: Form alanlarının doğrulama kurallarını sınar. Bir formun zorunlu alan, biçim, sınır ve hata iletisi davranışı test edilecekse kullanılır.
allowed-tools: skill.read
metadata:
  studio-title: Form Validation
  studio-version: 1.0.0
  studio-author: JARQA Studio
  studio-domain: web-ui
  studio-tags: 'form, doğrulama, negatif'
  studio-task-types: 'ui_test, test_scenario_generation'
  studio-supported-agents: 'ui-test-expert'
  studio-required-capabilities: 'ui_testing, test_design'
---

# Form Validation

## Amaç

…

## Ne zaman kullanılır

…

## Girdiler

- …

## Ön koşullar

- …

## İş akışı

1. **Alan envanteri** (zorunlu) — Formdaki her alanı, türünü ve kuralını listele.
   - alt ayrıntı satırları adımın `detail` alanına girer
2. **Negatif senaryolar** — …

## Karar noktaları

- Eğer … ise …

## Kurallar

- …

## Kalite kapıları

- …

## Kanıt gereksinimleri

- …

## Çıktılar

- …

## Referanslar

- [Sınır değer tablosu](references/boundaries.md)
```

| Alan (`SkillMetadata`)                                         | Kaynak                                                                                                            | Varsayılan               |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------ |
| `name`                                                         | `name`                                                                                                            | dizin adı                |
| `title`                                                        | `metadata.studio-title`                                                                                           | `name`                   |
| `description`                                                  | `description`                                                                                                     | zorunlu, ≤ 1024 karakter |
| `version`                                                      | `metadata.studio-version`                                                                                         | `1.0.0`                  |
| `author`, `domain`                                             | `metadata.studio-author`, `studio-domain`                                                                         | null                     |
| `tags`, `taskTypes`, `supportedAgents`, `requiredCapabilities` | `metadata.studio-tags`, `studio-task-types`, `studio-supported-agents`, `studio-required-capabilities` (virgüllü) | boş                      |
| `allowedTools`                                                 | `allowed-tools` (boşluk ya da virgülle ayrılmış dizge, ya da YAML listesi)                                        | boş                      |
| `license`                                                      | `license`                                                                                                         | null                     |

Bölüm türleri başlıktan tanınır (büyük/küçük harf ve Türkçe karakter duyarsız):

| Tür               | Başlıklar                                                    |
| ----------------- | ------------------------------------------------------------ |
| `purpose`         | Amaç, Purpose, Overview, Genel bakış                         |
| `when_to_use`     | Ne zaman kullanılır, When to use                             |
| `inputs`          | Girdiler, Inputs                                             |
| `outputs`         | Çıktılar, Beklenen çıktılar, Outputs, Expected outputs       |
| `preconditions`   | Ön koşullar, Preconditions, Prerequisites                    |
| `workflow`        | İş akışı, Adımlar, Workflow, Steps, Instructions             |
| `rules`           | Kurallar, Rules                                              |
| `decision_points` | Karar noktaları, Decision points                             |
| `quality_gates`   | Kalite kapıları, Quality gates                               |
| `evidence`        | Kanıt gereksinimleri, Kanıt, Evidence, Evidence requirements |
| `references`      | Referanslar, Kaynaklar, References, Additional resources     |
| `other`           | diğer her başlık (korunur)                                   |

Bölümler 2. düzey (`##`) başlıklardır; alt başlıklar bölümün gövdesine dahildir. İş akışı, `workflow` bölümündeki ilk sıralı listenin en üst düzey öğeleridir: `N. **Başlık** (zorunlu) — ayrıntı`. Kalın yoksa ilk tümce (ya da `—`/`:` öncesi) başlıktır. `(zorunlu)` / `(required)` işareti `required: true` yapar. Girintili satırlar `detail`'e eklenir.

## Doğrulama

Hata (`error`) skill'i geçersiz kılar: kaydedilemez, ajana atanamaz, çalıştırılamaz. Uyarı (`warning`) bilgidir.

| Kod                                                                 | Düzey        | Koşul                                                                                       |
| ------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------- |
| `frontmatter.missing` / `frontmatter.invalid_yaml`                  | hata         | Ön bilgi yok ya da YAML ayrıştırılamıyor                                                    |
| `name.missing` / `name.invalid` / `name.mismatch` / `name.reserved` | hata         | Ad yok, kurala uymuyor, dizinle uyuşmuyor ya da ayrılmış (`anthropic-skills`, `synced`)     |
| `description.missing` / `description.too_long`                      | hata         | Açıklama yok ya da > 1024 karakter                                                          |
| `version.invalid`                                                   | hata         | `studio-version` semver değil                                                               |
| `metadata.not_map` / `metadata.non_string`                          | hata         | `metadata` harita değil ya da değeri dizge değil                                            |
| `body.empty`                                                        | hata         | Gövde boş                                                                                   |
| `tools.unknown`                                                     | hata         | `allowed-tools` içinde Studio aracı olmayan ad                                              |
| `agents.unknown` / `task_types.unknown` / `capabilities.unknown`    | uyarı        | Tanınmayan ajan, görev türü ya da yetenek                                                   |
| `workflow.missing` / `workflow.empty`                               | uyarı        | İş akışı bölümü ya da adımı yok                                                             |
| `link.missing` / `link.outside`                                     | uyarı / hata | Göreli bağ var olmayan dosyaya ya da skill dizini dışına gidiyor                            |
| `size.large`                                                        | uyarı        | > 500 satır                                                                                 |
| `line.too_long`                                                     | uyarı        | 2000 karakterden uzun satır; o satırda başlık, adım ve bağ aranmaz (metin değişmeden kalır) |
| `frontmatter.unknown_key`                                           | uyarı        | Taşınabilir olmayan anahtar (başka Claude yüzeylerinde reddedilebilir)                      |

## Sürüm ve revizyon

- **Revizyon:** 1'den başlayan tam sayı; her kayıt (düzenleme, içe aktarma, geri dönüş) yeni revizyondur. Revizyon içerikleri değişmez.
- **Sürüm:** `studio-version` (semver). İçerik değişip sürüm aynı bırakıldıysa sunucu yama numarasını artırır ve dosyaya yazar. Aynı içeriğin yeniden kaydı yeni revizyon üretmez.
- **Eşzamanlılık:** kayıt `baseRevision` ister; güncel değilse 409 `stale_revision` (ayrıntıda `currentRevision`).
- **Çakışma türü:** 409 yanıtında `error.details[0] = { path: 'kind', message: <tür> }`: `stale_revision`, `name_conflict`, `version_conflict`, `builtin_read_only`. Geçersiz içerik 400 `validation_failed` olur; her hata bir ayrıntı satırıdır (`path` = sorun kodu).
- **Atomiklik:** önce revizyon dosyası, sonra geçici dosya + `rename` ile `SKILL.md`, sonra dizin. Yarıda kalan yazma geçerli dosyayı bozmaz; bir sonraki okuma dizini onarır. Yeni tanım dizini yanda kurulup tek `rename` ile yerine konur; var olan tanıma gelen ek dosyalar geçici adla bekler ve ana dosyayla birlikte yerine geçer.
- **Geri dönüş:** eski revizyonun içeriği yeni revizyon olarak yazılır; geçmiş silinmez.
- **Fark:** iki revizyon arasında satır tabanlı (`DefinitionDiff`).

## İşlemler

Uçlar `/api/skills` altındadır (`docs/ARCHITECTURE.md` → API). Her değişiklik `skill.changed` olayı yayınlar.

| İşlem                 | Not                                                                                                                                                                                                                                                                        |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Keşif, okuma          | Her okuma dosyadan yapılır; önbellek tablosu yoktur. Varsayılan liste arşivdekileri içermez                                                                                                                                                                                |
| Doğrulama             | `POST /validate`: kaydetmeden sorun listesi ve ayrıştırılmış belge                                                                                                                                                                                                         |
| Oluşturma, güncelleme | Geçersiz içerik reddedilir (400), dosya değişmez                                                                                                                                                                                                                           |
| Çoğaltma              | Yeni adla kullanıcı skill'i; ad kullanılıyorsa `name_conflict`                                                                                                                                                                                                             |
| Arşivleme             | `.studio/index.json` içinde işaret; arşivdeki skill ajana verilmez ve seçime girmez                                                                                                                                                                                        |
| Silme                 | Kullanıcı skill'i ya da yerleşiğin kullanıcı kopyası silinir                                                                                                                                                                                                               |
| İçe aktarma           | Tek `SKILL.md` metni ya da paket (`jarqa-skill/1`). Geçersizse hiçbir şey yazılmaz. Ad varsa: `onConflict` verilmemişse 409 (`name_conflict`; sürüm de aynıysa `version_conflict`), `rename` + `newName` ile başka adla, `new_revision` ile var olan skill'e yeni revizyon |
| Dışa aktarma          | Paket: `SKILL.md` ve skill dizinindeki dosyalar (ikili dosya base64)                                                                                                                                                                                                       |
| Fark, geri dönüş      | İki revizyon arasında satır farkı; eski içerik yeni revizyon olarak yazılır                                                                                                                                                                                                |
| Atama                 | Ajanın `AGENT.md` dosyasındaki `studio.skills` listesidir (`PUT /api/agents/:id/skills`). `studio-supported-agents` atama değil bildirimdir; skill'in "atanmış ajanlar" listesi ajan dosyalarından türetilir                                                               |
| Çalıştırmada kullanım | Atanmış, geçerli ve arşivde olmayan skill'in tam metni ajanın sistem istemine girer; çalıştırma kaydına ad ve revizyon yazılır (`docs/AGENTS.md` → Çalışma zamanı)                                                                                                         |

## Görsel düzenleyici

Arayüzdeki skill çalışma alanı tek bir `SKILL.md` metni üzerinde on bir görünüm sunar: genel bakış, yönerge, iş akışı, ajanlar, araçlar, kurallar, girdiler, çıktılar, Markdown, geçmiş, fark. İş akışı görünümü dosyadaki gerçek adımlardan çizilir.

Görsel düzenleme dosyayı baştan üretmez. Arayüz işlem listesi gönderir (`SkillEditOp`: `set_metadata`, `set_section`, `add_section`, `remove_section`, `add_step`, `update_step`, `remove_step`, `move_step`), sunucu bunları metne yerinde uygular (`POST /api/skills/preview-edit`) ve yeni metni, ayrıştırılmış belgeyi ve sorunları döndürür. Dokunulmayan satırlar, yorumlar, tanınmayan anahtarlar ve kullanıcının yazdığı bölümler aynen kalır. Kaydedilen şey bu metindir.

Kullanıcı eski bir revizyon üzerinde çalışırken başkası (ör. sohbetteki ajan) yeni revizyon kaydettiyse arayüz değişikliği satır tabanlı üç yollu birleştirmeyle güncel metne yeniden uygular; ötekinin eklediği satırlar silinmez.

## Sohbetten yazım

`skill-architect` `skill.draft` ile konuşmanın taslağını yazar; taslak sağ panelde canlı görünür, devam iletileri aynı taslağı günceller, öncekiyle farkı gösterilir. Taslak kayıtlı dosyaya dokunmaz; kayıt (`skill.save` ya da paneldeki düğme) ayrı adımdır ve geçersiz taslağı reddeder. Ayrıntı: `docs/AGENTS.md` → "Taslak, soru, iş verme, devir".

## Yürütmede kullanım

Skill'in yürütmeye etkisi için ayrı bir düzenek yoktur: yürüten ajana atanmış, geçerli ve arşivde olmayan her skill'in `SKILL.md` metninin tamamı o ajanın sistem istemine girer. Test koşusu kaydı (`test_runs`) koşuda kullanılan skill'leri ad ve revizyonla listeler.

- Skill bir kuralı iki yoldan uygular: yürüten ajana atanmışsa (kalıcı; `PUT /api/agents/:id/skills` ya da ajan düzenleyici; yerleşik ajana atama o ajanın kullanıcı kopyasını üretir) ya da koşu açılırken `run.start` `skills` ile verilmişse (yalnız o koşu için; koşuda iş verilen yürütme uzmanlarına tam metniyle verilir, kalıcı atama yapılmaz). Sohbette yazılıp kaydedilen skill ikinci yolla aynı konuşmada kullanılır; `skills` yalnız konuşmayı yürüten ajanın açtığı koşuda ve koşu açılırken verilebilir. Koşu ekranı bu skill'leri "Koşuya özel" diye gösterir.
- Skill izin vermez ve sonucu değiştiremez: araç kümesini ajan tanımı, test sonucunu sunucu belirler. Skill'deki bir kural "her doğrulamadan sonra ekran görüntüsü al" diyebilir; "bu testi geçti say" diyemez.
- Skill dizinindeki betikler yürütmede de çalıştırılmaz (aşağıda "Güvenlik").

## Güvenlik

İçe aktarılan ve dışarıdan gelen skill güvenilmez içeriktir.

- Yol: yalnız göreli, `/` ayraçlı; `..`, mutlak yol, boş parça, NUL ve denetim karakteri reddedilir. Çözülen gerçek yol skill dizininin altında değilse reddedilir.
- Simgesel bağ: skill dizininde bağ izlenmez; bağ olan dosya listelenmez, okunmaz, dışa aktarılmaz.
- Sınırlar: `SKILL.md` ≤ 200 kB, paket dosyası ≤ 2 MB, paket ≤ 200 dosya ve ≤ 10 MB.
- Betik çalıştırılmaz. Skill içeriği ajana "başvuru içeriği" olarak verilir; platform izinlerini genişletemez (`allowed-tools` izin vermez, yalnız gereksinim bildirir).
- Dosya okuma ucu yalnız metin döndürür (ikili içerik reddedilir), 256 kB'ta keser.
