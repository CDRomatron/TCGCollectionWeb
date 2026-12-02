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
