# Slack bağlantısı

Slack'te bir kanalda Studio'yu anarak ya da ona doğrudan yazarak test başlatılır. İlerleme, ajanın soruları ve sonuç aynı başlığa yazılır; ayrıntı için Studio'ya tek tıkla geçilir.

**Durum:** gerçek bir Slack çalışma alanıyla henüz denenmedi. Bütün testler bu deponun sahte Slack sunucusuna (127.0.0.1) karşı koştu. Gerçek çalışma alanında denenmeyenler: bildirimin Slack tarafından kabulü, iletilerin ve pencerenin görünümü, `users.info` ile e-posta okuma, bağlantı yenileme, hız sınırı. Kurulum adımlarındaki Slack ekran adları Slack'in belgesine göre yazıldı, ekranda doğrulanmadı.

## Nasıl bağlanır

Studio Slack'e kendisi bağlanır (Socket Mode). Slack'in Studio'ya ulaşması gerekmez: dışarıya açık adres, yönlendirme ya da tünel yoktur. Bu yüzden kapalı bir ağın içindeki Studio da, kendi bilgisayarındaki Studio da aynı şekilde çalışır.

## Kurulum

Bağlantılar → Slack kartındaki adımların aynısıdır. Bir kez, Slack'te uygulama kurma yetkisi olan biri yapar.

1. `api.slack.com/apps` sayfasında "Create New App", ardından "From a manifest" seçilir ve çalışma alanı seçilir.
2. Karttaki uygulama bildirimi kopyalanıp JSON kutusuna yapıştırılır, uygulama oluşturulur. Bildirimde sır ve kuruluma özgü bir şey yoktur.
3. "Basic Information" sayfasındaki "App-Level Tokens" bölümünde `connections:write` izniyle bir belirteç üretilir. Bu **uygulama belirtecidir** (`xapp-` ile başlar).
4. "Install App" sayfasından uygulama çalışma alanına kurulur. Verilen "Bot User OAuth Token" **bot belirtecidir** (`xoxb-` ile başlar).
5. İki belirteç karta girilir ve kaydedilir. Kart "Bağlı · çalışma alanının adı" yazınca bağlantı açıktır. "Bağlantıyı dene" iki belirteci Slack'e sorar ve sonucu söyler; bot belirtecinde bildirimdeki izinlerden eksik olan varsa adlarını yazar (Slack izinleri bildirmezse bunu da söyler). Eski bir bildirimle kurulmuş uygulama güncel bildirimle yeniden kurulmalıdır: `channels:read` olmadan kanalda iş başlamaz.
6. Slack'te kullanılacak kanala bot çağrılır: `/invite @JARQA Studio`. Doğrudan ileti için çağırmak gerekmez.

Belirteçler güvenli depoda durur (anahtar zinciri ya da ortak kurulumun şifreli kasası). Bir daha gösterilmez; hiçbir yanıta, olaya ve günlüğe girmez. Kartı yalnız yönetici değiştirir.

### Kimler kullanabilir

- **Ortak kurulum (pod).** Slack'ten yazan kişi, Slack'teki e-posta adresiyle Studio'ya son 90 gün içinde kendisi giriş yapmış olmalıdır. Studio Slack'ten gelen biri için kullanıcı oluşturmaz. Tanınmayan ya da uzun süredir girmeyen kişiye, yalnız onun gördüğü tek cümleyle Studio'ya giriş yapması söylenir. Kişinin Claude hesabı tanımlı değilse nereden ekleneceği söylenir.
- **Başka çalışma alanının üyesi** (Slack Connect ile paylaşılan kanal) iki kurulumda da geri çevrilir: onun profilindeki adres başka bir kuruluşun beyanıdır. Aynı Enterprise Grid içindeki kardeş çalışma alanının üyesi kabul edilir.
- **Başka kuruluşla paylaşılan kanal** (Slack Connect; paylaşım daveti bekleyen kanal da): orada iş başlamaz. Soran kişiye, yalnız onun gördüğü cümleyle kuruluş içi bir kanalda ya da bota doğrudan mesajla yazması söylenir. Aynı kuruluşun çalışma alanları arasında paylaşılan kanal engel değildir. Kanalın kimlerle paylaşıldığı okunamazsa da iş başlamaz; nedeni söylenir (Slack yanıt vermedi / izin eksik). Doğrudan mesajda bu denetim yoktur.
- **Kendi bilgisayarındaki Studio.** Kartta "Kimler kullanabilir" listesi zorunludur: Slack'teki e-posta adresleri, her satıra bir tane. Liste boşken bağlantı açılmaz. Listede olmayan kişi geri çevrilir. Bu kurulumda iş, Studio'nun sahibinin hesabıyla çalışır; listeye yazılan kişi o hesabı kullanmış olur.

## İzinler ve nedenleri

Bildirim yalnız şu sekiz izni ister. Kanal geçmişini okuma izni yoktur: Studio bir kanalda yalnız kendisinin anıldığı iletiyi görür.

| İzin                | Neden                                                           |
| ------------------- | --------------------------------------------------------------- |
| `app_mentions:read` | Kanalda anıldığı iletiyi almak                                  |
| `channels:read`     | Açık kanalın başka kuruluşla paylaşılıp paylaşılmadığını okumak |
| `chat:write`        | Durumu, soruyu ve sonucu yazmak                                 |
| `groups:read`       | Özel kanal için aynı okuma                                      |
| `im:history`        | Kendisine yazılan doğrudan iletiyi almak                        |
| `reactions:write`   | İletiyi gördüğünü 👀 ile göstermek                              |
| `users:read`        | Yazan üyeyi okumak                                              |
| `users:read.email`  | Üyenin e-posta adresini okuyup Studio kullanıcısıyla eşlemek    |

Olaylar: `app_mention`, `message.im`. Uygulama belirtecinin tek izni `connections:write`'tır; yalnız bağlantıyı açar.

Üyenin e-posta adresi Slack'ten okunur ve hiçbir yere yazılmaz: veritabanında, günlükte ve olaylarda yoktur (bellekte 10 dakika tutulur).

## Akış

1. **Başlatma.** Kanalda `@JARQA Studio PROJE-123 işini test et` yazılır. Studio iletiye 👀 koyar ve başlıkta **tek** bir durum iletisi açar: işin adı, "3 testten 2 tanesi bitti: 1 geçti, 1 kaldı.", o an yapılan iş, "Studio'da izle" bağlantısı ve "Durdur" düğmesi. İleti en çok 5 saniyede bir güncellenir. Test sırasını bekliyorsa durum "Sırada" olur ve ileti neyi beklediğini yazar (kişinin öteki testinin ve bilgisayarının adı kanala yazılmaz); sırası gelince test kendiliğinden başlar (K-466). Studio o sırada yeniden başlarsa ileti bunu ve isteğin yeniden yazılması gerektiğini söyler.
2. **Devam.** Aynı başlıkta Studio'yu yeniden anmak aynı sohbete ileti yazmaktır. Başlığa yalnız onu açan kişi yazabilir; başkası nazikçe geri çevrilir ve kendi işi için yeni bir ileti yazması söylenir. Başlık dışındaki her anma yeni bir sohbettir.
3. **Soru.** Ajan soru sorunca başlığa ayrı bir ileti gelir. Seçenekler düğmedir (beşe kadar; daha çoksa liste), "Yanıt yaz" küçük bir pencere açar. Birden çok maddeli soru tek pencerede yanıtlanır. Yalnız başlığı açan kişi yanıtlar. Soru Studio'dan yanıtlanırsa Slack'teki ileti "Yanıtlandı" olur ve düğmeleri kalkar.
4. **Gizli bilgi.** Parola, kod gibi gizli bilgi isteyen soru Slack'te **yanıtlanmaz**: iletide yalnız "Studio'da yanıtla" bağlantısı vardır. Ortam onayı ve kaydetme onayı da yalnız Studio'da verilir.
5. **Sonuç.** Koşu bitince tek ileti: karar, sayılar, geçmeyen ve ürüne sorulacak testlerin birer cümlesi (en çok 10), "Raporu aç" bağlantısı ve ajanın son sözü (Slack biçimine çevrilmiş, kısaltılmış). İstek birden çok koşu açtıysa her biri kendi iletisini alır; isteğin bütünü sonuncudan başka bir sonuca vardıysa (biri kaldı, yanıt yarıda kesildi) o ileti bunu da söyler. Koşu açmayan sohbette yalnız ajanın yanıtı yazılır. Rapor üretilemezse sonuç yerine kısa bir cümle ve Studio bağlantısı gider. Ajanın sözündeki bağlantılardan yalnız Studio'nun kendi adresi etiketli bağlantı olur; başka adres "etiket (adres)" biçiminde, açık yazılır. Slack iletilerdeki adreslerin önizlemesini çekmez (`unfurl_links`, `unfurl_media` kapalı).
6. **Doğrudan ileti.** Bota doğrudan yazılan her ileti aynı sohbete gider. Yeni bir sohbet için ileti "yeni sohbet" ile başlatılır. Boş bir anma kısa bir yardım ve iki örnekle yanıtlanır.

İş, yazan kişinin kendi sohbeti olarak, kendi Claude hesabıyla ve en çok Test mühendisi yetkisiyle çalışır: Slack'ten yönetici işi, ayar ya da kasa değişikliği yapılamaz. Başkasının işi Slack'te görünmez. Kullanım sınırı ya da kapasite hatası başlığa düz bir cümleyle yazılır.

**Kanal sonradan paylaşılırsa.** Başlık açıkken kanal başka bir kuruluşla paylaşılırsa o başlığa içerik taşıyan hiçbir ileti gitmez (durum, soru, sonuç, ajanın sözü). Onun yerine bir kez "Bu kanal artık başka bir şirketle paylaşılıyor. Devamı Studio'da." ve Studio bağlantısı yazılır. İş Studio'da sürer. Kanalın kimlerle paylaşıldığı her anmada ve içerik taşıyan her iletiden (soru, sonuç, ajanın sözü, durum iletisinin ilk gönderimi) hemen önce Slack'ten yeniden okunur; okunamazsa ileti gitmez. Tek istisna, önceden gönderilmiş durum iletisinin düzenlemesidir: o, bellekte en çok 1 dakika önceki okumaya dayanır.

Sırlar Studio'nun var olan maskesinden geçer. Ekran görüntüsü ve kanıt dosyası Slack'e yüklenmez; rapor bağlantısı Studio'yu açar.

## Bağlantının sağlamlığı

- Slack'ten gelen her olay hemen onaylanır; aynı olay iki kez gelirse bir kez işlenir. Aynı ileti (kanal + zaman damgası) yeni bir olayla gelirse de (düzenlenen anma) bir kez işlenir.
- Bağlantı koparsa artan aralıklarla (1 saniyeden 60 saniyeye) yeniden kurulur. Slack bağlantıyı yenilemek isteyince yenisi açılır, sonra eskisi kapanır.
- Slack hız sınırı koyarsa söylediği kadar beklenir (en çok 30 saniye, en çok üç kez). Yine gönderilemeyen ileti borç kalır: 60 saniyeden başlayıp ikiye katlanan aralıkla en çok beş kez daha, bağlantı yeniden kurulunca da hemen denenir; kalanı yeniden başlatmada tamamlanır. Slack'e ulaşılamadığı için güncellenemeyen durum iletisi de aynı yolla tamamlanır.
- Her ileti gönderilmeden önce veritabanına yazılır: sunucu yeniden başlayınca hiçbir ileti iki kez gönderilmez. Sonucu belirsiz gönderim (zaman aşımı, kopma, Slack'in 5xx yanıtı) yeniden denenmez; yalnız yinelenmesi zararsız olanlar (okuma, iletiyi düzenleme, 👀) bir kez daha denenir. Bedeli: gönderim tam o anda kesilirse o ileti eksik kalabilir. Eksik kalan sonuçsa durum iletisi kararı ve "Raporu aç" bağlantısını gösterir.
- Yeniden başlayan sunucu son 24 saatin başlıklarını izlemeyi sürdürür. Durum iletisinin son hâli ("Bitti", "Durduruldu", "Tamamlanamadı", "Studio yeniden başladığı için yarıda kaldı") kayıttan okunur.
- Slack'e ulaşılamaması Studio'yu durdurmaz: işler Studio'da sürer, kart sorunu tek cümleyle söyler.

## Sınırlar

- Tek çalışma alanı, tek bağlantı. İki Studio kurulumu aynı Slack uygulamasını kullanmamalıdır: her olay ikisinden yalnız birine gider.
- Slash komutu yok; dosya ve ekran görüntüsü yüklenmez; kanal geçmişi okunmaz.
- Ek dosyalı ileti, düzenlenen ileti ve botların iletisi iş sayılmaz.
- Kartın durumu canlı olayla değil, bağlanırken 2 saniyede bir sorarak yenilenir; bağlıyken kopma sayfa yenilenince görünür.
- Sunucu kapalıyken yazılan anma, Slack yeniden yollamayı bıraktıktan sonra kaybolur; kişi yeniden yazmalıdır. Bağlantı kaldırılınca süren işlerin başlıklarına bir şey yazılmaz.
- Slack üyesinin e-postası değişirse 10 dakikaya kadar eski eşleşme kullanılır.

## Kümede (pod)

Pod'dan `slack.com:443` ve `wss-*.slack.com:443` çıkışı gerekir. Giriş (ingress) gerekmez. "Studio'da izle" ve "Raporu aç" bağlantıları `STUDIO_PUBLIC_URL` adresinden kurulur; adres yoksa bağlantı düğmesi konmaz. Bağlantı tek kopyalı kurulum içindir.

## Ayarlar

| Değişken                                            | Anlamı                                                                    |
| --------------------------------------------------- | ------------------------------------------------------------------------- |
| `STUDIO_SLACK_TEST_MODE=1`, `STUDIO_SLACK_API_BASE` | Yalnız test: sahte Slack'in geri döngü adresi (`http://127.0.0.1:<kapı>`) |

Başka ayar yoktur: belirteçler ve liste karttan girilir.

## Kod ve testler

- Sözleşme: `packages/contracts/src/slack.ts`. Sunucu: `apps/server/src/slack/` (`client.ts` Web API, `socket.ts` Socket Mode, `service.ts` akış, `format.ts` iletiler, `store.ts` tablolar, `manifest.ts`), `routes/slack.ts`. Göç: `0034_slack.sql`.
- Sahte Slack (HTTP ve WebSocket): `apps/server/test/slack-fake.ts`. Testler: `slack-flow`, `slack-audience`, `slack-pod`, `slack-routes`, `slack-format` (`apps/server/test/`), kart `apps/web/src/connection/slack/`, ekran testi `tests/e2e/62-slack.spec.ts`.
