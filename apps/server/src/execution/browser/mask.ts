/**
 * Sır maskeleme. Oturumda `{{secret:AD}}` ile çözülen her değer burada tutulur; motorun
 * döndürdüğü her metin (adres, başlık, anlık görüntü, konsol, ağ, hata) bu süzgeçten geçer.
 */
import type { CallOptions } from '../ports.ts';

export const MASK = '••••••';

const SECRET_REF = /\{\{secret:[^{}]+\}\}/g;

/** `resolve` çağrısından çıkan hata olduğu gibi yukarı taşınır (motorun kendi hata türü). */
export class ResolveFailure {
  cause: unknown;
  constructor(cause: unknown) {
    this.cause = cause;
  }
}

export class SecretMasker {
  private values = new Set<string>();
  private variants: string[] = [];

  /** Metindeki sır başvurularını çözer, değerlerini maskelenecekler listesine alır. */
  resolve(text: string, options: Pick<CallOptions, 'resolve'>): { value: string; secret: boolean } {
    const refs = text.match(SECRET_REF);
    if (!refs) return { value: text, secret: false };
    try {
      for (const ref of new Set(refs)) this.add(options.resolve(ref));
      return { value: options.resolve(text), secret: true };
    } catch (error) {
      throw new ResolveFailure(error);
    }
  }

  add(value: string): void {
    if (value.length === 0 || this.values.has(value)) return;
    this.values.add(value);
    const forms = new Set<string>();
    for (const secret of this.values) {
      forms.add(secret);
      forms.add(encodeURIComponent(secret));
      forms.add(encodeURIComponent(secret).replace(/%20/g, '+'));
      forms.add(JSON.stringify(secret).slice(1, -1));
    }
    // Uzun olan önce: biri ötekinin parçasıysa artık bırakmaz.
    this.variants = [...forms].sort((a, b) => b.length - a.length);
  }

  /**
   * Çözülen her değerin saklanan baytlarda aranacak biçimleri: `mask` ile aynı biçimler ve
   * base64 karşılıkları (çok kısa değerin base64'ü olağan metinle eşleşir, alınmaz).
   */
  storedForms(): string[] {
    const forms = new Set<string>(this.variants);
    for (const secret of this.values) {
      if (secret.length < 4) continue;
      const base64 = Buffer.from(secret, 'utf8').toString('base64');
      forms.add(base64);
      forms.add(base64.replace(/=+$/, ''));
      forms.add(Buffer.from(secret, 'utf8').toString('base64url'));
    }
    return [...forms];
  }

  mask(text: string): string {
    let out = text;
    for (const variant of this.variants) {
      if (out.includes(variant)) out = out.split(variant).join(MASK);
    }
    return out;
  }
}
