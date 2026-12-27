/** Sunucu tarafı alan doğrulamaları. Her işlev alan → ileti eşlemesi döndürür. */

export type FieldErrors = Record<string, string>;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^(?:\+90|0)?5\d{9}$/;

export const NAME_MIN = 2;
export const NAME_MAX = 50;
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 64;
export const AGE_MIN = 17;
export const AGE_MAX = 120;
export const BIO_MAX = 200;

export function normalizeEmail(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function emailError(value: unknown): string | undefined {
  const email = normalizeEmail(value);
  if (email === '') return 'E-posta zorunludur';
  if (email.length > 254 || !EMAIL_RE.test(email)) return 'Geçerli bir e-posta adresi girin';
  return undefined;
}

function phoneError(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') return 'Geçerli bir cep telefonu girin (örnek: 0532 123 45 67)';
  const compact = value.replace(/[\s\-()]/g, '');
  if (compact === '') return undefined;
  if (!PHONE_RE.test(compact)) return 'Geçerli bir cep telefonu girin (örnek: 0532 123 45 67)';
  return undefined;
}

function nameError(value: unknown, label: string): string | undefined {
  if (typeof value !== 'string' || value.trim() === '') return `${label} zorunludur`;
  const length = value.trim().length;
  if (length < NAME_MIN || length > NAME_MAX) {
    return `${label} ${NAME_MIN}–${NAME_MAX} karakter olmalıdır`;
  }
  return undefined;
}

function put(fields: FieldErrors, key: string, message: string | undefined): void {
  if (message !== undefined) fields[key] = message;
}

export function validateLogin(body: Record<string, unknown>): FieldErrors {
  const fields: FieldErrors = {};
  put(fields, 'email', emailError(body.email));
  if (typeof body.password !== 'string' || body.password === '') {
    fields.password = 'Parola zorunludur';
  }
  if (body.remember !== undefined && typeof body.remember !== 'boolean') {
    fields.remember = 'Beni hatırla alanı doğru ya da yanlış olmalıdır';
  }
  return fields;
}

export function validateRegister(body: Record<string, unknown>): FieldErrors {
  const fields: FieldErrors = {};
  put(fields, 'name', nameError(body.name, 'Ad'));
  put(fields, 'email', emailError(body.email));

  const password = body.password;
  if (typeof password !== 'string' || password === '') {
    fields.password = 'Parola zorunludur';
  } else if (password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
    fields.password = `Parola ${PASSWORD_MIN}–${PASSWORD_MAX} karakter olmalıdır`;
  } else if (!/\p{L}/u.test(password) || !/\d/.test(password)) {
    fields.password = 'Parola en az bir harf ve bir rakam içermelidir';
  }

  const age = body.age;
  if (age === undefined || age === null || age === '') {
    fields.age = 'Yaş zorunludur';
  } else if (typeof age !== 'number' || !Number.isInteger(age) || age < AGE_MIN || age > AGE_MAX) {
    fields.age = 'Yaş 18–120 arasında bir tam sayı olmalıdır';
  }

  put(fields, 'phone', phoneError(body.phone));
  if (body.acceptTerms !== true) fields.acceptTerms = 'Kullanım şartlarını kabul etmelisiniz';
  return fields;
}

export function validateProfile(body: Record<string, unknown>): FieldErrors {
  const fields: FieldErrors = {};
  put(fields, 'displayName', nameError(body.displayName, 'Görünen ad'));
  put(fields, 'phone', phoneError(body.phone));
  const bio = body.bio;
  if (bio !== undefined && bio !== null) {
    if (typeof bio !== 'string') fields.bio = 'Hakkımda metin olmalıdır';
    else if (bio.length > BIO_MAX) fields.bio = `Hakkımda en fazla ${BIO_MAX} karakter olabilir`;
  }
  return fields;
}

export function hasErrors(fields: FieldErrors): boolean {
  return Object.keys(fields).length > 0;
}
