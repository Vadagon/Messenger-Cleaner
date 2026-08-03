const KEY = 'instagram-cleaner-request-headers';
// Instagram's public web-client application id. Captured values always win,
// but this fallback lets the extension work before IG happens to issue an XHR.
const WEB_APP_ID = '936619743392459';
const WANTED = new Set([
  'x-ig-app-id', 'x-asbd-id', 'x-csrftoken', 'x-ig-www-claim',
  'x-instagram-ajax', 'x-fb-lsd'
]);

export function watchInstagramHeaders() {
  chrome.webRequest.onBeforeSendHeaders.addListener(async ({ requestHeaders = [] }) => {
    const previous = await getInstagramHeaders();
    let changed = false;
    for (const header of requestHeaders) {
      const name = header.name.toLowerCase();
      if (WANTED.has(name) && header.value) {
        previous[name] = header.value;
        changed = true;
      }
    }
    if (changed) await chrome.storage.session.set({ [KEY]: previous });
  }, {
    urls: ['https://www.instagram.com/api/*', 'https://www.instagram.com/graphql/*']
  }, ['requestHeaders', 'extraHeaders']);
}

export async function getInstagramHeaders() {
  const value = await chrome.storage.session.get(KEY);
  return { 'x-ig-app-id': WEB_APP_ID, ...(value[KEY] || {}) };
}

export async function sessionStatus() {
  const [session, user, headers] = await Promise.all([
    chrome.cookies.get({ url: 'https://www.instagram.com', name: 'sessionid' }),
    chrome.cookies.get({ url: 'https://www.instagram.com', name: 'ds_user_id' }),
    getInstagramHeaders()
  ]);
  return {
    loggedIn: Boolean(session?.value && user?.value),
    userId: user?.value || null,
    headersReady: Boolean(headers['x-ig-app-id'])
  };
}

export function fetchHeaders(captured) {
  const headers = { Accept: '*/*' };
  for (const [name, value] of Object.entries(captured)) headers[name] = value;
  return headers;
}
