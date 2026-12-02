import {
  api, h, initPage, showError, toast, wireDialog, fillKindSelect, confirmDialog, pluralize,
  STORAGE_KIND_LABELS,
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
    els.desc.textContent = 'Every card across all your storage areas.';
    els.desc.hidden = false;
    const total = entries.reduce((sum, e) => sum + e.quantity, 0);
    const areas = new Set(entries.map((e) => e.storageId)).size;
    els.stats.textContent = `${pluralize(total, 'card')} in ${pluralize(areas, 'storage area')}`;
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
  els.stats.textContent = `${pluralize(total, 'card')} · ${entries.length.toLocaleString()} unique`;
}

// Ungraded copies first, then slabs by company and cert number.
const gradingKey = (e) => (e.grading ? `1 ${e.grading.company} ${e.grading.certNumber}` : '0');

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const sorters = {
  set: (a, b) => collator.compare(a.setName, b.setName) || collator.compare(a.number, b.number)
    || collator.compare(a.printing, b.printing) || gradingKey(a).localeCompare(gradingKey(b)),
  name: (a, b) => collator.compare(a.name, b.name) || sorters.set(a, b),
  qty: (a, b) => b.quantity - a.quantity || sorters.name(a, b),
  recent: (a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)),
  storage: (a, b) => collator.compare(a.storageName, b.storageName) || sorters.set(a, b),
};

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
        h('p', { class: 'card-printing' }, entry.printing),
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
      h('p', { class: 'card-printing' }, entry.printing),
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

  const term = els.filter.value.trim().toLowerCase();
  const visible = entries
    .filter((e) => !term || [e.name, e.setName, e.number, e.printing, e.grading?.company, e.grading?.certNumber,
      isCollection ? e.storageName : '',
      e.grading ? 'graded' : ''].some((v) => String(v).toLowerCase().includes(term)))
    .sort(sorters[els.sort.value] ?? sorters.set);

  if (!visible.length) {
    els.entries.replaceChildren(h('p', { class: 'muted empty-inline' }, 'No cards match that filter.'));
    return;
  }
  els.entries.replaceChildren(...visible.map(entryTile));
}

async function load() {
  try {
    const [s, e, list] = await Promise.all([
      isCollection ? { storage: null } : api(`/storage/${storageId}`),
      api(isCollection ? '/collection' : `/storage/${storageId}/cards`),
      api('/storage'),
    ]);
    storage = s.storage;
    entries = e.entries;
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
els.sort.addEventListener('change', renderEntries);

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

function openCard(entry) {
  openEntry = entry;
  card.title.textContent = entry.name;
  card.meta.textContent = [entry.setName, `#${entry.number}`, entry.rarity].filter(Boolean).join(' · ');
  card.image.src = entry.imageLarge || entry.image || '';
  card.image.alt = entry.name;
  card.image.hidden = !card.image.src;

  card.summary.replaceChildren(
    ...summaryRow('Printing', entry.printing),
    ...(isCollection ? summaryRow('Storage area', h('a', { href: `/storage/${entry.storageId}` }, entry.storageName)) : []),
    ...summaryRow(isCollection ? 'Copies there' : 'In this storage area',
      entry.grading ? '1 graded slab' : pluralize(entry.quantity, 'copy', 'copies')),
    ...(entry.grading ? summaryRow('Grading', gradingLine(entry.grading)) : []),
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
  cardDialog.showModal();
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

await initPage('storage');
await load();
