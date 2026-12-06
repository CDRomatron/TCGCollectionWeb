import { api, h, initPage, showError, toast } from '../common.js';

const form = document.getElementById('password-form');
const errorEl = document.getElementById('password-error');

const user = await initPage('account');
document.getElementById('username').textContent = user.username;

// --- Price settings -----------------------------------------------------------------

const priceForm = document.getElementById('price-form');
const priceError = document.getElementById('price-error');
const currencyNames = typeof Intl.DisplayNames === 'function'
  ? new Intl.DisplayNames(undefined, { type: 'currency' }) : null;

async function loadPriceSettings() {
  const [{ settings, currencies, ratesDate }, { games }] = await Promise.all([
    api('/auth/price-settings'), api('/games'),
  ]);
  const select = document.getElementById('currency');
  select.replaceChildren(...currencies.map((c) => h('option', { value: c },
    currencyNames ? `${c} — ${currencyNames.of(c)}` : c)));
  select.value = settings.currency;

  // One choice per game that has more than one price source.
  document.getElementById('price-sources').replaceChildren(...games
    .filter((g) => g.priceSources?.length > 1)
    .map((g) => h('fieldset', { class: 'field price-source' },
      h('legend', { class: 'field-label' }, `${g.name} prices`),
      ...g.priceSources.map((s) => h('label', { class: 'choice' },
        h('input', { type: 'radio', name: `source-${g.id}`, value: s.id, checked: settings.sources[g.id] === s.id }),
        h('span', {}, h('strong', {}, s.label), ` — ${s.detail}, in ${s.currency}`))))));
  document.getElementById('rates-note').textContent = ratesDate
    ? `Exchange rates from ${new Date(ratesDate).toLocaleDateString()}. If a source has no price for a printing, the other source's price is used (marked with *).`
    : "Exchange rates are not available right now, so prices are shown in the marketplace's own currency.";
  priceForm.dataset.games = JSON.stringify(games.filter((g) => g.priceSources?.length).map((g) => g.id));
}

priceForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  showError(priceError, null);
  const data = new FormData(priceForm);
  const priceSources = {};
  for (const id of JSON.parse(priceForm.dataset.games || '[]')) {
    const value = data.get(`source-${id}`);
    if (value) priceSources[id] = value;
  }
  try {
    await api('/auth/price-settings', { method: 'POST', body: { currency: data.get('currency'), priceSources } });
    toast('Price settings saved.', 'success');
  } catch (err) {
    showError(priceError, err);
  }
});

loadPriceSettings().catch((err) => showError(priceError, err));

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  showError(errorEl, null);
  const data = Object.fromEntries(new FormData(form));
  if (data.newPassword.length < 8) {
    showError(errorEl, new Error('New password must be at least 8 characters.'));
    return;
  }
  if (data.newPassword !== data.confirmPassword) {
    showError(errorEl, new Error('The new passwords do not match.'));
    return;
  }
  try {
    await api('/auth/password', {
      method: 'POST',
      body: { currentPassword: data.currentPassword, newPassword: data.newPassword },
    });
    form.reset();
    toast('Password updated. Other devices have been signed out.', 'success');
  } catch (err) {
    showError(errorEl, err);
  }
});
