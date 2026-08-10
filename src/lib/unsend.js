import { readInstagramRequestContext } from './session.js';

const DOCUMENT_ID = '26948700068153789';
const FRIENDLY_NAME = 'IGDMessageUnsendDialogOffMsysMutation';

function unsendInsideInstagram({ threadId, messageId, documentId, friendlyName, appId, csrfFallback }) {
  const cookie = (name) => {
    const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
    return match ? decodeURIComponent(match[1]) : null;
  };
  const scriptToken = (patterns) => {
    for (const script of document.querySelectorAll('script:not([src])')) {
      for (const pattern of patterns) {
        const match = (script.textContent || '').match(pattern);
        if (match) return match[1];
      }
    }
    return null;
  };
  let dtsg = null;
  try {
    if (typeof window.require === 'function') {
      const value = window.require('DTSGInitData') || window.require('DTSGInitialData');
      dtsg = value?.token || null;
    }
  } catch (_) {}
  dtsg ||= scriptToken([/"DTSGInitData",\[\],\{"token":"([^"]+)"/, /"DTSGInitialData",\[\],\{"token":"([^"]+)"/]);
  const csrf = cookie('csrftoken') || csrfFallback;
  if (!dtsg || !csrf) return Promise.resolve({ deleted: false, reason: !dtsg ? 'missing-page-token' : 'missing-csrf' });
  const lsd = document.querySelector('meta[name="lsd"]')?.content || scriptToken([/"LSD",\[\],\{"token":"([^"]+)"/]);
  const actor = scriptToken([/"actorID"\s*:\s*"(\d+)"/, /"viewer_igid"\s*:\s*"(\d+)"/]);
  let sum = 0;
  for (const char of dtsg) sum += char.charCodeAt(0);
  const body = new URLSearchParams({
    __d: 'www', __user: '0', __a: '1', __comet_req: '7', fb_dtsg: dtsg,
    jazoest: `2${sum}`, fb_api_caller_class: 'RelayModern',
    fb_api_req_friendly_name: friendlyName, server_timestamps: 'true',
    variables: JSON.stringify({ message_id: messageId, send_data: { thread_id: threadId } }),
    doc_id: documentId
  });
  if (lsd) body.set('lsd', lsd);
  if (actor) body.set('av', actor);
  const headers = { 'content-type': 'application/x-www-form-urlencoded', 'x-csrftoken': csrf, 'x-fb-friendly-name': friendlyName };
  if (appId) headers['x-ig-app-id'] = appId;
  if (lsd) headers['x-fb-lsd'] = lsd;
  return fetch('https://www.instagram.com/api/graphql', { method: 'POST', credentials: 'include', headers, body: body.toString() })
    .then(async response => {
      const text = await response.text();
      let data = null;
      try { data = JSON.parse(text.replace(/^for\s*\(;;\);/, '')); } catch (_) {}
      return { status: response.status, deleted: data?.data?.direct_unsend_message === true, body: text.slice(0, 400) };
    })
    .catch(error => ({ status: 0, deleted: false, reason: error.message }));
}

export async function locateInstagramWorkspaceTab(preferredTabId = null) {
  if (preferredTabId != null) {
    try {
      const preferred = await chrome.tabs.get(preferredTabId);
      if ((preferred.url || '').startsWith('https://www.instagram.com/')) return preferred.id;
    } catch (_) {}
  }
  const active = await chrome.tabs.query({ active: true, lastFocusedWindow: true, url: 'https://www.instagram.com/*' });
  if (active[0]) return active[0].id;
  const any = await chrome.tabs.query({ url: 'https://www.instagram.com/*' });
  return any[0]?.id || null;
}

export async function retractInstagramMessage(threadId, messageId, tabId) {
  const captured = await readInstagramRequestContext();
  try {
    const result = await chrome.scripting.executeScript({
      target: { tabId }, world: 'MAIN', func: unsendInsideInstagram,
      args: [{ threadId, messageId, documentId: DOCUMENT_ID, friendlyName: FRIENDLY_NAME,
        appId: captured['x-ig-app-id'] || null, csrfFallback: captured['x-csrftoken'] || null }]
    });
    const value = result[0]?.result || { deleted: false, reason: 'no-result' };
    const body = value.body || '';
    return { ...value, rateLimited: value.status === 429 || /action_blocked|feedback_required|rate.?limit/i.test(body) };
  } catch (error) {
    return { deleted: false, needsTab: true, reason: error.message };
  }
}
