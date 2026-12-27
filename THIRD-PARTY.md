# Üçüncü taraf bileşenler ve lisansları

JARQA Studio'nun kendi kodu MIT lisanslıdır (`LICENSE`). Depo hiçbir bağımlılığın kaynağını içermez; bağımlılıklar kurulumda (`./pnpm install`) paket kayıt defterinden iner ve her biri kendi lisansıyla gelir.

Döküm, `./pnpm licenses list` çıktısından (220 paket) alınmıştır; güncel dökümü aynı komutla üretebilirsiniz.

| Lisans | Paket sayısı |
| --- | --- |
| MIT | 165 |
| Apache-2.0 | 21 |
| ISC | 15 |
| BSD-2-Clause | 7 |
| MPL-2.0 | 4 |
| BSD-3-Clause | 3 |
| BlueOak-1.0.0 | 3 |
| CC-BY-4.0 | 1 |
| 0BSD | 1 |

## Dikkat gerektirenler

- **`@anthropic-ai/claude-agent-sdk` açık kaynak değildir.** Paketin lisans alanı "SEE LICENSE IN README.md"dir ve kullanımı Anthropic'in yasal sözleşmelerine tabidir (<https://code.claude.com/docs/en/legal-and-compliance>). Studio'nun gerçek model sağlayıcısı bu pakete ve kurulu, giriş yapılmış Claude Code'a dayanır; kullanım koşulları ve ücretlendirme sizin Anthropic hesabınıza aittir. Bu paket `./pnpm licenses list` dökümünde görünmez.
- **MPL-2.0** (`axe-core`, `@axe-core/playwright`, `lightningcss`, `lightningcss-darwin-arm64`): değiştirilmeden, bağımlılık olarak kullanılır. Bu paketlerin dosyalarını değiştirip dağıtırsanız MPL-2.0'ın kaynak paylaşma koşulu o dosyalar için geçerlidir.

## Depo dışı, isteğe bağlı bileşenler

Bunlar depoda yer almaz ve bağımlılık olarak kurulmaz; kullanmak isterseniz ayrıca kurarsınız ve kendi lisanslarına tabidir:

- Bilgi deposu için Hindsight (ayrı çalışan hizmet).
- Mobil test için bir mobil otomasyon MCP sunucusu (ör. `@mobilenext/mobile-mcp`), Android SDK / Xcode.
- Tarayıcı otomasyonu için Playwright'ın indirdiği Chromium.
