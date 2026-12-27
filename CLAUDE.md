# JARQA Studio — katkı kılavuzu

Bu dosya depoda çalışan yapay zekâ kodlama araçları (ve insanlar) içindir. Ürünün ne olduğu: `README.md`, `docs/PRODUCT.md`.

## Başlarken

1. `git status` ve `git log --oneline | head` ile depo durumuna bak.
2. `./pnpm install && ./pnpm verify` ile başlangıcın yeşil olduğunu doğrula.
3. Belgede yazanla kod çelişirse kod geçerlidir; belgeyi düzelt.

## Komutlar

Her zaman depo içi `./pnpm` kullanılır (pnpm 12.30.1; makineye genel kurulum gerekmez).

| Komut                                | İş                                                                       |
| ------------------------------------ | ------------------------------------------------------------------------ |
| `./pnpm install`                     | Bağımlılıkları kur                                                       |
| `./pnpm dev`                         | Sunucu (8901) + arayüz (8900), izleme kipinde                            |
| `./pnpm build && ./pnpm start`       | Derlenmiş arayüzü sunucu tek portta (8901) sunar                         |
| `./pnpm typecheck` · `lint` · `test` | Tip denetimi, ESLint, birim + bütünleşme testleri                        |
| `./pnpm test:e2e`                    | Playwright uçtan uca testleri (kendi portlarında, geçici veri diziniyle) |
| `./pnpm format`                      | Prettier                                                                 |
| `./pnpm verify`                      | Hepsi sırayla; değişiklik bitmeden yeşil olmalı                          |

## Yapı

- `packages/contracts`: Zod sözleşmeleri. Arayüz ve sunucu arasındaki tek doğruluk kaynağı.
- `apps/server`: Fastify 5, SQLite, olay yolu. Derleme adımı yok; Node TypeScript'i doğrudan çalıştırır.
- `apps/web`: React 19 + Vite. Tasarım sistemi `src/ds`, belirteçler `src/styles/tokens.css`.
- `apps/mcp`: Studio'nun API'sini saran isteğe bağlı MCP sunucusu.
- `library/`: yerleşik ajanlar ve skill'ler (`library/README.md`).
- `tests/e2e`: Playwright testleri. `tests/fixtures`: hedef uygulama ve sahte Jira.
- `docs/`: ürün, mimari ve modül belgeleri. `storage/`: yerel veri (git dışı).

Ayrıntı: `docs/ARCHITECTURE.md`.

## Kurallar

- **Sahte yok.** Çalışma anında sahte yanıt, sahte koşu, uydurma metrik, çalışmayan düğme olmaz. Olmayan özellik "henüz yok" diye gösterilir. Sahte veri yalnız testlerde ve `/dev/*` sayfalarında.
- **Sözleşme önce.** Arayüz–sunucu arasındaki her değişiklik önce `packages/contracts` içinde yapılır; iki taraf da aynı şemayla doğrular.
- **Sunucu kodu silinebilir sözdizimiyle yazılır:** `enum`, parametre özelliği, `namespace` yok; göreli içe aktarmalar `.ts` uzantılı.
- **Uygulanmış göç dosyası değiştirilmez;** yeni numaralı dosya eklenir.
- **Arayüz metni** `apps/web/src/i18n/tr.ts` içinden gelir; bileşende sabit metin olmaz. Renk ve ölçü belirteçten gelir; bileşende ham renk kodu olmaz (`docs/DESIGN_SYSTEM.md`).
- **Dil:** arayüz metni, belgeler ve commit iletileri Türkçe; koddaki tanımlayıcılar İngilizce.
- **Güvenlik:** sunucu varsayılan olarak yalnız 127.0.0.1'e bağlanır. Dış adrese bağlanma yalnız açıkça verilen ayarlarla (`STUDIO_ALLOW_REMOTE`, `STUDIO_ALLOWED_HOSTS`) olur; bu varsayılanı gevşetme. Sır hiçbir yere açık metin yazılmaz; loglara, olaylara, sohbete ve test çıktısına girmez.
- **Veri:** depoya gerçek kişi verisi, gerçek hesap, belirteç ya da bir kuruluşa özgü içerik konmaz; örneklerde `example.com`, `PROJ-123` gibi nötr değerler kullanılır.
- **Portlar:** geliştirme 8900/8901, uçtan uca testler 8911–8914, hedef uygulama fikstürü 8890–8899. Testlerde ve betiklerde bunların dışında sabit port kullanma.
- **Testler model çağırmaz:** birim, bütünleşme ve uçtan uca testler betikli modelle koşar ve dış sisteme bağlanmaz; yeni testler de böyle yazılır (`docs/TESTING.md`).
- **Bitti demek:** `./pnpm verify` yeşil, arayüz değişikliği gerçek tarayıcıda denetlenmiş, ilgili belge güncel. Engellenen iş "tamamlandı" sayılmaz.
