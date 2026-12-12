let mode = false;
let guest = false;
const SESSION_EVENT = 'aiui.accountSession';
export const serverMode = () => mode;
export const guestMode = () => guest;
export function useServer() { mode = true; }

export async function api(path, method = 'GET', data, options = {}) {
  const headers = new Headers(options.headers);
  if (data !== undefined) headers.set('content-type', 'application/json');
  if (mode && path !== 'auth/login' && path !== 'auth/session') headers.set('x-aiui-account', guest ? 'guest' : 'owner');
  const response = await fetch('/api/' + path, {
    cache: 'no-store', method, ...options, headers,
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  const body = await response.json();
  if (!response.ok) {
    const error = new Error(body.error?.message || 'HTTP ' + response.status);
    error.status = response.status;
    throw error;
  }
  if (path === 'auth/login' || path === 'auth/logout') {
    try { localStorage.setItem(SESSION_EVENT, String(Date.now())); } catch { /* storage unavailable */ }
  }
  return body;
}

function trackSessionActivity() {
  let lastTouch = Date.now();
  function touch(event) {
    if (!event.isTrusted || document.hidden || Date.now() - lastTouch < 60000) return;
    lastTouch = Date.now();
    void api('auth/touch', 'POST').catch((error) => {
      if (error.status === 401) location.reload();
    });
  }
  // Workspace polling continues even on an untouched tab. Renew only on
  // interactions, a return to the tab, or a new page load via auth/session.
  for (const type of ['pointerdown', 'keydown', 'wheel', 'visibilitychange']) {
    document.addEventListener(type, touch, { passive: true });
  }
  window.addEventListener('focus', touch);
}

export async function login() {
  const form = document.getElementById('loginForm');
  const status = document.getElementById('loginStatus');
  const app = document.getElementById('app');
  const button = form.querySelector('button');
  let session = await api('auth/session').catch((error) => {
    form.hidden = false;
    button.disabled = true;
    status.textContent = error.message + '. Reload to reconnect.';
    throw error;
  });
  if (session.local) { app.inert = false; return; }
  if (!session.authenticated) {
    form.hidden = false;
    form.elements.username.focus();
    await new Promise((resolve) => {
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        button.disabled = true;
        status.textContent = '';
        try {
          session = await api('auth/login', 'POST', { username: form.elements.username.value, password: form.elements.password.value });
          form.reset();
          resolve();
        } catch (error) { status.textContent = error.message; }
        finally { button.disabled = false; }
      });
    });
  }
  form.hidden = true;
  app.inert = false;
  document.getElementById('logout').hidden = false;
  guest = session.guest === true;
  useServer();
  window.addEventListener('storage', (event) => { if (event.key === SESSION_EVENT) location.reload(); });
  trackSessionActivity();
}
