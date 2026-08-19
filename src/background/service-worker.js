import { captureInstagramRequestContext, inspectInstagramSession } from '../lib/session.js';
import { detectVisibleInstagramThread, lookupInstagramThread, traverseInstagramHistory } from '../lib/instagram.js';
import { locateInstagramWorkspaceTab, retractInstagramMessage } from '../lib/unsend.js';

captureInstagramRequestContext();
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
chrome.runtime.onInstalled.addListener(async () => {
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  await chrome.sidePanel.setOptions({ path: 'src/panel/home.html', enabled: true });
  await resolveLicenseIdentity();
});

let scanControl = { stop: false };
let deleteControl = { stop: false };
let currentJob = null;
const SESSION_JOB_KEY = 'cms.instagram.activeJob';
const LEGACY_SESSION_JOB_KEY = 'cleanerJob';

const broadcastExtensionEvent = (message) => chrome.runtime.sendMessage(message).catch(() => {});
const persistInstagramJob = async () => currentJob
  ? chrome.storage.session.set({ [SESSION_JOB_KEY]: currentJob })
  : chrome.storage.session.remove([SESSION_JOB_KEY, LEGACY_SESSION_JOB_KEY]);

async function commitInstagramJob(job) {
  currentJob = job;
  await persistInstagramJob();
  broadcastExtensionEvent({ type: 'cms.instagram.job.changed', job });
}

async function hydrateInstagramJob() {
  const stored = await chrome.storage.session.get([SESSION_JOB_KEY, LEGACY_SESSION_JOB_KEY]);
  currentJob = stored[SESSION_JOB_KEY] || stored[LEGACY_SESSION_JOB_KEY] || null;
  if (currentJob?.type === 'scan') currentJob.type = 'ig-inventory-pass';
  if (currentJob?.type === 'delete') currentJob.type = 'ig-purge-pass';
  if (!stored[SESSION_JOB_KEY] && currentJob) {
    await chrome.storage.session.set({ [SESSION_JOB_KEY]: currentJob });
    await chrome.storage.session.remove(LEGACY_SESSION_JOB_KEY);
  }
  if (currentJob?.status === 'running') {
    currentJob.status = 'interrupted';
    await persistInstagramJob();
  }
}
const ready = hydrateInstagramJob();

const LEGACY_COMMAND_CODES = {
  status: 'cms.instagram.session.read',
  jobClear: 'cms.instagram.job.clear',
  reloadInstagram: 'cms.instagram.tab.reload',
  scanStop: 'cms.instagram.inventory.stop',
  deleteStop: 'cms.instagram.purge.stop',
  scan: 'ig-inventory-pass',
  delete: 'ig-purge-pass',
  scanDelete: 'cms.instagram.purge.streaming.start',
  GET_ACTIVE_TAB: 'cms.context.active.read',
  OPEN_PLATFORM: 'cms.navigation.platform.open',
  OPEN_MESSENGER: 'cms.navigation.messenger.open',
  GET_ACCESS_STATE: 'cms.entitlement.state.read',
  CHECK_LICENSE: 'cms.entitlement.license.verify',
  RECORD_METERED_ACTION: 'cms.entitlement.usage.record',
  RESERVE_METERED_ACTION: 'cms.entitlement.usage.reserve',
  RELEASE_METERED_ACTION: 'cms.entitlement.usage.release',
  OPEN_PURCHASE: 'cms.commerce.checkout.open',
  OPEN_REVIEW: 'cms.feedback.review.open',
  OPEN_PROMOTION: 'cms.companion.open',
  PAGE_STATE: 'cms.facebook.page.state',
  OPERATION_STATE: 'cms.facebook.operation.state'
};

function canonicalizeCommand(message) {
  const canonicalType = LEGACY_COMMAND_CODES[message?.type] || message?.type;
  return canonicalType === message?.type ? message : { ...message, type: canonicalType };
}

// Keep an open panel in sync when the user switches conversations without
// requiring the panel itself to be reopened.
let tabChangeSequence = 0;
async function publishInstagramRoute() {
  const sequence = ++tabChangeSequence;
  try {
    const conversation = await detectVisibleInstagramThread();
    // Several Chrome tab events can arrive together. Only publish the result
    // from the newest event so a slower, stale lookup cannot restore an old DM.
    if (sequence === tabChangeSequence) broadcastExtensionEvent({ type: 'cms.instagram.thread.changed', conversation });
  } catch (_) {}
}
chrome.tabs.onActivated.addListener(publishInstagramRoute);
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (!changeInfo.url && changeInfo.status !== 'complete') return;
  const [queryForegroundTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (queryForegroundTab?.id === tabId && tab.active) publishInstagramRoute();
});
// Instagram changes routes with the History API, which can happen without a
// traditional page load. This event makes in-app navigation update the panel
// at the moment the URL changes.
chrome.webNavigation.onHistoryStateUpdated.addListener(details => {
  if (details.frameId === 0) publishInstagramRoute();
}, { url: [{ hostEquals: 'www.instagram.com' }] });
chrome.windows.onFocusChanged.addListener(windowId => {
  if (windowId !== chrome.windows.WINDOW_ID_NONE) publishInstagramRoute();
});

const INSTAGRAM_REQUESTS = new Set(['cms.instagram.session.read', 'cms.instagram.job.clear', 'cms.instagram.tab.reload', 'cms.instagram.inventory.stop', 'cms.instagram.purge.stop', 'ig-inventory-pass', 'ig-purge-pass', 'cms.instagram.purge.streaming.start']);
chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  const command = canonicalizeCommand(message);
  if (!command?.type || !INSTAGRAM_REQUESTS.has(command.type)) return false;
  dispatchInstagramCommand(command).then(respond).catch(error => respond({ error: error.message }));
  return true;
});

async function dispatchInstagramCommand(message) {
  await ready;
  if (message.type === 'cms.instagram.session.read') return { ...(await inspectInstagramSession()), conversation: await detectVisibleInstagramThread(), job: currentJob };
  if (message.type === 'cms.instagram.job.clear') { await commitInstagramJob(null); return { ok: true }; }
  if (message.type === 'cms.instagram.tab.reload') {
    const tabId = await locateInstagramWorkspaceTab();
    if (!tabId) return { error: 'Open Instagram first.' };
    await chrome.tabs.reload(tabId);
    return { ok: true };
  }
  if (message.type === 'cms.instagram.inventory.stop') { scanControl.stop = true; return { ok: true }; }
  if (message.type === 'cms.instagram.purge.stop') { deleteControl.stop = true; return { ok: true }; }
  if (message.type === 'ig-inventory-pass') return executeInventoryPass();
  if (message.type === 'ig-purge-pass') return executeKnownQueuePurge(message);
  if (message.type === 'cms.instagram.purge.streaming.start') return executeStreamingPurge();
  return { error: 'Unknown request.' };
}

async function executeInventoryPass() {
  if (currentJob?.status === 'running') return { error: 'Another task is already running.' };
  const status = await inspectInstagramSession();
  if (!status.loggedIn) return { error: 'Sign in to Instagram first.' };
  if (!status.headersReady) return { error: 'Instagram is not ready yet. Reload the Instagram tab and try again.' };
  const conversation = await detectVisibleInstagramThread();
  if (!conversation) return { error: 'Open an Instagram DM conversation first.' };
  scanControl = { stop: false };
  await commitInstagramJob({ type: 'ig-inventory-pass', status: 'running', rawId: conversation.rawId, tabId: conversation.tabId,
    windowId: conversation.windowId, progress: { pages: 0, total: 0, mine: 0 } });
  const resolved = await lookupInstagramThread(conversation.rawId);
  if (resolved.error) { await commitInstagramJob({ ...currentJob, status: 'error', error: resolved.error }); return resolved; }
  currentJob = { ...currentJob, ...resolved };
  await persistInstagramJob();
  broadcastExtensionEvent({ type: 'cms.instagram.inventory.progress', phase: 'resolved', ...resolved });
  const result = await traverseInstagramHistory(resolved.threadId, {
    stopped: () => scanControl.stop
  }, async progress => {
    currentJob.progress = progress;
    await persistInstagramJob();
    broadcastExtensionEvent({ type: 'cms.instagram.inventory.progress', phase: 'scanning', ...progress });
  });
  const statusName = result.error ? 'error' : result.stopped ? 'stopped' : 'done';
  await commitInstagramJob({ ...currentJob, status: statusName, result, error: result.error || null });
  return { ...result, ...resolved, rawId: conversation.rawId };
}

const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const varyDelay = base => base * .8 + Math.random() * base * .4;
async function waitUntilInterrupted(ms, stopped) {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (stopped()) return false;
    await wait(Math.min(100, ms - (Date.now() - started)));
  }
  return true;
}

async function executeKnownQueuePurge({ threadId, messages, oldestFirst = false }) {
  if (currentJob?.status === 'running') return { error: 'Another task is already running.' };
  if (!threadId || !Array.isArray(messages) || !messages.length) return { error: 'There are no messages to delete.' };
  deleteControl = { stop: false };
  const scan = currentJob?.type === 'ig-inventory-pass'
    ? currentJob
    : (currentJob?.type === 'ig-purge-pass' && currentJob.parentScan ? currentJob.parentScan : null);
  const visibleConversation = await detectVisibleInstagramThread();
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
  await commitInstagramJob({ type: 'ig-purge-pass', jobId, status: 'running', threadId, rawId: scan?.rawId || null,
    tabId: scan?.tabId || null, windowId: scan?.windowId || null,
    label: scan?.label || '', group: Boolean(scan?.group), users: scan?.users || [],
    messages: queue, parentScan, oldestFirst,
    progress: { current: 0, total: messages.length, deleted: 0, failed: 0 } });
  let deleted = 0, failed = 0, delay = 3500;
  const startedAt = Date.now();
  const deletedItemIds = [];
  let tabId = await locateInstagramWorkspaceTab(scan?.tabId || null);
  async function waitForInstagram(maxMs = 120000) {
    const started = Date.now();
    let announced = false;
    while (Date.now() - started < maxMs && !deleteControl.stop) {
      const found = await locateInstagramWorkspaceTab(scan?.tabId || null);
      if (found) return found;
      if (!announced) {
        announced = true;
        broadcastExtensionEvent({ type: 'cms.instagram.purge.progress', jobId, needsTab: true, ...currentJob.progress });
      }
      await waitUntilInterrupted(1000, () => deleteControl.stop);
    }
    return null;
  }
  if (!tabId) tabId = await waitForInstagram();
  if (!tabId) {
    const error = 'Keep an Instagram tab open while deleting.';
    const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
    await commitInstagramJob({ ...currentJob, status: 'stopped', error, result: { total: queue.length, deleted, failed, deletedItemIds, elapsedSec } });
    return { error, deleted, failed, deletedItemIds, elapsedSec };
  }
  for (let index = 0; index < queue.length; index++) {
    if (deleteControl.stop) break;
    const quota = await reserveUsageSlot();
    if (!quota.allowed) {
      const progress = { current: index, total: queue.length, deleted, failed };
      const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
      await commitInstagramJob({ ...currentJob, status: 'limit', result: { ...progress, deletedItemIds, elapsedSec }, error: 'Daily free limit reached.' });
      broadcastExtensionEvent({ type: 'cms.instagram.purge.progress', jobId, limitReached: true, ...progress });
      return { limitReached: true, ...progress, deletedItemIds, elapsedSec };
    }
    let response;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (!queue[index].messageId) {
        response = { deleted: false, reason: 'This message has no unsend identifier.' };
        break;
      }
      response = await retractInstagramMessage(threadId, queue[index].messageId, tabId);
      if (response.needsTab) {
        tabId = await waitForInstagram();
        if (tabId) continue;
      }
      if (!response.rateLimited) break;
      delay = Math.min(delay + 1500, 15000);
      broadcastExtensionEvent({ type: 'cms.instagram.purge.progress', jobId, cooldown: true, current: index, total: queue.length, deleted, failed });
      if (!(await waitUntilInterrupted(Math.min(15000 * (attempt + 1), 60000), () => deleteControl.stop))) break;
    }
    if (deleteControl.stop) {
      await releaseUsageSlot(quota.reservationId);
      break;
    }
    if (response?.rateLimited) {
      await releaseUsageSlot(quota.reservationId);
      const progress = { current: index, total: queue.length, deleted, failed };
      const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
      await commitInstagramJob({ ...currentJob, status: 'rate-limited', result: { ...progress, deletedItemIds, elapsedSec }, error: 'Instagram temporarily limited this action. Wait before continuing.' });
      return { rateLimited: true, ...progress, deletedItemIds, elapsedSec };
    }
    if (response?.deleted) {
      deleted++;
      deletedItemIds.push(queue[index].itemId);
    } else {
      await releaseUsageSlot(quota.reservationId);
      failed++;
    }
    const progress = { current: index + 1, total: queue.length, deleted, failed };
    currentJob.progress = progress;
    await persistInstagramJob();
    broadcastExtensionEvent({ type: 'cms.instagram.purge.progress', jobId, ...progress });
    if (index < queue.length - 1 && !deleteControl.stop) {
      await waitUntilInterrupted(varyDelay(delay), () => deleteControl.stop);
    }
  }
  const result = { total: queue.length, deleted, failed, deletedItemIds, elapsedSec: Math.round((Date.now() - startedAt) / 1000) };
  await commitInstagramJob({ ...currentJob, status: deleteControl.stop ? 'stopped' : 'done', result });
  return { ...result, jobId, stopped: deleteControl.stop, done: !deleteControl.stop };
}

async function executeStreamingPurge() {
  if (currentJob?.status === 'running') return { error: 'Another task is already running.' };
  const status = await inspectInstagramSession();
  if (!status.loggedIn) return { error: 'Sign in to Instagram first.' };
  if (!status.headersReady) return { error: 'Instagram is not ready yet. Reload the Instagram tab and try again.' };
  const conversation = await detectVisibleInstagramThread();
  if (!conversation) return { error: 'Open an Instagram DM conversation first.' };

  const resolved = await lookupInstagramThread(conversation.rawId);
  if (resolved.error) return resolved;

  deleteControl = { stop: false };
  const jobId = crypto.randomUUID();
  let deleted = 0;
  let failed = 0;
  let scanned = 0;
  let delay = 3500;
  let limitReached = false;
  let rateLimited = false;
  const deletedItemIds = [];
  const startedAt = Date.now();
  let tabId = await locateInstagramWorkspaceTab(conversation.tabId);

  const progress = () => ({ current: scanned, total: null, scanned, deleted, failed, streaming: true });
  await commitInstagramJob({
    type: 'ig-purge-pass', jobId, status: 'running', streaming: true,
    rawId: conversation.rawId, tabId: conversation.tabId, windowId: conversation.windowId,
    threadId: resolved.threadId, label: resolved.label, group: resolved.group, users: resolved.users || [],
    messages: [], progress: progress()
  });

  async function waitForInstagram(maxMs = 120000) {
    const started = Date.now();
    let announced = false;
    while (Date.now() - started < maxMs && !deleteControl.stop) {
      const found = await locateInstagramWorkspaceTab(conversation.tabId);
      if (found) return found;
      if (!announced) {
        announced = true;
        broadcastExtensionEvent({ type: 'cms.instagram.purge.progress', jobId, needsTab: true, ...progress() });
      }
      await waitUntilInterrupted(1000, () => deleteControl.stop);
    }
    return null;
  }

  if (!tabId) tabId = await waitForInstagram();
  if (!tabId) {
    const error = 'Keep an Instagram tab open while deleting.';
    await commitInstagramJob({ ...currentJob, status: 'stopped', error, result: { ...progress(), deletedItemIds } });
    return { error, ...progress(), deletedItemIds };
  }

  const scanResult = await traverseInstagramHistory(resolved.threadId, {
    stopped: () => deleteControl.stop || limitReached || rateLimited
  }, async scanProgress => {
    currentJob.progress = { ...progress(), pages: scanProgress.pages, totalScanned: scanProgress.total };
    await persistInstagramJob();
    broadcastExtensionEvent({ type: 'cms.instagram.purge.progress', jobId, scanning: true, ...currentJob.progress });
  }, async pageMessages => {
    for (const message of pageMessages) {
      if (deleteControl.stop || limitReached || rateLimited) return { stop: true, limitReached, rateLimited };
      scanned += 1;
      const quota = await reserveUsageSlot();
      if (!quota.allowed) {
        limitReached = true;
        broadcastExtensionEvent({ type: 'cms.instagram.purge.progress', jobId, limitReached: true, ...progress() });
        return { stop: true, limitReached: true };
      }

      let response;
      for (let attempt = 0; attempt < 4; attempt++) {
        if (!message.messageId) {
          response = { deleted: false };
          break;
        }
        response = await retractInstagramMessage(resolved.threadId, message.messageId, tabId);
        if (response.needsTab) {
          tabId = await waitForInstagram();
          if (tabId) continue;
        }
        if (!response.rateLimited) break;
        delay = Math.min(delay + 1500, 15000);
        broadcastExtensionEvent({ type: 'cms.instagram.purge.progress', jobId, cooldown: true, ...progress() });
        if (!(await waitUntilInterrupted(Math.min(15000 * (attempt + 1), 60000), () => deleteControl.stop))) break;
      }

      if (deleteControl.stop) {
        await releaseUsageSlot(quota.reservationId);
        return { stop: true };
      }
      if (response?.rateLimited) {
        await releaseUsageSlot(quota.reservationId);
        rateLimited = true;
        return { stop: true, rateLimited: true };
      }
      if (response?.deleted) {
        deleted += 1;
        deletedItemIds.push(message.itemId);
      } else {
        failed += 1;
        await releaseUsageSlot(quota.reservationId);
      }

      currentJob.progress = progress();
      await persistInstagramJob();
      broadcastExtensionEvent({ type: 'cms.instagram.purge.progress', jobId, ...currentJob.progress });
      if (!deleteControl.stop) await waitUntilInterrupted(varyDelay(delay), () => deleteControl.stop);
    }
    return null;
  });

  const result = {
    ...progress(), pages: scanResult.pages || 0, totalScanned: scanResult.total || 0,
    deletedItemIds, elapsedSec: Math.round((Date.now() - startedAt) / 1000),
    limitReached, rateLimited
  };
  const statusName = limitReached ? 'limit' : rateLimited ? 'rate-limited' : deleteControl.stop ? 'stopped' : scanResult.error ? 'error' : 'done';
  const error = scanResult.error || (rateLimited ? 'Instagram temporarily limited this action. Wait before continuing.' : null);
  await commitInstagramJob({ ...currentJob, status: statusName, progress: result, result, error });
  return { ...result, jobId, error, stopped: statusName === 'stopped', done: statusName === 'done' };
}

// Shared CleanMySocial access, daily quota, Facebook messaging, and panel routing.
const PURCHASE_URL = 'https://cleanmysocial.com/facebook-instagram-cleaner';
// Identify this extension specifically, so the server can tell which tool is
// asking. Asking as 'cleanmysocial' means any purchase unlocks everything.
const LICENSE_API = 'https://cleanmysocial.com/api/license?extension=facebook-instagram-cleaner&key=';
const LICENSE_KEY_STORAGE = 'cms.entitlement.identity';
const DAILY_USAGE_STORAGE = 'cms.entitlement.dailyMeter';
const LICENSE_CACHE_STORAGE = 'cms.entitlement.verificationCache';
const LEGACY_LICENSE_KEY_STORAGE = 'verblike_license_key';
const LEGACY_DAILY_USAGE_STORAGE = 'fb_ig_cleaner_daily_usage';
const LEGACY_LICENSE_CACHE_STORAGE = 'fb_ig_cleaner_license_cache';
const REVIEW_EXTENSION_ID = 'cboolboidgkagffpalhlojepcghkkfej';
const PROMOTED_EXTENSION_IDS = {
  followers: 'kfaklckklmlknieiniakbekofgndfpbp',
  friends: 'fegkbiinmaoipoonnlhekdoefgebmdnj'
};
const DAILY_LIMITS = { instagram: 100, facebook: 20 };
const LICENSE_CACHE_TTL = 5 * 60 * 1000;
let usageQueue = Promise.resolve();
const meteredReservations = new Map();

function createLicenseKey() {
  return crypto.randomUUID?.() || `k-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function resolveLicenseIdentity() {
  const stored = await chrome.storage.sync.get([LICENSE_KEY_STORAGE, LEGACY_LICENSE_KEY_STORAGE]);
  if (stored[LICENSE_KEY_STORAGE]) return stored[LICENSE_KEY_STORAGE];
  const previousKey = stored[LEGACY_LICENSE_KEY_STORAGE];
  if (previousKey) {
    await chrome.storage.sync.set({ [LICENSE_KEY_STORAGE]: previousKey });
    await chrome.storage.sync.remove(LEGACY_LICENSE_KEY_STORAGE);
    return previousKey;
  }
  const key = createLicenseKey();
  await chrome.storage.sync.set({ [LICENSE_KEY_STORAGE]: key });
  return key;
}

async function storeLicenseIdentity(key) {
  const cleaned = String(key || '').trim();
  if (!cleaned) return resolveLicenseIdentity();
  await chrome.storage.sync.set({ [LICENSE_KEY_STORAGE]: cleaned });
  await chrome.storage.sync.remove(LEGACY_LICENSE_KEY_STORAGE);
  await chrome.storage.local.remove([LICENSE_CACHE_STORAGE, LEGACY_LICENSE_CACHE_STORAGE]);
  return cleaned;
}

function buildLocalDateStamp() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function normalizeMeterPlatform(platform) {
  return platform === 'facebook' ? 'facebook' : 'instagram';
}

async function readDailyMeter() {
  const today = buildLocalDateStamp();
  const stored = await chrome.storage.local.get([DAILY_USAGE_STORAGE, LEGACY_DAILY_USAGE_STORAGE]);
  const usage = stored[DAILY_USAGE_STORAGE] || stored[LEGACY_DAILY_USAGE_STORAGE];
  if (usage?.date === today && usage.counts) {
    return {
      date: today,
      counts: {
        instagram: Math.max(0, Math.min(DAILY_LIMITS.instagram, Number(usage.counts.instagram) || 0)),
        facebook: Math.max(0, Math.min(DAILY_LIMITS.facebook, Number(usage.counts.facebook) || 0))
      }
    };
  }
  // The previous shared counter cannot be attributed reliably to either
  // platform, so begin both independent meters fresh during migration.
  const fresh = { date: today, counts: { instagram: 0, facebook: 0 } };
  await chrome.storage.local.set({ [DAILY_USAGE_STORAGE]: fresh });
  await chrome.storage.local.remove(LEGACY_DAILY_USAGE_STORAGE);
  return fresh;
}

async function verifyLicensePass({ force = false, key: suppliedKey } = {}) {
  const key = suppliedKey ? await storeLicenseIdentity(suppliedKey) : await resolveLicenseIdentity();
  const stored = await chrome.storage.local.get([LICENSE_CACHE_STORAGE, LEGACY_LICENSE_CACHE_STORAGE]);
  const cache = stored[LICENSE_CACHE_STORAGE] || stored[LEGACY_LICENSE_CACHE_STORAGE];
  if (!stored[LICENSE_CACHE_STORAGE] && cache) {
    await chrome.storage.local.set({ [LICENSE_CACHE_STORAGE]: cache });
    await chrome.storage.local.remove(LEGACY_LICENSE_CACHE_STORAGE);
  }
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

async function assembleEntitlementState(options = {}) {
  const [license, usage] = await Promise.all([verifyLicensePass(options), readDailyMeter()]);
  const platform = normalizeMeterPlatform(options.platform);
  const limit = DAILY_LIMITS[platform];
  const used = usage.counts[platform];
  return {
    unlimited: license.active,
    licenseKey: license.key,
    platform,
    used,
    limit,
    remaining: license.active ? null : Math.max(0, limit - used),
    date: usage.date,
    licenseError: license.error || ''
  };
}

function broadcastEntitlementState(access) {
  chrome.runtime.sendMessage({ type: 'cms.entitlement.state.changed', access }).catch(() => {});
}

function reserveUsageSlot(requestedPlatform = 'instagram') {
  const platform = normalizeMeterPlatform(requestedPlatform);
  const task = usageQueue.then(async () => {
    const access = await assembleEntitlementState({ platform });
    if (access.unlimited) return { allowed: true, access, reservationId: null };
    if (access.used >= access.limit) return { allowed: false, access };
    const current = await readDailyMeter();
    const usage = { ...current, counts: { ...current.counts, [platform]: access.used + 1 } };
    await chrome.storage.local.set({ [DAILY_USAGE_STORAGE]: usage });
    const reservationId = crypto.randomUUID?.() || `r-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    meteredReservations.set(reservationId, { date: usage.date, platform });
    const next = { ...access, used: usage.counts[platform], remaining: access.limit - usage.counts[platform], date: usage.date };
    broadcastEntitlementState(next);
    return { allowed: true, access: next, reservationId };
  });
  usageQueue = task.catch(() => {});
  return task;
}

function releaseUsageSlot(reservationId) {
  if (!reservationId) return Promise.resolve({ released: false });
  const task = usageQueue.then(async () => {
    const reservation = meteredReservations.get(reservationId);
    if (!reservation) return { released: false };
    meteredReservations.delete(reservationId);
    const usage = await readDailyMeter();
    if (usage.date !== reservation.date) return { released: false };
    const platform = reservation.platform;
    const nextUsage = { ...usage, counts: { ...usage.counts, [platform]: Math.max(0, usage.counts[platform] - 1) } };
    await chrome.storage.local.set({ [DAILY_USAGE_STORAGE]: nextUsage });
    const access = await assembleEntitlementState({ platform });
    broadcastEntitlementState(access);
    return { released: true, access };
  });
  usageQueue = task.catch(() => {});
  return task;
}

// Backward-compatible name for any older content script still loaded in a tab.
const recordUsageSlot = reserveUsageSlot;

function classifyPlatformUrl(url = '') {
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

async function queryForegroundTab(windowId) {
  const query = { active: true };
  if (Number.isInteger(windowId)) query.windowId = windowId;
  else query.lastFocusedWindow = true;
  const [tab] = await chrome.tabs.query(query);
  return tab || null;
}

function broadcastForegroundTab(tab, reason) {
  if (!tab?.id) return;
  const platform = classifyPlatformUrl(tab.url);
  chrome.runtime.sendMessage({
    type: 'cms.context.active.changed', reason,
    tab: { id: tab.id, windowId: tab.windowId, active: tab.active, title: tab.title || '', url: tab.url || '', status: tab.status || '', platform, supported: platform !== 'home' }
  }).catch(() => {});
}

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab) broadcastForegroundTab(tab, 'activated');
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!changeInfo.url && changeInfo.status !== 'complete') return;
  if (tab.active) broadcastForegroundTab(tab, changeInfo.url ? 'navigated' : 'updated');
});

chrome.webNavigation.onHistoryStateUpdated.addListener(details => {
  if (details.frameId !== 0) return;
  chrome.tabs.get(details.tabId).then(tab => {
    if (tab.active) broadcastForegroundTab(tab, 'history-state');
  }).catch(() => {});
});

// A newly opened Instagram/Facebook tab can commit its first URL before the
// normal tabs.onUpdated lifecycle has settled. Announce the first real page so
// the one global side panel immediately renders the active platform workflow.
chrome.webNavigation.onCommitted.addListener(details => {
  if (details.frameId !== 0) return;
  chrome.tabs.get(details.tabId).then(tab => {
    if (tab.active) broadcastForegroundTab(tab, 'committed');
  }).catch(() => {});
});

chrome.windows.onFocusChanged.addListener(async windowId => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  const tab = await queryForegroundTab(windowId);
  if (tab) broadcastForegroundTab(tab, 'window-focused');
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
  const command = canonicalizeCommand(message);
  if (!command?.type) return false;
  const requestPlatform = command.platform || classifyPlatformUrl(sender.tab?.url);
  if (command.type === 'cms.context.active.read') {
    queryForegroundTab().then(tab => {
      const platform = classifyPlatformUrl(tab?.url);
      respond({ tab: tab ? { id: tab.id, windowId: tab.windowId, active: tab.active, title: tab.title || '', url: tab.url || '', status: tab.status || '', platform, supported: platform !== 'home' } : null });
    }).catch(error => respond({ error: error.message }));
    return true;
  }
  if (command.type === 'cms.navigation.platform.open') {
    const url = command.platform === 'instagram' ? 'https://www.instagram.com/direct/inbox/' : 'https://www.facebook.com/messages/';
    chrome.tabs.create({ url, active: true }).then(async tab => {
      // Keep one global side-panel instance for the window. Tab-specific panels
      // retain independent open/closed state and can reappear when revisiting a
      // tab, even after the user closed a different instance.
      if (chrome.sidePanel.open) await chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
      broadcastForegroundTab({ ...tab, url, active: true }, 'platform-opened');
      respond({ ok: true, tabId: tab.id });
    }).catch(error => respond({ ok: false, error: error.message }));
    return true;
  }
  if (command.type === 'cms.navigation.messenger.open') {
    chrome.tabs.create({ url: 'https://www.facebook.com/messages/' }).then(tab => respond({ ok: true, tabId: tab.id })).catch(error => respond({ ok: false, error: error.message }));
    return true;
  }
  if (command.type === 'cms.entitlement.state.read') {
    assembleEntitlementState({ platform: requestPlatform }).then(access => respond({ ok: true, access })).catch(error => respond({ ok: false, error: error.message }));
    return true;
  }
  if (command.type === 'cms.entitlement.license.verify') {
    assembleEntitlementState({ force: true, key: command.licenseKey, platform: requestPlatform }).then(access => {
      broadcastEntitlementState(access); respond({ ok: true, access });
    }).catch(error => respond({ ok: false, error: error.message }));
    return true;
  }
  if (command.type === 'cms.entitlement.usage.record') {
    recordUsageSlot(requestPlatform).then(result => respond({ ok: true, ...result })).catch(error => respond({ ok: false, error: error.message }));
    return true;
  }
  if (command.type === 'cms.entitlement.usage.reserve') {
    reserveUsageSlot(requestPlatform).then(result => respond({ ok: true, ...result })).catch(error => respond({ ok: false, error: error.message }));
    return true;
  }
  if (command.type === 'cms.entitlement.usage.release') {
    releaseUsageSlot(command.reservationId).then(result => respond({ ok: true, ...result })).catch(error => respond({ ok: false, error: error.message }));
    return true;
  }
  if (command.type === 'cms.commerce.checkout.open') {
    resolveLicenseIdentity().then(key => {
      const url = new URL(PURCHASE_URL); url.searchParams.set('lk', key); return chrome.tabs.create({ url: url.toString() });
    }).then(tab => respond({ ok: true, tabId: tab.id })).catch(error => respond({ ok: false, error: error.message }));
    return true;
  }
  if (command.type === 'cms.feedback.review.open') {
    chrome.tabs.create({ url: `https://chromewebstore.google.com/detail/${REVIEW_EXTENSION_ID}/reviews` })
      .then(tab => respond({ ok: true, tabId: tab.id })).catch(error => respond({ ok: false, error: error.message }));
    return true;
  }
  if (command.type === 'cms.companion.open') {
    const extensionId = command.platform === 'facebook' ? PROMOTED_EXTENSION_IDS.friends : PROMOTED_EXTENSION_IDS.followers;
    chrome.tabs.create({ url: `https://chromewebstore.google.com/detail/${extensionId}` })
      .then(tab => respond({ ok: true, tabId: tab.id })).catch(error => respond({ ok: false, error: error.message }));
    return true;
  }
  if ((command.type === 'cms.facebook.page.state' || command.type === 'cms.facebook.operation.state') && sender.tab?.id) {
    chrome.runtime.sendMessage({ ...command, tabId: sender.tab.id }).catch(() => {});
  }
  return false;
});

chrome.sidePanel.setOptions({ path: 'src/panel/home.html', enabled: true }).catch(() => {});
