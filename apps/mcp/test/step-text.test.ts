import { describe, expect, it } from 'vitest';
import { describeStep } from '../src/step-text.js';

describe('describeStep', () => {
  it('bilinen aracı okunur cümleye çevirir; kısa etiketi ekler, betiği ve JSON’u eklemez', () => {
    expect(describeStep('browser_type: İndirim Oranı')).toBe('Yazıyor: İndirim Oranı');
    expect(describeStep('browser_click: Onaya Gönder')).toBe('Tıklıyor: Onaya Gönder');
    expect(describeStep('browser_snapshot: {"target":"[role=dialog]"}')).toBe(
      'Ekranın öğe ağacını okuyor',
    );
    expect(describeStep("browser_evaluate: () => { const d=document.querySelector('x'); }")).toBe(
      'Sayfada ölçüm alıyor',
    );
    expect(describeStep('browser_take_screenshot')).toBe('Ekran görüntüsü alıyor');
    expect(describeStep('mobile_launch_app: com.example.app')).toBe(
      'Uygulamayı açıyor: com.example.app',
    );
    expect(describeStep('mobile:mobile_type_keys: About')).toBe('Yazıyor: About');
    expect(describeStep('Bash: mkdir -p out && ls')).toBe('Komut çalıştırıyor');
    expect(describeStep('Write: ~/calisma/out/rapor.md')).toBe('Dosya yazıyor');
  });

  it('tanınmayan araçta araç adını gösterir; boş girdide boş döner', () => {
    expect(describeStep('ozel_arac: {"a":1}')).toBe('ozel_arac');
    expect(describeStep('Ödeme adımı')).toBe('Ödeme adımı');
    expect(describeStep('')).toBe('');
    expect(describeStep(null)).toBe('');
  });
});
