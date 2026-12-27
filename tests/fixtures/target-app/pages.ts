/** Sunucuda üretilen HTML sayfaları. Etkileşim `public/app.js` içindedir. */
import { CATEGORIES, type User } from './store.ts';

export function esc(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

interface LayoutOptions {
  page: string;
  title: string;
  user: User | null;
  body: string;
}

function navLink(href: string, label: string, current: boolean, testid: string): string {
  const aria = current ? ' aria-current="page"' : '';
  return `<li><a href="${href}" data-testid="${testid}"${aria}>${label}</a></li>`;
}

function layout({ page, title, user, body }: LayoutOptions): string {
  const links = [navLink('/listings', 'İlanlar', page === 'listings', 'nav-listings')];
  if (user) {
    links.push(
      navLink('/favorites', 'Favoriler', page === 'favorites', 'nav-favorites'),
      navLink('/profile', 'Profil', page === 'profile', 'nav-profile'),
      `<li class="nav-user"><span data-testid="nav-user">${esc(user.name)}</span></li>`,
      `<li><form method="post" action="/logout"><button type="submit" class="link-button" data-testid="logout-button">Çıkış yap</button></form></li>`,
    );
  } else {
    links.push(
      navLink('/login', 'Giriş yap', page === 'login', 'nav-login'),
      navLink('/register', 'Kayıt ol', page === 'register', 'nav-register'),
    );
  }
  return `<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} – Pazar</title>
<link rel="stylesheet" href="/assets/app.css">
</head>
<body data-page="${page}" data-authenticated="${user ? 'true' : 'false'}">
<a class="skip-link" href="#main">İçeriğe geç</a>
<header class="site-header">
<a class="brand" href="/listings" data-testid="brand">Pazar</a>
<button type="button" class="nav-toggle" data-testid="nav-toggle" aria-expanded="false" aria-controls="site-nav">Menü</button>
<nav id="site-nav" aria-label="Ana menü" data-testid="site-nav">
<ul>
${links.join('\n')}
</ul>
</nav>
</header>
<main id="main">
${body}
</main>
<div id="toast" class="toast" role="status" aria-live="polite" data-testid="toast" hidden></div>
<script src="/assets/app.js" defer></script>
</body>
</html>
`;
}

interface FieldOptions {
  name: string;
  label: string;
  type?: string;
  value?: string;
  required?: boolean;
  autocomplete?: string;
  hint?: string;
  attrs?: string;
}

function field(options: FieldOptions): string {
  const { name, label, type = 'text', value = '', required = false, hint, attrs = '' } = options;
  const describedBy = hint ? `${name}-hint ${name}-error` : `${name}-error`;
  const auto = options.autocomplete ? ` autocomplete="${options.autocomplete}"` : '';
  const req = required ? ' required aria-required="true"' : '';
  const optional = required ? '' : ' <span class="optional">(isteğe bağlı)</span>';
  return `<div class="field">
<label for="${name}">${label}${optional}</label>
<input id="${name}" name="${name}" type="${type}" value="${esc(value)}"${auto}${req} aria-describedby="${describedBy}" data-testid="${name}-input" ${attrs}>
${hint ? `<p class="hint" id="${name}-hint">${hint}</p>` : ''}
<p class="field-error" id="${name}-error" data-testid="${name}-error" aria-live="polite"></p>
</div>`;
}

const FORM_ERROR = `<div class="form-error" id="form-error" role="alert" aria-live="assertive" data-testid="form-error" hidden></div>`;

export function loginPage(next: string, registered: boolean): string {
  const notice = registered
    ? `<p class="notice" role="status" data-testid="registered-notice">Kayıt tamamlandı. Şimdi giriş yapabilirsiniz.</p>`
    : '';
  const body = `<h1>Giriş yap</h1>
${notice}
<form id="login-form" class="card form" novalidate data-testid="login-form" data-next="${esc(next)}">
${FORM_ERROR}
${field({ name: 'email', label: 'E-posta', type: 'email', required: true, autocomplete: 'username' })}
${field({ name: 'password', label: 'Parola', type: 'password', required: true, autocomplete: 'current-password' })}
<div class="field checkbox">
<input id="remember" name="remember" type="checkbox" data-testid="remember-input">
<label for="remember">Beni hatırla</label>
</div>
<button type="submit" data-testid="login-submit">Giriş yap</button>
</form>
<p>Hesabınız yok mu? <a href="/register">Kayıt ol</a></p>`;
  return layout({ page: 'login', title: 'Giriş yap', user: null, body });
}

export function registerPage(): string {
  const body = `<h1>Kayıt ol</h1>
<form id="register-form" class="card form" novalidate data-testid="register-form">
${FORM_ERROR}
${field({ name: 'name', label: 'Ad', required: true, autocomplete: 'name', hint: '2–50 karakter.', attrs: 'maxlength="50"' })}
${field({ name: 'email', label: 'E-posta', type: 'email', required: true, autocomplete: 'email' })}
${field({ name: 'password', label: 'Parola', type: 'password', required: true, autocomplete: 'new-password', hint: '8–64 karakter; en az bir harf ve bir rakam.' })}
${field({ name: 'age', label: 'Yaş', type: 'number', required: true, hint: '18–120 arasında bir tam sayı.', attrs: 'min="18" max="120" step="1" inputmode="numeric"' })}
${field({ name: 'phone', label: 'Cep telefonu', type: 'tel', autocomplete: 'tel', hint: 'Örnek: 0532 123 45 67' })}
<div class="field checkbox">
<input id="acceptTerms" name="acceptTerms" type="checkbox" required aria-required="true" aria-describedby="acceptTerms-error" data-testid="acceptTerms-input">
<label for="acceptTerms">Kullanım şartlarını kabul ediyorum</label>
<p class="field-error" id="acceptTerms-error" data-testid="acceptTerms-error" aria-live="polite"></p>
</div>
<button type="submit" data-testid="register-submit">Kayıt ol</button>
</form>
<p>Zaten hesabınız var mı? <a href="/login">Giriş yap</a></p>`;
  return layout({ page: 'register', title: 'Kayıt ol', user: null, body });
}

export function listingsPage(user: User | null): string {
  const options = CATEGORIES.map(
    (category) => `<option value="${category.id}">${esc(category.label)}</option>`,
  ).join('');
  const body = `<h1>İlanlar</h1>
<form id="search-form" class="card search" role="search" aria-label="İlan arama" novalidate data-testid="search-form">
<div class="field">
<label for="q">Arama</label>
<input id="q" name="q" type="search" maxlength="100" data-testid="q-input">
</div>
<div class="field">
<label for="min">En düşük fiyat (TL)</label>
<input id="min" name="min" type="number" min="0" step="any" inputmode="decimal" data-testid="min-input">
</div>
<div class="field">
<label for="max">En yüksek fiyat (TL)</label>
<input id="max" name="max" type="number" min="0" step="any" inputmode="decimal" data-testid="max-input">
</div>
<div class="field">
<label for="category">Kategori</label>
<select id="category" name="category" data-testid="category-select">
<option value="">Tümü</option>${options}
</select>
</div>
<div class="actions">
<button type="submit" data-testid="search-submit">Ara</button>
<button type="button" class="secondary" id="search-reset" data-testid="search-reset">Temizle</button>
</div>
</form>
<section aria-labelledby="results-heading">
<h2 id="results-heading">Sonuçlar</h2>
<div class="form-error" id="list-error" role="alert" aria-live="assertive" data-testid="list-error" hidden></div>
<p id="loading" class="loading" role="status" data-testid="loading" hidden>Yükleniyor…</p>
<p id="results-summary" class="summary" aria-live="polite" data-testid="results-summary"></p>
<ul id="results" class="listing-list" data-testid="results"></ul>
<p id="empty-state" class="empty" data-testid="empty-state" hidden>Aramanıza uygun ilan bulunamadı.</p>
<nav id="pagination" class="pagination" aria-label="Sayfalama" data-testid="pagination" hidden>
<button type="button" class="secondary" id="page-prev" data-testid="page-prev">Önceki sayfa</button>
<span id="page-indicator" data-testid="page-indicator"></span>
<button type="button" class="secondary" id="page-next" data-testid="page-next">Sonraki sayfa</button>
</nav>
</section>`;
  return layout({ page: 'listings', title: 'İlanlar', user, body });
}

export function favoritesPage(user: User): string {
  const body = `<h1>Favorilerim</h1>
<div class="form-error" id="list-error" role="alert" aria-live="assertive" data-testid="list-error" hidden></div>
<p id="loading" class="loading" role="status" data-testid="loading" hidden>Yükleniyor…</p>
<p id="results-summary" class="summary" aria-live="polite" data-testid="results-summary"></p>
<ul id="results" class="listing-list" data-testid="favorites-list"></ul>
<p id="empty-state" class="empty" data-testid="empty-state" hidden>Henüz favori ilanınız yok. <a href="/listings">İlanlara göz atın</a>.</p>`;
  return layout({ page: 'favorites', title: 'Favorilerim', user, body });
}

export function profilePage(user: User): string {
  const body = `<h1>Profil</h1>
<form id="profile-form" class="card form" novalidate data-testid="profile-form">
${FORM_ERROR}
<div class="field">
<label for="profile-email">E-posta</label>
<input id="profile-email" type="email" value="${esc(user.email)}" readonly data-testid="profile-email">
</div>
${field({ name: 'displayName', label: 'Görünen ad', value: user.name, required: true, autocomplete: 'name', hint: '2–50 karakter.', attrs: 'maxlength="50"' })}
${field({ name: 'phone', label: 'Cep telefonu', type: 'tel', value: user.phone, autocomplete: 'tel', hint: 'Örnek: 0532 123 45 67' })}
<div class="field">
<label for="bio">Hakkımda <span class="optional">(isteğe bağlı)</span></label>
<textarea id="bio" name="bio" rows="5" maxlength="200" aria-describedby="bio-counter bio-error" data-testid="bio-input">${esc(user.bio)}</textarea>
<p class="hint" id="bio-counter" data-testid="bio-counter">${user.bio.length} / 200</p>
<p class="field-error" id="bio-error" data-testid="bio-error" aria-live="polite"></p>
</div>
<button type="submit" data-testid="profile-submit">Kaydet</button>
</form>`;
  return layout({ page: 'profile', title: 'Profil', user, body });
}

export function notFoundPage(user: User | null): string {
  const body = `<h1>Sayfa bulunamadı</h1>
<p data-testid="not-found">Aradığınız sayfa yok. <a href="/listings">İlanlara dön</a>.</p>`;
  return layout({ page: 'not-found', title: 'Sayfa bulunamadı', user, body });
}
