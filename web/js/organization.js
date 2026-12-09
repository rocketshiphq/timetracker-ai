// Organization values the server writes into the page shell (docs/organization-configuration.md).
function meta(name) {
  return globalThis.document?.querySelector?.(`meta[name="${name}"]`)?.content || '';
}

export function organizationName() { return meta('tt-organization-name'); }
export function portalName() { return meta('tt-portal-name'); }

/** Absolute https link to the organization's leave page, or '' when none is configured. */
export function leaveUrl() {
  const value = meta('tt-leave-url');
  try { return new URL(value).protocol === 'https:' ? value : ''; } catch { return ''; }
}

/** "a verified Example Co email" or "a verified company email". */
export function companyEmailPhrase() {
  const name = organizationName();
  return name ? `a verified ${name} email` : 'a verified company email';
}
