import { post } from '../api.js';
import { state } from '../state.js';
import { copyText, h } from '../ui.js';

export function mount(el, { query }) {
  const platform = query.get('platform');
  const challenge = query.get('challenge');
  const name = { mac: 'Mac', windows: 'Windows' }[platform];
  let supported = ['mac', 'windows'].includes(platform);
  let hint = 'Start sign-in from the Time Tracker app.';
  const content = h('section.card', h('h1', 'Sign in to Time Tracker'));
  el.replaceChildren(content);
  if (!supported || !/^[A-Za-z0-9_-]{43}$/.test(challenge || '')) {
    content.append(h('p', hint));
    return;
  }

  const user = state.session.user;
  const status = h('p', { role: 'status' });
  const approve = h('button.btn.btn-primary', { type: 'button', onclick: async () => {
    approve.disabled = true;
    try {
      const { code } = await post('/tt/v1/desktop/authorize', { platform, challenge, user_id: user.id });
      const callback = `timetracker://work-sign-in?${new URLSearchParams({ code, challenge })}`;
      status.replaceChildren('Opening Time Tracker… If your browser asks, allow it to open the app. If nothing happens, click Open Time Tracker within three minutes.');
      approve.replaceWith(h('a.btn.btn-primary', {
        href: callback,
        onclick: () => {
          status.replaceChildren('If Time Tracker did not open, click Open Time Tracker again and accept the browser prompt. After three minutes, start a new sign-in from the app.');
        },
      }, 'Open Time Tracker'));
      if (platform === 'windows' && query.get('manual_code') === '1') {
        content.append(h('details',
          h('summary', 'Use a one-time code instead'),
          h('p', 'In Time Tracker for Windows 1.3.1 or later, return to the window where you started sign-in. Choose Use a one-time code and paste this code within three minutes of approval.'),
          h('label', 'One-time code', h('input', { type: 'text', readonly: true, value: code, spellcheck: 'false' })),
          h('button.btn', { type: 'button', onclick: () => copyText(code) }, 'Copy code')));
      }
      try {
        window.location.assign(callback);
      } catch {
        status.replaceChildren('Click Open Time Tracker within three minutes to finish signing in.');
      }
    } catch (error) {
      status.textContent = error.message;
      approve.disabled = false;
    }
  } }, 'Approve sign-in');

  content.append(h('p', `Continue on ${name} as ${user.email}.`));
  content.append(h('p', 'Approve only if you started sign-in from the Time Tracker app on this device.'), approve, status);
}
