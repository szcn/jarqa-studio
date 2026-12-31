# Mobil test build'i: Bitrise'dan indir, cihaza kur (`app.acquire`)

Bir Jira işinin Android test build'ini Studio bulur, Bitrise'dan indirir, denetler ve cihaza kurar. Ajan yalnız iş anahtarını, cihazı ve gerekirse kullanıcının seçtiği build numarasını verir; uygulamayı, paketi ve adresi seçemez. Seçim kuralı `apps/server/src/app-builds/select.ts`'tedir (saf fonksiyon).

**Kapsam:** Android. iOS yok: Bitrise'daki IPA'lar yalnız gerçek iPhone için, simülatörde açılmaz. **Gerçek bir telefona henüz kurulmadı: iki yol da sahte cihazla sınandı.**

**Hangi cihaza kurulur:**

| Koşu                                  | Cihaz                                                                                                                                              |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cihaz köprüsüyle                      | Testi isteyen kişinin kendi bilgisayarındaki Android telefon ya da emülatör: koşunun etkin cihazı. Telefon için ayrıca sorulmaz                    |
| Köprüsüz (Studio kişinin makinesinde) | O makinedeki Android emülatörü ya da USB ile bağlı Android telefon. Kullanıcı telefonda istemediyse ajan önce sorar. Ağdan bağlı telefona kurulmaz |

Bir koşunun tek yolu vardır: köprüye bağlı koşuda sunucunun kendi `adb`'si hiç kullanılmaz.

## Kullanım

Sohbete düz cümleyle yazmak yeterli:

> XYZ-6940'ın uygulamasını Android emülatörüne kurup açar mısın?

Ajan seçmek gerekmez: yönlendirici işi Mobile Test Expert'e verir. Araç adı ya da "test et" demek de gerekmez. Hangi build'in test edileceği belli değilse ajan sorar; yanıt sohbete build numarasıyla yazılır.

## Kurulum

1. **Tanım dosyası.** Studio `STUDIO_MOBILE_BUILDS_FILE=config/mobile-builds/example.json` ile açılır. Değişken yoksa özellik kapalıdır.
2. **Bitrise belirteci.** Bağlantılar → Bitrise ekranından girilir ve "Erişimi dene" ile sınanır. Belirteç bir daha gösterilmez.
3. **Jira bağlantısı.** İş, yorumları ve bağlı işleri okunur (`JIRA.md`).
4. **Cihaz.** Köprülü koşuda kişi bilgisayarını "MCP anahtarım" ekranındaki komutla bir kez bağlar; Studio'nun yanında `adb` gerekmez. Mac'teki köprü (sürüm 3) kapalı emülatörü VPN'in DNS'iyle kendisi açar. Köprüsüz koşuda `adb` ve bir Android emülatörü ya da USB hata ayıklaması açık, bu bilgisayara izin vermiş bir Android telefon gerekir. Test ortamı kurum ağındaysa emülatör VPN'in DNS sunucusuyla açılmalıdır, yoksa uygulama açılış ekranında kalır. Adres `scutil --dns` çıktısında VPN'in satırındadır:

   ```sh
   emulator -avd <emülatör adı> -no-snapshot -dns-server <VPN'in DNS sunucusu>
   ```

5. **Mobil MCP.** Kurmak için gerekmez; uygulamayı açmak ve kullanmak için gerekir. Denenen sürüm `@mobilenext/mobile-mcp@1.0.23`. Araç süzgecinde şunlar kapalı kalmalıdır:
   - `mobile_install_app`, `mobile_uninstall_app`: kurulum yalnız `app.acquire` ile yapılır.
   - `mobile_login_to_cloud_provider` ve uzak cihaz araçları: uygulama kurum dışına çıkar.
   - `mobile_batch_commands`: adımlarını Studio'nun süzgeci görmez; açık kalırsa yukarıdakiler onun içinden çalışır.
   - `mobile_get_device_logs`: ham logda oturum bilgisi olabilir.

   `MOBILEMCP_DISABLE_TELEMETRY=1` ve `DO_NOT_TRACK=1` kullanım verisi gönderimini kapatır.

## Akış (`apps/server/src/app-builds/service.ts`)

1. **Link.** İşin açıklaması ve en yeni 200 yorumu taranır; hiç Bitrise linki yoksa bağlı işlere bakılır (en çok 10). Yalnız kimlikler alınır: metin, yazar ve kurulum adresi bu yoldan dönmez.
2. **Seçim (`select.ts`).** Linkin dalındaki en büyük numaralı başarılı test build'i seçilir. Link yoksa `feature/`, `fix/` ve `bugfix/<ANAHTAR>` dallarına bakılır. Üç durumda seçim yapılmaz, sorulur: bir kişi başka build'i ya da üretim olabilecek bir paketi gösteriyorsa, bağlı işler farklı dallardan geliyorsa, linklerin hepsi izin listesi dışındaysa.
3. **İndirme (`download.ts`).** Yalnız `https` ve izinli sunucu; dosya isteğine belirteç eklenmez. İmzalı adres hiçbir yere yazılmaz. Dosya önbellektense özeti yeniden hesaplanır.
4. **Paket denetimi (`apk.ts`).** Paket adı indirilen dosyanın kendisinden okunur. İzin listesinde değilse (`com.example.shop.test` dışındaki her şey) cihaza dokunulmaz.
5. **Kurulum, köprülü koşu (`device-bridge/`).** Dosya, köprünün test uygulaması kurma işiyle (`app`) koşunun etkin cihazına gider. Yalnız o koşunun bilgisayarı ve yalnız iş sürerken indirebilir; köprü özeti kurmadan önce denetler. Uygulama kaldırılmaz, **verisi silinmez** (`veri_korundu`; `clearData` istendiyse ayrıca `veri_temizlenmedi`). Kurulum reddedilirse köprünün cümlesi (`message`) kişiye aynen gösterilir. Kişinin cihazda düzeltebileceği bir nedense kod `telefonda_islem_gerekli`'dir: kişi düzeltince ajan aynı koşuda bir kez yeniden çağırır. Sonraki iki adım köprüsüz koşu içindir.
6. **Kurulum, köprüsüz koşu (`adb.ts`).** Cihazın ne olduğu adından değil kendi özelliklerinden okunur; okunamıyorsa kurulmaz. Aynı dosya kuruluysa kurulum atlanır.
   - **Emülatörde** kurulu sürüm daha yeniyse ya da imzası farklıysa uygulama kaldırılıp yeniden kurulur; **uygulama verisi silinir** ve sonuç bunu `veri_silindi` ile söyler.
   - **Telefonda** uygulama kaldırılmaz, veri silinmez. Kaldırma gerekiyorsa kurulum durur (`telefonda_islem_gerekli`). `clearData` uygulanmaz; uygulama önceden kuruluysa sonuç `veri_temizlenmedi` uyarısı taşır. Kullanıcı telefonda istemediyse ajan kurmadan önce sorar, soramıyorsa kurmaz; bu ajanın kuralıdır, sunucu denetlemez.
7. **Doğrulama, köprüsüz koşu.** Cihazdaki dosyanın sha256'sı indirilenle karşılaştırılır.
8. **Kayıt.** Her çağrı `app_builds` tablosunda bir satırdır. Kurulum, aynı çalıştırmanın test koşusuna bağlanır; koşu ve rapor "Test edilen uygulama" bölümünü gösterir. Köprülü koşuda cihaz köprünün verdiği adla, köprüsüz koşuda telefon modeli ve seri numarasının son 4 karakteriyle yazılır; numaranın tamamı bu kayda, bu modülün loguna ve olayına, rapordaki "Test edilen uygulama" bölümüne yazılmaz. Kullanıcının ya da ajanın kendi yazdığı metinde (görev cümlesi, plan, mobil araç çağrıları) geçiyorsa sohbette ve raporda olduğu gibi görünür.

## Sonuç kodları

| Kod                                      | Anlamı ve yapılacak                                                                                                    |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `kuruldu`                                | Build cihazda. Aynı dosya zaten kuruluysa da bu döner                                                                  |
| `indirildi`                              | Köprüsüz koşuda cihaz verilmediği için yalnız indirildi                                                                |
| `secim_gerekli`                          | Kullanıcı build seçmeli; sonuç adayları ve nedeni taşır                                                                |
| `build_yok`, `basarili_build_yok`        | Bu iş için build yok ya da başarılı biten yok                                                                          |
| `artifact_yok`                           | Build var, APK'sı silinmiş                                                                                             |
| `uretim_paketi`, `izinsiz_uygulama`      | Tanım dosyasında izin verilmeyen paket ya da uygulama; kurulmaz                                                        |
| `platform_desteklenmiyor`                | Yalnız iOS build'i var                                                                                                 |
| `jira_okunamadi`, `bitrise_ulasilamadi`  | Kaynağa ulaşılamadı; "build yok" anlamına gelmez                                                                       |
| `yetki_yok`                              | Belirteç yok ya da yetmiyor: Bağlantılar → Bitrise                                                                     |
| `indirme_basarisiz`                      | Dosya indirilemedi ya da boyutu tutmadı                                                                                |
| `cihaz_yok`, `cihaz_desteklenmiyor`      | Cihaz bağlı değil; ya da köprülü koşuda etkin cihaz iPhone, köprüsüz koşuda ağdan bağlı telefon veya tanınamayan cihaz |
| `cihaz_mesgul`                           | Cihazda başka bir koşunun kurduğu uygulama test ediliyor                                                               |
| `telefonda_islem_gerekli`                | Kurulum tamamlanmadı ya da doğrulanamadı; kullanıcının cihazda yapması gereken bir şey var (aşağıda)                   |
| `kurulum_basarisiz`, `dogrulama_tutmadi` | Kurulamadı (köprülü koşuda nedeni `message`) ya da cihazdaki dosya farklı                                              |

`telefonda_islem_gerekli` nedenini `phoneReason` ile söyler. Bu alan ajana dönen sonuçta ve sohbetteki karttadır; `app_builds` tablosuna yazılmaz. Köprülü koşuda kişiye bu tablodaki metin yerine köprünün cümlesi gösterilir; içinde cihazın adı vardır.

| `phoneReason`        | Ne zaman                                                      | Kullanıcı ne yapar                                                    | Köprülü koşuda                                                        |
| -------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `izin_verilmedi`     | Telefon bu bilgisayara izin vermemiş (`unauthorized`)         | Telefondaki izin penceresini onaylar                                  | Köprü koşu başlamadan söyler                                          |
| `surum_yeni`         | Cihazdaki test uygulaması istenen build'den yeni              | Uygulamayı cihazdan kaldırır; verisi silinir                          | Var; köprünün 3. sürümü test build'inde veriyi silmeden eskisine iner |
| `imza_farkli`        | Cihazdaki test uygulamasının imzası farklı                    | Uygulamayı cihazdan kaldırır; verisi silinir                          | Var                                                                   |
| `kurulum_engellendi` | Telefon ya da kullanıcı USB'den kurulumu reddetti             | Ekrandaki soruyu onaylar; Xiaomi ve Samsung'da engelleyen ayara bakar | Var                                                                   |
| `sure_doldu`         | Kurulum zamanında bitmedi; tamamlanıp tamamlanmadığı bilinmez | Ekranda soru varsa yanıtlar, sonra yeniden istenir                    | Var                                                                   |
| `yer_yok`            | Cihazda yer yok                                               | Yer açar                                                              | Var                                                                   |
| `android_eski`       | Telefonun Android sürümü uygulama için eski                   | Başka telefon kullanır                                                | Yok: `kurulum_basarisiz` ve köprünün cümlesi                          |

Metinler sözleşmededir (`packages/contracts/src/app-build.ts`); arayüz ve ajan aynı metni okur.

## Ayarlar

| Değişken                                                | Anlamı                                                                           |
| ------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `STUDIO_MOBILE_BUILDS_FILE`                             | Tanım dosyası (JSON). Yoksa özellik kapalı; geçersizse sunucu açılmaz            |
| `STUDIO_APP_BUILDS_MAX_BYTES`                           | APK önbelleğinin üst sınırı; varsayılan 5 GB, en az 200 MB                       |
| `STUDIO_APP_BUILDS_MAX_AGE_DAYS`                        | Önbellekteki dosyanın ömrü; varsayılan 14 gün                                    |
| `STUDIO_ADB_PATH`                                       | `adb`'nin yolu; verilmezse Android SDK'nın olağan yerlerinde ve `PATH`'te aranır |
| `STUDIO_BITRISE_TEST_MODE=1`, `STUDIO_BITRISE_API_BASE` | Yalnız test: sahte Bitrise'ın geri döngü adresi                                  |

Tanım dosyası (`config/mobile-builds/example.json`) her uygulama için Bitrise kimliğini, izinli paketleri, test iş akışlarını ve dal kalıplarını; ayrıca otomatik yorumu yazan ortak Jira hesabını (`automaticCommentAuthors`) taşır. O hesap değişirse dosya güncellenmelidir: güncellenmezse otomatik yorumlar kişi yorumu sayılır ve gereksiz soru çıkar.

## API ve olay

- `GET /api/app-builds`: özellik açık mı, belirteç kayıtlı mı, tanımlı uygulamalar, son 50 kayıt.
- `PUT /api/app-builds/token`, `DELETE /api/app-builds/token`: belirteci kaydet, kaldır. Değer hiçbir yanıtta dönmez.
- `POST /api/app-builds/test`: belirtecin tanımlı uygulamaları okuyup okuyamadığı.
- `POST /api/app-builds/resolve`: yalnız seçim; indirmez, kurmaz.
- Olay `app.build.changed`: yalnız kimlik, durum ve kod.
