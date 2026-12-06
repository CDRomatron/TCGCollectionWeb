import {
  api, h, initPage, showError, toast, wireDialog, syncGame, gameById, formatMoney, priceNote,
} from '../common.js';

// This page adds physical cards to a storage area (/storage/:id/add), or cards to a
// deck list (/decks/:id/add). In deck mode there is no printing or grading to choose.
const isDeck = location.pathname.startsWith('/decks/');
const storageId = location.pathname.split('/')[2];
const targetUrl = isDeck ? `/decks/${storageId}` : `/storage/${storageId}`;
const els = {
  back: document.getElementById('back-link'),
  storageName: document.getElementById('storage-name'),
  form: document.getElementById('search-form'),
  q: document.getElementById('q'),
  set: document.getElementById('set-select'),
  status: document.getElementById('result-status'),
  error: document.getElementById('search-error'),
  results: document.getElementById('results'),
  loadMore: document.getElementById('load-more'),
};
const dialog = wireDialog(document.getElementById('add-dialog'));
const addForm = document.getElementById('add-form');
const add = {
  image: document.getElementById('add-image'),
  title: document.getElementById('add-title'),
  meta: document.getElementById('add-meta'),
  printings: document.getElementById('printing-options'),
  qty: document.getElementById('add-qty'),
  have: document.getElementById('already-have'),
  error: document.getElementById('add-error'),
  submit: document.getElementById('add-submit'),
  graded: document.getElementById('add-graded'),
  gradedFields: document.getElementById('graded-fields'),
  gradedNote: document.getElementById('graded-note'),
  company: document.getElementById('add-company'),
  cert: document.getElementById('add-cert'),
  qtyField: document.getElementById('qty-field'),
  sectionField: document.getElementById('section-field'),
  languageField: document.getElementById('language-field'),
  language: document.getElementById('add-language'),
  section: document.getElementById('add-section'),
};
// "Report missing printing" (see the end of this file).
const reportDialog = wireDialog(document.getElementById('report-dialog'));
const report = {
  open: document.getElementById('report-open'),
  form: document.getElementById('report-form'),
  card: document.getElementById('report-card'),
  details: document.getElementById('report-details'),
  note: document.getElementById('report-note'),
  error: document.getElementById('report-error'),
  submit: document.getElementById('report-submit'),
};

els.back.href = targetUrl;
els.storageName.href = targetUrl;
if (isDeck) {
  add.printings.closest('fieldset').hidden = true;
  add.graded.closest('.field').hidden = true;
  add.submit.textContent = 'Add to deck list';
}

let search = { game: '', q: '', set: '', page: 1 };
let resultCount = 0;
let currentCard = null;
let owned = []; // entries already in this storage area, to show "you already have"
let searchToken = 0;

// --- Set picker ---------------------------------------------------------------

async function loadSets(game) {
  els.set.disabled = true;
  els.set.replaceChildren(h('option', { value: '' }, 'Loading sets…'));
  try {
    const { sets } = await api(`/games/${encodeURIComponent(game)}/sets`);
    const groups = new Map();
    for (const set of sets) {
      const key = set.group ?? '';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(set);
    }
    const option = (set) => h('option', { value: set.id }, set.name);
    els.set.replaceChildren(
      h('option', { value: '' }, 'All sets'),
      ...[...groups].map(([group, list]) => (group
        ? h('optgroup', { label: group }, list.map(option))
        : list.map(option))).flat(),
    );
    els.set.value = search.set;
  } catch (err) {
    els.set.replaceChildren(h('option', { value: '' }, 'All sets'));
    showError(els.error, new Error(`Could not load sets: ${err.message}`));
  } finally {
    els.set.disabled = false;
  }
}

// --- Searching ----------------------------------------------------------------

function resultTile(card) {
  return h('button', {
    type: 'button', class: 'card-tile card-tile-button', onclick: () => openCard(card),
    dataset: { cardId: card.id },
    'aria-label': `${card.name}, ${card.setName} #${card.number}`,
  },
  h('div', { class: 'card-img-wrap' },
    card.image
      ? h('img', { src: card.image, alt: '', loading: 'lazy', class: 'card-img' })
      : h('div', { class: 'card-img card-img-missing' }, card.name),
    ownedCount(card.id) ? h('span', { class: 'qty-pill' }, `×${ownedCount(card.id)}`) : null,
  ),
  h('div', { class: 'card-info' },
    h('h3', { class: 'card-name' }, card.name),
    h('p', { class: 'card-meta' }, `${card.setName || 'Unknown set'} · #${card.number}`),
  ));
}

function ownedCount(cardId) {
  return owned.filter((e) => e.cardId === cardId).reduce((sum, e) => sum + e.quantity, 0);
}

function syncUrl() {
  const params = new URLSearchParams();
  if (search.q) params.set('q', search.q);
  if (search.set) params.set('set', search.set);
  history.replaceState(null, '', `${location.pathname}${params.size ? `?${params}` : ''}`);
}

async function runSearch({ append = false } = {}) {
  showError(els.error, null);
  if (!search.q && !search.set) {
    els.results.replaceChildren();
    els.loadMore.hidden = true;
    els.status.textContent = 'Search by name, pick a set to browse it, or both.';
    return;
  }
  const token = ++searchToken;
  els.loadMore.disabled = true;
  if (!append) {
    resultCount = 0;
    els.status.textContent = 'Searching…';
    els.results.setAttribute('aria-busy', 'true');
  }
  try {
    const params = new URLSearchParams({ page: String(search.page) });
    if (search.q) params.set('q', search.q);
    if (search.set) params.set('set', search.set);
    const data = await api(`/games/${encodeURIComponent(search.game)}/cards?${params}`);
    if (token !== searchToken) return; // a newer search started

    const tiles = data.cards.map(resultTile);
    if (append) els.results.append(...tiles);
    else els.results.replaceChildren(...tiles);
    resultCount += data.cards.length;
    els.loadMore.hidden = !data.hasMore;
    els.status.textContent = resultCount
      ? `Showing ${resultCount.toLocaleString()} card${resultCount === 1 ? '' : 's'}${data.hasMore ? ' (more available)' : ''}. Select a card to add it.`
      : 'No cards found. Try a shorter name or a different set.';
  } catch (err) {
    if (token !== searchToken) return;
    showError(els.error, err);
    els.status.textContent = '';
  } finally {
    if (token === searchToken) {
      els.results.removeAttribute('aria-busy');
      els.loadMore.disabled = false;
    }
  }
}

els.form.addEventListener('submit', (event) => {
  event.preventDefault();
  search = { ...search, q: els.q.value.trim(), set: els.set.value, page: 1 };
  syncUrl();
  runSearch();
});

// Choosing a set browses it immediately.
els.set.addEventListener('change', () => els.form.requestSubmit());

els.loadMore.addEventListener('click', () => {
  search.page += 1;
  runSearch({ append: true });
});

// --- Add dialog ---------------------------------------------------------------

function selectedPrinting() {
  return addForm.querySelector('input[name=printing]:checked')?.value ?? '';
}

function updateHave() {
  if (isDeck) {
    const line = owned.find((l) => l.cardId === currentCard?.id);
    add.have.textContent = line ? `Already ${line.quantity} of this card in the deck list.` : '';
    return;
  }
  const printingId = selectedPrinting();
  const languageId = add.language.value;
  const same = owned.filter((e) => e.cardId === currentCard?.id && e.printingId === printingId && e.language === languageId);
  const ungraded = same.find((e) => !e.grading);
  const graded = same.filter((e) => e.grading).length;
  const parts = [];
  if (ungraded) parts.push(`${ungraded.quantity} ungraded`);
  if (graded) parts.push(`${graded} graded`);
  add.have.textContent = parts.length ? `Already in this storage area: ${parts.join(', ')} of this printing in this language.` : '';
}

const selectedLanguage = () => currentCard?.languages?.find((l) => l.id === add.language.value) ?? null;

/** Show the chosen language's card image and the printings it exists in (they can differ by language). */
function renderLanguage() {
  const language = selectedLanguage();
  const image = language?.imageLarge ?? language?.image ?? currentCard.imageLarge;
  if (image) add.image.src = image;
  const previous = selectedPrinting();
  const printings = language?.printings ?? currentCard.printings;
  const keep = printings.some((p) => p.id === previous) ? previous : printings[0]?.id;
  add.printings.replaceChildren(...printings.map((p) => {
    const price = currentPrices?.[p.id];
    return h('label', { class: 'choice' },
      h('input', { type: 'radio', name: 'printing', value: p.id, checked: p.id === keep, onchange: updateHave }),
      h('span', {}, p.label),
      price ? h('span', { class: 'choice-price', title: priceNote(price) }, formatMoney(price.amount, price.currency)) : null);
  }));
  updateHave();
}

add.language.addEventListener('change', renderLanguage);

function syncGraded() {
  const graded = add.graded.checked;
  add.gradedFields.hidden = !graded;
  add.gradedNote.hidden = !graded;
  add.qtyField.hidden = graded;
}

add.graded.addEventListener('change', () => {
  syncGraded();
  if (add.graded.checked) (add.company.value ? add.cert : add.company).focus();
});

let currentPrices = {}; // printing id -> price in the user's currency (or null)

async function openCard(summary) {
  currentCard = null;
  currentPrices = {};
  add.title.textContent = summary.name;
  add.meta.textContent = `${summary.setName} · #${summary.number}`;
  add.image.src = summary.image ?? '';
  add.image.alt = summary.name;
  add.printings.replaceChildren(h('p', { class: 'muted' }, 'Loading printings…'));
  add.qty.value = '1';
  add.graded.checked = false;
  add.cert.value = ''; // the company choice is kept, which helps when entering several slabs
  syncGraded();
  add.have.textContent = '';
  add.submit.disabled = true;
  report.open.hidden = true;
  showError(add.error, null);
  dialog.showModal();

  try {
    const { card, priceByPrinting } = await api(`/games/${encodeURIComponent(search.game)}/cards/${encodeURIComponent(summary.id)}`);
    currentCard = card;
    currentPrices = priceByPrinting ?? {};
    if (card.imageLarge) add.image.src = card.imageLarge;
    add.meta.textContent = [card.setName, `#${card.number}`, card.rarity].filter(Boolean).join(' · ');
    // Languages the card was printed in, per the data provider; English first when it exists.
    const languages = card.languages ?? [];
    add.language.replaceChildren(...languages.map((l) => h('option', { value: l.id },
      l.name && l.name !== card.name ? `${l.label} — ${l.name}` : l.label)));
    add.language.value = card.defaultLanguage ?? languages[0]?.id ?? '';
    add.languageField.hidden = isDeck || !languages.length;
    add.printings.replaceChildren();
    renderLanguage();
    add.submit.disabled = false;
    report.open.hidden = isDeck;
  } catch (err) {
    add.printings.replaceChildren();
    showError(add.error, err);
  }
}

addForm.addEventListener('click', (event) => {
  const step = event.target.closest('[data-step]');
  if (!step) return;
  const next = (Number.parseInt(add.qty.value, 10) || 0) + Number(step.dataset.step);
  add.qty.value = String(Math.max(1, Math.min(100000, next)));
});

addForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!currentCard) return;
  showError(add.error, null);
  const graded = add.graded.checked;
  const quantity = graded ? 1 : Number.parseInt(add.qty.value, 10);
  if (!Number.isInteger(quantity) || quantity < 1) {
    showError(add.error, new Error('Quantity must be at least 1.'));
    return;
  }
  const body = {
    game: search.game, cardId: currentCard.id, printingId: selectedPrinting(), language: add.language.value || undefined, quantity,
  };
  if (graded) {
    if (!add.company.value) {
      showError(add.error, new Error('Choose the grading company.'));
      return;
    }
    if (!add.cert.value.trim()) {
      showError(add.error, new Error('Enter the certification number.'));
      add.cert.focus();
      return;
    }
    Object.assign(body, { graded: true, gradingCompanyId: Number(add.company.value), certNumber: add.cert.value.trim() });
  }
  add.submit.disabled = true;
  if (isDeck) {
    try {
      const section = add.sectionField.hidden ? undefined : add.section.value;
      const detail = await api(`/decks/${storageId}/cards`, { method: 'POST', body: { cardId: currentCard.id, quantity, section } });
      owned = detail.lines;
      const where = section ? ` (${add.section.selectedOptions[0].textContent})` : '';
      toast(`Added ${quantity} × ${currentCard.name} to the deck list${where} (${detail.deck.totalCards} cards).`, 'success');
      dialog.close();
      refreshOwnedBadge(currentCard.id);
    } catch (err) {
      showError(add.error, err);
    } finally {
      add.submit.disabled = false;
    }
    return;
  }
  try {
    const { entry } = await api(`/storage/${storageId}/cards`, { method: 'POST', body });
    owned = owned.filter((e) => e.id !== entry.id).concat(entry);
    toast(entry.grading
      ? `Added ${entry.name} (${entry.printing}), ${entry.grading.company} ${entry.grading.certNumber}.`
      : `Added ${quantity} × ${entry.name} (${[entry.printing, entry.languageLabel].join(', ')}).`, 'success');
    dialog.close();
    refreshOwnedBadge(entry.cardId);
  } catch (err) {
    showError(add.error, err);
  } finally {
    add.submit.disabled = false;
  }
});

function refreshOwnedBadge(cardId) {
  const count = ownedCount(cardId);
  for (const tile of els.results.querySelectorAll('[data-card-id]')) {
    if (tile.dataset.cardId !== cardId) continue;
    const wrap = tile.querySelector('.card-img-wrap');
    let pill = wrap.querySelector('.qty-pill');
    if (!pill) { pill = h('span', { class: 'qty-pill' }); wrap.append(pill); }
    pill.textContent = `×${count}`;
  }
}

// --- Start --------------------------------------------------------------------

await initPage('storage');

const params = new URLSearchParams(location.search);
search.q = params.get('q') ?? '';
search.set = params.get('set') ?? '';
els.q.value = search.q;

try {
  // A storage area or deck belongs to one game, so only that game's cards are searchable.
  if (isDeck) {
    const detail = await api(`/decks/${storageId}`);
    search.game = detail.deck.game;
    els.storageName.textContent = `${detail.deck.name} (deck list)`;
    document.title = `Add cards to ${detail.deck.name} · TCG Collection`;
    owned = detail.lines;
    // Magic: choose main deck or sideboard. Pokémon: the section follows from the card.
    if (detail.rules.sectionsFromList) {
      add.section.replaceChildren(...detail.rules.sections.map((s) => h('option', { value: s.id }, s.label)));
      add.section.value = detail.rules.sections.some((s) => s.id === 'main') ? 'main' : detail.rules.sections[0].id;
      add.sectionField.hidden = false;
    }
  } else {
    const [{ storage }, { entries }, { companies }] = await Promise.all([
      api(`/storage/${storageId}`),
      api(`/storage/${storageId}/cards`),
      api('/grading-companies'),
    ]);
    search.game = storage.game;
    add.company.replaceChildren(
      h('option', { value: '' }, companies.length ? 'Choose…' : 'No grading companies set up'),
      ...companies.map((c) => h('option', { value: c.id }, c.name)),
    );
    els.storageName.textContent = storage.name;
    document.title = `Add cards to ${storage.name} · TCG Collection`;
    owned = entries;
  }

  await syncGame(search.game);
  els.q.placeholder = gameById(search.game)?.searchPlaceholder || els.q.placeholder;
  await loadSets(search.game);
  if (search.q || search.set) runSearch();
  else els.q.focus();
} catch (err) {
  els.storageName.textContent = isDeck ? 'unknown deck' : 'unknown storage area';
  els.form.hidden = true;
  showError(els.error, err);
}

// --- Report a missing printing ------------------------------------------------------
// The card data providers have no way to report missing printings, so reports go to the site administrator.

report.open.addEventListener('click', () => {
  if (!currentCard) return;
  report.card.textContent = [currentCard.name, currentCard.setName, `#${currentCard.number}`].filter(Boolean).join(' · ');
  const source = gameById(search.game)?.source?.name ?? 'the card database';
  report.note.textContent = `Your report goes to the site administrator, who can add it to ${source}. Mention the language, finish or stamp, and anything that tells this printing apart.`;
  report.form.reset();
  showError(report.error, null);
  reportDialog.showModal();
  report.details.focus();
});

report.form.addEventListener('submit', async (event) => {
  event.preventDefault();
  showError(report.error, null);
  const details = report.details.value.trim();
  if (!details) {
    showError(report.error, new Error('Describe what is missing.'));
    return;
  }
  report.submit.disabled = true;
  try {
    await api(`/games/${encodeURIComponent(search.game)}/cards/${encodeURIComponent(currentCard.id)}/printing-reports`, {
      method: 'POST', body: { details },
    });
    reportDialog.close();
    toast('Thanks! Your report was sent to the administrator.', 'success');
  } catch (err) {
    showError(report.error, err);
  } finally {
    report.submit.disabled = false;
  }
});
