/**
 * Sayfanın içinde çalışan işlevler. Playwright bunları metne çevirip tarayıcıya gönderir:
 * her işlev kendi başına durmalı, modül kapsamından hiçbir şeye başvurmamalıdır.
 * Sunucu derlemesinde DOM tipleri yoktur; gereken en küçük yüzey aşağıda tanımlıdır.
 */

interface DomElement {
  tagName: string;
  type?: string;
  name?: string;
  value?: string;
  checked?: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  required?: boolean;
  readOnly?: boolean;
  open?: boolean;
  selected?: boolean;
  placeholder?: string;
  title?: string;
  innerText?: string;
  textContent: string | null;
  parentElement: DomElement | null;
  labels?: ArrayLike<DomElement> | null;
  files?: ArrayLike<{ name: string }> | null;
  selectedOptions?: ArrayLike<DomElement>;
  validity?: { valid: boolean };
  scrollHeight: number;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  querySelectorAll(selector: string): ArrayLike<DomElement>;
  matches(selector: string): boolean;
  getClientRects(): ArrayLike<unknown>;
  checkVisibility?(): boolean;
  scrollTo(options: { top: number }): void;
}

interface DomDocument {
  activeElement: DomElement | null;
  scrollingElement: DomElement | null;
  querySelectorAll(selector: string): ArrayLike<DomElement>;
  getElementById(id: string): DomElement | null;
}

interface PageGlobal {
  document: DomDocument;
  scrollTo(options: { top: number }): void;
}

export interface AlertReading {
  text: string;
  /** Önceki işaretlemeden bu yana belirdi ya da metni değişti. */
  fresh: boolean;
}

/**
 * Görünür uyarı iletileri: `role=alert|status`, `aria-live` bölgeleri ve `aria-invalid`
 * alanların `aria-describedby`/`aria-errormessage` ile gösterdiği öğeler.
 * `mark`: görülenleri sayfada (DOM'a dokunmadan, bir WeakMap'te) işaretler; sonraki çağrı
 * yalnız yeni belireni ya da değişeni `fresh` sayar.
 */
export function collectAlerts(mark: boolean): AlertReading[] {
  const page = globalThis as unknown as PageGlobal;
  const store = globalThis as unknown as Record<symbol, WeakMap<object, string> | undefined>;
  const key = Symbol.for('studio.alerts');
  const seen = store[key] ?? new WeakMap<object, string>();
  if (mark) store[key] = seen;

  const found = new Set<DomElement>();
  const live = page.document.querySelectorAll(
    '[role="alert"], [role="status"], [aria-live]:not([aria-live="off"])',
  );
  for (const el of Array.from(live)) found.add(el);
  for (const field of Array.from(page.document.querySelectorAll('[aria-invalid="true"]'))) {
    for (const attr of ['aria-describedby', 'aria-errormessage']) {
      for (const id of (field.getAttribute(attr) ?? '').split(/\s+/)) {
        const el = id ? page.document.getElementById(id) : null;
        if (el) found.add(el);
      }
    }
  }

  const out: AlertReading[] = [];
  const texts = new Set<string>();
  for (const el of found) {
    let nested = false;
    for (let up = el.parentElement; up; up = up.parentElement) {
      if (found.has(up)) {
        nested = true;
        break;
      }
    }
    if (nested) continue;
    const visible =
      el.getClientRects().length > 0 && (el.checkVisibility ? el.checkVisibility() : true);
    const text = visible
      ? (el.innerText ?? el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 500)
      : '';
    const fresh = text !== '' && seen.get(el) !== text;
    if (mark) seen.set(el, text);
    if (text === '' || texts.has(text)) continue;
    texts.add(text);
    out.push({ text, fresh });
    if (out.length >= 20) break;
  }
  return out;
}

export interface RawFormField {
  label: string | null;
  name: string | null;
  type: string;
  required: boolean;
  disabled: boolean;
  constraints: Record<string, string>;
  value: string | null;
}

/** `root` altındaki form alanları (en çok 100). Parola değeri okunmaz. */
export function collectForms(root: DomElement): RawFormField[] {
  const page = globalThis as unknown as PageGlobal;
  const clean = (text: string | null | undefined): string | null => {
    const value = (text ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
    return value === '' ? null : value;
  };
  const skipped = new Set(['hidden', 'submit', 'button', 'reset', 'image']);
  const out: RawFormField[] = [];
  for (const el of Array.from(root.querySelectorAll('input, select, textarea'))) {
    const tag = el.tagName.toLowerCase();
    const type = tag === 'input' ? (el.type ?? 'text') : tag;
    if (skipped.has(type)) continue;

    let label = clean(el.getAttribute('aria-label'));
    if (!label) {
      const ids = (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean);
      const parts = ids.map((id) => {
        const ref = page.document.getElementById(id);
        return ref ? (ref.innerText ?? ref.textContent ?? '') : '';
      });
      label = clean(parts.join(' '));
    }
    if (!label && el.labels && el.labels.length > 0) {
      const first = el.labels[0];
      label = clean(first ? (first.innerText ?? first.textContent) : null);
    }
    if (!label) label = clean(el.placeholder) ?? clean(el.title);

    const constraints: Record<string, string> = {};
    for (const attr of ['maxlength', 'minlength', 'min', 'max', 'pattern', 'step']) {
      const value = el.getAttribute(attr);
      if (value !== null && value !== '') constraints[attr] = value;
    }

    let value: string | null;
    if (type === 'password') value = null;
    else if (type === 'checkbox' || type === 'radio') value = el.checked ? 'checked' : 'unchecked';
    else if (type === 'file') {
      value = Array.from(el.files ?? [])
        .map((file) => file.name)
        .join(', ');
    } else if (tag === 'select') {
      value = Array.from(el.selectedOptions ?? [])
        .map((option) => option.value ?? '')
        .join(', ');
    } else value = (el.value ?? '').slice(0, 500);

    out.push({
      label,
      name: clean(el.getAttribute('name')),
      type,
      required: el.required === true || el.getAttribute('aria-required') === 'true',
      disabled: el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true',
      constraints,
      value,
    });
    if (out.length >= 100) break;
  }
  return out;
}

/**
 * Öğe durumu. Bilinen adlar: `checked`, `pressed`, `expanded`, `selected`, `disabled`,
 * `required`, `readonly`, `focused`, `invalid`; başka ad öznitelik olarak okunur
 * (öznitelik yoksa null).
 */
export function readState(el: DomElement, name: string): string | null {
  const page = globalThis as unknown as PageGlobal;
  const tag = el.tagName.toLowerCase();
  const aria = (attr: string): string | null => el.getAttribute(attr);
  switch (name) {
    case 'checked':
      if (tag === 'input' && (el.type === 'checkbox' || el.type === 'radio')) {
        return el.indeterminate ? 'mixed' : String(el.checked === true);
      }
      return aria('aria-checked');
    case 'pressed':
      return aria('aria-pressed');
    case 'expanded':
      if (tag === 'details') return String(el.open === true);
      return aria('aria-expanded');
    case 'selected':
      if (tag === 'option') return String(el.selected === true);
      return aria('aria-selected');
    case 'disabled':
      return String(el.matches(':disabled') || aria('aria-disabled') === 'true');
    case 'required':
      return String(el.required === true || aria('aria-required') === 'true');
    case 'readonly':
      return String(el.readOnly === true || aria('aria-readonly') === 'true');
    case 'focused':
      return String(page.document.activeElement === el);
    case 'invalid':
      return String(aria('aria-invalid') === 'true' || (el.validity ? !el.validity.valid : false));
    case 'value':
      // Parola alanının değeri öznitelikten de okunmaz.
      if (tag === 'input' && el.type === 'password') {
        return el.getAttribute('value') === null ? null : '••••••';
      }
      return el.getAttribute('value');
    default:
      return el.getAttribute(name);
  }
}

export function readText(el: DomElement): string {
  return el.innerText ?? el.textContent ?? '';
}

export function isPasswordField(el: DomElement): boolean {
  return el.tagName.toLowerCase() === 'input' && el.type === 'password';
}

/** Dolu parola alanlarının değerleri; yalnız anlık görüntüden silmek için okunur. */
export function listPasswordValues(): string[] {
  const page = globalThis as unknown as PageGlobal;
  const out: string[] = [];
  for (const el of Array.from(page.document.querySelectorAll('input[type="password"]'))) {
    if (el.value) out.push(el.value);
  }
  return out;
}

export function scrollElement(el: DomElement, to: string): void {
  el.scrollTo({ top: to === 'top' ? 0 : el.scrollHeight });
}

export function scrollWindow(to: string): void {
  const page = globalThis as unknown as PageGlobal;
  const height = page.document.scrollingElement ? page.document.scrollingElement.scrollHeight : 0;
  page.scrollTo({ top: to === 'top' ? 0 : height });
}

/** Sayfanın olay işleyicilerine ve zamanlanmış işlerine bir tur söz verir. */
export function yieldToPage(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

export function listTestIds(attribute: string): string[] {
  const page = globalThis as unknown as PageGlobal;
  const out: string[] = [];
  for (const el of Array.from(page.document.querySelectorAll(`[${attribute}]`))) {
    const value = el.getAttribute(attribute);
    if (value && !out.includes(value)) out.push(value);
    if (out.length >= 200) break;
  }
  return out;
}

export function listPlaceholders(): string[] {
  const page = globalThis as unknown as PageGlobal;
  const out: string[] = [];
  for (const el of Array.from(page.document.querySelectorAll('[placeholder]'))) {
    const value = el.getAttribute('placeholder');
    if (value && !out.includes(value)) out.push(value);
    if (out.length >= 200) break;
  }
  return out;
}
