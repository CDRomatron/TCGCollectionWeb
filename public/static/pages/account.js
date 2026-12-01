import { api, initPage, showError, toast } from '../common.js';

const form = document.getElementById('password-form');
const errorEl = document.getElementById('password-error');

const user = await initPage('account');
document.getElementById('username').textContent = user.username;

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
