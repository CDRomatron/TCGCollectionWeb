import { api, showError } from '../common.js';

const form = document.getElementById('login-form');
const errorEl = document.getElementById('login-error');

function safeNext() {
  const next = new URLSearchParams(location.search).get('next');
  // Only allow same-site relative paths.
  return next && next.startsWith('/') && !next.startsWith('//') ? next : '/';
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  showError(errorEl, null);
  const data = Object.fromEntries(new FormData(form));
  if (!data.username || !data.password) {
    showError(errorEl, new Error('Enter your username and password.'));
    return;
  }
  const button = form.querySelector('button[type=submit]');
  button.disabled = true;
  try {
    await api('/auth/login', { method: 'POST', body: data });
    location.href = safeNext();
  } catch (err) {
    showError(errorEl, err);
    form.password.select();
  } finally {
    button.disabled = false;
  }
});
