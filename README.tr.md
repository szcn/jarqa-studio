<div align="center">

<img src="docs/assets/logo.svg" alt="JARQA Studio logosu" width="96" height="96">

# JARQA Studio

[English](README.md) · **Türkçe**

</div>

Sohbetle yönetilen, yerel çalışan bir QA çalışma alanı. Görevi doğal dille yazarsınız; uzman ajanlar planlar, gerçek tarayıcı ve HTTP ile test koşar, sonucu kanıtla doğrular ve raporlar. Test hükmünü model değil, sunucunun deterministik doğrulaması verir.

Depo hiçbir test verisi, hesap ya da bilgi deposu içeriğiyle gelmez; ortamlarınızı, bağlantılarınızı ve verinizi siz tanımlarsınız.

## Bir koşu nasıl ilerler

<p align="center"><img src="docs/assets/run-flow.svg" alt="Koşu akışı (animasyonlu): testi sohbette anlatırsınız; Studio anlar ve planlar, ajanları seçip skill'leri birleştirir, gerçek tarayıcıda ve gerçek HTTP ile koşar, kanıt toplar. Sunucudaki deterministik doğrulayıcı kanıttan geçti, kaldı ya da sonuçsuz kararını verir; ajanın bitti demesi karar değildir. Ardından rapor yazılır ve skill iyileştirmeleri onayınıza sunulur." width="900"></p>

<p align="center"><img src="docs/assets/features.svg" alt="Dokuz özellik. Çekirdek: Skill Mode, uzman ajanlar, kanıta dayalı sonuç, raporlar, test ortamları, MCP sunucusu. İsteğe bağlı: Jira, bilgi tabanı (Hindsight), mobil." width="900"></p>

## UI, API ve güvenlik testleri

<p align="center"><img src="docs/assets/test-types.svg" alt="Tek çalışma alanında üç test türü: gerçek tarayıcıda UI testi (UI Test Expert), gerçek HTTP ile API testi (API Test Expert) ve yalnız okuyan güvenlik denetimleri (Security QA Expert). Her denetim kanıtını kaydeder, sonucu sunucu verir." width="900"></p>

Tek çalışma alanı, tek sonuç kuralı. UI Test Expert gerçek tarayıcıyı, API Test Expert gerçek HTTP isteklerini kullanır; Security QA Expert yalnız okuyan denetimler yapar. Her denetim kanıtını saklar; geçti ya da kaldı kararını sunucu verir. Mobil uygulamalar için: [Android ve iPhone'da mobil test](#android-ve-iphoneda-mobil-test).

## Android ve iPhone'da mobil test

<p align="center"><img src="docs/screenshots/mobile-run.gif" alt="Canlı koşu (animasyonlu): ajan Ayarlar uygulamasını açıp Erişilebilirlik sayfasına gidiyor, önce Pixel 8 emülatöründe, sonra iPhone 17 simülatöründe; solda süren test, sağda cihazın adı, son adım ve canlı ekranı" width="900"></p>

Sohbete yazmanız yeter, örneğin _"Ayarlar uygulamasını hem Android'de hem iPhone'da test et: açılıyor mu, Erişilebilirlik sayfası açılıyor mu?"_ Mobile Test Expert gerçek ekranı kullanır; koşu ekranında cihazın adı, süren adım ve canlı görüntü durur. Animasyon gerçek bir koşudandır: emülatör ve simülatörde dört test, 56 saniye.

<p align="center"><img src="docs/screenshots/mobile-report.png" alt="Rapor: iOS ve Android için birer çubuk, iki cihazın adı ve açılmış bir Android testi; yapılan adımlar, beklenen ve gerçekleşen sonuç, telefonun ekran görüntüsü" width="900"></p>

**Rapor** her platformu cihazıyla, her testi de yapılan adımlar, beklenen, gerçekleşen ve cihazın ekran görüntüleriyle gösterir.

**Ne gerekir**

- Bir bilgisayar: Mac (Android emülatörü, kabloyla takılı Android telefon ya da iPhone simülatörü) veya Windows (Android emülatörü ya da takılı Android telefon).
- Test edilecek uygulama. Ortak sunucuda Ayarlar → "Test uygulamaları"na bir kez yükleyin, Studio cihaza kendisi kurar (Android `.apk`; iPhone simülatörü için içinde tek `.app` olan `.zip`). Studio kendi Mac'inizdeyse uygulama cihazda kurulu olmalı. Depo mobil uygulama içermez; görüntülerde cihazların kendi Ayarlar uygulaması var.
- **Studio kendi Mac'inizdeyse:** Bağlantılar → "Dış MCP sunucuları"na bir mobil otomasyon sunucusu (ör. `@mobilenext/mobile-mcp`) ekleyin.
- **Studio ortak bir sunucudaysa:** herkes Ayarlar → "MCP anahtarım" altındaki tek satırı kendi bilgisayarında (Mac: Terminal, Windows: PowerShell) yapıştırır. Bu satır bilgisayarı bağlar, Studio'yu Claude Desktop ve Claude Code'a ekler. Testi sunucu yönetir; telefon, emülatör ya da simülatör kişinin kendi bilgisayarındakidir. Sunucuda `STUDIO_MCP_KEYS_FILE` ve skill kipi (`STUDIO_GUARDS=off`) gerekir; giriş vekilinin dışında kalacak uçlar ve önce okunacak güvenlik notu [`deploy/pod.example.yaml`](deploy/pod.example.yaml) içinde.

<p align="center"><img src="docs/screenshots/mobile-setup.png" alt="Ayarlar: tek satırlık kurulum komutu ve altında bağlanan bilgisayar, Pixel 8 ve iPhone 17 ile" width="700"></p>

**Sınırlar.** Gerçek iPhone henüz desteklenmiyor; iPhone testi simülatörde koşar. Windows kurulumu gerçek bir Windows bilgisayarda henüz denenmedi.

## Skill ile kullanıcı kabul testi (UAT)

<p align="center"><img src="docs/assets/uat-story.svg" alt="Dört adımda kullanıcı kabul testi: UAT skill'i içe aktarılır ve doğrulanır; UI Test Expert'e atanır; sohbette kabul kriterleriyle UAT istenir; koşu her kriter için bir senaryo sınar ve onay görünümü ile bir öneriyle biter." width="900"></p>

Skill'ler ajanlara ekibinizin çalışma biçimini öğretir. Bir `SKILL.md` klasörünü içe aktarın, bir ajana atayın ve düz cümleyle isteyin. [`docs/examples/uat-skill`](docs/examples/uat-skill) altındaki örnek, UAT'yi iş sahibinin yapacağı gibi koşar: her kabul kriteri için bir senaryo, her biri için kanıt ve kabul ya da ret önerisi.

## Ekran görüntüleri

Aşağıdaki görüntülerin hepsi, bu depodaki örnek uygulama **Pazar** üzerinde yapılmış gerçek koşulardandır.

<p align="center">
  <img src="docs/screenshots/skill-mode.png" alt="Skill Mode: solda sohbet ve orkestratörün kararı, sağda UI Test Expert ajanının skill'lerini ve araç çağrılarını gösteren çalışma alanı" width="900">
</p>

**Skill Mode.** Solda sohbet, sağda ajanın gerçekten yaptıklarını izleyen çalışma alanı.

<p align="center">
  <img src="docs/screenshots/report.png" alt="Biten bir koşu: bir test geçti, biri engellendi; her doğrulamada beklenen ve gerçekleşen değer ile kanıt bağlantısı" width="900">
</p>

**Koşu sonucu.** Testler ve sonuçları (burada biri geçti, biri engellendi); her doğrulama beklenen ve gerçekleşen değeriyle, kanıtıyla.

<p align="center">
  <img src="docs/screenshots/environments.png" alt="Ortamlar: yalnız okumaya kilitli bir üretim ortamı ve yazmaya açık bir test ortamı" width="900">
</p>

**Ortamlar.** Her ortamın adresi ve yazma politikası; üretim her zaman yalnız okunur.

<p align="center">
  <img src="docs/screenshots/agents.png" alt="Ajanlar: API Test Expert, Business Domain Expert, Evidence & Report Analyst gibi yerleşik uzman ajanlar; her birinin rolü, atanmış skill'leri ve son çalıştırması" width="900">
</p>

**Ajanlar.** Her biri kendi yönergesi, skill'leri ve izinli araçlarıyla çalışan yerleşik uzmanlar. Çoğaltıp kendinize uyarlayabilirsiniz.

<p align="center">
  <img src="docs/screenshots/agent-create.png" alt="Ajan düzenleyici, Skill'ler sekmesi: Acceptance Criteria Coverage ve API Functional Testing gibi skill'leri işaretli özel bir Checkout Test Expert" width="900">
</p>

**Kendi ajanınız.** Özel bir ajan ve ona atanmış skill'ler; tanım kaydedilmeden önce doğrulanır.

<p align="center">
  <img src="docs/screenshots/skills.png" alt="Skill kütüphanesi: Acceptance Criteria Coverage, Accessibility Review, API Contract Validation gibi 21 yerleşik skill, her biri geçerli, sürümü ve adım sayısıyla" width="900">
</p>

**Skill'ler.** Her skill diskte gerçek bir `SKILL.md` dosyasıdır; Claude'un skill biçimiyle uyumludur.

<p align="center">
  <img src="docs/screenshots/skill-import.png" alt="İçe aktarılmış bir skill, Checkout Flow Testing: üst verisi, iş akışı adım sayısı, etiketleri ve görev türleri, 'içe aktarıldı' bildirimiyle" width="900">
</p>

**Skill içe aktarma.** Studio klasörü doğrular; üst veriyi, iş akışını ve hangi görevlerde kullanılacağını gösterir.

<p align="center">
  <img src="docs/screenshots/api-run.png" alt="Pazar örnek uygulamasına API koşusu: geçti ve sunucuda doğrulandı; API Test Expert, skill'leri ve gönderdiği gerçek HTTP istekleri" width="900">
</p>

**API koşusu.** API Test Expert'in gönderdiği gerçek istekler; yöntem, durum kodu ve süre.

<p align="center">
  <img src="docs/screenshots/api-run-matrix.png" alt="API koşusunun test matrisi: dört test geçti; her doğrulama beklenen ve gerçekleşen değeri ve kanıt olarak HTTP isteğiyle" width="900">
</p>

**Test matrisi.** Her doğrulama beklenen ve gerçekleşen değeriyle, onu kanıtlayan isteğe bağlı.

<p align="center">
  <img src="docs/screenshots/security-run.png" alt="Güvenlik koşusu: iki salt okur denetim geçti; oturum isteyen uçlar oturumsuz isteği reddediyor ve arama kaçışsız girdiyi yansıtmıyor; her biri kanıtıyla" width="900">
</p>

**Güvenlik koşusu.** Yalnız okuyan denetimler (burada oturum reddi ve aramada yansıma), her biri kanıtıyla.

MCP sunucusunun canlı izleme ve hesap sayfaları: [`apps/mcp/README.md`](apps/mcp/README.md#what-you-see) (İngilizce).

## Gereksinimler

- Node.js 26 ya da üstü
- macOS. Test takımı CI'da Linux'ta (Ubuntu) da geçiyor; uygulamanın kendisi orada henüz denenmedi. Windows denenmedi.
- Gerçek model için kurulu ve giriş yapılmış Claude Code (≥ 2.1.248). Yoksa uygulama yine açılır, Bağlantılar ekranı durumu gösterir; ileti gönderilemez.
- Test takımı (tarayıcı motoru ve uçtan uca testler) için Chromium: `./pnpm exec playwright install chromium`

pnpm'i ayrıca kurmanız gerekmez: depodaki `./pnpm` betiği sabit sürümü (12.30.1) `.tools/` altına kendisi kurar.

## Kurulum ve çalıştırma

```sh
./pnpm install
./pnpm dev
```

Arayüz: <http://127.0.0.1:8900> · Sunucu: <http://127.0.0.1:8901>

Tek portta, derlenmiş haliyle:

```sh
./pnpm build
./pnpm start      # http://127.0.0.1:8901
```

Denemek için depoda iki yerel fikstür vardır: kasıtlı kusurlu hedef uygulama "Pazar" ve sahte Jira.

```sh
./pnpm target-app                    # http://127.0.0.1:8890 (TARGET_APP_PORT ile 8890–8899)
JIRA_MOCK_PORT=8904 ./pnpm jira-mock # yalnız izinli portlarda (8902, 8903, 8904, 8919)
```

## Yapılandırma

Hepsi isteğe bağlıdır; `.env.example` dosyasını `.env` olarak kopyalayıp değiştirebilirsiniz. Tablo temel ayarları sayar; ötekiler ilgili belgede ve `apps/server/src/config.ts` içinde açıklanır.

| Değişken                    | Varsayılan        | Açıklama                                                                                                                                                                                                                                    |
| --------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STUDIO_HOST`               | `127.0.0.1`       | Sunucunun bağlandığı adres. Dış adres için `STUDIO_ALLOW_REMOTE=1` gerekir.                                                                                                                                                                 |
| `STUDIO_ALLOWED_HOSTS`      | —                 | Uzak kipte (`STUDIO_ALLOW_REMOTE=1`) tarayıcının kullanabileceği ad/adresler (virgülle). Geri döngü ve `STUDIO_HOST` (joker değilse) her zaman geçer; `0.0.0.0` / `::` ile zorunludur. Başka `Host` başlığı 403 alır (DNS yeniden bağlama). |
| `STUDIO_ALLOWED_ORIGINS`    | —                 | Ek tarayıcı kökenleri (virgülle, tam köken). Boşsa geliştirme arayüzünün kökeni kabul edilir.                                                                                                                                               |
| `STUDIO_PORT`               | `8901`            | Sunucu portu                                                                                                                                                                                                                                |
| `STUDIO_WEB_PORT`           | `8900`            | Geliştirme arayüzü portu                                                                                                                                                                                                                    |
| `STUDIO_DATA_DIR`           | `./storage`       | Veritabanı, tanımlar, kanıt ve loglar                                                                                                                                                                                                       |
| `STUDIO_LOG_LEVEL`          | `info`            | Log düzeyi                                                                                                                                                                                                                                  |
| `STUDIO_DEFAULT_MODEL`      | `claude-opus-5-6` | Koşu model belirtmediğinde kullanılan model (Claude Code'unuz listeliyorsa). `none`: seçimi Claude Code'a bırakır.                                                                                                                          |
| `STUDIO_KNOWLEDGE_ENABLED`  | kapalı            | Bilgi deposu modülü (Hindsight; ayrı kurulur). Adres `STUDIO_KNOWLEDGE_URL` (yalnız loopback, ör. `http://127.0.0.1:8928`). API anahtarı burada kabul edilmez, yalnız işletim sistemi anahtarlığında durur. Ayrıntı: `docs/KNOWLEDGE.md`.   |
| `STUDIO_MOBILE_BUILDS_FILE` | —                 | İsteğe bağlı: Jira işinin Android test build'ini Bitrise'da bulur, indirir ve test cihazına kurar. Tanım dosyasının yolu, ör. `config/mobile-builds/example.json`. Ayrıntı: `docs/APP-BUILDS.md`.                                           |

Veritabanı `storage/studio.db`, loglar `storage/logs/server.log` altındadır. Sıfırlamak için sunucuyu durdurup `storage/` içeriğini silin.

Sırlar (Jira belirteci, test hesabı parolası, MCP sırları) yapılandırma dosyasına yazılmaz; arayüzden girilir ve işletim sisteminin anahtarlığında durur.

## İsteğe bağlı bileşenler

Hiçbiri temel kullanım için gerekmez.

- **Bilgi deposu (Hindsight).** Ajanların gereksinim ve alan bilgisini hatırlaması için. Hindsight ayrı kurulur; Studio onu kurmaz ve paketlemez. Depoya konan veri tümüyle size aittir: kendi kaynaklarınızı siz içe alırsınız. Ayrıntı: `docs/KNOWLEDGE.md`.
- **Jira.** Bağlantılar ekranından kendi Jira sitenizi ve API belirtecinizi tanımlarsınız; okuma, koşuyu işe bağlama ve onaya bağlı yazma. Ayrıntı: `docs/JIRA.md`.
- **Slack.** Bir kanalda Studio'yu anarak test başlatırsınız; ilerleme, sorular ve sonuç aynı başlığa yazılır. Studio Slack'e kendisi bağlanır, dışarıya açık adres gerekmez. Ayrıntı: `docs/SLACK.md`.
- **Tasarım kaynakları (Figma, Zeplin).** Jira işinin ekleri ve metnindeki Figma / Zeplin bağlantıları test için okunur; rapor hangisinin okunduğunu, hangisinin neden okunamadığını yazar. Belirteçler Bağlantılar ekranından girilir. Ayrıntı: `docs/SOURCES.md`.
- **Dış MCP sunucuları.** Bağlantılar → "Dış MCP sunucuları" ile kendi MCP sunucularınızı (ör. bir veritabanı sorgu sunucusu) ajanlara verebilirsiniz. Ayrıntı: `docs/EXECUTION.md` → "Dış MCP bağlantıları".
- **Mobil test.** `mobile-test-expert` ajanı iOS/Android uygulamasını bir mobil otomasyon MCP sunucusu üzerinden, bu makinede açık bir simülatör ya da emülatörde sürer. Mobil MCP sunucusunu ve test uygulamasını (simülatör derlemesi ya da APK) siz sağlarsınız; depo ikisini de içermez. Ortak kurulumda cihaz kişinin kendi bilgisayarındadır: [Android ve iPhone'da mobil test](#android-ve-iphoneda-mobil-test).
- **Uzaktan kullanım (MCP sarmalayıcı).** `apps/mcp`, Studio'nun yerel API'sini bir MCP sunucusu olarak sunar; bir MCP istemcisinden koşu başlatıp raporu okuyabilirsiniz. İsteğe bağlı kişisel anahtarlarla her ekip arkadaşı kendi anahtarını ve kendi Claude hesabını kullanır (hesap sohbetteki karttan bağlanır); davet kodlu kayıt sayfasıyla kişi anahtarını kendisi alır ve sınırlı kullanıcı rolüyle çalışır. Belirteç, anahtarlar ve tünel kurulumu: `apps/mcp/README.md` (İngilizce).

## Test

```sh
./pnpm typecheck   # tip denetimi
./pnpm lint        # ESLint
./pnpm test        # birim + bütünleşme (Vitest)
./pnpm test:e2e    # Playwright, betikli model, kendi portları ve geçici veri diziniyle
./pnpm verify      # hepsi sırayla, derleme dahil
```

Bu takımlar model çağırmaz ve abonelik kotası harcamaz. Ayrıntı: `docs/TESTING.md`.

## Portlar

Varsayılan kurulumda her şey yalnız 127.0.0.1'e bağlanır.

| Port              | Kullanım                                                           |
| ----------------- | ------------------------------------------------------------------ |
| 8900 / 8901       | Geliştirme arayüzü / sunucu                                        |
| 8911 – 8914       | Uçtan uca testler (`STUDIO_E2E_PORT_BASE` ile değişir)             |
| 8890 – 8899       | Hedef uygulama fikstürü (yalnız test)                              |
| 8902 – 8904, 8919 | Sahte Jira fikstürü (yalnız test)                                  |
| 8925              | MCP sarmalayıcı (`apps/mcp`, isteğe bağlı)                         |
| 8928              | Hindsight API için belgelerde kullanılan örnek port (ayrı kurulum) |

## Belgeler

| Belge                   | Konu                                       |
| ----------------------- | ------------------------------------------ |
| `docs/PRODUCT.md`       | Ürün tanımı ve değişmez kurallar           |
| `docs/ARCHITECTURE.md`  | Mimari                                     |
| `docs/AGENTS.md`        | Ajan tanımı, çalışma zamanı, araç kataloğu |
| `docs/SKILLS.md`        | Skill biçimi ve deposu                     |
| `docs/EXECUTION.md`     | Test yürütme, kanıt, dış MCP bağlantıları  |
| `docs/EVENTS.md`        | Olay envanteri                             |
| `docs/REPORTS.md`       | Raporlar                                   |
| `docs/JIRA.md`          | Jira bağlantısı                            |
| `docs/SLACK.md`         | Slack bağlantısı                           |
| `docs/SOURCES.md`       | Jira işinin ekleri ve tasarım kaynakları   |
| `docs/EXTERNAL-APPS.md` | Studio'yu başka bir uygulamadan kullanma   |
| `docs/KNOWLEDGE.md`     | Bilgi deposu (Hindsight)                   |
| `docs/DESIGN_SYSTEM.md` | Tasarım sistemi                            |
| `docs/TESTING.md`       | Testler                                    |
| `apps/mcp/README.md`    | MCP sarmalayıcı                            |
| `library/README.md`     | Yerleşik ajan ve skill ekleme kuralları    |

Depoda çalışan yapay zekâ kodlama araçları için kılavuz: `CLAUDE.md`.

## Deneysel özellikler

- **Test hesabı edinme** (`STUDIO_ACCOUNT_ACQUISITION_FILE`): varsayılan kapalıdır ve belirli bir SQL sorgu sarmalayıcısı sözleşmesine göre yazılmıştır; kendi aracınıza uyarlamadan çalışmaz. Ayrıntı: `docs/ARCHITECTURE.md`.

## Yıldız geçmişi

<a href="https://star-history.com/#szcn/jarqa-studio&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=szcn/jarqa-studio&type=Date&theme=dark">
    <img alt="szcn/jarqa-studio yıldız geçmişi grafiği" src="https://api.star-history.com/svg?repos=szcn/jarqa-studio&type=Date" width="700">
  </picture>
</a>

## Lisans

MIT. Bkz. `LICENSE`.
