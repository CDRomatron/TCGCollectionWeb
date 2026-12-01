import {
  api, h, initPage, showError, wireDialog, fillKindSelect, pluralize, STORAGE_KIND_LABELS,
} from '../common.js';

const list = document.getElementById('storage-list');
const summary = document.getElementById('summary');
const pageError = document.getElementById('page-error');
const dialog = wireDialog(document.getElementById('storage-dialog'));
const form = document.getElementById('storage-form');
const formError = document.getElementById('storage-error');

let kinds = ['bulk', 'binder', 'deck', 'other'];

function storageTile(s) {
  return h('a', { href: `/storage/${s.id}`, class: `storage-tile kind-${s.kind}` },
    h('div', { class: 'storage-tile-top' },
      h('span', { class: 'badge' }, STORAGE_KIND_LABELS[s.kind] ?? s.kind),
    ),
    h('h2', { class: 'storage-tile-name' }, s.name),
    s.description ? h('p', { class: 'storage-tile-desc' }, s.description) : null,
    h('p', { class: 'storage-tile-stats' },
      h('strong', {}, pluralize(s.totalCards, 'card')),
      h('span', { class: 'muted' }, ` · ${s.uniqueCards.toLocaleString()} unique`),
    ),
  );
}

function render(storage) {
  list.removeAttribute('aria-busy');
  const total = storage.reduce((sum, s) => sum + s.totalCards, 0);
  summary.textContent = storage.length
    ? `${pluralize(storage.length, 'storage area')} holding ${pluralize(total, 'card')}.`
    : 'Where your cards physically live.';

  if (!storage.length) {
    list.replaceChildren(h('div', { class: 'empty' },
      h('h2', {}, 'No storage areas yet'),
      h('p', { class: 'muted' }, 'Create one for each place you keep cards: a bulk box, a binder, a deck box…'),
      h('button', { class: 'btn btn-primary', type: 'button', onclick: openDialog }, 'Create your first storage area'),
    ));
    return;
  }
  list.replaceChildren(...storage.map(storageTile));
}

function openDialog() {
  form.reset();
  fillKindSelect(form.kind, kinds, 'binder');
  showError(formError, null);
  dialog.showModal();
  form.name.focus();
}

async function load() {
  try {
    const data = await api('/storage');
    kinds = data.kinds;
    render(data.storage);
  } catch (err) {
    showError(pageError, err);
  }
}

document.getElementById('new-storage-btn').addEventListener('click', openDialog);

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  showError(formError, null);
  const body = Object.fromEntries(new FormData(form));
  if (!body.name.trim()) {
    showError(formError, new Error('Give the storage area a name.'));
    return;
  }
  try {
    const { storage } = await api('/storage', { method: 'POST', body });
    location.href = `/storage/${storage.id}`;
  } catch (err) {
    showError(formError, err);
  }
});

await initPage('storage');
await load();
