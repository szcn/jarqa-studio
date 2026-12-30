/**
 * A step of a run in words. In skill mode a step's title is the tool call itself
 * (`mobile_launch_app: {"device":…}`); a person watching reads "Uygulamayı açıyor" instead. The same
 * table as the MCP watch page (`apps/mcp/src/step-text.ts`, which is built on its own and cannot
 * import this package); `stepText.test.ts` keeps the two equal. A title that is no known tool call
 * comes back as it is.
 */
export const STEP_VERBS: Readonly<Record<string, string>> = {
  // The browser (Playwright MCP)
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
  // The agent's own tools
  Bash: 'Komut çalıştırıyor',
  Read: 'Dosya okuyor',
  Write: 'Dosya yazıyor',
  Edit: 'Dosya düzenliyor',
  Grep: 'Dosyalarda arıyor',
  Glob: 'Dosyalarda arıyor',
  WebFetch: 'Sayfa okuyor',
  ToolSearch: 'Araçlarını hazırlıyor',
  // The device (mobile automation MCP)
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

/** Tools whose input is a command or a file path: only what they do is written. */
const NO_DETAIL = new Set(['Bash', 'Read', 'Write', 'Edit', 'Grep', 'Glob', 'ToolSearch']);

/** The input when it is a short name or label; null for a script, JSON or a long text. */
function shortLabel(detail: string): string | null {
  const text = detail.trim();
  if (text === '' || text.length > 70 || /[\n{}[\]]|=>|\bfunction\b|^\(/.test(text)) return null;
  return text;
}

export function stepText(title: string): string {
  // `tool: input` or `server:tool: input`; the tool's name is the last part before the input.
  const [, tool, detail = ''] = /^(?:[\w-]+:)?(\w+)(?::\s*(.*))?$/s.exec(title.trim()) ?? [];
  const verb = tool === undefined ? undefined : STEP_VERBS[tool];
  if (tool === undefined || verb === undefined) return title;
  const label = NO_DETAIL.has(tool) ? null : shortLabel(detail);
  return label === null ? verb : `${verb}: ${label}`;
}
