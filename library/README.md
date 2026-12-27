# Yerleşik kütüphane

JARQA Studio ile birlikte gelen skill'ler ve uzman ajan tanımları. Bu dizin salt okunurdur: Studio buraya hiç yazmaz. Kullanıcı bir yerleşik tanımı düzenlediğinde içerik veri dizinine kopyalanır ve yerleşiği gölgeler.

```
library/
  skills/<ad>/SKILL.md          skill tanımı
  skills/<ad>/references/*.md   skill'in başvuru belgeleri (kendine özgü olanlar ve ortakların kopyaları)
  agents/<kimlik>/AGENT.md      ajan tanımı
  references/*.md               ortak başvuru belgelerinin asıl kopyaları
```

Dosya biçimleri ve doğrulama kuralları: `docs/SKILLS.md`, `docs/AGENTS.md`. Kapalı kataloglar (araç, yetenek, görev türü): `packages/contracts/src/agent.ts`.

## Ortak başvuru belgeleri: kopya kuralı

Bir skill'in bağları kendi dizininin dışına çıkamaz (`link.outside` hatası). Bu yüzden birden çok skill'in kullandığı belgeler şöyle yönetilir:

1. Asıl kopya `library/references/<belge>.md` içinde durur ve yalnız orada düzenlenir.
2. Belgeyi kullanan her skill, dosyanın birebir aynı kopyasını kendi `references/` dizininde taşır ve `references/<belge>.md` olarak bağlar.
3. Asıl kopya değişince bütün kopyalar yenilenir. Kopyalar elle düzenlenmez; asıl kopyadan ayrışan kopya hatadır.
4. Skill, bağlamadığı ortak belgenin kopyasını taşımaz.

Kopyaları yenilemek için (depo kökünden):

```sh
for f in library/references/*.md; do
  for d in library/skills/*/references; do
    [ -f "$d/$(basename "$f")" ] && cp "$f" "$d/"
  done
done
```

| Ortak belge | İçerik |
| --- | --- |
| `scenario-template.md` | Senaryo alanları, örnek, yazım denetimi |
| `execution-status.md` | Yürütme araçları, senaryo durumları, test ve koşu sonuçları (kim türetir), dürüstlük kuralları |
| `evidence-standards.md` | Kanıt türleri, üst veri, yeterlilik ve güç düzeyleri, maskeleme |
| `severity-priority.md` | Önem derecesi ve öncelik ölçütleri |
| `http-status-guide.md` | Durum kodları, hata gövdesi, yöntem özellikleri |
| `wcag-quick-reference.md` | WCAG 2.2 A ve AA ölçütlerinden sık ihlal edilenler |
| `risk-matrix.md` | Olasılık ve etki ölçekleri, matris, düzeyden test derinliğine |

Yalnız tek bir skill'in kullandığı başvuru belgesi o skill'in `references/` dizininde durur; `library/references/` içine konmaz.

## Skill eklemek

1. `library/skills/<ad>/SKILL.md` oluştur. `<ad>` küçük harf, rakam ve tireden oluşur; ön bilgideki `name` ile aynıdır.
2. Ön bilgide yalnız taşınabilir anahtarları kullan (`name`, `description`, `license`, `compatibility`, `allowed-tools`, `metadata`). Studio üst verisi `metadata` altında `studio-` önekli dizge değerlerdir; listeler virgülle ayrılır.
3. Gövdeyi belgelenen bölüm başlıklarıyla yaz: Amaç, Ne zaman kullanılır, Girdiler, Ön koşullar, İş akışı, Karar noktaları, Kurallar, Kalite kapıları, Kanıt gereksinimleri, Çıktılar, Referanslar. İş akışı adımları `N. **Başlık** (zorunlu) — ayrıntı` biçimindedir.
4. Başka bir skill'in içeriğini yineleme. Ortak içerik gerekiyorsa başvuru belgesine al ve kopya kuralını uygula.
5. Dürüstlük kurallarını koru: yürütülmemiş senaryo geçti sayılmaz, varsayım etiketlenir, her hükmün kanıtı vardır, sunulmayan araca bağlı adım açıkça işaretlenir.
6. `studio-supported-agents` skill'i kullanabilecek ajanları bildirir; atama değildir. Skill'i her çalıştırmada alması gereken ajanın `skills` listesine ayrıca ekle (ajan çalıştırmada yalnız atanmış skill'leri alır).
7. Dosya 500 satırın altında kalır.

## Ajan eklemek

1. `library/agents/<kimlik>/AGENT.md` oluştur; ön bilgideki `name` dizin adıyla aynıdır.
2. `tools` yalnız araç kataloğundan seçilir, en az yetki ilkesiyle; bir ajan en çok 15 araç taşır. Yürütme araçları (`run.*`, `browser.*`, `http.*`, `test.*`) yalnız yürütme motoru bağlı sunucuda sunulur. Bunları taşıyan ajanın yönergesi şunları söylemelidir: test sonucunu sunucu türetir, ajan "geçti" ya da "kaldı" yazamaz; başarısızlık `test.verify` ile doğrulanmadan ürün hatası sayılmaz; araç sunulmadığında tasarlanan iş yürütülmüş sayılmaz. Yürütme çok tur ister: `limits.max-turns` buna göre seçilir (en çok 200).
3. `studio` altındaki alanların tümünü doldur. `capabilities` ve `supported-tasks` kapalı listelerden, `skills` var olan skill adlarından seçilir.
4. Gövde ajanın yönergesidir: alan bilgisi, yöntem, denetim listeleri, doğrulama kuralları, kapsam sınırları. Uzmanlık addan değil bu içerikten gelir.
5. Atanan her skill'in tam içeriği çalıştırmada ajana verilir; listeyi gereğinden uzun tutma.

## Değişiklikten sonra

Tanımlar Studio'nun doğrulayıcısından hatasız geçmelidir. Uygulanmış bir tanımın davranışını değiştiren düzenlemede `studio-version` (skill) ya da `studio.version` (ajan) artırılır.
