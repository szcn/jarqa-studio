# Tasarım sistemi

Koyu, sade bir çalışma alanı: grafit zemin, tek kırmızı vurgu, yapay zekâ için mor, gölge yerine 1 piksellik kenarlık, Geist ve Geist Mono.

Kaynak: `apps/web/src/styles/tokens.css` (belirteçler), `theme.css` (Tailwind 4 eşlemesi), `apps/web/src/ds/` (bileşenler). Canlı örnekler yalnız geliştirme sunucusunda: `/dev/design-system`.

## İlkeler

1. **Bileşende ham değer yok.** Renk, boşluk, köşe, süre ve katman belirteçten gelir.
2. **Ayrım kenarlıkla.** Yüzeyler 1 piksellik kenarlıkla ayrılır; tek gölge, yüzen açılır öğeler içindir.
3. **Kırmızı az kullanılır.** Marka kırmızısı yalnız kimlik işareti, etkin gösterge ve birincil eylemdedir.
4. **Mor yalnız yapay zekâ.** Süs olarak kullanılmaz.
5. **Durum hiçbir zaman yalnız renkle verilmez;** her zaman etiketle birlikte.
6. **Odak halkasının kendi rengi var;** hata ya da marka rengi değildir ve klavye odağında her etkileşimli öğede görünür.
7. **Hareket ölçülü:** 120 / 160 / 200 ms, tek eğri; "azaltılmış hareket" tercihinde sıfırlanır.

## Renk

| Belirteç                                               | Değer                                         | Kullanım                                     |
| ------------------------------------------------------ | --------------------------------------------- | -------------------------------------------- |
| `--surface-sunken`                                     | `#0C0E12`                                     | Kod bloğu, çalışma alanı boşluğu             |
| `--surface-canvas`                                     | `#0F1115`                                     | Sayfa                                        |
| `--surface-panel`                                      | `#15171C`                                     | Kenar çubuğu, panel, girdi                   |
| `--surface-hover`                                      | `#1A1D23`                                     | Üzerine gelinen satır ya da denetim          |
| `--surface-raised`                                     | `#1C1F25`                                     | Açılır öğe, basılı denetim, etkin menü       |
| `--border-subtle` / `default` / `strong`               | `#22252B` / `#2A2D34` / `#3A3E46`             | Kenarlıklar                                  |
| `--text-primary` / `body` / `secondary` / `muted`      | `#ECEEF2` / `#C3C7CF` / `#A3A7B0` / `#8B909A` | Metin                                        |
| `--brand`                                              | `#F2404F`                                     | Kimlik işareti, etkin gösterge (metin değil) |
| `--brand-fill`                                         | `#CF2D3F`                                     | Dolu düğme zemini                            |
| `--brand-text`                                         | `#F5606D`                                     | Marka renkli metin                           |
| `--focus-ring`                                         | `#8FB0FF`                                     | Klavye odağı                                 |
| `--ai`                                                 | `#A78BFA`                                     | Yalnız yapay zekâ öğeleri                    |
| `--ai-surface` / `--ai-strong`                         | `#17142A` / `#C4B5FD`                         | Ajanın açık sorusunun kartı ve vurgusu       |
| `--status-running` / `success` / `warning` / `failure` | `#6CB4EE` / `#4CC38A` / `#E8AD55` / `#FF7482` | Durum; her birinin `-soft` zemini var        |

### Kontrast

Tüm metin en az 4,5:1 (WCAG AA). Hesaplanan değerler:

| Çift                                           | Oran                                           |
| ---------------------------------------------- | ---------------------------------------------- |
| Beyaz, `#F2404F` üstünde                       | 3,74:1 — yetersiz, bu yüzden kullanılmıyor     |
| Beyaz, `--brand-fill` üstünde                  | 5,12:1 (üzerine gelince 5,66; basılıyken 6,27) |
| `--brand-text`, yükseltilmiş yüzeyde           | 5,33:1                                         |
| `--text-muted`, yükseltilmiş yüzeyde / sayfada | 5,15:1 / 5,90:1                                |
| `--text-secondary`, yükseltilmiş yüzeyde       | 6,85:1                                         |
| `--focus-ring`, sayfada                        | 8,84:1                                         |

Oranlar `apps/web/src/lib/contrast.ts` ile hesaplanır.

## Tipografi

Geist (arayüz) ve Geist Mono (makine metni, kısayol, küçük başlık). İkisi de depo içinden sunulur; dış ağdan yazı tipi çekilmez. Yazı boyu basamakları ve satır yükseklikleri `theme.css` içindedir; bileşenler yalnız bu basamakları kullanır.

## Ölçüler

| Belirteç                           | Değer                                    |
| ---------------------------------- | ---------------------------------------- |
| İnce şerit (yalnız 768 px altında) | 48 px                                    |
| Köşe: denetim / kart, panel        | 8 px / 12 px (kbd ve küçük çip 3 px)     |
| Kenar çubuğu, açık / dar           | 224 px / 52 px                           |
| Okuma ve oluşturucu sütunu         | 720 px                                   |
| Ayar benzeri sayfa genişliği       | 880 px                                   |
| Denetim yüksekliği, normal / küçük | 32 px / 28 px (dokunmatikte en az 40 px) |

Katman sırası yalnız şu basamaklardan seçilir: taban 0, yapışkan 10, dar ekran katmanı 20, tam ekran panel 30, iletişim kutusu 40, açılır öğe 50, bildirim 60.

## Bileşenler

Button, IconButton, Input, Textarea (kendiliğinden büyüyen), Select, Menu, Tooltip, Dialog, Drawer, Tabs, Badge, StatusIndicator, Panel, Split (yeniden boyutlanan), EmptyState, Skeleton, Spinner, Toast, ErrorState, CodeBlock, Kbd.

Her etkileşimli bileşen varsayılan, üzerine gelme, basılı, odak ve devre dışı durumlarını; anlamlı olan yerde yükleniyor ve hata durumlarını taşır. İletişim kutusu ve çekmece odağı içinde tutar, Esc ile kapanır.

Kural: bir bileşen ancak üründe ya da örnek sayfasında gerçekten kullanılıyorsa eklenir.

**Rozet (`Badge`, `StatusIndicator`).** Hap biçimindedir: 12 px / 600, tam yuvarlak, kenarlıksız, yumuşak durum zemini üstünde durum rengi. `tone` verilen rozet bir durumdur ve 6 px nokta taşır; `tone` verilmeyen düz etikettir, noktasızdır; sayı rozetlerinde `dot={false}`. Nokta ayrı bir öğe değil arka plan çizimidir; erişilebilir ad değişmez.

**Küçük başlık (`kicker`).** Geist Mono, büyük harf, harf aralığı 0,08 em. Sayfa Türkçe olduğundan stille büyütülen marka adları (`Jira`, `Skill`, `iOS` …) `lang="en"` ile işaretlenir (`lib/brandCase.tsx`); yoksa "JİRA" olur.

**Kabuk.** Masaüstünde üst çubuk yoktur: logo ve daralt düğmesi kenar çubuğunun başında, kişi, rol ve bağlantı durumu dibindedir; çalışma alanı düğmesi sayfanın içindedir; her sayfada tek ve görünür bir `h1` bulunur. Dar / masaüstü kararı kabukta tek değişkenden (`AppShell` içindeki `isDesktop`) okunur.

## Duyarlı davranış

| Genişlik  | Davranış                                                                 |
| --------- | ------------------------------------------------------------------------ |
| ≥ 1024 px | Kenar çubuğu + sohbet + (açıksa) yeniden boyutlanan çalışma alanı        |
| < 1024 px | Çalışma alanı tam genişlikte katman olur; yalnız açıkça açılınca görünür |
| < 768 px  | Kenar çubuğu, ince şeritteki menü düğmesiyle açılan çekmeceye dönüşür    |

Denetlenen boyutlar: 1920×1080, 1440×900, 1280×800, 1024×768, 390×844.

## Dil

Arayüz metinleri `apps/web/src/i18n/tr.ts` içindedir; bileşende sabit metin olmaz. Hitap "sen". Terimler: Ajan, Skill, Koşu, Rapor, Bağlantı, Çalışma alanı, Taslak.

## Açık tema

Yapılmadı. Belirteçler anlamsal adlı olduğu için `:root[data-theme='light']` altında aynı adların ikinci bloğuyla eklenebilir.
