/**
 * The organisation's logo for the report header (`STUDIO_BRAND_LOGO`): what the loader accepts,
 * what it refuses and why, and that a refused file is a warning and never a failed start.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { BRAND_LOGO_MAX_BYTES, BrandLogoDataUri } from '@studio/contracts';
import { checkBrandLogo, loadBrand } from '../src/brand.ts';
import type { BrandLogoRefusal } from '../src/brand.ts';
import type { Logger } from '../src/logger.ts';
import { tempDir } from './helpers.ts';

/** A real 1×1 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const NS = 'xmlns="http://www.w3.org/2000/svg"';
const svg = (inner: string, attributes = ''): Buffer =>
  Buffer.from(`<svg ${NS} viewBox="0 0 120 24"${attributes}>${inner}</svg>`);
const SVG = Buffer.from(
  `<?xml version="1.0" encoding="UTF-8"?>
<!-- Örnek A.Ş. -->
<svg ${NS} xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 120 24">
  <defs><linearGradient id="g"><stop offset="0" stop-color="#246"/><stop offset="1" stop-color="#48a"/></linearGradient></defs>
  <style><![CDATA[.a{fill:url(#g)}]]></style>
  <rect class="a" width="120" height="24" rx="4"/>
  <circle id="c" cx="12" cy="12" r="6" fill="#fff" style="opacity:.9"/>
  <use xlink:href="#c" x="20"/><use href='#c' x="40"/>
  <rect x="70" y="6" width="40" height="12" fill="url(#g)"/>
</svg>
`,
);

const reasonOf = (bytes: Uint8Array): BrandLogoRefusal | null => {
  const check = checkBrandLogo(bytes);
  return check.ok ? null : check.reason;
};

function load(name: string, bytes: Uint8Array | null, brandName?: string) {
  const file = path.join(tempDir('studio-brand-'), name);
  if (bytes !== null) writeFileSync(file, bytes);
  const warn = vi.fn();
  const brand = loadBrand({ brandLogo: file, ...(brandName !== undefined ? { brandName } : {}) }, {
    warn,
  } as unknown as Logger);
  return { brand, warn, file };
}

describe('the organisation logo: what is accepted', () => {
  it('a PNG becomes a data: picture, with the configured name', () => {
    const { brand, warn } = load('logo.png', PNG, 'Örnek A.Ş.');
    expect(brand.organisation).toEqual({
      name: 'Örnek A.Ş.',
      logo: `data:image/png;base64,${PNG.toString('base64')}`,
    });
    expect(BrandLogoDataUri.safeParse(brand.organisation!.logo).success).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('an SVG that only draws is accepted: gradients, in-document references, a style', () => {
    expect(checkBrandLogo(SVG)).toEqual({ ok: true, mediaType: 'image/svg+xml' });
    const { brand, warn } = load('logo.svg', SVG);
    expect(brand.organisation).toEqual({
      name: null,
      logo: `data:image/svg+xml;base64,${SVG.toString('base64')}`,
    });
    expect(BrandLogoDataUri.safeParse(brand.organisation!.logo).success).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('the content decides, not the file name', () => {
    expect(load('logo.svg', PNG).brand.organisation!.logo).toMatch(/^data:image\/png;base64,/);
    expect(load('logo.png', SVG).brand.organisation!.logo).toMatch(/^data:image\/svg\+xml;base64,/);
  });

  it('nothing configured: no logo, no warning, no file read', () => {
    const warn = vi.fn();
    expect(loadBrand({}, { warn } as unknown as Logger)).toEqual({ organisation: null });
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('the organisation logo: what is refused', () => {
  it('a file over the limit, an empty one, and one that is neither PNG nor SVG', () => {
    expect(reasonOf(Buffer.concat([PNG, Buffer.alloc(BRAND_LOGO_MAX_BYTES)]))).toBe('too_large');
    expect(reasonOf(new Uint8Array())).toBe('empty');
    expect(reasonOf(Buffer.from('ffd8ffe000104a46494600010100000100010000', 'hex'))).toBe(
      'unsupported_type',
    );
    expect(reasonOf(Buffer.from('GIF89a' + 'x'.repeat(40)))).toBe('unsupported_type');
    expect(reasonOf(Buffer.from('logo'))).toBe('unsupported_type');
    expect(reasonOf(Buffer.from('<html><body><svg/></body></html>'))).toBe('unsupported_type');
    // The signature alone is not a picture.
    expect(reasonOf(PNG.subarray(0, 8))).toBe('png_malformed');
  });

  it('an SVG that is not one whole document in the SVG namespace', () => {
    expect(reasonOf(Buffer.from('<svg viewBox="0 0 1 1"><rect/></svg>'))).toBe('svg_malformed');
    expect(reasonOf(Buffer.from(`<svg ${NS}><g><rect/></svg>`))).toBe('svg_malformed');
    expect(reasonOf(Buffer.from(`<svg ${NS}><rect width=1/></svg>`))).toBe('svg_malformed');
    expect(reasonOf(Buffer.from(`<svg ${NS}/><svg ${NS}/>`))).toBe('svg_malformed');
    expect(reasonOf(Buffer.from(`<svg ${NS}><rect/>`))).toBe('svg_malformed');
  });

  it('a script, however it is written', () => {
    expect(reasonOf(svg('<script>alert(1)</script>'))).toBe('svg_script');
    expect(reasonOf(svg('<SCRIPT type="text/ecmascript"/>'))).toBe('svg_script');
    expect(reasonOf(svg('<svg:script xmlns:svg="http://www.w3.org/2000/svg"/>'))).toBe(
      'svg_script',
    );
    expect(reasonOf(svg('<a href="javascript:alert(1)"><rect/></a>'))).toBe(
      'svg_external_reference',
    );
    expect(reasonOf(svg('<set attributeName="fill" to="java&#10;script:alert(1)"/>'))).toBe(
      'svg_script',
    );
    expect(reasonOf(svg('<rect fill="&#x6a;avascript:alert(1)"/>'))).toBe('svg_script');
  });

  it('an event attribute', () => {
    expect(reasonOf(svg('<rect/>', ' onload="alert(1)"'))).toBe('svg_event_attribute');
    expect(reasonOf(svg('<rect OnClick="x()"/>'))).toBe('svg_event_attribute');
    expect(reasonOf(svg("<animate onbegin='x()'/>"))).toBe('svg_event_attribute');
  });

  it('foreignObject', () => {
    expect(reasonOf(svg('<foreignObject><div>metin</div></foreignObject>'))).toBe(
      'svg_foreign_object',
    );
  });

  it('a reference to anything outside the document', () => {
    for (const inner of [
      '<image href="https://ornek.invalid/a.png"/>',
      '<image xlink:href="//ornek.invalid/a.png" xmlns:xlink="http://www.w3.org/1999/xlink"/>',
      '<image href="data:image/png;base64,AAAA"/>',
      '<use href="baska.svg#a"/>',
      '<use href=""/>',
      '<rect fill="url(https://ornek.invalid/a.svg#g)"/>',
      '<rect style="fill:url( \'baska.svg#g\' )"/>',
      '<style>@import "https://ornek.invalid/a.css";</style>',
      '<style>.a{background:url(//ornek.invalid/a.png)}</style>',
      '<style><![CDATA[.a{fill:URL("a.svg#g")}]]></style>',
      '<set attributeName="xlink:href" to="#a"/>',
    ])
      expect(reasonOf(svg(inner)), inner).toBe('svg_external_reference');
    expect(reasonOf(Buffer.from(`<?xml-stylesheet href="a.css"?><svg ${NS}><rect/></svg>`))).toBe(
      'svg_external_reference',
    );
    expect(
      reasonOf(Buffer.from(`<?xml version="1.0"?><?xml-stylesheet href="a.css"?><svg ${NS}/>`)),
    ).toBe('svg_external_reference');
    // A CSS escape could spell `url(` without writing it.
    expect(reasonOf(svg('<style>.a{fill:\\75rl(a.svg#g)}</style>'))).toBe('svg_css_escape');
  });

  it('a document type (entities, an outside DTD)', () => {
    expect(
      reasonOf(
        Buffer.from(
          `<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/hosts">]><svg ${NS}><text>&x;</text></svg>`,
        ),
      ),
    ).toBe('svg_doctype');
  });
});

describe('the organisation logo: a refused file never stops the server', () => {
  const warned = (warn: ReturnType<typeof vi.fn>) => {
    expect(warn).toHaveBeenCalledTimes(1);
    return warn.mock.calls[0]!;
  };

  it('a missing file: one warning with the base name and the reason, and no logo', () => {
    const { brand, warn, file } = load('yok.png', null);
    expect(brand).toEqual({ organisation: null });
    const [fields, message] = warned(warn);
    expect(fields).toEqual({ file: 'yok.png', reason: 'unreadable' });
    // Where the file lives is not in the log.
    expect(JSON.stringify([fields, message])).not.toContain(path.dirname(file));
  });

  it('a refused SVG, a file that is too large, and a directory', () => {
    const bad = load('kotu.svg', svg('<script/>'));
    expect(bad.brand.organisation).toBeNull();
    expect(warned(bad.warn)[0]).toEqual({ file: 'kotu.svg', reason: 'svg_script' });

    const large = load('buyuk.png', Buffer.concat([PNG, Buffer.alloc(BRAND_LOGO_MAX_BYTES)]));
    expect(large.brand.organisation).toBeNull();
    expect(warned(large.warn)[0]).toEqual({ file: 'buyuk.png', reason: 'too_large' });

    const dir = path.join(tempDir('studio-brand-'), 'klasor');
    mkdirSync(dir);
    const warn = vi.fn();
    expect(loadBrand({ brandLogo: dir }, { warn } as unknown as Logger).organisation).toBeNull();
    expect(warned(warn)[0]).toEqual({ file: 'klasor', reason: 'not_a_file' });
  });
});
