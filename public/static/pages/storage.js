import {
  api, h, initPage, showError, toast, wireDialog, fillKindSelect, confirmDialog, pluralize,
  STORAGE_KIND_LABELS,
} from '../common.js';

const storageId = location.pathname.split('/')[2];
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

document.getElementById('add-link').href = `/storage/${storageId}/add`;

function renderHeader() {
  document.title = `${storage.name} · TCG Collection`;
  els.name.textContent = storage.name;
  els.kind.textContent = STORAGE_KIND_LABELS[storage.kind] ?? storage.kind;
  els.kind.hidden = false;
  els.desc.textContent = storage.description;
  els.desc.hidden = !storage.description;
  const total = entries.reduce((sum, e) => sum + e.quantity, 0);
  els.stats.textContent = `${pluralize(total, 'card')} · ${entries.length.toLocaleString()} unique`;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const sorters = {
  set: (a, b) => collator.compare(a.setName, b.setName) || collator.compare(a.number, b.number)
    || collator.compare(a.printing, b.printing),
  name: (a, b) => collator.compare(a.name, b.name) || sorters.set(a, b),
  qty: (a, b) => b.quantity - a.quantity || sorters.name(a, b),
  recent: (a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)),
};

async function changeQuantity(entry, quantity) {
  try {
    if (quantity <= 0) {
      const ok = await confirmDialog({
        title: 'Remove card?',
        message: `Remove ${entry.name} (${entry.printing}) from ${storage.name}?`,
        confirmLabel: 'Remove',
        danger: true,
      });
      if (!ok) return;
    }
    const { entry: updated } = await api(`/storage/${storageId}/cards/${entry.id}`, {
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

function entryTile(entry) {
  const qtyInput = h('input', {
    type: 'number', class: 'qty-input', min: '0', max: '100000', value: entry.quantity,
    'aria-label': `Quantity of ${entry.name}`,
    onchange: (e) => {
      const value = Number.parseInt(e.target.value, 10);
      if (Number.isInteger(value) && value !== entry.quantity) changeQuantity(entry, value);
      else e.target.value = entry.quantity;
    },
  });

  return h('article', { class: 'card-tile' },
    h('div', { class: 'card-img-wrap' },
      entry.image
        ? h('img', { src: entry.image, alt: entry.name, loading: 'lazy', class: 'card-img' })
        : h('div', { class: 'card-img card-img-missing' }, entry.name),
      h('span', { class: 'qty-pill', 'aria-hidden': 'true' }, `×${entry.quantity}`),
    ),
    h('div', { class: 'card-info' },
      h('h3', { class: 'card-name' }, entry.name),
      h('p', { class: 'card-meta' }, `${entry.setName} · #${entry.number}`),
      h('p', { class: 'card-printing' }, entry.printing),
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
    .filter((e) => !term || [e.name, e.setName, e.number, e.printing].some((v) => String(v).toLowerCase().includes(term)))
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
      api(`/storage/${storageId}`),
      api(`/storage/${storageId}/cards`),
      api('/storage'),
    ]);
    storage = s.storage;
    entries = e.entries;
    kinds = list.kinds;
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
  fillKindSelect(editForm.kind, kinds, storage.kind);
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

await initPage('storage');
await load();
