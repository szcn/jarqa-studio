import { describe, expect, it } from 'vitest';
import { describeStep } from '../../../mcp/src/step-text';
import { STEP_VERBS, stepText } from './stepText';

describe('stepText', () => {
  it('writes a tool call in words, with a short label but no JSON, script or command', () => {
    expect(
      stepText('mobile_launch_app: {"device":"Pixel_8","packageName":"com.android.settings"}'),
    ).toBe('Uygulamayı açıyor');
    expect(stepText('mobile_type_keys: Accessibility')).toBe('Yazıyor: Accessibility');
    expect(stepText('mobile:mobile_take_screenshot')).toBe('Ekran görüntüsü alıyor');
    expect(stepText('browser_click: Giriş yap')).toBe('Tıklıyor: Giriş yap');
    expect(stepText('Bash: mkdir -p out')).toBe('Komut çalıştırıyor');
  });

  it('leaves a title that is no known tool call as it is, whatever its length', () => {
    const long = `Giriş: ${'uzun metin '.repeat(20)}`;
    for (const title of ['Parolayı doldur', 'ozel_arac: {"a":1}', 'Adım 2: Bash', long, '']) {
      expect(stepText(title)).toBe(title);
    }
  });

  it('says what the MCP watch page says for every tool', () => {
    for (const tool of Object.keys(STEP_VERBS)) {
      for (const call of [tool, `${tool}: Kaydet`, `${tool}: {"a":1}`]) {
        expect(stepText(call), call).toBe(describeStep(call));
      }
    }
  });
});
