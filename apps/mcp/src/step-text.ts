/**
 * Koşu adımının (Studio'nun `action` metni: "araç: girdi") izleyene okunur hâli. Model yok, sabit
 * eşleme: tanınmayan araçta araç adı olduğu gibi gösterilir. Girdi yalnız kısa bir ad / etiket
 * taşıyorsa eklenir; betik gövdesi, JSON ve uzun metin eklenmez.
 */
const VERBS: Record<string, string> = {
  // Tarayıcı (Playwright MCP)
  browser_navigate: 'Sayfaya gidiyor',
  browser_navigate_back: 'Geri dönüyor',
  browser_click: 'Tıklıyor',
  browser_hover: 'Üzerine geliyor',
  browser_type: 'Yazıyor',
  browser_fill_form: 'Formu dolduruyor',
  browser_select_option: 'Seçenek seçiyor',
  browser_press_key: 'Tuşa basıyor',
  browser_drag: 'Sürüklüyor',
  browser_file_upload: 'Dosya yüklüyor',
  browser_handle_dialog: 'İletişim kutusunu yanıtlıyor',
  browser_snapshot: 'Ekranın öğe ağacını okuyor',
  browser_take_screenshot: 'Ekran görüntüsü alıyor',
  browser_evaluate: 'Sayfada ölçüm alıyor',
  browser_run_code: 'Sayfada ölçüm alıyor',
  browser_wait_for: 'Bekliyor',
  browser_console_messages: 'Konsol iletilerini okuyor',
  browser_network_requests: 'Ağ isteklerini okuyor',
  browser_tabs: 'Sekmeleri yönetiyor',
  browser_resize: 'Pencere boyutunu değiştiriyor',
  browser_close: 'Tarayıcıyı kapatıyor',
  // Ajanın kendi araçları
  Bash: 'Komut çalıştırıyor',
  Read: 'Dosya okuyor',
  Write: 'Dosya yazıyor',
  Edit: 'Dosya düzenliyor',
  Grep: 'Dosyalarda arıyor',
  Glob: 'Dosyalarda arıyor',
  WebFetch: 'Sayfa okuyor',
  ToolSearch: 'Araçlarını hazırlıyor',
  // Mobil (mobil otomasyon MCP'si)
  mobile_list_available_devices: 'Cihazları listeliyor',
  mobile_list_apps: 'Uygulamaları listeliyor',
  mobile_launch_app: 'Uygulamayı açıyor',
  mobile_terminate_app: 'Uygulamayı kapatıyor',
  mobile_install_app: 'Uygulamayı kuruyor',
  mobile_get_screen_size: 'Ekran boyutunu okuyor',
  mobile_get_foreground_app: 'Öndeki uygulamayı okuyor',
  mobile_list_elements_on_screen: 'Ekranın öğe listesini okuyor',
  mobile_click_on_screen_at_coordinates: 'Ekrana dokunuyor',
  mobile_double_tap_on_screen: 'Çift dokunuyor',
  mobile_long_press_on_screen_at_coordinates: 'Uzun basıyor',
  mobile_swipe_on_screen: 'Kaydırıyor',
  mobile_drag_on_screen: 'Sürüklüyor',
  mobile_type_keys: 'Yazıyor',
  mobile_fill_text: 'Yazıyor',
  mobile_press_button: 'Düğmeye basıyor',
  mobile_open_url: 'Adresi açıyor',
  mobile_take_screenshot: 'Ekran görüntüsü alıyor',
  mobile_save_screenshot: 'Ekran görüntüsü alıyor',
  mobile_set_orientation: 'Ekranı döndürüyor',
  mobile_get_orientation: 'Ekran yönünü okuyor',
  mobile_start_screen_recording: 'Ekran kaydını başlatıyor',
  mobile_stop_screen_recording: 'Ekran kaydını durduruyor',
  mobile_batch_commands: 'Birkaç adımı peş peşe yapıyor',
  mobile_clear_app_data: 'Uygulamanın verisini siliyor',
  mobile_uninstall_app: 'Uygulamayı kaldırıyor',
  mobile_set_location: 'Konumu değiştiriyor',
  mobile_clipboard: 'Panoyu kullanıyor',
};

/** Girdisi komut ya da dosya yolu olan araçlar: yalnız ne yaptığı yazılır. */
const NO_DETAIL = new Set(['Bash', 'Read', 'Write', 'Edit', 'Grep', 'Glob', 'ToolSearch']);

/** Girdi kısa, tek satırlık bir ad / etiketse döner; betik, JSON ve uzun metin için null. */
function shortLabel(detail: string): string | null {
  const text = detail.trim();
  if (text === '' || text.length > 70 || /[\n{}[\]]|=>|\bfunction\b|^\(/.test(text)) return null;
  return text;
}

export function describeStep(action: unknown): string {
  const raw = typeof action === 'string' ? action.trim() : '';
  if (raw === '') return '';
  const cut = raw.indexOf(':');
  const head = (cut === -1 ? raw : raw.slice(0, cut)).trim();
  // "sunucu:araç: girdi" biçimi de gelebilir; araç adı son parçadır.
  const rest = cut === -1 ? '' : raw.slice(cut + 1).trim();
  const nested = /^([a-z_]+):\s*(.*)$/s.exec(rest);
  const [tool, detail] =
    VERBS[head] === undefined && nested && VERBS[nested[1]!] !== undefined
      ? [nested[1]!, nested[2] ?? '']
      : [head, rest];
  const verb = VERBS[tool];
  if (verb === undefined) return (/^[\w.:-]{1,60}$/.test(tool) ? tool : raw).slice(0, 80);
  const label = NO_DETAIL.has(tool) ? null : shortLabel(detail);
  return label === null ? verb : `${verb}: ${label}`;
}
