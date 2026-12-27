(() => {
  'use strict';

  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const PHONE_RE = /^(?:\+90|0)?5\d{9}$/;
  const PHONE_MESSAGE = 'Geçerli bir cep telefonu girin (örnek: 0532 123 45 67)';
  const REQUEST_TIMEOUT_MS = 8000;
  const MIN_LOADING_MS = 300;
  const priceFormat = new Intl.NumberFormat('tr-TR', { style: 'currency', currency: 'TRY' });

  const byId = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function api(method, path, body) {
    const init = {
      method,
      headers: { Accept: 'application/json' },
      credentials: 'same-origin',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    try {
      const response = await fetch(path, init);
      const text = await response.text();
      let data = null;
      if (text !== '') {
        try {
          data = JSON.parse(text);
        } catch {
          data = null;
        }
      }
      return { ok: response.ok, status: response.status, data };
    } catch (error) {
      const timedOut = error instanceof DOMException && error.name === 'TimeoutError';
      return {
        ok: false,
        status: 0,
        data: {
          error: {
            code: timedOut ? 'timeout' : 'network',
            message: timedOut
              ? 'İstek zaman aşımına uğradı. Lütfen tekrar deneyin.'
              : 'Sunucuya ulaşılamadı. Lütfen tekrar deneyin.',
          },
        },
      };
    }
  }

  function errorMessage(result) {
    const message = result.data && result.data.error && result.data.error.message;
    return message || 'Beklenmeyen bir hata oluştu. Lütfen tekrar deneyin.';
  }

  function errorFields(result) {
    return (result.data && result.data.error && result.data.error.fields) || null;
  }

  function showBanner(id, message) {
    const banner = byId(id);
    if (!banner) return;
    banner.textContent = message;
    banner.hidden = message === '';
  }

  let toastTimer = 0;
  function showToast(message) {
    const toast = byId('toast');
    toast.textContent = message;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.hidden = true;
      toast.textContent = '';
    }, 5000);
  }

  function clearErrors(form) {
    showBanner('form-error', '');
    for (const element of form.querySelectorAll('.field-error')) element.textContent = '';
    for (const element of form.querySelectorAll('[aria-invalid]')) {
      element.removeAttribute('aria-invalid');
    }
  }

  function showFieldErrors(form, fields) {
    let first = null;
    const unplaced = [];
    for (const [name, message] of Object.entries(fields)) {
      const input = form.elements.namedItem(name);
      const target = byId(`${name}-error`);
      if (!input || !target) {
        unplaced.push(message);
        continue;
      }
      target.textContent = message;
      input.setAttribute('aria-invalid', 'true');
      if (!first) first = input;
    }
    if (unplaced.length > 0) showBanner('form-error', unplaced.join(' '));
    if (first) first.focus();
  }

  function handleFailure(form, result) {
    const fields = errorFields(result);
    if (fields) showFieldErrors(form, fields);
    else showBanner('form-error', errorMessage(result));
  }

  function bindForm(form, validate, submit) {
    const button = form.querySelector('button[type="submit"]');
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      clearErrors(form);
      const fields = validate();
      if (Object.keys(fields).length > 0) {
        showFieldErrors(form, fields);
        return;
      }
      button.disabled = true;
      try {
        await submit();
      } finally {
        button.disabled = false;
      }
    });
  }

  function emailError(email) {
    if (email === '') return 'E-posta zorunludur';
    if (email.length > 254 || !EMAIL_RE.test(email)) return 'Geçerli bir e-posta adresi girin';
    return null;
  }

  function phoneError(phone) {
    const compact = phone.replace(/[\s\-()]/g, '');
    if (compact === '') return null;
    return PHONE_RE.test(compact) ? null : PHONE_MESSAGE;
  }

  function initNav() {
    const toggle = document.querySelector('.nav-toggle');
    const nav = byId('site-nav');
    if (!toggle || !nav) return;
    toggle.addEventListener('click', () => {
      const open = toggle.getAttribute('aria-expanded') !== 'true';
      toggle.setAttribute('aria-expanded', String(open));
      nav.classList.toggle('open', open);
    });
  }

  function initLogin() {
    const form = byId('login-form');
    const values = () => ({
      email: form.elements.email.value.trim(),
      password: form.elements.password.value,
      remember: form.elements.remember.checked,
    });
    bindForm(
      form,
      () => {
        const { email, password } = values();
        const fields = {};
        const emailProblem = emailError(email);
        if (emailProblem) fields.email = emailProblem;
        if (password === '') fields.password = 'Parola zorunludur';
        return fields;
      },
      async () => {
        const result = await api('POST', '/api/login', values());
        if (result.ok) {
          window.location.assign(form.dataset.next || '/listings');
          return;
        }
        handleFailure(form, result);
      },
    );
  }

  function initRegister() {
    const form = byId('register-form');
    const raw = () => ({
      name: form.elements.name.value.trim(),
      email: form.elements.email.value.trim(),
      password: form.elements.password.value,
      age: form.elements.age.value.trim(),
      phone: form.elements.phone.value.trim(),
      acceptTerms: form.elements.acceptTerms.checked,
    });
    bindForm(
      form,
      () => {
        const value = raw();
        const fields = {};
        if (value.name === '') fields.name = 'Ad zorunludur';
        else if (value.name.length < 2 || value.name.length >= 50) {
          fields.name = 'Ad 2–50 karakter olmalıdır';
        }
        const emailProblem = emailError(value.email);
        if (emailProblem) fields.email = emailProblem;
        if (value.password === '') fields.password = 'Parola zorunludur';
        else if (value.password.length < 8 || value.password.length > 64) {
          fields.password = 'Parola 8–64 karakter olmalıdır';
        } else if (!/\p{L}/u.test(value.password) || !/\d/.test(value.password)) {
          fields.password = 'Parola en az bir harf ve bir rakam içermelidir';
        }
        if (value.age === '') {
          fields.age = form.elements.age.validity.badInput
            ? 'Yaş 18–120 arasında bir tam sayı olmalıdır'
            : 'Yaş zorunludur';
        } else if (!/^\d+$/.test(value.age) || Number(value.age) < 18 || Number(value.age) > 120) {
          fields.age = 'Yaş 18–120 arasında bir tam sayı olmalıdır';
        }
        const phoneProblem = phoneError(value.phone);
        if (phoneProblem) fields.phone = phoneProblem;
        if (!value.acceptTerms) fields.acceptTerms = 'Kullanım şartlarını kabul etmelisiniz';
        return fields;
      },
      async () => {
        const value = raw();
        const result = await api('POST', '/api/register', { ...value, age: Number(value.age) });
        if (result.ok) {
          window.location.assign('/login?registered=1');
          return;
        }
        handleFailure(form, result);
      },
    );
  }

  function initProfile() {
    const form = byId('profile-form');
    const bio = form.elements.bio;
    const counter = byId('bio-counter');
    const updateCounter = () => {
      counter.textContent = `${bio.value.length} / 200`;
    };
    bio.addEventListener('input', updateCounter);
    updateCounter();
    const values = () => ({
      displayName: form.elements.displayName.value.trim(),
      phone: form.elements.phone.value.trim(),
      bio: bio.value,
    });
    bindForm(
      form,
      () => {
        const value = values();
        const fields = {};
        if (value.displayName === '') fields.displayName = 'Görünen ad zorunludur';
        else if (value.displayName.length < 2 || value.displayName.length > 50) {
          fields.displayName = 'Görünen ad 2–50 karakter olmalıdır';
        }
        const phoneProblem = phoneError(value.phone);
        if (phoneProblem) fields.phone = phoneProblem;
        if (value.bio.length > 200) fields.bio = 'Hakkımda en fazla 200 karakter olabilir';
        return fields;
      },
      async () => {
        const result = await api('PUT', '/api/profile', values());
        if (result.status === 401) {
          window.location.assign('/login?next=%2Fprofile');
          return;
        }
        if (!result.ok) {
          handleFailure(form, result);
          return;
        }
        const navUser = document.querySelector('[data-testid="nav-user"]');
        if (navUser) navUser.textContent = result.data.displayName;
        showToast('Profil kaydedildi');
      },
    );
  }

  function categoryLabel(id) {
    const labels = {
      elektronik: 'Elektronik',
      'ev-yasam': 'Ev ve Yaşam',
      vasita: 'Vasıta',
      giyim: 'Giyim',
      hobi: 'Hobi',
    };
    return labels[id] || id;
  }

  function listingCard(listing, action) {
    const item = document.createElement('li');
    item.className = 'listing';
    item.dataset.testid = 'listing-item';
    item.dataset.listingId = String(listing.id);
    const article = document.createElement('article');
    const title = document.createElement('h3');
    title.textContent = listing.title;
    title.dataset.testid = 'listing-title';
    const meta = document.createElement('p');
    meta.className = 'meta';
    meta.textContent = `${categoryLabel(listing.category)} · ${listing.city}`;
    meta.dataset.testid = 'listing-meta';
    const price = document.createElement('p');
    price.className = 'price';
    price.textContent = priceFormat.format(listing.price);
    price.dataset.testid = 'listing-price';
    const description = document.createElement('p');
    description.textContent = listing.description;
    article.append(title, meta, price, description, action);
    item.append(article);
    return item;
  }

  function loginRedirect() {
    const next = window.location.pathname + window.location.search;
    window.location.assign(`/login?next=${encodeURIComponent(next)}`);
  }

  function initListings() {
    const authenticated = document.body.dataset.authenticated === 'true';
    const form = byId('search-form');
    const results = byId('results');
    const loading = byId('loading');
    const summary = byId('results-summary');
    const empty = byId('empty-state');
    const pagination = byId('pagination');
    const prev = byId('page-prev');
    const next = byId('page-next');
    const indicator = byId('page-indicator');
    const names = ['q', 'min', 'max', 'category'];
    let favorites = null;
    let sequence = 0;
    let current = { page: 1, totalPages: 0 };

    function readParams() {
      const source = new URLSearchParams(window.location.search);
      const params = new URLSearchParams();
      for (const name of [...names, 'page']) {
        const value = (source.get(name) || '').trim();
        if (value !== '') params.set(name, value);
      }
      return params;
    }

    function navigate(params, replace) {
      if (params.get('page') === '1') params.delete('page');
      const query = params.toString();
      const url = query === '' ? '/listings' : `/listings?${query}`;
      if (replace) window.history.replaceState(null, '', url);
      else window.history.pushState(null, '', url);
      load();
    }

    function favoriteButton(listing) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'favorite';
      button.dataset.testid = 'favorite-toggle';
      button.setAttribute('aria-pressed', String(favorites !== null && favorites.has(listing.id)));
      button.setAttribute('aria-label', `Favori: ${listing.title}`);
      button.textContent = 'Favori';
      button.addEventListener('click', async () => {
        if (!authenticated) {
          loginRedirect();
          return;
        }
        showBanner('list-error', '');
        const pressed = button.getAttribute('aria-pressed') === 'true';
        button.disabled = true;
        const result = await api(pressed ? 'DELETE' : 'PUT', `/api/favorites/${listing.id}`);
        button.disabled = false;
        if (result.status === 401) {
          loginRedirect();
          return;
        }
        if (!result.ok) {
          showBanner('list-error', errorMessage(result));
          return;
        }
        if (pressed) favorites.delete(listing.id);
        else favorites.add(listing.id);
        button.setAttribute('aria-pressed', String(!pressed));
      });
      return button;
    }

    async function load() {
      const mine = ++sequence;
      const params = readParams();
      for (const name of names) form.elements[name].value = params.get(name) || '';
      showBanner('list-error', '');
      loading.hidden = false;
      results.setAttribute('aria-busy', 'true');
      results.replaceChildren();
      summary.textContent = '';
      empty.hidden = true;
      pagination.hidden = true;

      const query = params.toString();
      const requests = [api('GET', query === '' ? '/api/listings' : `/api/listings?${query}`)];
      if (authenticated && favorites === null) requests.push(api('GET', '/api/favorites'));
      const [[result, favoriteResult]] = await Promise.all([
        Promise.all(requests),
        sleep(MIN_LOADING_MS),
      ]);
      if (mine !== sequence) return;
      if (favoriteResult && favoriteResult.ok) {
        favorites = new Set(favoriteResult.data.items.map((item) => item.id));
      }
      loading.hidden = true;
      results.removeAttribute('aria-busy');
      if (!result.ok) {
        showBanner('list-error', errorMessage(result));
        return;
      }
      const data = result.data;
      if (data.totalPages > 0 && data.page > data.totalPages) {
        params.set('page', String(data.totalPages));
        navigate(params, true);
        return;
      }
      current = { page: data.page, totalPages: data.totalPages };
      summary.textContent = `${data.total} ilan bulundu`;
      if (data.total === 0) {
        empty.hidden = false;
        return;
      }
      results.replaceChildren(
        ...data.items.map((listing) => listingCard(listing, favoriteButton(listing))),
      );
      pagination.hidden = false;
      indicator.textContent = `Sayfa ${data.page} / ${data.totalPages}`;
      prev.disabled = data.page <= 1;
      next.disabled = data.page >= data.totalPages;
    }

    function goToPage(page) {
      const params = readParams();
      params.set('page', String(page));
      navigate(params, false);
    }

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const params = new URLSearchParams();
      for (const name of names) {
        const value = form.elements[name].value.trim();
        if (value !== '') params.set(name, value);
      }
      navigate(params, false);
    });
    byId('search-reset').addEventListener('click', () => navigate(new URLSearchParams(), false));
    prev.addEventListener('click', () => goToPage(current.page - 1));
    next.addEventListener('click', () => goToPage(current.page + 1));
    window.addEventListener('popstate', load);
    load();
  }

  function initFavorites() {
    const results = byId('results');
    const loading = byId('loading');
    const summary = byId('results-summary');
    const empty = byId('empty-state');

    function refreshSummary() {
      const count = results.children.length;
      summary.textContent = count === 0 ? '' : `${count} / 5 favori`;
      empty.hidden = count !== 0;
    }

    function removeButton(listing) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'secondary';
      button.dataset.testid = 'favorite-remove';
      button.setAttribute('aria-label', `Favorilerden kaldır: ${listing.title}`);
      button.textContent = 'Kaldır';
      button.addEventListener('click', async () => {
        showBanner('list-error', '');
        button.disabled = true;
        const result = await api('DELETE', `/api/favorites/${listing.id}`);
        if (result.status === 401) {
          window.location.assign('/login?next=%2Ffavorites');
          return;
        }
        if (!result.ok) {
          button.disabled = false;
          showBanner('list-error', errorMessage(result));
          return;
        }
        const item = button.closest('li');
        if (item) item.remove();
        refreshSummary();
        showToast('Favorilerden kaldırıldı');
      });
      return button;
    }

    async function load() {
      loading.hidden = false;
      const [result] = await Promise.all([api('GET', '/api/favorites'), sleep(MIN_LOADING_MS)]);
      loading.hidden = true;
      if (result.status === 401) {
        window.location.assign('/login?next=%2Ffavorites');
        return;
      }
      if (!result.ok) {
        showBanner('list-error', errorMessage(result));
        return;
      }
      results.replaceChildren(
        ...result.data.items.map((listing) => listingCard(listing, removeButton(listing))),
      );
      refreshSummary();
    }

    load();
  }

  initNav();
  const page = document.body.dataset.page;
  if (page === 'login') initLogin();
  else if (page === 'register') initRegister();
  else if (page === 'profile') initProfile();
  else if (page === 'listings') initListings();
  else if (page === 'favorites') initFavorites();
})();
