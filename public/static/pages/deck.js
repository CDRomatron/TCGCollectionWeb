import {
  api, h, initPage, showError, toast, wireDialog, confirmDialog, pluralize, syncGame, formatMoney, formatAmounts,
  priceNote,
} from '../common.js';

const deckId = location.pathname.split('/')[2];
const els = {
  name: document.getElementById('deck-name'),
  stats: document.getElementById('deck-stats'),
  value: document.getElementById('deck-value'),
  progress: document.getElementById('deck-progress'),
  progressBar: document.getElementById('deck-progress-bar'),
  box: document.getElementById('deck-box'),
  sections: document.getElementById('sections'),
  error: document.getElementById('page-error'),
  legality: document.getElementById('legality'),
  format: document.getElementById('format'),
  formatField: document.getElementById('format-field'),
};

let deck = null;
let rules = { maxCopies: 4, deckSize: null, sections: [] };
let lines = [];
let check = { problems: [] };

document.getElementById('add-link').href = `/decks/${deckId}/add`;

// --- Rendering ----------------------------------------------------------------

function applyDetail(detail) {
  deck = detail.deck;
  rules = detail.rules;
  if (rules.pasteHelp) document.getElementById('paste-help').textContent = rules.pasteHelp;
  if (rules.pasteExample) document.getElementById('paste-text').placeholder = rules.pasteExample;
  if (rules.matchHelp) document.getElementById('match-help').textContent = rules.matchHelp;
  lines = detail.lines;
  check = detail.check ?? { problems: [] };
  render();
}

function render() {
  document.title = `${deck.name} · TCG Collection`;
  els.name.textContent = deck.name;
  const pct = deck.totalCards ? Math.round((deck.inDeckBox / deck.totalCards) * 100) : 0;
  els.stats.textContent = `${pluralize(deck.totalCards, 'card')} in list · ${deck.inDeckBox.toLocaleString()} in the deck box`
    + (deck.totalCards ? ` (${pct}%)` : '');
  els.progressBar.style.width = `${pct}%`;
  renderValue();
  els.progress.setAttribute('aria-valuemax', String(deck.totalCards));
  els.progress.setAttribute('aria-valuenow', String(deck.inDeckBox));
  els.progress.classList.toggle('progress-complete', deck.totalCards > 0 && deck.inDeckBox >= deck.totalCards);
  els.box.replaceChildren('Physical cards live in the storage area ',
    h('a', { href: `/storage/${deck.storageId}` }, deck.name), '.');

  renderFormat();
  renderLegality();

  els.sections.removeAttribute('aria-busy');
  if (!lines.length) {
    els.sections.replaceChildren(h('div', { class: 'empty' },
      h('h2', {}, 'This deck list is empty'),
      h('p', { class: 'muted' }, 'Paste a list in the standard format, or search for cards to add one by one.'),
      h('div', { class: 'head-actions' },
        h('button', { class: 'btn btn-primary', type: 'button', onclick: openPaste }, 'Paste list'),
        h('a', { class: 'btn btn-ghost', href: `/decks/${deckId}/add` }, 'Add cards'),
      ),
    ));
    return;
  }

  const known = new Set(rules.sections.map((s) => s.id));
  // One block per section; a section the game shows by card type (Magic's main deck) becomes one block per type.
  const blocks = [];
  for (const section of rules.sections) {
    const rows = lines.filter((l) => l.section === section.id);
    const byType = rules.typeSections?.section === section.id ? rules.typeSections.groups : null;
    if (!byType) {
      blocks.push({ label: section.label, rows });
      continue;
    }
    const ids = new Set(byType.map((g) => g.id));
    const fallback = byType[byType.length - 1].id; // e.g. "Other", also for cards whose type is not known yet
    for (const group of byType) {
      blocks.push({
        label: group.label,
        rows: rows.filter((l) => (ids.has(l.typeGroup) ? l.typeGroup : fallback) === group.id),
      });
    }
  }
  const unknown = lines.filter((l) => !known.has(l.section));
  if (unknown.length) blocks.push({ label: 'Other', rows: unknown });

  els.sections.replaceChildren(...blocks.map(({ label, rows }) => {
    if (!rows.length) return null;
    const total = rows.reduce((sum, l) => sum + l.quantity, 0);
    const have = rows.reduce((sum, l) => sum + l.inDeckBox, 0);
    return h('section', { class: 'deck-section' },
      h('div', { class: 'deck-section-head' },
        h('h2', {}, `${label} `, h('span', { class: 'muted' }, `(${total})`)),
        h('span', { class: 'muted small' }, `${have}/${total} in deck box`),
      ),
      h('ul', { class: 'deck-lines' }, rows.map(lineRow)),
    );
  }).filter(Boolean));
}

// --- Value ------------------------------------------------------------------------

/** "Value £123.45 · Still to get: £20.10", priced at each card's cheapest printing. */
function renderValue() {
  const value = deck.value;
  const total = formatAmounts(value?.total);
  els.value.hidden = !total;
  if (!total) return;
  const missing = formatAmounts(value.missing);
  els.value.replaceChildren(
    h('span', {}, 'Value ', h('strong', {}, total)),
    missing ? h('span', {}, ' · Still to get: ', h('strong', {}, missing),
      h('span', { class: 'muted' }, ' (cards not in the deck box yet)')) : h('span', { class: 'muted' }, ' · every card is in the deck box'),
    value.unpricedCards ? h('span', { class: 'muted' }, ` · ${pluralize(value.unpricedCards, 'card')} without a price`) : '',
  );
  els.value.title = 'Each card is priced at its cheapest printing.';
}

// --- Format & legality ------------------------------------------------------------

function renderFormat() {
  const formats = rules.formats ?? [];
  els.formatField.hidden = !formats.length;
  if (!formats.length) return;
  if (els.format.options.length !== formats.length + 1) {
    els.format.replaceChildren(h('option', { value: '' }, 'No format'),
      ...formats.map((f) => h('option', { value: f.id }, f.label)));
  }
  els.format.value = deck.format ?? '';
}

/** The banner above the list: what makes the deck not legal in its format (or, without one, its size). */
function renderLegality() {
  const problems = check.problems ?? [];
  const errors = problems.filter((p) => p.level === 'error');
  const others = problems.filter((p) => p.level !== 'error');
  const box = els.legality;
  box.className = 'legality';
  box.setAttribute('role', 'status');
  if (!deck.format) {
    box.hidden = !problems.length;
    box.classList.add('legality-info');
    box.replaceChildren(...problems.map((p) => h('p', {}, p.message)));
    return;
  }
  box.hidden = !deck.totalCards;
  if (!errors.length) {
    box.classList.add(others.length ? 'legality-info' : 'legality-ok');
    box.replaceChildren(
      h('p', { class: 'legality-title' }, others.length
        ? `No problems found for ${deck.formatLabel} so far`
        : `Legal in ${deck.formatLabel}`),
      ...others.map((p) => h('p', { class: 'small' }, p.message)),
    );
    return;
  }
  box.classList.add('legality-bad');
  box.setAttribute('role', 'alert');
  box.replaceChildren(
    h('p', { class: 'legality-title' }, `Not legal in ${deck.formatLabel}`),
    h('ul', {}, errors.map((p) => h('li', {}, p.message))),
    ...others.map((p) => h('p', { class: 'small' }, p.message)),
  );
}

els.format.addEventListener('change', async () => {
  els.format.disabled = true;
  try {
    applyDetail(await api(`/decks/${deckId}`, { method: 'PATCH', body: { format: els.format.value } }));
    toast(deck.format ? `Checking the deck against ${deck.formatLabel}.` : 'Format cleared.', 'success');
  } catch (err) {
    toast(err.message, 'error');
    els.format.value = deck.format ?? '';
  } finally {
    els.format.disabled = false;
  }
});

// "057" -> "57", as written in deck lists; letter-prefixed numbers (e.g. "TG05") stay as they are.
const displayNumber = (n) => (/^\d+$/.test(String(n ?? '')) ? String(Number(n)) : n);

function lineRow(line) {
  const status = line.inDeckBox >= line.quantity ? 'ok' : line.inDeckBox > 0 ? 'partial' : 'none';
  const qty = h('input', {
    type: 'number', class: 'qty-input', min: '0', max: '999', value: line.quantity,
    'aria-label': `Copies of ${line.name} in the list`,
    onchange: (e) => {
      const value = Number.parseInt(e.target.value, 10);
      if (Number.isInteger(value) && value !== line.quantity) setQuantity(line, value);
      else e.target.value = line.quantity;
    },
  });
  const issues = line.issues ?? [];
  const unknownOnly = issues.length && issues.every((i) => i === 'Legality not known yet');
  return h('li', { class: `deck-line${issues.length && !unknownOnly ? ' deck-line-flagged' : ''}` },
    h('button', { type: 'button', class: 'deck-thumb', onclick: () => preview(line), 'aria-label': `Preview ${line.name}` },
      line.image ? h('img', { src: line.image, alt: '', loading: 'lazy' }) : h('span', { class: 'deck-thumb-missing' })),
    h('div', { class: 'deck-line-info' },
      h('span', { class: 'deck-line-name' }, line.name),
      h('span', { class: 'muted small' },
        [line.setCode || line.setName, displayNumber(line.number)].filter(Boolean).join(' '),
        line.unlimited ? ' · no copy limit' : ''),
      issues.length ? h('span', { class: `deck-line-issue${unknownOnly ? ' muted' : ''}` },
        unknownOnly ? '' : h('span', { class: 'issue-icon', 'aria-hidden': 'true' }, '!'),
        issues.join(' · ')) : null,
      line.canLead ? h('button', {
        type: 'button', class: 'btn btn-ghost btn-sm make-commander',
        onclick: () => makeCommander(line),
      }, `Make commander`) : null,
    ),
    h('span', { class: `deck-line-price${line.price?.fallback ? ' card-price-fallback' : ''}`, title: line.price ? `${priceNote(line.price)}; ${line.price.anyPrinting ? 'cheapest printing of this name' : 'cheapest finish of this printing'}` : 'No price known' },
      line.price ? formatMoney(line.price.amount * line.quantity, line.price.currency) : '–'),
    h('span', { class: `status-pill status-${status}`, title: 'Copies physically in the deck box' },
      `${line.inDeckBox}/${line.quantity} in box`),
    h('div', { class: 'qty-row qty-row-inline' },
      h('button', {
        type: 'button', class: 'btn btn-ghost btn-icon', 'aria-label': `One fewer ${line.name}`,
        onclick: () => setQuantity(line, line.quantity - 1),
      }, '−'),
      qty,
      h('button', {
        type: 'button', class: 'btn btn-ghost btn-icon', 'aria-label': `One more ${line.name}`,
        onclick: () => setQuantity(line, line.quantity + 1),
      }, '+'),
    ),
  );
}

/** Move one copy of a creature / planeswalker into the Commander section. */
async function makeCommander(line) {
  try {
    applyDetail(await api(`/decks/${deckId}/cards/${line.id}/move`, {
      method: 'POST', body: { section: rules.commanderSection, quantity: 1 },
    }));
    toast(`${line.name} is now the commander.`, 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function setQuantity(line, quantity) {
  try {
    if (quantity <= 0) {
      const ok = await confirmDialog({
        title: 'Remove from list?',
        message: `Remove ${line.name} from the ${deck.name} deck list? Physical cards are not moved.`,
        confirmLabel: 'Remove',
        danger: true,
      });
      if (!ok) return;
    }
    applyDetail(await api(`/decks/${deckId}/cards/${line.id}`, { method: 'PATCH', body: { quantity: Math.max(0, quantity) } }));
  } catch (err) {
    toast(err.message, 'error');
    render(); // put the old quantity back
  }
}

// --- Card preview ---------------------------------------------------------------

const previewDialog = wireDialog(document.getElementById('preview-dialog'));
function preview(line) {
  const img = document.getElementById('preview-image');
  img.src = line.imageLarge || line.image || '';
  img.alt = line.name;
  img.hidden = !img.src;
  document.getElementById('preview-title').textContent = line.name;
  document.getElementById('preview-meta').textContent = [line.setName, line.setCode, line.number ? `#${line.number}` : null, line.rarity]
    .filter(Boolean).join(' · ');
  previewDialog.showModal();
}

// --- Paste a list ---------------------------------------------------------------

const pasteDialog = wireDialog(document.getElementById('paste-dialog'));
const pasteForm = document.getElementById('paste-form');
const pasteError = document.getElementById('paste-error');
const pasteProblems = document.getElementById('paste-problems');
const pasteSubmit = document.getElementById('paste-submit');

function showProblems(problems) {
  pasteProblems.hidden = !problems?.length;
  pasteProblems.replaceChildren(...(problems ?? []).map((p) => h('li', {},
    p.lineNo ? h('strong', {}, `Line ${p.lineNo}: `) : null,
    p.text ? h('code', {}, p.text) : null,
    p.text ? ' ' : null,
    p.message)));
}

function openPaste() {
  showError(pasteError, null);
  showProblems(null);
  document.getElementById('paste-replace').checked = true;
  document.getElementById('paste-add-box').checked = false;
  pasteDialog.showModal();
  document.getElementById('paste-text').focus();
}

pasteForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  showError(pasteError, null);
  showProblems(null);
  const text = document.getElementById('paste-text').value;
  if (!text.trim()) {
    showError(pasteError, new Error('Paste a deck list first.'));
    return;
  }
  const replace = document.getElementById('paste-replace').checked;
  const addToDeckBox = document.getElementById('paste-add-box').checked;
  if (replace && lines.length) {
    const ok = await confirmDialog({
      title: 'Replace the deck list?',
      message: `The current list of ${pluralize(deck.totalCards, 'card')} will be replaced. Physical cards in the deck box are not moved.`,
      confirmLabel: 'Replace',
    });
    if (!ok) return;
  }
  pasteSubmit.disabled = true;
  pasteSubmit.textContent = 'Importing…';
  try {
    const result = await api(`/decks/${deckId}/import`, { method: 'POST', body: { text, replace, addToDeckBox } });
    applyDetail(result);
    pasteDialog.close();
    document.getElementById('paste-text').value = '';
    toast(`Imported ${pluralize(result.imported, 'card')}${addToDeckBox
      ? `; added ${pluralize(result.addedToDeckBox, 'card')} to the deck box` : ''}.`, 'success');
  } catch (err) {
    showError(pasteError, err);
    showProblems(err.problems);
  } finally {
    pasteSubmit.disabled = false;
    pasteSubmit.textContent = 'Import list';
  }
});

document.getElementById('paste-btn').addEventListener('click', openPaste);

// --- Build from collection ----------------------------------------------------

const buildDialog = wireDialog(document.getElementById('build-dialog'));
const buildBody = document.getElementById('build-body');
const buildError = document.getElementById('build-error');
const buildSubmit = document.getElementById('build-submit');

function renderPlan(plan) {
  const parts = [];
  if (plan.moves.length) {
    parts.push(h('h3', { class: 'plan-title' }, `Move ${pluralize(plan.totalMoved, 'card')} into “${deck.name}”`));
    parts.push(h('ul', { class: 'plan-list' }, plan.moves.map((m) => h('li', {},
      h('strong', {}, `${m.quantity} × ${m.name}`),
      h('span', { class: 'muted' }, ` ${m.setName} #${m.number} · ${m.printing}${m.language ? ` · ${m.language}` : ''}`),
      h('span', { class: 'plan-from' }, `from ${m.fromStorage}`)))));
  } else {
    parts.push(h('p', { class: 'notice' }, lines.length && deck.inDeckBox >= deck.totalCards
      ? 'The deck box already has every card on the list.'
      : 'None of the missing cards were found in your other storage areas.'));
  }
  if (plan.missing.length) {
    const count = plan.missing.reduce((sum, m) => sum + m.quantity, 0);
    parts.push(h('h3', { class: 'plan-title' }, `Still missing afterwards: ${pluralize(count, 'card')}`));
    parts.push(h('ul', { class: 'plan-list plan-missing' }, plan.missing.map((m) => h('li', {},
      h('strong', {}, `${m.quantity} × ${m.name}`),
      m.setName ? h('span', { class: 'muted' }, ` from ${m.setName} (${m.setCode})`) : h('span', { class: 'muted' }, ' (any set)')))));
  }
  buildBody.replaceChildren(...parts);
  buildSubmit.disabled = !plan.moves.length;
  buildSubmit.textContent = plan.moves.length ? `Move ${pluralize(plan.totalMoved, 'card')}` : 'Move cards';
}

document.getElementById('build-btn').addEventListener('click', async () => {
  showError(buildError, null);
  buildBody.replaceChildren(h('p', { class: 'muted' }, 'Checking your collection…'));
  buildSubmit.disabled = true;
  buildSubmit.textContent = 'Move cards';
  buildDialog.showModal();
  try {
    renderPlan(await api(`/decks/${deckId}/build`, { method: 'POST', body: { dryRun: true } }));
  } catch (err) {
    buildBody.replaceChildren();
    showError(buildError, err);
  }
});

document.getElementById('build-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  showError(buildError, null);
  buildSubmit.disabled = true;
  try {
    const result = await api(`/decks/${deckId}/build`, { method: 'POST', body: { dryRun: false } });
    applyDetail(result);
    buildDialog.close();
    toast(`Moved ${pluralize(result.totalMoved, 'card')} into the deck box.`, 'success');
  } catch (err) {
    showError(buildError, err);
    buildSubmit.disabled = false;
  }
});

// --- Copy list, rename, delete --------------------------------------------------

const exportDialog = wireDialog(document.getElementById('export-dialog'));
const exportText = document.getElementById('export-text');

document.getElementById('export-btn').addEventListener('click', async () => {
  try {
    const { text } = await api(`/decks/${deckId}/export`);
    exportText.value = text;
    exportDialog.showModal();
    exportText.select();
  } catch (err) {
    toast(err.message, 'error');
  }
});

document.getElementById('copy-btn').addEventListener('click', async () => {
  try {
    // The Clipboard API needs HTTPS (or localhost); fall back to the older copy command otherwise.
    if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(exportText.value);
    else {
      exportText.select();
      if (!document.execCommand('copy')) throw new Error('copy failed');
    }
    toast('Deck list copied.', 'success');
  } catch {
    exportText.select();
    toast('Could not copy automatically. The text is selected; press Ctrl+C.', 'error');
  }
});

const renameDialog = wireDialog(document.getElementById('rename-dialog'));
const renameForm = document.getElementById('rename-form');
const renameError = document.getElementById('rename-error');

document.getElementById('rename-btn').addEventListener('click', () => {
  renameForm.name.value = deck.name;
  showError(renameError, null);
  renameDialog.showModal();
  renameForm.name.select();
});

renameForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  showError(renameError, null);
  try {
    applyDetail(await api(`/decks/${deckId}`, { method: 'PATCH', body: { name: renameForm.name.value } }));
    renameDialog.close();
    toast('Deck renamed.', 'success');
  } catch (err) {
    showError(renameError, err);
  }
});

document.getElementById('delete-btn').addEventListener('click', async () => {
  const ok = await confirmDialog({
    title: `Delete “${deck.name}”?`,
    message: 'The deck list and its (empty) Deck storage area will be deleted. This cannot be undone.',
    confirmLabel: 'Delete deck',
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/decks/${deckId}`, { method: 'DELETE' });
    location.href = '/';
  } catch (err) {
    toast(err.message, 'error');
  }
});

// --- Start --------------------------------------------------------------------

await initPage('storage');
try {
  const detail = await api(`/decks/${deckId}`);
  await syncGame(detail.deck.game); // opening another game's deck switches the site to that game
  applyDetail(detail);
} catch (err) {
  els.name.textContent = 'Deck not found';
  document.getElementById('deck-actions').hidden = true;
  document.getElementById('deck-tools').hidden = true;
  els.progress.hidden = true;
  els.sections.removeAttribute('aria-busy');
  showError(els.error, err);
}
