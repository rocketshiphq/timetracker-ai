import { appPath } from './base.js';
export function accessDeniedCopy(message) {
  if (message === 'Your account is deactivated') {
    return { title: message, detail: 'Ask a Time Tracker admin to reactivate your account, then reload this page.' };
  }
  return {
    title: 'Workspace access unavailable',
    detail: message || 'Ask a Time Tracker admin to add you to a workspace, then reload this page.',
  };
}

// Google IAP refresh uses a top-level sign-in page. Probe the protected API
// before prompting and when the user returns to check whether it is usable.
export function installSessionRecovery({ currentUserId, showSignIn, resumeBoot }) {
  let checking = false;
  let banner;

  async function checkSession() {
    if (checking) return;
    checking = true;
    let session;
    try {
      const response = await fetch(appPath('/tt/v1/session'), {
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
        signal: AbortSignal.timeout(5000),
      });
      if (response.ok && response.headers.get('content-type')?.includes('application/json')) {
        session = await response.json();
      }
    } catch { /* Keep sign-in available when the probe cannot verify the session. */ }
    finally { checking = false; }

    const userId = currentUserId();
    if (!session?.user?.id || !Array.isArray(session.workspaces) ||
        (userId != null && session.user.id !== userId)) {
      if (!banner) banner = showSignIn();
      return;
    }

    banner?.remove();
    banner = null;
    if (userId == null) {
      resumeBoot();
      return;
    }
    document.dispatchEvent(new CustomEvent('tt-session-restored', { detail: session }));
  }

  function checkIfPending() {
    if (banner) void checkSession();
  }

  document.addEventListener('tt-session-restored', (e) => {
    if (banner && e.detail?.user?.id === currentUserId()) {
      banner.remove();
      banner = null;
    }
  });
  document.addEventListener('tt-session-expired', () => {
    if (!banner) void checkSession();
  });
  window.addEventListener('focus', checkIfPending);
  window.addEventListener('online', checkIfPending);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') checkIfPending();
  });
}
