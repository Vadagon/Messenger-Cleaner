import { watchInstagramHeaders, sessionStatus } from '../lib/session.js';
import { activeConversation, resolveConversation, scanConversation } from '../lib/instagram.js';
import { getInstagramTab, unsendMessage } from '../lib/unsend.js';

watchInstagramHeaders();
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
chrome.runtime.onInstalled.addListener(async () => {
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  await chrome.sidePanel.setOptions({ path: 'src/panel/home.html', enabled: true });
  await getLicenseKey();
});

let scanControl = { stop: false };
let deleteControl = { stop: false };
let currentJob = null;

const emit = (message) => chrome.runtime.sendMessage(message).catch(() => {});
const saveJob = async () => currentJob
  ? chrome.storage.session.set({ cleanerJob: currentJob })
  : chrome.storage.session.remove('cleanerJob');

async function setJob(job) {
  currentJob = job;
  await saveJob();
  emit({ type: 'job', job });
}

async function loadJob() {
  const stored = await chrome.storage.session.get('cleanerJob');
  currentJob = stored.cleanerJob || null;
  if (currentJob?.status === 'running') {
    currentJob.status = 'interrupted';
    await saveJob();
  }
}
const ready = loadJob();

// Keep an open panel in sync when the user switches conversations without
// requiring the panel itself to be reopened.
let tabChangeSequence = 0;
async function announceTabChange() {
  const sequence = ++tabChangeSequence;
  try {
    const conversation = await activeConversation();
    // Several Chrome tab events can arrive together. Only publish the result
    // from the newest event so a slower, stale lookup cannot restore an old DM.
    if (sequence === tabChangeSequence) emit({ type: 'conversationChanged', conversation });
  } catch (_) {}
}
chrome.tabs.onActivated.addListener(announceTabChange);
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (!changeInfo.url && changeInfo.status !== 'complete') return;
  const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (activeTab?.id === tabId && tab.active) announceTabChange();
});
// Instagram changes routes with the History API, which can happen without a
// traditional page load. This event makes in-app navigation update the panel
// at the moment the URL changes.
chrome.webNavigation.onHistoryStateUpdated.addListener(details => {
  if (details.frameId === 0) announceTabChange();
}, { url: [{ hostEquals: 'www.instagram.com' }] });
chrome.windows.onFocusChanged.addListener(windowId => {
  if (windowId !== chrome.windows.WINDOW_ID_NONE) announceTabChange();
});

const INSTAGRAM_REQUESTS = new Set(['status', 'jobClear', 'reloadInstagram', 'scanStop', 'deleteStop', 'scan', 'delete']);
chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  if (!message?.type || !INSTAGRAM_REQUESTS.has(message.type)) return false;
  route(message).then(respond).catch(error => respond({ error: error.message }));
  return true;
});

async function route(message) {
  await ready;
  if (message.type === 'status') return { ...(await sessionStatus()), conversation: await activeConversation(), job: currentJob };
  if (message.type === 'jobClear') { await setJob(null); return { ok: true }; }
  if (message.type === 'reloadInstagram') {
    const tabId = await getInstagramTab();
    if (!tabId) return { error: 'Open Instagram first.' };
    await chrome.tabs.reload(tabId);
    return { ok: true };
  }
  if (message.type === 'scanStop') { scanControl.stop = true; return { ok: true }; }
  if (message.type === 'deleteStop') { deleteControl.stop = true; return { ok: true }; }
  if (message.type === 'scan') return runScan();
  if (message.type === 'delete') return runDelete(message);
  return { error: 'Unknown request.' };
}

async function runScan() {
  if (currentJob?.status === 'running') return { error: 'Another task is already running.' };
  const status = await sessionStatus();
  if (!status.loggedIn) return { error: 'Sign in to Instagram first.' };
  if (!status.headersReady) return { error: 'Instagram is not ready yet. Reload the Instagram tab and try again.' };
  const conversation = await activeConversation();
  if (!conversation) return { error: 'Open an Instagram DM conversation first.' };
  scanControl = { stop: false };
  await setJob({ type: 'scan', status: 'running', rawId: conversation.rawId, tabId: conversation.tabId,
    windowId: conversation.windowId, progress: { pages: 0, total: 0, mine: 0 } });
  const resolved = await resolveConversation(conversation.rawId);
  if (resolved.error) { await setJob({ ...currentJob, status: 'error', error: resolved.error }); return resolved; }
  currentJob = { ...currentJob, ...resolved };
  await saveJob();
  emit({ type: 'scanProgress', phase: 'resolved', ...resolved });
  const result = await scanConversation(resolved.threadId, {
    stopped: () => scanControl.stop
  }, async progress => {
    currentJob.progress = progress;
    await saveJob();
    emit({ type: 'scanProgress', phase: 'scanning', ...progress });
  });
  const statusName = result.error ? 'error' : result.stopped ? 'stopped' : 'done';
  await setJob({ ...currentJob, status: statusName, result, error: result.error || null });
  return { ...result, ...resolved, rawId: conversation.rawId };
}

const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const jitter = base => base * .8 + Math.random() * base * .4;
async function controlledWait(ms, stopped) {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (stopped()) return false;
    await wait(Math.min(100, ms - (Date.now() - started)));
  }
  return true;
}

async function runDelete({ threadId, messages, oldestFirst = false }) {
  if (currentJob?.status === 'running') return { error: 'Another task is already running.' };
  if (!threadId || !Array.isArray(messages) || !messages.length) return { error: 'There are no messages to delete.' };
  deleteControl = { stop: false };
  const scan = currentJob?.type === 'scan'
    ? currentJob
    : (currentJob?.type === 'delete' && currentJob.parentScan ? currentJob.parentScan : null);
  const visibleConversation = await activeConversation();
  if (!scan?.rawId || visibleConversation?.rawId !== scan.rawId) {
    return { error: 'Bring the scanned Instagram conversation tab to the front before deleting.' };
  }
  const parentScan = scan ? {
    threadId: scan.threadId, rawId: scan.rawId, tabId: scan.tabId, windowId: scan.windowId,
    label: scan.label, group: scan.group,
    users: scan.users || [], result: scan.result || null
  } : null;
  const jobId = crypto.randomUUID();
  const queue = oldestFirst ? [...messages].reverse() : [...messages];
  await setJob({ type: 'delete', jobId, status: 'running', threadId, rawId: scan?.rawId || null,
    tabId: scan?.tabId || null, windowId: scan?.windowId || null,
    label: scan?.label || '', group: Boolean(scan?.group), users: scan?.users || [],
    messages: queue, parentScan, oldestFirst,
    progress: { current: 0, total: messages.length, deleted: 0, failed: 0 } });
  let deleted = 0, failed = 0, delay = 3500;
  const startedAt = Date.now();
  const deletedItemIds = [];
  let tabId = await getInstagramTab(scan?.tabId || null);
  async function waitForInstagram(maxMs = 120000) {
    const started = Date.now();
    let announced = false;
    while (Date.now() - started < maxMs && !deleteControl.stop) {
      const found = await getInstagramTab(scan?.tabId || null);
      if (found) return found;
      if (!announced) {
        announced = true;
        emit({ type: 'deleteProgress', needsTab: true, ...currentJob.progress });
      }
      await controlledWait(1000, () => deleteControl.stop);
    }
    return null;
  }
  if (!tabId) tabId = await waitForInstagram();
  if (!tabId) {
    const error = 'Keep an Instagram tab open while deleting.';
    const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
    await setJob({ ...currentJob, status: 'stopped', error, result: { total: queue.length, deleted, failed, deletedItemIds, elapsedSec } });
    return { error, deleted, failed, deletedItemIds, elapsedSec };
  }
  for (let index = 0; index < queue.length; index++) {
    if (deleteControl.stop) break;
    const quota = await reserveMeteredAction();
    if (!quota.allowed) {
      const progress = { current: index, total: queue.length, deleted, failed };
      const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
      await setJob({ ...currentJob, status: 'limit', result: { ...progress, deletedItemIds, elapsedSec }, error: 'Daily free limit reached.' });
      emit({ type: 'deleteProgress', limitReached: true, ...progress });
      return { limitReached: true, ...progress, deletedItemIds, elapsedSec };
    }
    let response;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (!queue[index].messageId) {
        response = { deleted: false, reason: 'This message has no unsend identifier.' };
        break;
      }
      response = await unsendMessage(threadId, queue[index].messageId, tabId);
      if (response.needsTab) {
        tabId = await waitForInstagram();
        if (tabId) continue;
      }
      if (!response.rateLimited) break;
      delay = Math.min(delay + 1500, 15000);
      emit({ type: 'deleteProgress', cooldown: true, current: index, total: queue.length, deleted, failed });
      if (!(await controlledWait(Math.min(15000 * (attempt + 1), 60000), () => deleteControl.stop))) break;
    }
    if (deleteControl.stop) {
      await releaseMeteredAction(quota.reservationId);
      break;
    }
    if (response?.rateLimited) {
      await releaseMeteredAction(quota.reservationId);
      const progress = { current: index, total: queue.length, deleted, failed };
      const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
      await setJob({ ...currentJob, status: 'rate-limited', result: { ...progress, deletedItemIds, elapsedSec }, error: 'Instagram temporarily limited this action. Wait before continuing.' });
      return { rateLimited: true, ...progress, deletedItemIds, elapsedSec };
    }
    if (response?.deleted) {
      deleted++;
      deletedItemIds.push(queue[index].itemId);
    } else {
      await releaseMeteredAction(quota.reservationId);
      failed++;
    }
    const progress = { current: index + 1, total: queue.length, deleted, failed };
    currentJob.progress = progress;
    await saveJob();
    emit({ type: 'deleteProgress', ...progress });
    if (index < queue.length - 1 && !deleteControl.stop) {
      await controlledWait(jitter(delay), () => deleteControl.stop);
    }
  }
  const result = { total: queue.length, deleted, failed, deletedItemIds, elapsedSec: Math.round((Date.now() - startedAt) / 1000) };
  await setJob({ ...currentJob, status: deleteControl.stop ? 'stopped' : 'done', result });
  return { ...result, jobId, stopped: deleteControl.stop, done: !deleteControl.stop };
}

// Shared CleanMySocial access, daily quota, Facebook messaging, and panel routing.
const PURCHASE_URL = 'https://cleanmysocial.verblike.com/';
// Identify this extension specifically, so the server can tell which tool is
// asking. Asking as 'cleanmysocial' means any purchase unlocks everything.
const LICENSE_API = 'https://cleanmysocial.verblike.com/api/license?extension=facebook-instagram-cleaner&key=';
const LICENSE_KEY_STORAGE = 'verblike_license_key';
const DAILY_USAGE_STORAGE = 'fb_ig_cleaner_daily_usage';
const LICENSE_CACHE_STORAGE = 'fb_ig_cleaner_license_cache';
const REVIEW_EXTENSION_ID = 'cboolboidgkagffpalhlojepcghkkfej';
const DAILY_LIMIT = 10;
const LICENSE_CACHE_TTL = 5 * 60 * 1000;
let usageQueue = Promise.resolve();
const meteredReservations = new Map();

function createLicenseKey() {
  return crypto.randomUUID?.() || `k-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function getLicenseKey() {
  const stored = await chrome.storage.sync.get(LICENSE_KEY_STORAGE);
  if (stored[LICENSE_KEY_STORAGE]) return stored[LICENSE_KEY_STORAGE];
  const key = createLicenseKey();
  await chrome.storage.sync.set({ [LICENSE_KEY_STORAGE]: key });
  return key;
}

async function setLicenseKey(key) {
  const cleaned = String(key || '').trim();
  if (!cleaned) return getLicenseKey();
  await chrome.storage.sync.set({ [LICENSE_KEY_STORAGE]: cleaned });
  await chrome.storage.local.remove(LICENSE_CACHE_STORAGE);
  return cleaned;
}

function localDateKey() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

async function getDailyUsage() {
  const today = localDateKey();
  const stored = await chrome.storage.local.get(DAILY_USAGE_STORAGE);
  const usage = stored[DAILY_USAGE_STORAGE];
  if (usage?.date === today && Number.isFinite(usage.count)) {
    return { date: today, count: Math.max(0, Math.min(DAILY_LIMIT, usage.count)) };
  }
  const fresh = { date: today, count: 0 };
  await chrome.storage.local.set({ [DAILY_USAGE_STORAGE]: fresh });
  return fresh;
}

async function checkLicense({ force = false, key: suppliedKey } = {}) {
  const key = suppliedKey ? await setLicenseKey(suppliedKey) : await getLicenseKey();
  const stored = await chrome.storage.local.get(LICENSE_CACHE_STORAGE);
  const cache = stored[LICENSE_CACHE_STORAGE];
  if (!force && cache?.key === key && Date.now() - cache.checkedAt < LICENSE_CACHE_TTL) {
    return { active: Boolean(cache.active), key };
  }
  try {
    const response = await fetch(`${LICENSE_API}${encodeURIComponent(key)}`, { cache: 'no-store' });
    if (!response.ok) throw new Error(`License server returned ${response.status}`);
    const body = await response.json();
    const active = Boolean(body?.result || body?.active);
    await chrome.storage.local.set({ [LICENSE_CACHE_STORAGE]: { key, active, checkedAt: Date.now() } });
    return { active, key };
  } catch (error) {
    return { active: Boolean(cache?.key === key && cache.active), key, error: error.message };
  }
}

async function getAccessState(options = {}) {
  const [license, usage] = await Promise.all([checkLicense(options), getDailyUsage()]);
  return {
    unlimited: license.active,
    licenseKey: license.key,
    used: usage.count,
    limit: DAILY_LIMIT,
    remaining: license.active ? null : Math.max(0, DAILY_LIMIT - usage.count),
    date: usage.date,
    licenseError: license.error || ''
  };
}

function broadcastAccessState(access) {
  chrome.runtime.sendMessage({ type: 'ACCESS_STATE_CHANGED', access }).catch(() => {});
}

function reserveMeteredAction() {
  const task = usageQueue.then(async () => {
    const access = await getAccessState();
    if (access.unlimited) return { allowed: true, access, reservationId: null };
    if (access.used >= DAILY_LIMIT) return { allowed: false, access };
    const usage = { date: localDateKey(), count: access.used + 1 };
    await chrome.storage.local.set({ [DAILY_USAGE_STORAGE]: usage });
    const reservationId = crypto.randomUUID?.() || `r-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    meteredReservations.set(reservationId, { date: usage.date });
    const next = { ...access, used: usage.count, remaining: DAILY_LIMIT - usage.count, date: usage.date };
    broadcastAccessState(next);
    return { allowed: true, access: next, reservationId };
  });
  usageQueue = task.catch(() => {});
  return task;
}

function releaseMeteredAction(reservationId) {
  if (!reservationId) return Promise.resolve({ released: false });
  const task = usageQueue.then(async () => {
    const reservation = meteredReservations.get(reservationId);
    if (!reservation) return { released: false };
    meteredReservations.delete(reservationId);
    const usage = await getDailyUsage();
    if (usage.date !== reservation.date) return { released: false };
    const nextUsage = { ...usage, count: Math.max(0, usage.count - 1) };
    await chrome.storage.local.set({ [DAILY_USAGE_STORAGE]: nextUsage });
    const access = await getAccessState();
    broadcastAccessState(access);
    return { released: true, access };
  });
  usageQueue = task.catch(() => {});
  return task;
}

// Backward-compatible name for any older content script still loaded in a tab.
const recordMeteredAction = reserveMeteredAction;

function platformForUrl(url = '') {
  try {
    const parsed = new URL(url);
    if (parsed.hostname === 'www.instagram.com') return 'instagram';
    const facebookHosts = ['www.facebook.com', 'web.facebook.com', 'm.facebook.com'];
    if ((facebookHosts.includes(parsed.hostname) && parsed.pathname.startsWith('/messages')) || parsed.hostname === 'www.messenger.com') {
      return 'facebook';
    }
  } catch {}
  return 'home';
}

async function activeTab(windowId) {
  const query = { active: true };
  if (Number.isInteger(windowId)) query.windowId = windowId;
  else query.lastFocusedWindow = true;
  const [tab] = await chrome.tabs.query(query);
  return tab || null;
}

function publishActiveTab(tab, reason) {
  if (!tab?.id) return;
  const platform = platformForUrl(tab.url);
  chrome.runtime.sendMessage({
    type: 'ACTIVE_TAB_CHANGED', reason,
    tab: { id: tab.id, windowId: tab.windowId, active: tab.active, title: tab.title || '', url: tab.url || '', status: tab.status || '', platform, supported: platform !== 'home' }
  }).catch(() => {});
}

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab) publishActiveTab(tab, 'activated');
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!changeInfo.url && changeInfo.status !== 'complete') return;
  if (tab.active) publishActiveTab(tab, changeInfo.url ? 'navigated' : 'updated');
});

chrome.webNavigation.onHistoryStateUpdated.addListener(details => {
  if (details.frameId !== 0) return;
  chrome.tabs.get(details.tabId).then(tab => {
    if (tab.active) publishActiveTab(tab, 'history-state');
  }).catch(() => {});
});

// A newly opened Instagram/Facebook tab can commit its first URL before the
// normal tabs.onUpdated lifecycle has settled. Announce the first real page so
// the one global side panel immediately renders the active platform workflow.
chrome.webNavigation.onCommitted.addListener(details => {
  if (details.frameId !== 0) return;
  chrome.tabs.get(details.tabId).then(tab => {
    if (tab.active) publishActiveTab(tab, 'committed');
  }).catch(() => {});
});

chrome.windows.onFocusChanged.addListener(async windowId => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  const tab = await activeTab(windowId);
  if (tab) publishActiveTab(tab, 'window-focused');
});

chrome.runtime.onStartup.addListener(async () => {
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  await chrome.sidePanel.setOptions({ path: 'src/panel/home.html', enabled: true }).catch(() => {});
});

// Chrome 142+ exposes close events. During migration from older versions that
// created one panel instance per tab, closing any retained instance should also
// close the other instances in that window so none can reappear on tab return.
let closingAllPanels = false;
if (chrome.sidePanel.onClosed && chrome.sidePanel.close) {
  chrome.sidePanel.onClosed.addListener(async ({ windowId }) => {
    if (closingAllPanels) return;
    closingAllPanels = true;
    try {
      await chrome.sidePanel.close({ windowId }).catch(() => {});
      const tabs = await chrome.tabs.query({ windowId });
      await Promise.all(tabs.map(tab => chrome.sidePanel.close({ tabId: tab.id }).catch(() => {})));
    } finally {
      closingAllPanels = false;
    }
  });
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (!message?.type) return false;
  if (message.type === 'GET_ACTIVE_TAB') {
    activeTab().then(tab => {
      const platform = platformForUrl(tab?.url);
      respond({ tab: tab ? { id: tab.id, windowId: tab.windowId, active: tab.active, title: tab.title || '', url: tab.url || '', status: tab.status || '', platform, supported: platform !== 'home' } : null });
    }).catch(error => respond({ error: error.message }));
    return true;
  }
  if (message.type === 'OPEN_PLATFORM') {
    const url = message.platform === 'instagram' ? 'https://www.instagram.com/direct/inbox/' : 'https://www.facebook.com/messages/';
    chrome.tabs.create({ url, active: true }).then(async tab => {
      // Keep one global side-panel instance for the window. Tab-specific panels
      // retain independent open/closed state and can reappear when revisiting a
      // tab, even after the user closed a different instance.
      if (chrome.sidePanel.open) await chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
      publishActiveTab({ ...tab, url, active: true }, 'platform-opened');
      respond({ ok: true, tabId: tab.id });
    }).catch(error => respond({ ok: false, error: error.message }));
    return true;
  }
  if (message.type === 'OPEN_MESSENGER') {
    chrome.tabs.create({ url: 'https://www.facebook.com/messages/' }).then(tab => respond({ ok: true, tabId: tab.id })).catch(error => respond({ ok: false, error: error.message }));
    return true;
  }
  if (message.type === 'GET_ACCESS_STATE') {
    getAccessState().then(access => respond({ ok: true, access })).catch(error => respond({ ok: false, error: error.message }));
    return true;
  }
  if (message.type === 'CHECK_LICENSE') {
    getAccessState({ force: true, key: message.licenseKey }).then(access => {
      broadcastAccessState(access); respond({ ok: true, access });
    }).catch(error => respond({ ok: false, error: error.message }));
    return true;
  }
  if (message.type === 'RECORD_METERED_ACTION') {
    recordMeteredAction().then(result => respond({ ok: true, ...result })).catch(error => respond({ ok: false, error: error.message }));
    return true;
  }
  if (message.type === 'RESERVE_METERED_ACTION') {
    reserveMeteredAction().then(result => respond({ ok: true, ...result })).catch(error => respond({ ok: false, error: error.message }));
    return true;
  }
  if (message.type === 'RELEASE_METERED_ACTION') {
    releaseMeteredAction(message.reservationId).then(result => respond({ ok: true, ...result })).catch(error => respond({ ok: false, error: error.message }));
    return true;
  }
  if (message.type === 'OPEN_PURCHASE') {
    getLicenseKey().then(key => {
      const url = new URL(PURCHASE_URL); url.searchParams.set('lk', key); return chrome.tabs.create({ url: url.toString() });
    }).then(tab => respond({ ok: true, tabId: tab.id })).catch(error => respond({ ok: false, error: error.message }));
    return true;
  }
  if (message.type === 'OPEN_REVIEW') {
    chrome.tabs.create({ url: `https://chromewebstore.google.com/detail/${REVIEW_EXTENSION_ID}/reviews` })
      .then(tab => respond({ ok: true, tabId: tab.id })).catch(error => respond({ ok: false, error: error.message }));
    return true;
  }
  if ((message.type === 'PAGE_STATE' || message.type === 'OPERATION_STATE') && sender.tab?.id) {
    chrome.runtime.sendMessage({ ...message, tabId: sender.tab.id }).catch(() => {});
  }
  return false;
});

chrome.sidePanel.setOptions({ path: 'src/panel/home.html', enabled: true }).catch(() => {});
