import { assembleInstagramHeaders, readInstagramRequestContext } from './session.js';

const ORIGIN = 'https://www.instagram.com';
const SKIP_TYPES = new Set(['video_call_event', 'voice_call_event']);

async function queryInstagram(routePath) {
  const response = await fetch(ORIGIN + routePath, {
    credentials: 'include',
    headers: assembleInstagramHeaders(await readInstagramRequestContext())
  });
  const text = await response.text();
  let data = null;
  try { data = JSON.parse(text); } catch (_) {}
  const contentType = response.headers.get('content-type') || '';
  const loggedOut = !data && (contentType.includes('text/html') || text.trimStart().startsWith('<'));
  return { ok: response.ok && !loggedOut, status: response.status, data, loggedOut };
}

export async function detectVisibleInstagramThread() {
  // Deliberately inspect only the visible tab in the last-focused Chrome window.
  // Falling back to "any Instagram tab" is dangerous when several conversations
  // are open because the panel could scan a different DM than the one on screen.
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const tab = tabs[0];
  const match = (tab?.url || '').match(/^https:\/\/www\.instagram\.com\/direct\/t\/([^/?#]+)/);
  return match ? { rawId: match[1], tabId: tab.id, windowId: tab.windowId, url: tab.url } : null;
}

function threadMatchesRoute(candidateThread, routeToken) {
  const ids = [candidateThread.thread_id, candidateThread.thread_v2_id, candidateThread.thread_v2_legacy_id, candidateThread.thread_messenger_id];
  if (ids.some(id => String(id) === String(routeToken))) return true;
  return (candidateThread.users || []).some(user => [
    user.pk, user.pk_id, user.fbid_v2, user.interop_messaging_user_fbid, user.id
  ].some(id => String(id) === String(routeToken)));
}

export async function lookupInstagramThread(routeToken) {
  for (const filter of ['', 'general']) {
    let cursor = null;
    for (let page = 0; page < 20; page++) {
      const query = new URLSearchParams({ limit: '50' });
      if (filter) query.set('selected_filter', filter);
      if (cursor) query.set('cursor', cursor);
      const result = await queryInstagram(`/api/v1/direct_v2/inbox/?${query}`);
      if (result.loggedOut) return { error: 'Your Instagram session expired.' };
      if (!result.ok || !result.data) return { error: `Could not load the inbox (${result.status}).` };
      const inbox = result.data.inbox || {};
      const thread = (inbox.threads || []).find(item => threadMatchesRoute(item, routeToken));
      if (thread) {
        const users = (thread.users || []).map(user => ({
          username: user.username || '', fullName: user.full_name || '', avatar: user.profile_pic_url || ''
        }));
        const group = Boolean(thread.is_group || users.length > 1);
        const label = group
          ? (thread.thread_title || users.map(user => `@${user.username}`).join(', ') || 'Group conversation')
          : (users[0]?.username ? `@${users[0].username}` : 'Conversation');
        return { threadId: String(thread.thread_id), label, group, users };
      }
      if (!inbox.has_older || !inbox.oldest_cursor) break;
      cursor = inbox.oldest_cursor;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
  return { error: 'This conversation was not found in your inbox.' };
}

export async function traverseInstagramHistory(conversationKey, abortSignal, reportCursor, consumePage) {
  let cursor = null;
  let pages = 0;
  let total = 0;
  let sentByMe = 0;
  let calls = 0;
  const messages = [];
  do {
    if (abortSignal.stopped()) return { stopped: true, pages, total, sentByMe, calls, messages };
    const query = new URLSearchParams({ limit: '20' });
    if (cursor) { query.set('cursor', cursor); query.set('direction', 'older'); }
    const result = await queryInstagram(`/api/v1/direct_v2/threads/${conversationKey}/?${query}`);
    if (result.loggedOut) return { error: 'Your Instagram session expired.', pages, total, messages };
    if (!result.ok || !result.data) return { error: `Scanning failed on page ${pages + 1} (${result.status}).`, pages, total, messages };
    const thread = result.data.thread || {};
    const items = thread.items || [];
    pages++;
    total += items.length;
    const pageMessages = [];
    for (const item of items) {
      if (item.is_sent_by_viewer) {
        sentByMe++;
        if (SKIP_TYPES.has(item.item_type)) {
          calls++;
        } else {
          const message = {
            itemId: String(item.item_id), messageId: item.message_id || null,
            type: item.item_type || 'unknown', timestamp: Number(item.timestamp) || 0
          };
          messages.push(message);
          pageMessages.push(message);
        }
      }
    }
    reportCursor({ pages, total, mine: messages.length, sentByMe, calls });
    if (consumePage && pageMessages.length) {
      // Instagram returns each page newest first. Sorting makes that contract
      // explicit for the streaming delete path even if the API changes order.
      pageMessages.sort((a, b) => b.timestamp - a.timestamp);
      const pageResult = await consumePage(pageMessages, { pages, total, mine: messages.length, sentByMe, calls });
      if (pageResult?.stop) return { stopped: true, pages, total, sentByMe, calls, messages, ...pageResult };
    }
    if (!thread.has_older || !thread.oldest_cursor) break;
    cursor = thread.oldest_cursor;
    await new Promise(resolve => setTimeout(resolve, 800));
  } while (pages < 5000);
  return { done: true, pages, total, sentByMe, calls, messages };
}
