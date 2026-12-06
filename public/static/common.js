// Shared helpers for every page. No framework: plain DOM + fetch.

/** Call the JSON API. Redirects to the login page when the session has ended. */
export async function api(path, { method = 'GET', body } = {}) {
  // The server only accepts JSON for state-changing requests (CSRF protection).
  if (method !== 'GET' && body === undefined) body = {};
  const res = await fetch(`/api${path}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (res.status === 401 && !path.startsWith('/auth/login')) {
    location.href = `/login?next=${encodeURIComponent(location.pathname + location.search)}`;
    throw new Error('Signed out');
  }
  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.problems = data?.problems; // per-line details, e.g. from a deck-list import
    throw err;
  }
  return data;
}

/**
 * Create an element. h('a', { href: '/', class: 'x', onclick: fn }, 'text', child)
 * Children are appended as text nodes unless they are already nodes, so user data is never parsed as HTML.
 */
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
    else if (key === 'class') el.className = value;
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (value === true) el.setAttribute(key, '');
    else el.setAttribute(key, value);
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

export const STORAGE_KIND_LABELS = {
  bulk: 'Bulk box',
  binder: 'Binder',
  deck: 'Deck',
  other: 'Other',
};

export function toast(message, kind = 'info') {
  let region = document.getElementById('toasts');
  if (!region) {
    region = h('div', { id: 'toasts', class: 'toasts', role: 'status', 'aria-live': 'polite' });
    document.body.append(region);
  }
  const item = h('div', { class: `toast toast-${kind}` }, message);
  region.append(item);
  setTimeout(() => item.classList.add('toast-hide'), 2600);
  setTimeout(() => item.remove(), 3000);
}

export function showError(target, err) {
  target.textContent = err ? (err.message || String(err)) : '';
  target.hidden = !err;
}

// The signed-in user and the supported games, filled in by initPage().
let currentUser = null;
let gameList = [];

/** The game the site is showing: { id, name, source, searchPlaceholder, decks }. */
export function currentGame() {
  return gameList.find((g) => g.id === currentUser?.game) ?? gameList[0] ?? null;
}

export function gameById(id) {
  return gameList.find((g) => g.id === id) ?? null;
}

/**
 * Make `gameId` the selected game without reloading, e.g. when opening a storage area or deck
 * of another game from a link. Storage areas, decks and the full collection are per game.
 */
export async function syncGame(gameId) {
  if (!gameId || !currentUser || currentUser.game === gameId) return;
  const { user } = await api('/auth/game', { method: 'POST', body: { game: gameId } });
  currentUser.game = user.game;
  const select = document.getElementById('game-switch');
  if (select) select.value = user.game;
}

/** Switch game from the header. Pages about one storage area or deck go back to the home page. */
async function switchGame(gameId) {
  try {
    await api('/auth/game', { method: 'POST', body: { game: gameId } });
  } catch (err) {
    toast(err.message, 'error');
    return;
  }
  const path = location.pathname;
  if (/^\/(storage|decks)\//.test(path)) location.href = '/';
  else location.reload();
}

/** Fetch the current user and render the site header. Returns the user. */
export async function initPage(active) {
  const [{ user }, { games }] = await Promise.all([api('/auth/me'), api('/games')]);
  currentUser = user;
  gameList = games;
  const header = document.getElementById('site-header');
  const link = (href, label, key) => h('a', {
    href, class: 'nav-link', 'aria-current': active === key ? 'page' : null,
  }, label);

  const gameSelect = h('select', {
    id: 'game-switch', class: 'game-switch', 'aria-label': 'Card game',
    onchange: (e) => switchGame(e.target.value),
  }, games.map((g) => h('option', { value: g.id, selected: g.id === user.game }, g.name)));

  header.replaceChildren(
    h('div', { class: 'header-inner' },
      h('div', { class: 'header-start' },
        h('a', { href: '/', class: 'brand' }, h('span', { class: 'brand-mark', 'aria-hidden': 'true' }), 'TCG Collection'),
        gameSelect,
      ),
      h('nav', { class: 'nav', 'aria-label': 'Main' },
        link('/', 'Storage', 'storage'),
        user.isAdmin ? link('/admin', 'Admin', 'admin') : null,
        link('/account', user.username, 'account'),
        h('button', {
          type: 'button',
          class: 'btn btn-ghost btn-sm',
          onclick: async () => {
            await api('/auth/logout', { method: 'POST', body: {} }).catch(() => {});
            location.href = '/login';
          },
        }, 'Sign out'),
      ),
    ),
  );
  return user;
}

/** Simple confirm dialog built on <dialog>. Resolves true/false. */
export function confirmDialog({ title, message, confirmLabel = 'Confirm', danger = false }) {
  return new Promise((resolve) => {
    const dialog = h('dialog', { class: 'dialog dialog-sm' },
      h('form', { method: 'dialog', class: 'dialog-body' },
        h('h2', { class: 'dialog-title' }, title),
        h('p', {}, message),
        h('div', { class: 'dialog-actions' },
          h('button', { value: 'cancel', class: 'btn btn-ghost' }, 'Cancel'),
          h('button', { value: 'ok', class: `btn ${danger ? 'btn-danger' : 'btn-primary'}` }, confirmLabel),
        ),
      ),
    );
    dialog.addEventListener('close', () => {
      resolve(dialog.returnValue === 'ok');
      dialog.remove();
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}

export function pluralize(count, word, plural = `${word}s`) {
  return `${count.toLocaleString()} ${count === 1 ? word : plural}`;
}

const moneyFormats = new Map();
/** "£1.23", in the browser's number style. */
export function formatMoney(amount, currency) {
  if (!moneyFormats.has(currency)) {
    moneyFormats.set(currency, new Intl.NumberFormat(undefined, { style: 'currency', currency }));
  }
  return moneyFormats.get(currency).format(amount);
}

/**
 * Total value of collection entries (price × quantity), e.g. "£123.45". Normally one currency; if exchange rates
 * were unavailable some prices stay in their marketplace's currency, and each currency is summed separately.
 * Returns '' when nothing has a price.
 */
export function totalValue(entries) {
  const sums = new Map();
  for (const e of entries) {
    if (!e.price) continue;
    sums.set(e.price.currency, (sums.get(e.price.currency) ?? 0) + e.price.amount * e.quantity);
  }
  return [...sums].map(([currency, sum]) => formatMoney(sum, currency)).join(' + ');
}

/** Format { GBP: 12.3 } (one entry per currency) as "£12.30"; '' when empty. */
export function formatAmounts(byCurrency) {
  return Object.entries(byCurrency ?? {}).map(([currency, sum]) => formatMoney(sum, currency)).join(' + ');
}

/** Which price a card shows, for a tooltip: "TCGplayer market price, $1.50 on 5 Dec 2026". */
export function priceNote(price) {
  if (!price) return '';
  const original = price.original && price.original.currency !== price.currency
    ? `, converted from ${formatMoney(price.original.amount, price.original.currency)}` : '';
  const date = price.updated ? ` (updated ${new Date(price.updated).toLocaleDateString()})` : '';
  return `${price.sourceLabel} ${price.detail}${original}${date}`.trim();
}

/** Make [data-close] buttons inside a <dialog> close it. */
export function wireDialog(dialog) {
  dialog.addEventListener('click', (event) => {
    if (event.target.closest('[data-close]')) dialog.close();
    // Clicking the backdrop (the dialog element itself) closes it too.
    if (event.target === dialog) dialog.close();
  });
  return dialog;
}

export function fillKindSelect(select, kinds, selected) {
  select.replaceChildren(...kinds.map((kind) => h('option', { value: kind, selected: kind === selected }, STORAGE_KIND_LABELS[kind] ?? kind)));
}
