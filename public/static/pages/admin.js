import { api, h, initPage, showError, toast, confirmDialog, wireDialog } from '../common.js';

const form = document.getElementById('user-form');
const errorEl = document.getElementById('user-error');
const rows = document.getElementById('user-rows');

const me = await initPage('admin');

function formatDate(value) {
  const date = new Date(`${value.replace(' ', 'T')}Z`);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString();
}

function render(users) {
  rows.replaceChildren(...users.map((u) => h('tr', {},
    h('td', {}, h('strong', {}, u.username), u.id === me.id ? h('span', { class: 'muted' }, ' (you)') : null),
    h('td', {}, u.isAdmin ? h('span', { class: 'badge' }, 'Administrator') : 'User'),
    h('td', {}, formatDate(u.createdAt)),
    h('td', { class: 'cell-actions' },
      !u.isAdmin ? h('button', {
        type: 'button',
        class: 'btn btn-ghost btn-sm btn-danger-text',
        onclick: () => removeUser(u),
      }, 'Delete') : null),
  )));
}

async function load() {
  const { users } = await api('/admin/users');
  render(users);
}

async function removeUser(user) {
  const ok = await confirmDialog({
    title: `Delete ${user.username}?`,
    message: 'Their account, storage areas and recorded cards will be permanently removed. This cannot be undone.',
    confirmLabel: 'Delete user',
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/admin/users/${user.id}`, { method: 'DELETE' });
    toast(`Deleted ${user.username}.`);
    await load();
  } catch (err) {
    toast(err.message, 'error');
  }
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  showError(errorEl, null);
  const body = Object.fromEntries(new FormData(form));
  try {
    const { user } = await api('/admin/users', { method: 'POST', body });
    form.reset();
    toast(`Created ${user.username}.`, 'success');
    await load();
  } catch (err) {
    showError(errorEl, err);
  }
});

await load();

// --- Grading companies --------------------------------------------------------

const companyForm = document.getElementById('company-form');
const companyError = document.getElementById('company-error');
const companyRows = document.getElementById('company-rows');
const companyDialog = wireDialog(document.getElementById('company-dialog'));
const companyEditForm = document.getElementById('company-edit-form');
const companyEditError = document.getElementById('company-edit-error');
let editingCompany = null;

function renderCompanies(companies) {
  if (!companies.length) {
    companyRows.replaceChildren(h('tr', {}, h('td', { colspan: '4', class: 'muted' }, 'No grading companies yet.')));
    return;
  }
  companyRows.replaceChildren(...companies.map((c) => h('tr', {},
    h('td', {}, h('strong', {}, c.name)),
    h('td', { class: 'cell-url' }, c.certUrlTemplate ? h('code', {}, c.certUrlTemplate) : h('span', { class: 'muted' }, 'No lookup')),
    h('td', {}, String(c.inUse ?? 0)),
    h('td', { class: 'cell-actions' },
      h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => editCompany(c) }, 'Edit'),
      ' ',
      h('button', {
        type: 'button',
        class: 'btn btn-ghost btn-sm btn-danger-text',
        disabled: c.inUse > 0,
        title: c.inUse > 0 ? 'In use by graded cards' : null,
        onclick: () => removeCompany(c),
      }, 'Delete')),
  )));
}

async function loadCompanies() {
  const { companies } = await api('/admin/grading-companies');
  renderCompanies(companies);
}

function editCompany(company) {
  editingCompany = company;
  companyEditForm.name.value = company.name;
  companyEditForm.certUrlTemplate.value = company.certUrlTemplate;
  showError(companyEditError, null);
  companyDialog.showModal();
}

async function removeCompany(company) {
  const ok = await confirmDialog({
    title: `Delete ${company.name}?`,
    message: 'It will no longer be offered when marking a card as graded.',
    confirmLabel: 'Delete',
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/admin/grading-companies/${company.id}`, { method: 'DELETE' });
    toast(`Deleted ${company.name}.`);
    await loadCompanies();
  } catch (err) {
    toast(err.message, 'error');
  }
}

companyForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  showError(companyError, null);
  try {
    const { company } = await api('/admin/grading-companies', { method: 'POST', body: Object.fromEntries(new FormData(companyForm)) });
    companyForm.reset();
    toast(`Added ${company.name}.`, 'success');
    await loadCompanies();
  } catch (err) {
    showError(companyError, err);
  }
});

companyEditForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  showError(companyEditError, null);
  try {
    await api(`/admin/grading-companies/${editingCompany.id}`, {
      method: 'PATCH', body: Object.fromEntries(new FormData(companyEditForm)),
    });
    companyDialog.close();
    toast('Grading company updated.', 'success');
    await loadCompanies();
  } catch (err) {
    showError(companyEditError, err);
  }
});

await loadCompanies();

// --- Missing printing reports ---------------------------------------------------

const reportRows = document.getElementById('report-rows');
const reportFilter = document.getElementById('report-filter');
const reportCount = document.getElementById('report-count');
let reports = [];

function renderReports() {
  const open = reports.filter((r) => !r.resolvedAt).length;
  reportCount.textContent = `Reports (${open} open)`;
  const shown = reports.filter((r) => reportFilter.value === 'all'
    || (reportFilter.value === 'open' ? !r.resolvedAt : r.resolvedAt));
  if (!shown.length) {
    const what = { open: 'No open reports.', resolved: 'No resolved reports.', all: 'No reports yet.' }[reportFilter.value];
    reportRows.replaceChildren(h('tr', {}, h('td', { colspan: '6', class: 'muted' }, what)));
    return;
  }
  reportRows.replaceChildren(...shown.map((r) => h('tr', { class: r.resolvedAt ? 'row-resolved' : null },
    h('td', {}, formatDate(r.createdAt),
      r.resolvedAt ? h('div', { class: 'muted small' }, `Resolved ${formatDate(r.resolvedAt)}`) : null),
    h('td', {},
      h('strong', {}, r.cardName),
      h('div', { class: 'muted small' }, [r.gameName, r.setName, r.number ? `#${r.number}` : ''].filter(Boolean).join(' · ')),
      h('div', { class: 'muted small' }, 'ID ', h('code', {}, r.cardId))),
    h('td', { class: 'cell-text' }, r.details),
    h('td', { class: 'small' },
      r.knownPrintings.length ? r.knownPrintings.join(', ') : h('span', { class: 'muted' }, 'None'),
      r.knownLanguages.length ? h('div', { class: 'muted' }, r.knownLanguages.join(', ')) : null),
    h('td', {}, r.reportedBy),
    h('td', { class: 'cell-actions' },
      h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => setResolved(r, !r.resolvedAt) },
        r.resolvedAt ? 'Reopen' : 'Mark resolved'),
      ' ',
      h('button', { type: 'button', class: 'btn btn-ghost btn-sm btn-danger-text', onclick: () => removeReport(r) }, 'Delete')),
  )));
}

async function loadReports() {
  ({ reports } = await api('/admin/printing-reports'));
  renderReports();
}

async function setResolved(report, resolved) {
  try {
    await api(`/admin/printing-reports/${report.id}`, { method: 'PATCH', body: { resolved } });
    toast(resolved ? `Marked the ${report.cardName} report resolved.` : `Reopened the ${report.cardName} report.`, 'success');
    await loadReports();
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function removeReport(report) {
  const ok = await confirmDialog({
    title: 'Delete this report?',
    message: `The report about ${report.cardName} will be permanently removed. To keep it, mark it resolved instead.`,
    confirmLabel: 'Delete',
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/admin/printing-reports/${report.id}`, { method: 'DELETE' });
    toast('Report deleted.');
    await loadReports();
  } catch (err) {
    toast(err.message, 'error');
  }
}

reportFilter.addEventListener('change', renderReports);
await loadReports();
