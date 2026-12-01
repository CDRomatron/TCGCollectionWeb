import { api, h, initPage, showError, toast, confirmDialog } from '../common.js';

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
