const $ = id => document.getElementById(id);
const send = type => chrome.runtime.sendMessage(typeof type === 'string' ? { type } : type);
let state = { status: null, scan: null, filtered: [], running: null };
const REVIEW_OPENED_KEY = 'dm-cleaner-review-opened';
const REVIEW_DISMISSED_JOB_KEY = 'dm-cleaner-review-dismissed-job';
let reviewCheckInFlight = false;
let pendingReviewJobId = null;
let accessState = { unlimited: false, used: 0, limit: 10, remaining: 10 };
let licensePoll = null;
let refreshSequence = 0;

$('extensionVersion').textContent = `v${chrome.runtime.getManifest().version}`;

async function refreshAccess(force = false, licenseKey) {
  const response = await send({ type: force ? 'CHECK_LICENSE' : 'GET_ACCESS_STATE', licenseKey }).catch(() => null);
  if (response?.ok && response.access) accessState = response.access;
  renderAccess();
  return accessState;
}

function renderAccess() {
  const limit = accessState.limit || 10;
  const used = Math.max(0, Math.min(limit, accessState.used || 0));
  $('accessBadge').textContent = accessState.unlimited ? 'UNLIMITED' : 'GET UNLIMITED';
  $('accessBadge').classList.toggle('unlimited', accessState.unlimited);
  $('accessBadge').disabled = accessState.unlimited;
  $('quotaCount').textContent = `${used}/${limit}`;
  $('quotaBar').style.width = `${Math.round(used / limit * 100)}%`;
  $('quotaProgress').hidden = accessState.unlimited || state.running !== 'delete';
}

function openUpgrade(limitReached = false) {
  if (accessState.unlimited) return;
  $('upgradeTitle').textContent = limitReached ? 'Your 10 free actions are used' : 'Get unlimited cleanup';
  $('upgradeText').textContent = limitReached
    ? 'You have used today’s 10 free Facebook or Instagram cleanup actions. Upgrade to continue.'
    : 'The free plan includes 10 successful Facebook or Instagram cleanup actions per day.';
  $('licenseMessage').textContent = '';
  $('upgradeDialog').hidden = false;
}

function startLicensePolling() {
  if (licensePoll) return;
  licensePoll = setInterval(async () => {
    const access = await refreshAccess(true);
    if (access.unlimited) {
      clearInterval(licensePoll);
      licensePoll = null;
      $('upgradeDialog').hidden = true;
    }
  }, 4000);
}

async function maybeAskForReview(result) {
  if (reviewCheckInFlight || !result?.done || (result.deleted || 0) < 1) return;
  const jobId = result.jobId || (result.deletedItemIds || []).join(',');
  if (!jobId) return;
  reviewCheckInFlight = true;
  try {
    const stored = await chrome.storage.local.get([REVIEW_OPENED_KEY, REVIEW_DISMISSED_JOB_KEY]);
    if (stored[REVIEW_OPENED_KEY] || stored[REVIEW_DISMISSED_JOB_KEY] === jobId) return;
    pendingReviewJobId = jobId;
    $('reviewDialog').hidden = false;
  } finally {
    reviewCheckInFlight = false;
  }
}

function setStep(cardId, mode) {
  const card = $(cardId);
  card.classList.remove('step-disabled', 'step-active', 'step-done');
  card.classList.add(`step-${mode}`);
}

function initials(label) {
  return label.replace('@', '').split(/[\s_.-]+/).filter(Boolean).slice(0, 2).map(x => x[0]).join('').toUpperCase() || 'IG';
}

function setAvatar(url, fallbackLabel) {
  const image = $('avatarImage');
  const fallback = $('avatarFallback');
  fallback.textContent = initials(fallbackLabel || 'IG');
  fallback.hidden = false;
  image.hidden = true;
  image.onload = null;
  image.onerror = null;
  if (!url) {
    image.removeAttribute('src');
    return;
  }
  image.onload = () => {
    image.hidden = false;
    fallback.hidden = true;
  };
  image.onerror = () => {
    image.hidden = true;
    fallback.hidden = false;
  };
  image.src = url;
}

function setConnection(status) {
  const visibleConversation = status.conversation;
  // Preserve the previously rendered route long enough for setConversation()
  // to determine whether Chrome moved to a different tab/URL.
  state.status = { ...status, conversation: state.status?.conversation || null };
  state.running = status.job?.status === 'running' ? status.job.type : null;
  if (status.loggedIn) {
    setStep('signInCard', 'done');
    $('signInBadge').className = 'step-badge ok';
    $('signInBadge').textContent = 'Signed in';
    $('signInText').textContent = `Signed in as Instagram user ${status.userId}.`;
  } else {
    setStep('signInCard', 'active');
    $('signInBadge').className = 'step-badge waiting';
    $('signInBadge').textContent = 'Waiting';
    $('signInText').textContent = 'Sign in through the Instagram window next to this one.';
  }
  $('reloadButton').hidden = !status.loggedIn || status.headersReady;
  // The visible Instagram tab is the source of truth. A saved/running job must
  // never make a conversation appear selected after the user navigates away.
  setConversation(visibleConversation);
}

function clearConversationWorkflow() {
  state.scan = null;
  state.filtered = [];
  $('scanResult').hidden = true;
  $('scanProgress').hidden = true;
  $('scanActions').hidden = true;
  $('scanStop').disabled = true;
  $('scanBadge').hidden = true;
  $('filters').hidden = true;
  $('filters').disabled = true;
  $('customRange').hidden = true;
  $('deleteProgress').hidden = true;
  $('deleteActions').hidden = true;
  $('deleteStop').disabled = true;
  $('deleteBadge').hidden = true;
  $('deleteButton').textContent = 'Unsend all';
  $('deleteButton').disabled = true;
  $('oldestFirst').disabled = true;
  setStep('scanCard', 'disabled');
  setStep('deleteCard', 'disabled');
}

function setConversation(conversation) {
  const previousRawId = state.status?.conversation?.rawId || null;
  const nextRawId = conversation?.rawId || null;
  const conversationChanged = previousRawId !== nextRawId;
  if (!conversation || (conversationChanged && state.scan?.rawId !== nextRawId)) {
    if (state.running === 'scan') send('scanStop').catch(() => {});
    if (state.running === 'delete') send('deleteStop').catch(() => {});
    state.running = null;
    clearConversationWorkflow();
  }
  if (state.status) state.status.conversation = conversation;
  $('conversationEmpty').hidden = Boolean(conversation);
  $('conversationInfo').hidden = !conversation;
  if (conversation) {
    $('conversationHandle').textContent = 'Instagram conversation';
    $('conversationName').textContent = 'Ready to scan.';
    setAvatar(null, 'DM');
    $('conversationBadge').className = 'step-badge ok';
    $('conversationBadge').textContent = 'Conversation detected';
    $('conversationText').textContent = 'Ready to scan.';
    setStep('conversationCard', 'done');
    if (!state.scan && state.running !== 'delete') {
      $('oldestFirst').disabled = true;
      setStep('scanCard', 'active');
    }
  } else {
    $('conversationBadge').className = 'step-badge waiting';
    $('conversationBadge').textContent = 'No conversation';
    $('conversationText').textContent = 'Open a DM in the Instagram window (click a thread).';
    setStep('conversationCard', state.status?.loggedIn ? 'active' : 'disabled');
    setStep('scanCard', 'disabled');
    setStep('deleteCard', 'disabled');
  }
  const status = state.status;
  $('scanButton').disabled = !(status?.loggedIn && status?.headersReady && conversation);
}

async function refresh() {
  const sequence = ++refreshSequence;
  const active = await send('GET_ACTIVE_TAB').catch(() => null);
  if (sequence !== refreshSequence) return;
  if (active?.tab?.platform !== 'instagram') {
    location.replace(active?.tab?.platform === 'facebook' ? 'facebook.html' : 'home.html');
    return;
  }
  const status = await send('status');
  if (sequence !== refreshSequence) return;
  if (status.error) return showError(status.error);
  setConnection(status);
  const jobMatchesVisibleConversation = status.conversation?.rawId && status.conversation.rawId === status.job?.rawId;
  if (jobMatchesVisibleConversation && status.job?.type === 'scan') restoreScan(status.job);
  else if (jobMatchesVisibleConversation && status.job?.type === 'delete') restoreDelete(status.job);
}

function showError(message) {
  setStep('signInCard', 'active');
  $('signInBadge').className = 'step-badge waiting';
  $('signInBadge').textContent = 'Error';
  $('signInText').textContent = message;
}

function renderConversation(data) {
  $('conversationEmpty').hidden = true;
  $('conversationInfo').hidden = false;
  const users = Array.isArray(data.users) ? data.users : [];
  const user = users[0] || null;
  if (!data.group && user) {
    const handle = user.username ? `@${user.username}` : data.label;
    $('conversationHandle').textContent = handle || 'Instagram conversation';
    $('conversationName').textContent = user.fullName || 'Instagram user';
    setAvatar(user.avatar, user.fullName || user.username || data.label);
  } else {
    $('conversationHandle').textContent = data.label || 'Group conversation';
    $('conversationName').textContent = users.length ? `${users.length} participants` : 'Group conversation';
    setAvatar(user?.avatar, data.label || 'Group');
  }
  $('conversationBadge').className = 'step-badge ok';
  $('conversationBadge').textContent = 'Conversation detected';
  $('conversationText').textContent = 'Ready to scan.';
  setStep('conversationCard', 'done');
}

function counts(messages) {
  const now = Date.now();
  const age = days => messages.filter(message => {
    const ms = message.timestamp > 1e14 ? message.timestamp / 1000 : message.timestamp;
    return ms && ms < now - days * 86400000;
  }).length;
  return { all: messages.length, 30: age(30), 180: age(180), 365: age(365) };
}

function messageTime(message) {
  return message.timestamp > 1e14 ? message.timestamp / 1000 : message.timestamp;
}

function dateValue(ms) {
  if (!ms) return '';
  const date = new Date(ms);
  const offset = date.getTimezoneOffset() * 60000;
  return new Date(ms - offset).toISOString().slice(0, 10);
}

function applyScan(result) {
  if (!result?.messages) return;
  state.scan = { threadId: result.threadId, rawId: result.rawId || state.status?.conversation?.rawId || null,
    label: result.label, group: Boolean(result.group), users: result.users || [], messages: result.messages };
  renderConversation(result);
  $('scanProgress').hidden = false;
  $('scanStop').disabled = true;
  $('scanActions').hidden = true;
  $('scanLabel').textContent = '✓ Scan complete';
  $('scanPercent').textContent = `${result.total || 0} msgs · ${result.messages.length} yours`;
  $('scanBar').style.width = '100%';
  state.running = null;
  $('scanResult').style.display = 'grid';
  $('scanResult').hidden = false;
  $('mineCount').textContent = result.messages.length;
  $('totalCount').textContent = result.total || 0;
  const values = counts(result.messages);
  $('allCount').textContent = values.all; $('old30Count').textContent = values[30];
  $('old180Count').textContent = values[180]; $('old365Count').textContent = values[365];
  const times = result.messages.map(messageTime).filter(Boolean);
  if (times.length) {
    const min = dateValue(Math.min(...times));
    const max = dateValue(Math.max(...times));
    $('dateFrom').min = min; $('dateFrom').max = max;
    $('dateTo').min = min; $('dateTo').max = max;
    if (!$('dateFrom').value) $('dateFrom').value = min;
    if (!$('dateTo').value) $('dateTo').value = max;
  }
  $('filters').disabled = result.messages.length === 0;
  $('filters').hidden = result.messages.length === 0;
  $('scanBadge').hidden = false;
  $('scanBadge').className = 'step-badge ok';
  $('scanBadge').textContent = `${result.messages.length} message${result.messages.length === 1 ? '' : 's'}`;
  setStep('scanCard', 'done');
  setStep('deleteCard', result.messages.length ? 'active' : 'disabled');
  $('oldestFirst').disabled = result.messages.length === 0;
  $('deleteBadge').hidden = result.messages.length === 0;
  $('deleteBadge').className = 'step-badge';
  $('deleteBadge').textContent = `${result.messages.length} ready to delete`;
  chooseFilter();
}

function chooseFilter() {
  if (!state.scan) return;
  const selected = document.querySelector('input[name=range]:checked').value;
  $('customRange').hidden = selected !== 'custom';
  const days = selected === 'all' || selected === 'custom' ? null : Number(selected);
  const boundary = days ? Date.now() - days * 86400000 : 0;
  state.filtered = state.scan.messages.filter(message => {
    const timestamp = messageTime(message);
    if (selected === 'all') return true;
    if (selected === 'custom') {
      const from = $('dateFrom').value ? new Date(`${$('dateFrom').value}T00:00:00`).getTime() : -Infinity;
      const to = $('dateTo').value ? new Date(`${$('dateTo').value}T23:59:59.999`).getTime() : Infinity;
      return timestamp && timestamp >= from && timestamp <= to;
    }
    return timestamp && timestamp < boundary;
  });
  $('customCount').textContent = selected === 'custom' ? state.filtered.length : counts(state.scan.messages).all;
  $('deleteButton').textContent = state.filtered.length === 0
    ? 'Nothing in this range'
    : selected === 'all' ? 'Unsend all' : `Unsend ${state.filtered.length} message${state.filtered.length === 1 ? '' : 's'}`;
  $('deleteButton').disabled = state.filtered.length === 0;
}

function restoreScan(job) {
  if (job.label) renderConversation(job);
  if (job.status === 'running') {
    state.running = 'scan';
    $('scanButton').disabled = true;
    $('scanStop').disabled = false;
    $('scanActions').hidden = false;
    $('scanProgress').hidden = false;
    updateScanProgress({ phase: job.progress?.pages ? 'scanning' : 'resolving', ...(job.progress || {}) });
    return;
  }
  if (job.result?.messages) {
    applyScan({ ...job.result, threadId: job.threadId, label: job.label, users: job.users, group: job.group });
    if (job.status === 'stopped') { $('scanLabel').textContent = '⏹ Scan stopped'; $('scanBar').style.width = `${Math.min(95, 20 + (job.result.pages || 0) * 4)}%`; }
    if (job.status === 'error') { $('scanLabel').textContent = job.error || 'Scan failed'; }
  }
}

async function startScan() {
  const scannedRawId = state.status?.conversation?.rawId || null;
  $('scanButton').disabled = true; $('scanProgress').hidden = false; $('scanResult').hidden = true;
  $('scanStop').disabled = false;
  $('scanActions').hidden = false;
  state.running = 'scan';
  $('scanLabel').textContent = 'Finding your conversation…';
  const result = await send('scan');
  $('scanButton').disabled = false;
  $('scanStop').disabled = true;
  $('scanActions').hidden = true;
  state.running = null;
  if (!scannedRawId || state.status?.conversation?.rawId !== scannedRawId) return;
  if (result.error && !result.messages?.length) {
    $('scanProgress').hidden = false;
    $('scanLabel').textContent = result.error;
    $('scanPercent').textContent = '';
    $('scanBar').style.width = '100%';
    return;
  }
  applyScan(result);
  if (result.error) $('scanLabel').textContent = result.error;
  else if (result.stopped) $('scanLabel').textContent = '⏹ Scan stopped';
}

function updateScanProgress(message) {
  if (message.phase === 'resolving') {
    $('scanLabel').textContent = 'Finding your conversation…';
    $('scanPercent').textContent = '';
    $('scanBar').style.width = '12%';
    return;
  }
  if (message.phase === 'resolved') { renderConversation(message); $('scanLabel').textContent = `Scanning ${message.label}…`; return; }
  $('scanLabel').textContent = `Scanning · page ${message.pages}`;
  $('scanPercent').textContent = `${message.total || 0} msgs · ${message.mine || 0} yours`;
  $('scanBar').style.width = `${Math.min(92, 8 + message.pages * 2)}%`;
}

function askDelete() {
  const count = state.filtered.length;
  const minutes = Math.ceil(count * 3.5 / 60);
  $('dialogTitle').textContent = `Unsend ${count} message${count === 1 ? '' : 's'}?`;
  $('dialogText').textContent = `${state.scan.label || 'Conversation'}\n\nEstimated time: ~${minutes} minute${minutes === 1 ? '' : 's'} (about 3.5 seconds between each message).\n\nThis can't be undone.`;
  $('confirmDialog').textContent = `Unsend ${count} message${count === 1 ? '' : 's'}`;
  $('dialog').hidden = false;
}

async function confirmDelete() {
  const access = await refreshAccess();
  if (!access.unlimited && access.remaining <= 0) {
    $('dialog').hidden = true;
    openUpgrade(true);
    return;
  }
  const deletedRawId = state.status?.conversation?.rawId || null;
  $('dialog').hidden = true;
  $('deleteButton').disabled = true; $('deleteProgress').hidden = false;
  $('deleteStop').disabled = false;
  $('deleteActions').hidden = false;
  $('filters').disabled = true;
  $('oldestFirst').disabled = true;
  state.running = 'delete';
  renderAccess();
  const result = await send({ type: 'delete', threadId: state.scan.threadId, messages: state.filtered, oldestFirst: $('oldestFirst').checked });
  $('deleteStop').disabled = true;
  $('deleteActions').hidden = true;
  $('filters').disabled = false;
  $('oldestFirst').disabled = false;
  state.running = null;
  renderAccess();
  if (!deletedRawId || state.status?.conversation?.rawId !== deletedRawId) return;
  if (result.error) { $('deleteLabel').textContent = result.error; return; }
  $('deleteLabel').textContent = result.limitReached ? 'Daily free limit reached' : result.stopped ? 'Stopped' : result.rateLimited ? '⚠ Instagram briefly blocked us' : '✓ Unsend complete';
  if (result.limitReached) openUpgrade(true);
  if (Array.isArray(result.deletedItemIds) && state.scan) {
    const deleted = new Set(result.deletedItemIds);
    state.scan.messages = state.scan.messages.filter(message => !deleted.has(message.itemId));
    applyScan({ ...state.scan, total: Number($('totalCount').textContent) || 0 });
  }
  $('deleteButton').disabled = state.filtered.length === 0;
  await maybeAskForReview(result);
}

function updateDeleteProgress(message) {
  const percent = message.total ? Math.round(message.current / message.total * 100) : 0;
  $('deleteProgress').hidden = false;
  $('deleteStop').disabled = false;
  $('deleteActions').hidden = false;
  $('deleteLabel').textContent = message.needsTab
    ? 'Instagram tab closed. Reopen the conversation and deletion resumes on its own.'
    : message.cooldown ? 'Instagram is pushing back, slowing down and retrying...' : `Unsending · ${message.current || 0}/${message.total || 0}`;
  $('deletePercent').textContent = `${percent}%`;
  $('deleteBar').style.width = `${percent}%`;
  $('deleteStats').textContent = `${message.deleted || 0} deleted · ${message.failed || 0} failed`;
  renderAccess();
  if (message.limitReached) openUpgrade(true);
}

function restoreDelete(job) {
  if (!job.progress) return;
  if (job.parentScan?.result?.messages) {
    const removed = new Set(job.result?.deletedItemIds || []);
    const messages = job.parentScan.result.messages.filter(message => !removed.has(message.itemId));
    applyScan({ ...job.parentScan.result, messages, threadId: job.parentScan.threadId, rawId: job.parentScan.rawId,
      label: job.parentScan.label, users: job.parentScan.users, group: job.parentScan.group });
  } else {
    state.scan = { threadId: job.threadId, messages: job.messages || [], label: job.label || 'Conversation' };
  }
  updateDeleteProgress(job.progress);
  $('deleteStop').disabled = job.status !== 'running';
  $('deleteActions').hidden = job.status !== 'running';
  $('filters').disabled = job.status === 'running';
  $('oldestFirst').disabled = job.status === 'running';
  if (job.status !== 'running') {
    state.running = null;
    $('deleteLabel').textContent = job.status === 'done' ? '✓ Unsend complete' : job.error || 'Stopped';
    if (job.status === 'done') maybeAskForReview({ ...job.result, jobId: job.jobId, done: true });
  }
}

$('scanButton').addEventListener('click', startScan);
$('reloadButton').addEventListener('click', async () => { await send('reloadInstagram'); $('reloadButton').disabled = true; setTimeout(refresh, 1800); });
$('filters').addEventListener('change', chooseFilter);
$('dateFrom').addEventListener('input', chooseFilter);
$('dateTo').addEventListener('input', chooseFilter);
$('deleteButton').addEventListener('click', askDelete);
$('cancelDialog').addEventListener('click', () => { $('dialog').hidden = true; });
$('confirmDialog').addEventListener('click', confirmDelete);
$('scanStop').addEventListener('click', async () => { $('scanStop').disabled = true; await send('scanStop'); });
$('deleteStop').addEventListener('click', async () => { $('deleteStop').disabled = true; await send('deleteStop'); });
$('reviewLater').addEventListener('click', async () => {
  $('reviewDialog').hidden = true;
  if (pendingReviewJobId) {
    await chrome.storage.local.set({ [REVIEW_DISMISSED_JOB_KEY]: pendingReviewJobId });
    pendingReviewJobId = null;
  }
});
$('reviewOpen').addEventListener('click', async () => {
  $('reviewDialog').hidden = true;
  pendingReviewJobId = null;
  await chrome.storage.local.set({ [REVIEW_OPENED_KEY]: true });
  await send('OPEN_REVIEW');
});
$('accessBadge').addEventListener('click', () => openUpgrade(false));
$('upgradeButton').addEventListener('click', () => openUpgrade(false));
$('closeUpgrade').addEventListener('click', () => { $('upgradeDialog').hidden = true; });
$('purchaseButton').addEventListener('click', async () => { await send('OPEN_PURCHASE'); startLicensePolling(); });
$('unlockButton').addEventListener('click', async () => {
  const key = $('licenseInput').value.trim();
  if (!key) return;
  $('unlockButton').disabled = true;
  $('licenseMessage').textContent = 'Checking license…';
  const access = await refreshAccess(true, key);
  $('unlockButton').disabled = false;
  $('licenseMessage').textContent = access.unlimited ? 'Unlimited access activated.' : 'That license key is not active.';
  if (access.unlimited) setTimeout(() => { $('upgradeDialog').hidden = true; }, 700);
});
chrome.runtime.onMessage.addListener(message => {
  if (message.type === 'ACTIVE_TAB_CHANGED') {
    if (!message.tab?.active) return;
    if (message.tab.platform !== 'instagram') {
      location.replace(message.tab.platform === 'facebook' ? 'facebook.html' : 'home.html');
    } else {
      refresh();
    }
    return;
  }
  // Progress from a job that was just stopped may arrive one event late. Do
  // not let it repopulate steps after the visible tab has already moved away.
  if (message.type === 'scanProgress' && state.running === 'scan') updateScanProgress(message);
  if (message.type === 'deleteProgress' && state.running === 'delete') updateDeleteProgress(message);
  if (message.type === 'conversationChanged') setConversation(message.conversation);
  if (message.type === 'ACCESS_STATE_CHANGED' && message.access) {
    accessState = message.access;
    renderAccess();
    if (!accessState.unlimited && accessState.used >= accessState.limit) openUpgrade(true);
  }
});
refresh();
refreshAccess();
// A cheap fallback for Chrome versions that don't reliably deliver tab events
// to an already-open side panel.
setInterval(refresh, 2000);
