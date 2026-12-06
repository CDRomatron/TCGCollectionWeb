import {
  api, h, initPage, showError, wireDialog, fillKindSelect, pluralize, STORAGE_KIND_LABELS, currentGame, formatAmounts,
} from '../common.js';

const list = document.getElementById('storage-list');
const summary = document.getElementById('summary');
const pageError = document.getElementById('page-error');
const dialog = wireDialog(document.getElementById('storage-dialog'));
const form = document.getElementById('storage-form');
const formError = document.getElementById('storage-error');

let kinds = ['bulk', 'binder', 'other'];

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
  const gameName = currentGame()?.name ?? '';
  summary.textContent = storage.length
    ? `${gameName}: ${pluralize(storage.length, 'storage area')} holding ${pluralize(total, 'card')}.`
    : `Where your ${gameName} cards physically live.`;

  if (!storage.length) {
    list.replaceChildren(h('div', { class: 'empty' },
      h('h2', {}, 'No storage areas yet'),
      h('p', { class: 'muted' }, 'Create one for each place you keep cards: a bulk box, a binder… (deck boxes are made by creating a deck below).'),
      h('button', { class: 'btn btn-primary', type: 'button', onclick: openDialog }, 'Create your first storage area'),
    ));
    return;
  }
  list.replaceChildren(collectionTile(storage, total), ...storage.map(storageTile));
}

function collectionTile(storage, total) {
  return h('a', { href: '/collection', class: 'storage-tile storage-tile-all' },
    h('div', { class: 'storage-tile-top' }, h('span', { class: 'badge' }, 'Everything')),
    h('h2', { class: 'storage-tile-name' }, 'Full collection'),
    h('p', { class: 'storage-tile-desc' }, 'Every card across all your storage areas.'),
    h('p', { class: 'storage-tile-stats' },
      h('strong', {}, pluralize(total, 'card')),
      h('span', { class: 'muted' }, ` · ${pluralize(storage.length, 'storage area')}`),
    ),
  );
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

// --- Decks --------------------------------------------------------------------

const deckList = document.getElementById('deck-list');
const deckDialog = wireDialog(document.getElementById('deck-dialog'));
const deckForm = document.getElementById('deck-form');
const deckError = document.getElementById('deck-error');

function openDeckDialog() {
  deckForm.reset();
  const formats = currentGame()?.deckFormats ?? [];
  document.getElementById('deck-format-field').hidden = !formats.length;
  deckForm.format.replaceChildren(h('option', { value: '' }, 'No format (no legality checks)'),
    ...formats.map((f) => h('option', { value: f.id }, f.label)));
  showError(deckError, null);
  deckDialog.showModal();
  deckForm.name.focus();
}

function deckTile(d) {
  const pct = d.totalCards ? Math.round((d.inDeckBox / d.totalCards) * 100) : 0;
  const complete = d.totalCards > 0 && d.inDeckBox >= d.totalCards;
  const bar = h('span', { class: 'progress-bar' });
  bar.style.width = `${pct}%`; // set via the DOM; inline style attributes are blocked by the CSP
  return h('a', { href: `/decks/${d.id}`, class: 'storage-tile deck-tile' },
    h('div', { class: 'storage-tile-top' },
      h('span', { class: 'badge' }, d.formatLabel ?? 'Deck list'),
      d.problemCount ? h('span', { class: 'status-pill status-bad', title: `Not legal in ${d.formatLabel}` }, 'Not legal') : null,
      complete ? h('span', { class: 'status-pill status-ok' }, 'Built') : null,
    ),
    h('h2', { class: 'storage-tile-name' }, d.name),
    h('p', { class: 'storage-tile-stats' },
      h('strong', {}, pluralize(d.totalCards, 'card')),
      h('span', { class: 'muted' }, ` in list · ${d.inDeckBox.toLocaleString()} in deck box`),
    ),
    formatAmounts(d.value?.total) ? h('p', { class: 'storage-tile-stats' },
      h('span', { class: 'muted' }, 'Value '), h('strong', {}, formatAmounts(d.value.total)),
      formatAmounts(d.value.missing) ? h('span', { class: 'muted' }, ` · ${formatAmounts(d.value.missing)} to get`) : null) : null,
    h('div', {
      class: 'progress', role: 'progressbar', 'aria-label': 'Cards in deck box',
      'aria-valuemin': '0', 'aria-valuemax': String(d.totalCards), 'aria-valuenow': String(d.inDeckBox),
    }, bar),
  );
}

async function loadDecks() {
  try {
    const { decks } = await api('/decks');
    deckList.removeAttribute('aria-busy');
    deckList.replaceChildren(...(decks.length
      ? decks.map(deckTile)
      : [h('div', { class: 'empty' },
        h('h2', {}, 'No decks yet'),
        h('p', { class: 'muted' }, 'Create a deck, paste or build its list, then fill it from your collection.'),
        h('button', { class: 'btn btn-primary', type: 'button', onclick: openDeckDialog }, 'Create your first deck'),
      )]));
  } catch (err) {
    showError(pageError, err);
  }
}

document.getElementById('new-deck-btn').addEventListener('click', openDeckDialog);

deckForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  showError(deckError, null);
  const name = deckForm.name.value.trim();
  if (!name) {
    showError(deckError, new Error('Give the deck a name.'));
    return;
  }
  try {
    const { deck } = await api('/decks', { method: 'POST', body: { name, format: deckForm.format.value } });
    location.href = `/decks/${deck.id}`;
  } catch (err) {
    showError(deckError, err);
  }
});

await initPage('storage');
document.title = `Storage · ${currentGame()?.name ?? ''} · TCG Collection`;
if (currentGame()?.decks) {
  await Promise.all([load(), loadDecks()]);
} else {
  // This game has no deck rules yet.
  document.getElementById('deck-heading').hidden = true;
  deckList.hidden = true;
  await load();
}
