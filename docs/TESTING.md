# Test

```sh
./pnpm verify       # hepsi: tip denetimi, lint, birim + bütünleşme, derleme, uçtan uca
```

`verify` hiçbir aşamada gerçek model çağırmaz ve dış sisteme bağlanmaz: model betiklidir, Jira yerel sahte sunucudur, hedef uygulama depodaki "Pazar"dır.

## Katmanlar

| Katman              | Komut                                         | Nerede                         | Ne sınar                                                                                                        |
| ------------------- | --------------------------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| Tip denetimi        | `./pnpm typecheck`                            | tüm paketler                   | `tsc --noEmit`, katı kip                                                                                        |
| Lint                | `./pnpm lint`                                 | tüm depo                       | ESLint + typescript-eslint + React hooks kuralları                                                              |
| Birim (sözleşme)    | `./pnpm exec vitest run --project contracts`  | `packages/contracts/test`      | Zod şemaları: durum / hüküm ayrımı, olay zarfı, yerleşim kuralları, rapor, Jira ve bilgi sözleşmeleri           |
| Birim (arayüz)      | `./pnpm exec vitest run --project web`        | `apps/web/src/**/*.test.ts(x)` | API istemcileri, olay eşitlemesi, görünüm modeli, çalışma alanı yerleşimi, sayfalar ve bileşenler               |
| Bütünleşme (sunucu) | `./pnpm test:integration`                     | `apps/server/test`             | Gerçek SQLite, gerçek soket: göçler, uçlar, hata biçimi, köken denetimi, WebSocket, yürütme motoru, Jira, bilgi |
| MCP sarmalayıcı     | `./pnpm exec vitest run --project mcp`        | `apps/mcp/test`                | Araçlar ve HTTP yüzeyi, sahte bir Studio'ya karşı                                                               |
| Uçtan uca           | `./pnpm test:e2e`                             | `tests/e2e`                    | Gerçek Chromium, üretim derlemesi, gerçek sunucu süreci, betikli model                                          |
| Hedef uygulama      | `node tests/fixtures/target-app/selfcheck.ts` | `tests/fixtures/target-app`    | "Pazar"ın kendi davranışı ve kasıtlı kusurları; elle koşulur                                                    |
| Temiz kurulum       | `sh tests/e2e/clean-install.sh`               | geçici dizin                   | Depo kopyasında kurulum, tip denetimi, derleme, sunucu açılışı; elle koşulur                                    |

`./pnpm test` dört Vitest projesinin hepsini (`contracts`, `web`, `server`, `mcp`), `./pnpm test:unit` yalnız `contracts` ve `web` projelerini koşar. Tek dosya: `./pnpm exec vitest run <yol>`; tek E2E dosyası ya da testi: `./pnpm test:e2e tests/e2e/<dosya>` ve `-g "<ad>"`.

Tarayıcı motoru testleri ve uçtan uca testler için Chromium bir kez kurulur: `./pnpm exec playwright install chromium`.

## Kurallar

- **Veritabanı taklit edilmez.** Sunucu testleri geçici dizinde gerçek SQLite kullanır.
- **Uçtan uca testler üretim derlemesine karşı koşar:** kullanıcıya giden şey sınanır. Takım başlarken `./pnpm build` çalışır; her test, geçici veri diziniyle açılan gerçek bir sunucu süreci alır. `/dev/*` sayfalarının üretimde bulunmadığı da sınanır.
- **Testler gerçek veriye dokunmaz:** her sunucu geçici `STUDIO_DATA_DIR` ile açılır; `storage/` kullanılmaz.
- **Model taklidi yalnız testte:** birim, bütünleşme ve arayüz E2E testleri betikli sağlayıcı kullanır; Claude çağrılmaz, kota harcanmaz. Ürünün çalışma anında taklit yoktur.
- **Yürütme taklit edilmez.** Betikli model kullanan testlerde de tarayıcı, HTTP ve yürütme motoru gerçektir; hedef, `tests/fixtures/target-app` altındaki "Pazar" uygulamasıdır. Yalnız motor çekirdeğinin birim testleri sahte motor arayüzleri kullanır (`apps/server/test/execution-fakes.ts`).
- **Dış sisteme gidilmez.** Jira testleri yerel sahte Jira'ya (`tests/fixtures/jira-mock`) karşı koşar ve işletim sistemi anahtarlığı yerine bellek içi gizli değer deposu kullanır. Bilgi deposu (Hindsight) ve MCP bağlantıları için de test içi sahte sunucular vardır (`apps/server/test/knowledge-fakes.ts`, `mcp-fixture-server.ts`).
- **Sahte veri yalnız testte ve `/dev/*` sayfalarında** bulunur.
- **Cevap anahtarı Studio'ya gösterilmez.** Hedef uygulamanın kasıtlı kusurları `tests/fixtures/target-app/DEFECTS.md` içindedir; ajan ve sunucu bu dosyayı okumaz, test yalnız sonucu onunla karşılaştırır.
- **Ürün hatası testte gizlenmez.** Bilinen bir hata yüzünden geçmeyen test silinmez ya da gevşetilmez; `test.fixme` ile, hatayı adlandıran yorumla işaretlenir.
- **Testler ekranla yetinmez:** arayüz testleri gördüğünü sunucunun yanıtıyla ve gerektiğinde diskteki dosyayla (`SKILL.md`, `AGENT.md`, kanıt) karşılaştırır. Gizli değer testleri değerin sayfada, tarayıcı deposunda, yanıtlarda, olay kanalında, logda ve veri dizininde bulunmadığını denetler.

## Portlar

Bütün test süreçleri yalnız `127.0.0.1`'e bağlanır; geliştirme portlarına (8900, 8901) dokunulmaz.

| Port              | Kullanım                                                                           | Değiştirmek için                           |
| ----------------- | ---------------------------------------------------------------------------------- | ------------------------------------------ |
| 8911 – 8914       | E2E: tek port sunucu, vekil, arka uç, yabancı köken (`tests/e2e/helpers/ports.ts`) | `STUDIO_E2E_PORT_BASE` (dört ardışık port) |
| 8899              | E2E'nin başlattığı hedef uygulama                                                  | `STUDIO_E2E_TARGET_PORT`                   |
| 8898              | E2E'nin yedek adresi (kayıtlı olmayan ortam senaryoları)                           | `STUDIO_E2E_SPARE_PORT`                    |
| 8891              | E2E'nin sahte Jira'sı                                                              | `STUDIO_E2E_JIRA_PORT` (8904 olamaz)       |
| 8890              | E2E'nin ikinci sahte Jira sitesi (varsayılan: ilkinin bir eksiği)                  | `STUDIO_E2E_JIRA_PORT_2`                   |
| 8902 – 8909, 8919 | Sunucu bütünleşme testlerinin sabit portları                                       | —                                          |
| 8890              | `./pnpm target-app` (elle)                                                         | `TARGET_APP_PORT`                          |
| 8904              | `./pnpm jira-mock` (elle)                                                          | `JIRA_MOCK_PORT` (8902, 8903, 8904, 8919)  |

- E2E tek işçiyle koşar. Aynı makinede iki E2E takımı aynı anda koşacaksa biri yukarıdaki değişkenlerle kendi portlarını verir, örneğin:

  ```sh
  STUDIO_E2E_PORT_BASE=8921 STUDIO_E2E_TARGET_PORT=8894 STUDIO_E2E_SPARE_PORT=8892 \
    STUDIO_E2E_JIRA_PORT=8897 STUDIO_E2E_JIRA_PORT_2=8896 ./pnpm test:e2e
  ```

- Hedef uygulama bilerek 8890 – 8899 aralığındadır: Studio kendi port aralığını (8900 – 8929) test ortamı olarak kaydetmeyi reddeder.
- Sunucu testlerinde Vitest dosyaları paralel koşar. Sabit portta dinleyen her dosyanın kendi portu vardır; iki dosya aynı portu kullanırsa `EADDRINUSE` alınır. Sahte Jira'yı sabit portta açan yardımcı `mockOn` (`apps/server/test/jira-helpers.ts`) yalnız 8902, 8903, 8905, 8906 ve 8919'u kabul eder. Yeni bir dosya sabit porta ihtiyaç duymuyorsa port 0 (işletim sisteminin verdiği boş port) kullanır; duyuyorsa önce aralıkta kullanılmayan bir port seçilir (`grep -rn "89[01][0-9]" apps/server/test`).
- 8930 bir sunucu değildir: yürütme testlerinde kayıtlı ama erişilemeyen hedef adresi olarak kullanılır.
- Elle başlatılan `./pnpm jira-mock` ve `./pnpm target-app` test takımlarıyla aynı aralığı paylaşır; testler koşarken aynı portta açık bırakılmaz.

## Betikli model

Arayüz E2E'si sunucuyu `tests/e2e/helpers/test-server.ts` girişiyle başlatır: gerçek sunucunun aynısıdır, yalnız model çalışma zamanı betiklidir. Sunucu testleri aynı işi `apps/server/test/fake-provider.ts` ile yapar. Betikli model gerçek Studio araçlarını çağırır (`skill.draft`, `plan.submit`, `agent.run`, `run.start`, tarayıcı ve HTTP araçları); sunucu bunları gerçek dosyalara, tablolara ve gerçek yürütme motoruna işler. Ajanın sahip olmadığı araç, üründeki gibi reddedilir.

Yanıtı, istemdeki işaretler yönlendirir. İşaret taşımayan ileti `yanıt: <istem>` ile yanıtlanır. Tam liste ve her işaretin ürettiği adımlar `test-server.ts` dosyasının başındaki açıklamadadır; başlıcaları:

| İşaret                                                                                     | Ne yapar                                                                                                         |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `[[slow]]`, `[[hang]]`, `[[markdown]]`, `[[context]]`                                      | Uzun akış, susan akış, Markdown ve ham HTML içeren yanıt, oturumun gördüğü istemler                              |
| `[[fail:<kod>]]`, `[[once-fail]]`                                                          | O hata koduyla biter; ilk denemede hata, yeniden denemede başarı                                                 |
| `[[skill-draft]]`, `[[skill-draft-v2]]`, `[[skill-draft-invalid]]`, `[[skill-save]]`       | Skill taslağı, devam taslağı, geçersiz taslak, kayıt                                                             |
| `[[agent-draft]]`, `[[agent-save]]`, `[[save-approval]]`                                   | Ajan taslağı ve kaydı; kayıt onayı sorusu                                                                        |
| `[[plan]]`, `[[plan-invalid]]`, `[[ask]]`                                                  | Geçerli test planı, reddedilen plan (`passed` taşıyan senaryo), soru kartı                                       |
| `[[skill-read:<ad>]]`, `[[agent-run:<kimlik>]]`, `[[handoff:<kimlik>]]`, `[[tool-denied]]` | Skill okuma, alt ajana iş verme, devir, reddedilen araç çağrısı                                                  |
| `[[select-repair]]`, `[[select-invalid]]`                                                  | Ajan / skill seçiminde tek onarım; her yanıtın geçersiz olması                                                   |
| `[[run-login:<adres>]]`, `[[run-api:<adres>]]`, `[[run-mixed:<adres>]]`                    | Hedef uygulamaya karşı geçen koşular: giriş, API, tarayıcı + API                                                 |
| `[[run-login-fail:<adres>]]`, `[[run-login-fail-verified:<adres>]]`                        | Bir testi başarısız koşu; ikincisi başarısızlığı yeniden doğrular ve hata kaydı yazar                            |
| `[[run-public-fail:<adres>]]`                                                              | Giriş yapmadan başarısız olan test: ekran görüntüsü hassas değildir, hata taslağı onu paylaşılabilir kanıt taşır |
| `[[run-ask:<adres>]]`, `[[run-unknown-env]]`                                               | Gizli girdiyi `user.ask` ile isteyen koşu; kayıtlı olmayan ortam (ret, sonra ortam onayı sorusu)                 |
| `[[run-slow:<adres>]]`, `[[run-hold:<adres>]]`, `[[run-long:<adres>]]`                     | Duraklatma / durdurma testleri için yavaş ya da durdurulana dek süren koşu; uzun olay akışı                      |
| `[[run-planned:<adres>]]`, `[[narrative-fail]]`                                            | Plana izlenebilir koşu; rapor anlatımının başarısız olması                                                       |
| `[[graph-plan]]`, `[[graph-hold]]`                                                         | Görev grafiği gönderimi                                                                                          |

Bir istemde tek koşu işareti bulunur. Koşu işareti sessizce geçmez: gereken araç sunulmuyorsa yanıt, aracı adlandıran `unsupported` hatasıyla biter.

Sunucunun ortam değişkenleri test başına `test.use({ studioEnv: { … } })` ile verilir. Sağlayıcı durumu `STUDIO_TEST_PROVIDER_STATE` ile (bağlı, giriş gerekli, kurulu değil …), API anahtarı kartı `STUDIO_TEST_API_PROVIDER: '1'` ile açılır; `STUDIO_TEST_PLAIN: '1'` sağlayıcının araç kullanımını kapatır. Bu değişkenleri yalnız betikli giriş okur; ürünün girişi (`apps/server/src/main.ts`) okumaz.

## Fikstürler

- **Hedef uygulama "Pazar"** (`tests/fixtures/target-app`): giriş, ilan listesi ve API'si olan, kasıtlı kusurlar ekilmiş küçük bir uygulama. `./pnpm target-app` ile elle de açılır (`http://127.0.0.1:8890`). `/__control` uçları (`TARGET_APP_CONTROL=1` ya da `startTargetApp({ faults: true })`) arıza ekler ve durumu sıfırlar. Ayrıntı: `tests/fixtures/target-app/README.md`.
- **Sahte Jira** (`tests/fixtures/jira-mock`): Cloud ve Data Center yüzeylerini, senaryolu kayıtları (`DEMO-*`) ve `/__mock/*` denetim uçlarını sunar. `./pnpm jira-mock` ile elle de açılır. Ayrıntı: `tests/fixtures/jira-mock/README.md`.
- **Geçici kütüphane** (`tests/e2e/helpers/fixture-library.ts`): E2E sunucusu depodaki `library/` yerine küçük bir kütüphaneyle açılır (ajanlar `qa-orchestrator`, `skill-architect`, `ui-test-expert`; skill'ler `form-validation`, `api-contract`). Testler `library/` dizinini değiştirmez.

## Uçtan uca yardımcıları

`tests/e2e/helpers/` altında:

- `fixtures.ts`: Playwright fikstürleri. `studio` fikstürü test başına sunucuyu başlatır ve durdurur; `studioEnv` seçeneği ek ortam değişkeni verir.
- `server.ts`: sunucu sürecini başlatma, sağlık ucunu bekleme, durdurma ve portun serbest kaldığını denetleme; sahte Jira portları.
- `ports.ts`: takımın portları ve adresleri.
- `chat.ts`: sohbet eylemleri (ileti gönderme, yanıtı bekleme).
- `axe.ts`: erişilebilirlik taraması.

Dosyalar `NN-<konu>.spec.ts` biçiminde numaralanır ve sırayla koşar. Kapsam: platform ve gezinme, sohbet (akış, durdurma, yeniden deneme, yeniden bağlanma), bağlantılar, skill ve ajan düzenleme, sohbetten taslak, koşular ve canlı tarayıcı, kanıt ve API inceleyici, ortamlar ve soru kartları, çalışma alanı, raporlar, yeniden koşu ve karşılaştırma, Jira (bağlantı, panel, hata taslağı), bilgi deposu, görev grafiği ve skill bileşimi; ayrıca sahte veri yokluğu, beş ekran boyutunda taşma / konsol hatası / başarısız ağ isteği denetimi, klavyeyle gezinme ve axe taraması.

Başarısız testin izi `test-results/`, HTML raporu `playwright-report/`, testlerin aldığı ekran görüntüleri `test-results/screenshots/` altındadır (hepsi git dışı); olağan koşu çalışma ağacını kirletmez.

## Yeni test eklerken

- Arayüz–sunucu sözleşmesi değişiyorsa önce `packages/contracts/test` içinde şema testi yazılır.
- Sunucu davranışı `apps/server/test` altında, gerçek SQLite ve gerekiyorsa gerçek soketle sınanır; ortak kurulum için dizindeki yardımcılar (`helpers.ts`, `agent-helpers.ts`, `browser-helpers.ts`, `http-helpers.ts`, `jira-helpers.ts`) kullanılır.
- Arayüz birim testi bileşenin ya da modülün yanına (`*.test.ts(x)`) konur.
- Kullanıcı akışı `tests/e2e` altında yeni numaralı bir dosyaya ya da ilgili dosyaya eklenir. Yeni bir model davranışı gerekiyorsa `test-server.ts` içine yeni işaret eklenir ve dosyanın başındaki açıklamaya yazılır; testte model yanıtı başka yolla taklit edilmez.
- Testte sabit port, gerçek adres, gerçek kimlik bilgisi ya da şirkete özgü veri bulunmaz; adresler `ports.ts` ve yardımcı sabitlerinden, veriler fikstürlerden gelir.

### Raporun okuma düzeni (K-385 – K-387)

- `packages/contracts/test/report-view.test.ts`: durum adı ("Ürüne sorulacak" dahil), platform grupları, türler, metnin maddelere bölünmesi, açılan testin kutuları, satır metni; alan sınırları.
- `apps/server/test/k385-report-fields.test.ts`: alanlar iki kipte (`STUDIO_GUARDS` açık / kapalı), platform ve sürüm kuralları, `sonuc.json`, geri çekme, 0029 düzeyindeki veri klasörüyle açılış. Cihaz komutları (`adb`, `simctl`) yerine konmuştur: hem `device` hem uygulama adı taşıyan bir mobil araç olayı gönderen test `execution.appVersion` vermelidir, yoksa gerçek cihaza sorulur.
- `apps/server/test/k386-report-view.test.ts`: dosyanın düzeni, süzgeç kuralları, kaçışlama, görüntüler; hata özetinin tek metin oluşu, uzunluğu, maskesi ve bağlantısı.
- `apps/web/src/reports/view/ReportReader.test.tsx`, `pages/runs/RunReportPage.test.tsx`: ekran. Önceki bölümler kapalı "Ayrıntılı kayıt"tadır; onları sınayan test önce `report-record-toggle`'a basar (E2E'de `openRecord` / `openReport`, `helpers/faz6.ts`).
- `tests/e2e/51-report-view.spec.ts` (`[[run-reader]]`): gerçek koşunun raporu, panoya kopyalanan metin, betik ve ağ kapalıyken indirilen dosya, axe, 390 px.

## Gerçek modelle deneme

Depodaki otomatik testlerin hiçbiri gerçek Claude'u, gerçek Jira'yı ya da gerçek bir bilgi deposunu çağırmaz. Bu bütünleşmeler elle denenir: `./pnpm dev` ile Studio açılır, Bağlantılar ekranında sağlayıcının durumu görülür ve hedef olarak `./pnpm target-app` kullanılır. Böyle bir deneme abonelik kotası harcar.

## Elle bakılacaklar

Otomatik testler hizayı ve görsel kaliteyi ölçmez. Arayüz değişikliğinden sonra ekran görüntüleri farklı ekran boyutlarında alınıp gözle incelenir.
