import {
  api, h, initPage, showError, toast, wireDialog, fillKindSelect, confirmDialog, pluralize,
  STORAGE_KIND_LABELS, currentGame, gameById, syncGame, formatMoney, totalValue, priceNote,
} from '../common.js';

// The same page shows one storage area (/storage/:id) or the whole collection (/collection).
const isCollection = location.pathname.replace(/\/+$/, '') === '/collection';
const storageId = isCollection ? null : location.pathname.split('/')[2];
const els = {
  name: document.getElementById('storage-name'),
  kind: document.getElementById('storage-kind'),
  desc: document.getElementById('storage-desc'),
  stats: document.getElementById('storage-stats'),
  entries: document.getElementById('entries'),
  filter: document.getElementById('filter'),
  sort: document.getElementById('sort'),
  group: document.getElementById('group'),
  collapseAll: document.getElementById('collapse-all'),
  expandAll: document.getElementById('expand-all'),
  error: document.getElementById('page-error'),
};
const editDialog = wireDialog(document.getElementById('edit-dialog'));
const editForm = document.getElementById('edit-form');
const editError = document.getElementById('edit-error');

let storage = null;
let entries = [];
let kinds = ['bulk', 'binder', 'deck', 'other'];
let allStorage = [];

document.getElementById('add-link').href = `/storage/${storageId}/add`;
if (isCollection) {
  document.querySelector('.head-actions').hidden = true;
  document.querySelector('.back-link').textContent = '← Storage areas';
  els.filter.placeholder = 'Filter by name, set, number or storage area';
  els.sort.append(h('option', { value: 'storage' }, 'Sort: Storage area'));
}

function renderHeader() {
  if (isCollection) {
    document.title = 'Full collection · TCG Collection';
    els.name.textContent = 'Full collection';
    els.kind.hidden = true;
    els.desc.textContent = `Every ${currentGame()?.name ?? ''} card across all your storage areas.`;
    els.desc.hidden = false;
    const total = entries.reduce((sum, e) => sum + e.quantity, 0);
    const areas = new Set(entries.map((e) => e.storageId)).size;
    els.stats.textContent = `${pluralize(total, 'card')} in ${pluralize(areas, 'storage area')}${valueSuffix(entries)}`;
    return;
  }
  document.title = `${storage.name} · TCG Collection`;
  els.name.textContent = storage.name;
  els.kind.textContent = STORAGE_KIND_LABELS[storage.kind] ?? storage.kind;
  els.kind.hidden = false;
  els.desc.textContent = storage.description;
  els.desc.hidden = !storage.description;
  // A deck's storage area holds the physical cards of that deck; it is managed from the deck.
  const deckLink = document.getElementById('storage-deck');
  deckLink.hidden = !storage.deckId;
  document.getElementById('delete-btn').hidden = !!storage.deckId;
  if (storage.deckId) {
    deckLink.replaceChildren('Physical cards for a deck. ',
      h('a', { href: `/decks/${storage.deckId}` }, 'Open the deck list →'));
  }
  const total = entries.reduce((sum, e) => sum + e.quantity, 0);
  els.stats.textContent = `${pluralize(total, 'card')} · ${entries.length.toLocaleString()} unique${valueSuffix(entries)}`;
}

/** " · Value £123.45" (nothing when no card has a price yet). */
function valueSuffix(list) {
  const value = totalValue(list);
  return value ? ` · Value ${value}` : '';
}

/** Price line on a tile: "£1.23", or "£1.23 each · £3.69" for several copies. */
function priceLine(entry) {
  const p = entry.price;
  if (!p) return h('p', { class: 'card-price card-price-none' }, 'No price');
  const each = formatMoney(p.amount, p.currency);
  const text = entry.quantity > 1 ? `${each} each · ${formatMoney(p.amount * entry.quantity, p.currency)}` : each;
  return h('p', { class: `card-price${p.fallback ? ' card-price-fallback' : ''}`, title: priceNote(p) }, text);
}

// Ungraded copies first, then slabs by company and cert number.
const gradingKey = (e) => (e.grading ? `1 ${e.grading.company} ${e.grading.certNumber}` : '0');

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const withinSet = (a, b) => collator.compare(a.number, b.number)
  || collator.compare(a.printing, b.printing) || gradingKey(a).localeCompare(gradingKey(b));
// Sets in release order (see loadSetInfo); sets the game no longer lists go after the others, by name.
const releaseRank = (setId) => setRanks?.get(setId) ?? Number.MAX_SAFE_INTEGER;
const bySetRelease = (newestFirst) => (a, b) => {
  const ra = releaseRank(a.setId);
  const rb = releaseRank(b.setId);
  const known = ra !== Number.MAX_SAFE_INTEGER && rb !== Number.MAX_SAFE_INTEGER;
  return (known && newestFirst ? rb - ra : ra - rb) || collator.compare(a.setName, b.setName);
};
const sorters = {
  released: (a, b) => bySetRelease(false)(a, b) || withinSet(a, b),
  'released-desc': (a, b) => bySetRelease(true)(a, b) || withinSet(a, b),
  set: (a, b) => collator.compare(a.setName, b.setName) || withinSet(a, b),
  name: (a, b) => collator.compare(a.name, b.name) || sorters.released(a, b),
  qty: (a, b) => b.quantity - a.quantity || sorters.name(a, b),
  recent: (a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)),
  // Most valuable card first, by the price of one copy (however many copies there are); cards without a price last.
  value: (a, b) => (b.price?.amount ?? -1) - (a.price?.amount ?? -1) || sorters.name(a, b),
  storage: (a, b) => collator.compare(a.storageName, b.storageName) || sorters.released(a, b),
};

// --- Grouping -----------------------------------------------------------------

const GROUP_KEY = 'tcg.storageGroup';
const SORT_KEY = 'tcg.storageSort';
const NOT_KNOWN = 'Not known yet';
els.group.value = localStorage.getItem(GROUP_KEY) ?? '';
if (els.group.selectedIndex < 0) els.group.value = '';
els.sort.value = localStorage.getItem(SORT_KEY) ?? 'released';
if (els.sort.selectedIndex < 0) els.sort.value = 'released'; // e.g. "Storage area" outside the full collection

/** Group name of an entry, and the order groups are shown in, for the selected grouping. */
function grouping(mode) {
  const order = gameById(storage?.game ?? currentGame()?.id)?.groupings ?? {};
  if (mode === 'set') {
    // Set groups follow the sort: by name when sorting by set name, else by release (newest first if chosen).
    const sort = els.sort.value;
    const rankOf = new Map(entries.map((e) => [e.setName || NOT_KNOWN, releaseRank(e.setId)]));
    const byRelease = (a, b) => {
      const ra = rankOf.get(a) ?? Number.MAX_SAFE_INTEGER;
      const rb = rankOf.get(b) ?? Number.MAX_SAFE_INTEGER;
      const known = ra !== Number.MAX_SAFE_INTEGER && rb !== Number.MAX_SAFE_INTEGER;
      return (known && sort === 'released-desc' ? rb - ra : ra - rb) || collator.compare(a, b);
    };
    return { of: (e) => e.setName || NOT_KNOWN, compare: sort === 'set' ? (a, b) => collator.compare(a, b) : byRelease };
  }
  const field = mode === 'type' ? 'typeGroup' : 'colourGroup';
  const list = order[mode] ?? [];
  // Known groups in the game's order, anything unexpected after them, cards still being looked up last.
  const rank = (name) => (name === NOT_KNOWN ? 1e6 : list.includes(name) ? list.indexOf(name) : 1e5);
  return { of: (e) => e[field] || NOT_KNOWN, compare: (a, b) => rank(a) - rank(b) || collator.compare(a, b) };
}

// Collapsed groups, per grouping (shared by all storage areas, so e.g. "Land" stays collapsed everywhere).
const collapsedKey = (mode) => `tcg.collapsedGroups.${mode}`;
function collapsedGroups(mode) {
  try {
    return new Set(JSON.parse(localStorage.getItem(collapsedKey(mode))) ?? []);
  } catch {
    return new Set();
  }
}
function saveCollapsed(mode, set) {
  localStorage.setItem(collapsedKey(mode), JSON.stringify([...set]));
}

// The game's sets: card counts for "owned / in set" on set headings, and release order for sorting.
let setCounts = null;
let setRanks = null; // setId -> position in release order (0 = oldest)
let setInfoGame = null;
async function loadSetInfo(game) {
  if (setInfoGame === game) return;
  setInfoGame = game;
  try {
    const { sets } = await api(`/games/${encodeURIComponent(game)}/sets`);
    setCounts = new Map(sets.filter((s) => s.cardCount).map((s) => [s.id, s.cardCount]));
    // Oldest first by release date; sets with the same date (or none) by the game's list, which is newest first.
    const ordered = sets.map((s, i) => ({ id: s.id, date: s.releaseDate ?? '', i }))
      .sort((a, b) => (a.date ? 0 : 1) - (b.date ? 0 : 1) || a.date.localeCompare(b.date) || b.i - a.i);
    setRanks = new Map(ordered.map((s, rank) => [s.id, rank]));
  } catch {
    // Nice-to-haves: without them sets sort by name and headings show no completion.
    setCounts = new Map();
    setRanks = new Map();
  }
  renderEntries();
}

/** "55 / 120" for a set heading: different cards owned here (any printing or language) out of the set's size. */
function setCompletion(items) {
  const setId = items[0]?.setId;
  const size = setCounts?.get(setId);
  if (!size) return null;
  const owned = new Set(entries.filter((e) => e.setId === setId).map((e) => e.cardId)).size;
  const done = owned >= size;
  return h('span', {
    class: `set-progress${done ? ' set-progress-done' : ''}`,
    title: `${owned.toLocaleString()} of the ${size.toLocaleString()} cards in this set`,
  }, `${owned.toLocaleString()} / ${size.toLocaleString()}`);
}

/** A group: a heading that collapses it, then its tiles (only built while it is expanded). */
function groupBlock(mode, name, items, collapsed) {
  const total = items.reduce((sum, e) => sum + e.quantity, 0);
  const body = h('div', { class: 'grid-group-body', hidden: collapsed });
  if (!collapsed) body.append(...items.map(entryTile));
  const toggle = h('button', {
    type: 'button', class: 'grid-group-toggle', 'aria-expanded': String(!collapsed),
    onclick: () => {
      const set = collapsedGroups(mode);
      const nowCollapsed = toggle.getAttribute('aria-expanded') === 'true';
      if (nowCollapsed) set.add(name); else set.delete(name);
      saveCollapsed(mode, set);
      toggle.setAttribute('aria-expanded', String(!nowCollapsed));
      if (!nowCollapsed && !body.childElementCount) body.append(...items.map(entryTile));
      body.hidden = nowCollapsed;
    },
  },
  h('span', { class: 'grid-group-chevron', 'aria-hidden': 'true' }),
  h('span', { class: 'grid-group-name' }, name),
  mode === 'set' ? setCompletion(items) : null,
  h('span', { class: 'muted grid-group-count' }, `${pluralize(total, 'card')} · ${items.length.toLocaleString()} unique${valueSuffix(items)}`));
  return [h('h2', { class: 'grid-group' }, toggle), body];
}

/** Collapse or expand every group of the current grouping. */
function setAllCollapsed(collapse) {
  const mode = els.group.value;
  if (!mode) return;
  const { of } = grouping(mode);
  const set = collapsedGroups(mode);
  for (const entry of entries) {
    if (collapse) set.add(of(entry)); else set.delete(of(entry));
  }
  saveCollapsed(mode, set);
  renderEntries();
}

/** "Where is it?" line, shown under each card on the Full collection page. */
function locationLine(entry) {
  if (!isCollection) return null;
  return h('p', { class: 'card-location' },
    h('span', { class: `kind-dot kind-${entry.storageKind}`, 'aria-hidden': 'true' }),
    h('a', { href: `/storage/${entry.storageId}` }, entry.storageName));
}

async function changeQuantity(entry, quantity) {
  try {
    if (quantity <= 0) {
      const ok = await confirmDialog({
        title: 'Remove card?',
        message: entry.grading
          ? `Remove ${entry.name} (${entry.grading.company} ${entry.grading.certNumber}) from ${entry.storageName}?`
          : `Remove ${entry.name} (${entry.printing}) from ${entry.storageName}?`,
        confirmLabel: 'Remove',
        danger: true,
      });
      if (!ok) return;
    }
    const { entry: updated } = await api(`/storage/${entry.storageId}/cards/${entry.id}`, {
      method: 'PATCH', body: { quantity: Math.max(0, quantity) },
    });
    if (updated) Object.assign(entry, updated);
    else entries = entries.filter((e) => e.id !== entry.id);
    renderHeader();
    renderEntries();
  } catch (err) {
    toast(err.message, 'error');
  }
}

function gradingLine(grading) {
  const cert = grading.certUrl
    ? h('a', {
      href: grading.certUrl, target: '_blank', rel: 'noopener noreferrer', class: 'cert-link',
      title: `Look up ${grading.company} cert ${grading.certNumber}`,
    }, grading.certNumber)
    : h('span', {}, grading.certNumber);
  return h('p', { class: 'card-grading' },
    h('span', { class: 'grade-badge' }, grading.company), ' Cert ', cert);
}

// Clicking anywhere on a tile opens the summary, except on its own buttons, inputs and links.
const tileClick = (entry) => (event) => {
  const control = event.target.closest('button, a, input, select');
  if (control && !control.classList.contains('card-open')) return;
  openCard(entry);
};

function entryTile(entry) {
  if (entry.grading) {
    return h('article', { class: 'card-tile card-tile-graded card-tile-clickable', onclick: tileClick(entry) },
      h('button', { type: 'button', class: 'card-img-wrap card-open', 'aria-label': `View ${entry.name} details` },
        entry.image
          ? h('img', { src: entry.image, alt: '', loading: 'lazy', class: 'card-img' })
          : h('div', { class: 'card-img card-img-missing' }, entry.name),
        h('span', { class: 'qty-pill qty-pill-graded', 'aria-hidden': 'true' }, 'Graded'),
      ),
      h('div', { class: 'card-info' },
        h('h3', { class: 'card-name' }, entry.name),
        h('p', { class: 'card-meta' }, `${entry.setName} · #${entry.number}`),
        h('p', { class: 'card-printing' }, `${entry.printing} · ${entry.languageLabel}`),
        gradingLine(entry.grading),
        locationLine(entry),
        h('div', { class: 'qty-row' },
          h('button', {
            type: 'button', class: 'btn btn-ghost btn-sm btn-danger-text',
            onclick: () => changeQuantity(entry, 0),
          }, 'Remove'),
        ),
      ),
    );
  }

  const qtyInput = h('input', {
    type: 'number', class: 'qty-input', min: '0', max: '100000', value: entry.quantity,
    'aria-label': `Quantity of ${entry.name}`,
    onchange: (e) => {
      const value = Number.parseInt(e.target.value, 10);
      if (Number.isInteger(value) && value !== entry.quantity) changeQuantity(entry, value);
      else e.target.value = entry.quantity;
    },
  });

  return h('article', { class: 'card-tile card-tile-clickable', onclick: tileClick(entry) },
    h('button', { type: 'button', class: 'card-img-wrap card-open', 'aria-label': `View ${entry.name} details` },
      entry.image
        ? h('img', { src: entry.image, alt: '', loading: 'lazy', class: 'card-img' })
        : h('div', { class: 'card-img card-img-missing' }, entry.name),
      h('span', { class: 'qty-pill', 'aria-hidden': 'true' }, `×${entry.quantity}`),
    ),
    h('div', { class: 'card-info' },
      h('h3', { class: 'card-name' }, entry.name),
      h('p', { class: 'card-meta' }, `${entry.setName} · #${entry.number}`),
      h('p', { class: 'card-printing' }, `${entry.printing} · ${entry.languageLabel}`),
      priceLine(entry),
      locationLine(entry),
      h('div', { class: 'qty-row' },
        h('button', {
          type: 'button', class: 'btn btn-ghost btn-icon', 'aria-label': `Remove one ${entry.name}`,
          onclick: () => changeQuantity(entry, entry.quantity - 1),
        }, '−'),
        qtyInput,
        h('button', {
          type: 'button', class: 'btn btn-ghost btn-icon', 'aria-label': `Add one ${entry.name}`,
          onclick: () => changeQuantity(entry, entry.quantity + 1),
        }, '+'),
      ),
    ),
  );
}

function renderEntries() {
  els.entries.removeAttribute('aria-busy');
  if (!entries.length && isCollection) {
    els.entries.replaceChildren(h('div', { class: 'empty' },
      h('h2', {}, 'No cards yet'),
      h('p', { class: 'muted' }, 'Open a storage area and add cards to it; they will all show up here.'),
      h('a', { class: 'btn btn-primary', href: '/' }, 'Go to storage areas'),
    ));
    return;
  }
  if (!entries.length) {
    els.entries.replaceChildren(h('div', { class: 'empty' },
      h('h2', {}, 'This storage area is empty'),
      h('p', { class: 'muted' }, 'Search the card database and add what is in here.'),
      h('a', { class: 'btn btn-primary', href: `/storage/${storageId}/add` }, 'Add cards'),
    ));
    return;
  }

  loadSetInfo(storage?.game ?? currentGame()?.id);
  const term = els.filter.value.trim().toLowerCase();
  const visible = entries
    .filter((e) => !term || [e.name, e.localName, e.languageLabel, e.setName, e.number, e.printing, e.grading?.company, e.grading?.certNumber,
      isCollection ? e.storageName : '',
      e.grading ? 'graded' : ''].some((v) => String(v).toLowerCase().includes(term)))
    .sort(sorters[els.sort.value] ?? sorters.released);

  if (!visible.length) {
    els.entries.replaceChildren(h('p', { class: 'muted empty-inline' }, 'No cards match that filter.'));
    return;
  }
  const mode = els.group.value;
  els.collapseAll.hidden = !mode;
  els.expandAll.hidden = !mode;
  if (!mode) {
    els.entries.replaceChildren(...visible.map(entryTile));
    return;
  }
  const { of, compare } = grouping(mode);
  const groups = new Map();
  for (const entry of visible) {
    const name = of(entry);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(entry);
  }
  const collapsed = collapsedGroups(mode);
  els.entries.replaceChildren(...[...groups.keys()].sort(compare)
    .flatMap((name) => groupBlock(mode, name, groups.get(name), collapsed.has(name))));
}

async function load() {
  try {
    const s = isCollection ? { storage: null } : await api(`/storage/${storageId}`);
    // Opening another game's storage area (e.g. from a link) switches the site to that game.
    const game = s.storage?.game ?? currentGame()?.id;
    await syncGame(game);
    const [e, list] = await Promise.all([
      api(isCollection ? `/collection?game=${encodeURIComponent(game)}` : `/storage/${storageId}/cards`),
      api(`/storage?game=${encodeURIComponent(game)}`),
    ]);
    storage = s.storage;
    entries = e.entries;
    if (isCollection) {
      transferGame = game;
      document.getElementById('transfer-actions').hidden = false;
      document.getElementById('export-link').href = `/api/transfer/export?game=${encodeURIComponent(game)}`;
    }
    kinds = list.kinds;
    allStorage = list.storage;
    renderHeader();
    renderEntries();
  } catch (err) {
    els.name.textContent = 'Storage area not found';
    document.querySelector('.head-actions').hidden = true;
    document.querySelector('.toolbar').hidden = true;
    els.entries.removeAttribute('aria-busy');
    showError(els.error, err);
  }
}

els.filter.addEventListener('input', renderEntries);
els.sort.addEventListener('change', () => {
  localStorage.setItem(SORT_KEY, els.sort.value);
  renderEntries();
});
els.collapseAll.addEventListener('click', () => setAllCollapsed(true));
els.expandAll.addEventListener('click', () => setAllCollapsed(false));
els.group.addEventListener('change', () => {
  localStorage.setItem(GROUP_KEY, els.group.value);
  renderEntries();
});

document.getElementById('edit-btn').addEventListener('click', () => {
  editForm.name.value = storage.name;
  editForm.description.value = storage.description;
  // Deck areas keep their type; other areas can only pick from the selectable types.
  const choices = storage.deckId ? [storage.kind]
    : kinds.includes(storage.kind) ? kinds : [...kinds, storage.kind];
  fillKindSelect(editForm.kind, choices, storage.kind);
  showError(editError, null);
  editDialog.showModal();
});

editForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  showError(editError, null);
  try {
    const body = Object.fromEntries(new FormData(editForm));
    ({ storage } = await api(`/storage/${storageId}`, { method: 'PATCH', body }));
    renderHeader();
    editDialog.close();
    toast('Storage area updated.');
  } catch (err) {
    showError(editError, err);
  }
});

document.getElementById('delete-btn').addEventListener('click', async () => {
  const total = entries.reduce((sum, e) => sum + e.quantity, 0);
  const ok = await confirmDialog({
    title: `Delete “${storage.name}”?`,
    message: total
      ? `This also removes the ${pluralize(total, 'card')} recorded in it. This cannot be undone.`
      : 'This cannot be undone.',
    confirmLabel: 'Delete',
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/storage/${storageId}`, { method: 'DELETE' });
    location.href = '/';
  } catch (err) {
    toast(err.message, 'error');
  }
});

// --- Card summary & move ------------------------------------------------------

const cardDialog = wireDialog(document.getElementById('card-dialog'));
const card = {
  image: document.getElementById('card-image'),
  title: document.getElementById('card-title'),
  meta: document.getElementById('card-meta'),
  summary: document.getElementById('card-summary'),
  form: document.getElementById('move-form'),
  none: document.getElementById('move-none'),
  fields: document.getElementById('move-fields'),
  target: document.getElementById('move-target'),
  qtyField: document.getElementById('move-qty-field'),
  qty: document.getElementById('move-qty'),
  all: document.getElementById('move-all'),
  error: document.getElementById('move-error'),
  submit: document.getElementById('move-submit'),
};
let openEntry = null;

const summaryRow = (label, ...value) => [h('dt', {}, label), h('dd', {}, ...value)];

/** Every marketplace's price for the card's printing; the one shown on the tile first and marked. */
function priceDetails(entry) {
  if (!entry.prices?.length) return h('span', { class: 'muted' }, 'No price known for this printing');
  const shown = entry.price?.source;
  const list = [...entry.prices].sort((a, b) => Number(b.source === shown) - Number(a.source === shown));
  return h('ul', { class: 'price-list' }, list.map((p) => h('li', {},
    h('strong', {}, formatMoney(p.amount, p.currency)),
    ` ${p.sourceLabel} ${p.detail}`,
    p.original.currency !== p.currency ? h('span', { class: 'muted' }, ` (${formatMoney(p.original.amount, p.original.currency)})`) : null,
    entry.quantity > 1 && p.source === shown ? h('span', { class: 'muted' }, ` · ${formatMoney(p.amount * entry.quantity, p.currency)} for ${entry.quantity}`) : null,
    p.source === shown && entry.price.fallback ? h('span', { class: 'muted' }, ' · your chosen source has no price for this') : null,
  )), h('li', { class: 'muted small' }, `Updated ${list[0].updated ? new Date(list[0].updated).toLocaleDateString() : 'recently'}. Market prices are for ungraded cards and do not account for language or condition.`));
}

function openCard(entry) {
  openEntry = entry;
  card.title.textContent = entry.name;
  card.meta.textContent = [entry.setName, `#${entry.number}`, entry.rarity].filter(Boolean).join(' · ');
  card.image.src = entry.imageLarge || entry.image || '';
  card.image.alt = entry.name;
  card.image.hidden = !card.image.src;

  card.summary.replaceChildren(
    ...summaryRow('Printing', entry.printing),
    ...summaryRow('Language', entry.localName ? `${entry.languageLabel} (${entry.localName})` : entry.languageLabel),
    ...(isCollection ? summaryRow('Storage area', h('a', { href: `/storage/${entry.storageId}` }, entry.storageName)) : []),
    ...summaryRow(isCollection ? 'Copies there' : 'In this storage area',
      entry.grading ? '1 graded slab' : pluralize(entry.quantity, 'copy', 'copies')),
    ...(entry.grading ? summaryRow('Grading', gradingLine(entry.grading)) : []),
    ...(entry.grading ? [] : summaryRow('Price', priceDetails(entry))),
  );

  const others = allStorage.filter((s) => s.id !== entry.storageId);
  card.none.hidden = others.length > 0;
  card.fields.hidden = others.length === 0;
  card.submit.hidden = others.length === 0;
  card.target.replaceChildren(...others.map((s) => h('option', { value: s.id },
    `${s.name} (${STORAGE_KIND_LABELS[s.kind] ?? s.kind})`)));

  // A graded slab or a single copy always moves as one, so there is nothing to count.
  card.qtyField.hidden = !!entry.grading || entry.quantity === 1;
  card.qty.max = String(entry.quantity);
  card.qty.value = '1';
  showError(card.error, null);
  if (!cardDialog.open) cardDialog.showModal();
  loadFix(entry);
}

card.form.addEventListener('click', (event) => {
  const step = event.target.closest('[data-step]');
  if (!step || !openEntry) return;
  const next = (Number.parseInt(card.qty.value, 10) || 0) + Number(step.dataset.step);
  card.qty.value = String(Math.max(1, Math.min(openEntry.quantity, next)));
});

card.all.addEventListener('click', () => {
  if (openEntry) card.qty.value = String(openEntry.quantity);
});

card.form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!openEntry) return;
  showError(card.error, null);
  const quantity = openEntry.grading ? 1 : Number.parseInt(card.qty.value, 10);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > openEntry.quantity) {
    showError(card.error, new Error(`Choose between 1 and ${openEntry.quantity} copies.`));
    return;
  }
  card.submit.disabled = true;
  try {
    const result = await api(`/storage/${openEntry.storageId}/cards/${openEntry.id}/move`, {
      method: 'POST', body: { toStorageId: Number(card.target.value), quantity },
    });
    if (result.entry) Object.assign(openEntry, result.entry);
    else entries = entries.filter((e) => e.id !== openEntry.id);
    if (isCollection && result.targetEntry) {
      // The moved copies stay in view here, in their new storage area.
      entries = entries.filter((e) => e.id !== result.targetEntry.id).concat(result.targetEntry);
    }
    renderHeader();
    renderEntries();
    cardDialog.close();
    toast(`Moved ${result.moved} × ${openEntry.name} to ${result.to.name}.`, 'success');
  } catch (err) {
    showError(card.error, err);
  } finally {
    card.submit.disabled = false;
  }
});

// --- Correct printing & language ---------------------------------------------------

const fix = {
  form: document.getElementById('fix-form'),
  loading: document.getElementById('fix-loading'),
  fields: document.getElementById('fix-fields'),
  printing: document.getElementById('fix-printing'),
  language: document.getElementById('fix-language'),
  qtyField: document.getElementById('fix-qty-field'),
  qty: document.getElementById('fix-qty'),
  error: document.getElementById('fix-error'),
  submit: document.getElementById('fix-submit'),
};
const cardDetails = new Map(); // "game|cardId" -> CardDetail promise
let fixCard = null;

function fixPrintings() {
  const language = fixCard?.languages?.find((l) => l.id === fix.language.value);
  return language?.printings ?? fixCard?.printings ?? [];
}

function fillFixPrintings(selected) {
  const printings = fixPrintings();
  fix.printing.replaceChildren(...printings.map((p) => h('option', { value: p.id }, p.label)));
  fix.printing.value = printings.some((p) => p.id === selected) ? selected : printings[0]?.id ?? '';
}

function updateFixSubmit() {
  fix.submit.disabled = !fixCard || !openEntry || !fix.printing.value
    || (fix.printing.value === openEntry.printingId && fix.language.value === openEntry.language);
}

/** Offer the printings and languages the data provider has for this card. */
async function loadFix(entry) {
  fixCard = null;
  fix.fields.hidden = true;
  fix.loading.hidden = false;
  fix.loading.textContent = "Loading this card's printings and languages…";
  fix.submit.disabled = true;
  showError(fix.error, null);
  const key = `${entry.game}|${entry.cardId}`;
  if (!cardDetails.has(key)) {
    const request = api(`/games/${encodeURIComponent(entry.game)}/cards/${encodeURIComponent(entry.cardId)}`).then((r) => r.card);
    request.catch(() => cardDetails.delete(key));
    cardDetails.set(key, request);
  }
  let detail;
  try {
    detail = await cardDetails.get(key);
  } catch (err) {
    if (openEntry === entry) fix.loading.textContent = `Could not load this card's details: ${err.message}`;
    return;
  }
  if (openEntry !== entry) return; // another card was opened meanwhile
  fixCard = detail;
  const languages = detail.languages?.length ? detail.languages
    : [{ id: entry.language, label: entry.languageLabel }];
  fix.language.replaceChildren(...languages.map((l) => h('option', { value: l.id },
    l.name && l.name !== detail.name ? `${l.label} (${l.name})` : l.label)));
  fix.language.value = languages.some((l) => l.id === entry.language) ? entry.language : languages[0].id;
  fillFixPrintings(entry.printingId);
  fix.qtyField.hidden = !!entry.grading || entry.quantity === 1;
  fix.qty.max = String(entry.quantity);
  fix.qty.value = String(entry.quantity);
  fix.loading.hidden = true;
  fix.fields.hidden = false;
  updateFixSubmit();
}

fix.language.addEventListener('change', () => { fillFixPrintings(fix.printing.value); updateFixSubmit(); });
fix.printing.addEventListener('change', updateFixSubmit);

fix.form.addEventListener('click', (event) => {
  const step = event.target.closest('[data-step]');
  if (!step || !openEntry) return;
  const next = (Number.parseInt(fix.qty.value, 10) || 0) + Number(step.dataset.step);
  fix.qty.value = String(Math.max(1, Math.min(openEntry.quantity, next)));
});

fix.form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!openEntry || fix.submit.disabled) return;
  showError(fix.error, null);
  const quantity = openEntry.grading ? 1 : Number.parseInt(fix.qty.value, 10);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > openEntry.quantity) {
    showError(fix.error, new Error(`Choose between 1 and ${openEntry.quantity} copies.`));
    return;
  }
  fix.submit.disabled = true;
  try {
    const result = await api(`/storage/${openEntry.storageId}/cards/${openEntry.id}/correct`, {
      method: 'POST', body: { printingId: fix.printing.value, language: fix.language.value, quantity },
    });
    const changedIds = new Set([openEntry.id, result.targetEntry?.id]);
    entries = entries.filter((e) => !changedIds.has(e.id))
      .concat([result.entry, result.targetEntry].filter(Boolean));
    renderHeader();
    renderEntries();
    const { printing, languageLabel } = result.targetEntry;
    toast(`Changed ${pluralize(result.changed, 'copy', 'copies')} of ${result.targetEntry.name} to ${printing}, ${languageLabel}.`, 'success');
    openCard(result.targetEntry); // show the corrected copies
  } catch (err) {
    showError(fix.error, err);
    updateFixSubmit();
  }
});

// --- Import a list --------------------------------------------------------------

const importDialog = wireDialog(document.getElementById('import-dialog'));
const importForm = document.getElementById('import-form');
const imp = {
  help: document.getElementById('import-help'),
  file: document.getElementById('import-file'),
  text: document.getElementById('import-text'),
  count: document.getElementById('import-count'),
  replace: document.getElementById('import-replace'),
  error: document.getElementById('import-error'),
  problems: document.getElementById('import-problems'),
  submit: document.getElementById('import-submit'),
};
let importInfo = null;

function showImportProblems(problems) {
  imp.problems.hidden = !problems?.length;
  imp.problems.replaceChildren(...(problems ?? []).map((p) => h('li', {},
    p.lineNo ? h('strong', {}, `Line ${p.lineNo}: `) : null,
    p.text ? h('code', {}, p.text) : null,
    p.text ? ' ' : null,
    p.message)));
}

function updateImportCount() {
  const n = imp.text.value.split(/\r?\n/).filter((l) => l.trim()).length;
  imp.count.textContent = n ? `${pluralize(n, 'line')} to import.` : '';
}

async function openImport() {
  showError(imp.error, null);
  showImportProblems(null);
  imp.replace.checked = false;
  try {
    importInfo ??= await api(`/storage/${storageId}/import`);
  } catch (err) {
    toast(err.message, 'error');
    return;
  }
  imp.help.textContent = importInfo.supported ? importInfo.help : 'Importing lists is not supported for this game yet.';
  imp.text.placeholder = importInfo.example;
  imp.submit.disabled = !importInfo.supported;
  updateImportCount();
  importDialog.showModal();
}

imp.text.addEventListener('input', updateImportCount);

imp.file.addEventListener('change', async () => {
  const file = imp.file.files?.[0];
  if (!file) return;
  showError(imp.error, null);
  if (file.size > 1024 * 1024) {
    showError(imp.error, new Error('That file is too large (1 MB max).'));
    imp.file.value = '';
    return;
  }
  imp.text.value = await file.text();
  updateImportCount();
});

importForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  showError(imp.error, null);
  showImportProblems(null);
  const text = imp.text.value;
  if (!text.trim()) {
    showError(imp.error, new Error('Choose a file or paste a list first.'));
    return;
  }
  const replace = imp.replace.checked;
  if (replace && entries.length) {
    const total = entries.reduce((sum, e) => sum + e.quantity, 0);
    const ok = await confirmDialog({
      title: 'Replace the contents?',
      message: `The ${pluralize(total, 'card')} now recorded in “${storage.name}” (graded slabs included) will be removed and replaced by the imported list.`,
      confirmLabel: 'Replace',
      danger: true,
    });
    if (!ok) return;
  }
  imp.submit.disabled = true;
  imp.submit.textContent = 'Importing… (large lists take a few seconds)';
  try {
    const result = await api(`/storage/${storageId}/import`, { method: 'POST', body: { text, replace } });
    importDialog.close();
    imp.text.value = '';
    imp.file.value = '';
    toast(`Imported ${pluralize(result.imported, 'card')} (${result.distinct.toLocaleString()} different).`, 'success');
    await load();
  } catch (err) {
    showError(imp.error, err);
    showImportProblems(err.problems);
  } finally {
    imp.submit.disabled = false;
    imp.submit.textContent = 'Import';
  }
});

document.getElementById('import-btn').addEventListener('click', openImport);

// --- Import a whole collection (Full collection page) ---------------------------------------

let transferGame = null;
const transferDialog = wireDialog(document.getElementById('transfer-dialog'));
const tr = {
  form: document.getElementById('transfer-form'),
  help: document.getElementById('transfer-help'),
  file: document.getElementById('transfer-file'),
  progressField: document.getElementById('transfer-progress-field'),
  progress: document.getElementById('transfer-progress'),
  status: document.getElementById('transfer-status'),
  error: document.getElementById('transfer-error'),
  problems: document.getElementById('transfer-problems'),
  submit: document.getElementById('transfer-submit'),
  close: document.getElementById('transfer-close'),
};
let transferRunning = false;

function showTransferProblems(problems) {
  tr.problems.hidden = !problems?.length;
  tr.problems.replaceChildren(...(problems ?? []).map((p) => h('li', {},
    p.lineNo ? h('strong', {}, `Line ${p.lineNo}: `) : null, p.message)));
}

document.getElementById('transfer-btn').addEventListener('click', () => {
  if (transferRunning) { transferDialog.showModal(); return; }
  const gameName = currentGame()?.name ?? 'this game';
  tr.help.textContent = `Choose a CSV made with Export CSV (here or on another server) for ${gameName}. `
    + 'Cards are added to the storage areas and decks with the same names, which are created when missing; '
    + 'nothing you already have is removed, so importing the same file twice adds its cards twice.';
  tr.form.reset();
  tr.progressField.hidden = true;
  tr.close.textContent = 'Cancel';
  showError(tr.error, null);
  showTransferProblems(null);
  transferDialog.showModal();
});

// While an import runs, closing the dialog only hides it; the import carries on and the page refreshes after.
transferDialog.addEventListener('cancel', (event) => { if (transferRunning) event.preventDefault(); });

function showTransferProgress(job) {
  tr.progressField.hidden = false;
  tr.progress.max = Math.max(1, job.total);
  tr.progress.value = job.done;
  tr.status.textContent = job.waiting
    ? 'The card database asked us to slow down; continuing in a minute…'
    : job.status === 'saving' ? 'Saving…'
      : `Looking up cards: ${job.done.toLocaleString()} of ${job.total.toLocaleString()}`;
}

tr.form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (transferRunning) return;
  showError(tr.error, null);
  showTransferProblems(null);
  const file = tr.file.files?.[0];
  if (!file) {
    showError(tr.error, new Error('Choose an exported CSV file first.'));
    return;
  }
  if (file.size > 10 * 1024 * 1024) {
    showError(tr.error, new Error('That file is too large (10 MB max).'));
    return;
  }
  transferRunning = true;
  tr.submit.disabled = true;
  tr.file.disabled = true;
  tr.close.textContent = 'Hide';
  try {
    let { job } = await api('/transfer/import', { method: 'POST', body: { game: transferGame, text: await file.text() } });
    while (!['done', 'failed'].includes(job.status)) {
      showTransferProgress(job);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      ({ job } = await api(`/transfer/import/${job.id}`));
    }
    if (job.status === 'failed') {
      tr.progressField.hidden = true;
      showError(tr.error, new Error(job.error));
      showTransferProblems(job.problems);
      if (!transferDialog.open) toast(job.error, 'error');
      return;
    }
    const r = job.result;
    const parts = [
      pluralize(r.copiesAdded + r.gradedAdded, 'card'),
      r.deckLinesAdded ? pluralize(r.deckLinesAdded, 'deck list line') : null,
      r.storageAreasCreated ? `${pluralize(r.storageAreasCreated, 'new storage area')}` : null,
      r.decksCreated ? `${pluralize(r.decksCreated, 'new deck')}` : null,
    ].filter(Boolean);
    transferDialog.close();
    toast(`Imported ${parts.join(', ')}.${r.gradedSkipped ? ` ${pluralize(r.gradedSkipped, 'graded slab')} already recorded were skipped.` : ''}`, 'success');
    await load();
  } catch (err) {
    tr.progressField.hidden = true;
    showError(tr.error, err);
    showTransferProblems(err.problems);
  } finally {
    transferRunning = false;
    tr.submit.disabled = false;
    tr.file.disabled = false;
    tr.close.textContent = 'Close';
  }
});

await initPage('storage');
await load();
