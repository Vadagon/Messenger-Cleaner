const byId = elementKey => document.getElementById(elementKey);
const dispatchPanelRequest = type => chrome.runtime.sendMessage(typeof type === 'string' ? { type } : type);
let workflowState = { status: null, scan: null, filtered: [], running: null };
let resumePurgeMode = null;
const REVIEW_STATE_KEY = 'cms.feedback.reviewClicked';
const LEGACY_REVIEW_STATE_KEY = 'dm-cleaner-review-opened';
const MILESTONES = [10, 50, 100, 500, 1000];
const celebratedMilestones = new Set();
const celebrationQueue = [];
let celebrationOpen = false;
let pendingDeleteMode = 'scanned';
let heavyThreadOfferShown = false;
let accessState = { unlimited: false, platform: 'instagram', used: 0, limit: 100, remaining: 100 };
let licensePoll = null;
let refreshSequence = 0;

byId('extensionVersion').textContent = `v${chrome.runtime.getManifest().version}`;

function i18nInstagramText(key, substitutions) {
  return chrome.i18n.getMessage(key, substitutions) || key;
}

function i18nInstagramLimitText(key) {
  return i18nInstagramText(key).replace(/10|العشرة/g, String(accessState.limit || 100));
}

function installLocaleText() {
  document.documentElement.lang = chrome.i18n.getUILanguage().split('-')[0];
  document.querySelectorAll('[data-i18n]').forEach(element => {
    const message = i18nInstagramText(element.dataset.i18n);
    if (message) element.textContent = message;
  });
  document.querySelectorAll('[data-i18n-title]').forEach(element => {
    const message = i18nInstagramText(element.dataset.i18nTitle);
    if (message) element.title = message;
  });
  document.querySelectorAll('[data-i18n-placeholder]').forEach(element => {
    const message = i18nInstagramText(element.dataset.i18nPlaceholder);
    if (message) element.placeholder = message;
  });
}

async function synchronizeEntitlement(force = false, licenseKey) {
  const response = await dispatchPanelRequest({ type: force ? 'cms.entitlement.license.verify' : 'cms.entitlement.state.read', licenseKey, platform: 'instagram' }).catch(() => null);
  if (response?.ok && response.access) accessState = response.access;
  paintEntitlementMeter();
  return accessState;
}

function paintEntitlementMeter() {
  const limit = accessState.limit || 100;
  const used = Math.max(0, Math.min(limit, accessState.used || 0));
  byId('accessBadge').textContent = accessState.unlimited ? i18nInstagramText('unlimitedBadge') : i18nInstagramText('getUnlimited');
  byId('accessBadge').classList.toggle('unlimited', accessState.unlimited);
  byId('accessBadge').disabled = accessState.unlimited;
  byId('quotaCount').textContent = `${used}/${limit}`;
  byId('quotaBar').style.width = `${Math.round(used / limit * 100)}%`;
  byId('quotaProgress').hidden = accessState.unlimited || workflowState.running !== 'ig-purge-pass';
}

function presentUpgradeOffer(limitReached = false) {
  if (accessState.unlimited) return;
  byId('upgradeTitle').textContent = limitReached ? i18nInstagramLimitText('dailyLimitTitle') : i18nInstagramText('upgradeTitle');
  byId('upgradeText').textContent = limitReached
    ? i18nInstagramLimitText('dailyLimitDescription')
    : i18nInstagramText('upgradeDescription');
  byId('licenseMessage').textContent = '';
  byId('upgradeDialog').hidden = false;
}

function monitorInstagramLicense() {
  if (licensePoll) return;
  licensePoll = setInterval(async () => {
    const access = await synchronizeEntitlement(true);
    if (access.unlimited) {
      clearInterval(licensePoll);
      licensePoll = null;
      byId('upgradeDialog').hidden = true;
    }
  }, 4000);
}

function enqueueMilestone(jobId, deleted) {
  if (!jobId) return;
  for (const milestone of MILESTONES) {
    const key = `${jobId}:${milestone}`;
    if (deleted >= milestone && !celebratedMilestones.has(key)) {
      celebratedMilestones.add(key);
      celebrationQueue.push(milestone);
    }
  }
  presentMilestoneQueue();
}

function presentMilestoneQueue() {
  if (celebrationOpen || !celebrationQueue.length) return;
  const milestone = celebrationQueue.shift();
  celebrationOpen = true;
  byId('milestoneHeading').textContent = i18nInstagramText('milestoneTitle');
  byId('milestoneCopy').textContent = i18nInstagramText('milestoneMessage', [String(milestone)]);
  byId('milestoneDialog').hidden = false;
}

async function rememberReviewClick() {
  await chrome.storage.local.set({ [REVIEW_STATE_KEY]: true });
  await chrome.storage.local.remove(LEGACY_REVIEW_STATE_KEY);
  byId('igReviewEntry').hidden = true;
  byId('igCompanionOffer').hidden = false;
}

async function paintCompanionOffer() {
  const stored = await chrome.storage.local.get([REVIEW_STATE_KEY, LEGACY_REVIEW_STATE_KEY]);
  const opened = Boolean(stored[REVIEW_STATE_KEY] || stored[LEGACY_REVIEW_STATE_KEY]);
  if (!stored[REVIEW_STATE_KEY] && opened) {
    await chrome.storage.local.set({ [REVIEW_STATE_KEY]: true });
    await chrome.storage.local.remove(LEGACY_REVIEW_STATE_KEY);
  }
  byId('igReviewEntry').hidden = opened;
  byId('igCompanionOffer').hidden = !opened;
}

function setStep(cardId, mode) {
  const card = byId(cardId);
  card.classList.remove('step-disabled', 'step-active', 'step-done');
  card.classList.add(`step-${mode}`);
}

function deriveAvatarInitials(label) {
  return label.replace('@', '').split(/[\s_.-]+/).filter(Boolean).slice(0, 2).map(x => x[0]).join('').toUpperCase() || 'IG';
}

function paintAvatar(url, fallbackLabel) {
  const image = byId('avatarImage');
  const fallback = byId('avatarFallback');
  fallback.textContent = deriveAvatarInitials(fallbackLabel || 'IG');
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

function paintInstagramConnection(status) {
  const visibleConversation = status.conversation;
  // Preserve the previously rendered dispatchInstagramCommand long enough for paintThreadSelection()
  // to determine whether Chrome moved to a different tab/URL.
  workflowState.status = { ...status, conversation: workflowState.status?.conversation || null };
  workflowState.running = status.job?.status === 'running' ? status.job.type : null;
  if (status.loggedIn) {
    setStep('signInCard', 'done');
    byId('signInBadge').className = 'step-badge ok';
    byId('signInBadge').textContent = i18nInstagramText('igSignedIn');
    byId('signInText').textContent = i18nInstagramText('igSignedInAs', [String(status.userId)]);
  } else {
    setStep('signInCard', 'active');
    byId('signInBadge').className = 'step-badge waiting';
    byId('signInBadge').textContent = i18nInstagramText('waiting');
    byId('signInText').textContent = i18nInstagramText('igSignInDescription');
  }
  byId('reloadButton').hidden = !status.loggedIn || status.headersReady;
  // The visible Instagram tab is the source of truth. A saved/running job must
  // never make a conversation appear selected after the user navigates away.
  paintThreadSelection(visibleConversation);
}

function resetThreadWorkflow() {
  workflowState.scan = null;
  workflowState.filtered = [];
  byId('scanResult').hidden = true;
  byId('inventoryMeter').hidden = true;
  byId('scanActions').hidden = true;
  byId('inventoryAbort').disabled = true;
  byId('scanBadge').hidden = true;
  byId('heavyThreadOffer').hidden = true;
  heavyThreadOfferShown = false;
  byId('filters').hidden = true;
  byId('filters').disabled = true;
  byId('customRange').hidden = true;
  byId('purgeMeter').hidden = true;
  byId('deleteActions').hidden = true;
  byId('purgeAbort').disabled = true;
  byId('purgeAbort').hidden = false;
  byId('purgeResume').disabled = true;
  byId('purgeResume').hidden = true;
  resumePurgeMode = null;
  byId('deleteBadge').hidden = true;
  byId('deleteButton').textContent = i18nInstagramText('igUnsendAll');
  byId('deleteButton').disabled = true;
  byId('oldestFirst').disabled = true;
  setStep('scanCard', 'disabled');
  setStep('deleteCard', 'disabled');
}

function paintThreadSelection(conversation) {
  const previousRawId = workflowState.status?.conversation?.rawId || null;
  const nextRawId = conversation?.rawId || null;
  const conversationChanged = previousRawId !== nextRawId;
  if (!conversation || (conversationChanged && workflowState.scan?.rawId !== nextRawId)) {
    if (workflowState.running === 'ig-inventory-pass') dispatchPanelRequest('cms.instagram.inventory.stop').catch(() => {});
    if (workflowState.running === 'ig-purge-pass') dispatchPanelRequest('cms.instagram.purge.stop').catch(() => {});
    workflowState.running = null;
    resetThreadWorkflow();
  }
  if (workflowState.status) workflowState.status.conversation = conversation;
  byId('conversationEmpty').hidden = Boolean(conversation);
  byId('conversationInfo').hidden = !conversation;
  byId('conversationText').classList.toggle('selection-callout', !conversation && Boolean(workflowState.status?.loggedIn));
  if (conversation) {
    byId('conversationHandle').textContent = i18nInstagramText('igInstagramConversation');
    byId('conversationName').textContent = i18nInstagramText('igReadyToScan');
    paintAvatar(null, 'DM');
    byId('conversationBadge').className = 'step-badge ok';
    byId('conversationBadge').textContent = i18nInstagramText('igConversationDetected');
    byId('conversationText').textContent = i18nInstagramText('igReadyToScan');
    setStep('conversationCard', 'done');
    if (!workflowState.scan && workflowState.running !== 'ig-purge-pass') {
      byId('oldestFirst').disabled = true;
      setStep('scanCard', 'active');
    }
  } else {
    byId('conversationBadge').className = 'step-badge waiting';
    byId('conversationBadge').textContent = i18nInstagramText('igNoConversation');
    byId('conversationText').textContent = i18nInstagramText('igSelectConversation');
    setStep('conversationCard', workflowState.status?.loggedIn ? 'active' : 'disabled');
    setStep('scanCard', 'disabled');
    setStep('deleteCard', 'disabled');
  }
  const status = workflowState.status;
  byId('inventoryLaunch').disabled = !(status?.loggedIn && status?.headersReady && conversation);
  byId('livePurgeLaunch').disabled = byId('inventoryLaunch').disabled;
}

async function synchronizeInstagramPanel() {
  const sequence = ++refreshSequence;
  const active = await dispatchPanelRequest('cms.context.active.read').catch(() => null);
  if (sequence !== refreshSequence) return;
  if (active?.tab?.platform !== 'instagram') {
    location.replace(active?.tab?.platform === 'facebook' ? 'facebook.html' : 'home.html');
    return;
  }
  const status = await dispatchPanelRequest('cms.instagram.session.read');
  if (sequence !== refreshSequence) return;
  if (status.error) return paintPanelError(status.error);
  paintInstagramConnection(status);
  const jobMatchesVisibleConversation = status.conversation?.rawId && status.conversation.rawId === status.job?.rawId;
  if (jobMatchesVisibleConversation && status.job?.type === 'ig-inventory-pass') restoreInventoryJob(status.job);
  else if (jobMatchesVisibleConversation && status.job?.type === 'ig-purge-pass') restorePurgeJob(status.job);
}

function paintPanelError(message) {
  setStep('signInCard', 'active');
  byId('signInBadge').className = 'step-badge waiting';
  byId('signInBadge').textContent = i18nInstagramText('error');
  byId('signInText').textContent = message;
}

function paintThreadIdentity(data) {
  byId('conversationEmpty').hidden = true;
  byId('conversationInfo').hidden = false;
  const users = Array.isArray(data.users) ? data.users : [];
  const user = users[0] || null;
  if (!data.group && user) {
    const handle = user.username ? `@${user.username}` : data.label;
    byId('conversationHandle').textContent = handle || i18nInstagramText('igInstagramConversation');
    byId('conversationName').textContent = user.fullName || i18nInstagramText('igInstagramUser');
    paintAvatar(user.avatar, user.fullName || user.username || data.label);
  } else {
    byId('conversationHandle').textContent = data.label || i18nInstagramText('igGroupConversation');
    byId('conversationName').textContent = users.length ? i18nInstagramText('igParticipants', [String(users.length)]) : i18nInstagramText('igGroupConversation');
    paintAvatar(user?.avatar, data.label || 'Group');
  }
  byId('conversationBadge').className = 'step-badge ok';
  byId('conversationBadge').textContent = i18nInstagramText('igConversationDetected');
  byId('conversationText').textContent = i18nInstagramText('igReadyToScan');
  setStep('conversationCard', 'done');
}

function bucketMessagesByAge(messages) {
  const now = Date.now();
  const age = days => messages.filter(message => {
    const ms = message.timestamp > 1e14 ? message.timestamp / 1000 : message.timestamp;
    return ms && ms < now - days * 86400000;
  }).length;
  return { all: messages.length, 30: age(30), 180: age(180), 365: age(365) };
}

function normalizeMessageTime(message) {
  return message.timestamp > 1e14 ? message.timestamp / 1000 : message.timestamp;
}

function formatDateInput(ms) {
  if (!ms) return '';
  const date = new Date(ms);
  const offset = date.getTimezoneOffset() * 60000;
  return new Date(ms - offset).toISOString().slice(0, 10);
}

function applyInventoryResult(result) {
  if (!result?.messages) return;
  workflowState.scan = { threadId: result.threadId, rawId: result.rawId || workflowState.status?.conversation?.rawId || null,
    label: result.label, group: Boolean(result.group), users: result.users || [], messages: result.messages };
  paintThreadIdentity(result);
  byId('inventoryMeter').hidden = false;
  byId('inventoryAbort').disabled = true;
  byId('scanActions').hidden = true;
  byId('scanLabel').textContent = i18nInstagramText('igScanComplete');
  byId('scanPercent').textContent = i18nInstagramText('igScanCounts', [String(result.total || 0), String(result.messages.length)]);
  byId('scanBar').style.width = '100%';
  workflowState.running = null;
  byId('scanResult').style.display = 'grid';
  byId('scanResult').hidden = false;
  byId('mineCount').textContent = result.messages.length;
  byId('totalCount').textContent = result.total || 0;
  const values = bucketMessagesByAge(result.messages);
  byId('allCount').textContent = values.all; byId('old30Count').textContent = values[30];
  byId('old180Count').textContent = values[180]; byId('old365Count').textContent = values[365];
  const times = result.messages.map(normalizeMessageTime).filter(Boolean);
  if (times.length) {
    const min = formatDateInput(Math.min(...times));
    const max = formatDateInput(Math.max(...times));
    byId('dateFrom').min = min; byId('dateFrom').max = max;
    byId('dateTo').min = min; byId('dateTo').max = max;
    if (!byId('dateFrom').value) byId('dateFrom').value = min;
    if (!byId('dateTo').value) byId('dateTo').value = max;
  }
  byId('filters').disabled = result.messages.length === 0;
  byId('filters').hidden = result.messages.length === 0;
  byId('scanBadge').hidden = false;
  byId('scanBadge').className = 'step-badge ok';
  byId('scanBadge').textContent = i18nInstagramText('igMessageCount', [String(result.messages.length)]);
  setStep('scanCard', 'done');
  setStep('deleteCard', result.messages.length ? 'active' : 'disabled');
  byId('oldestFirst').disabled = result.messages.length === 0;
  byId('deleteBadge').hidden = result.messages.length === 0;
  byId('deleteBadge').className = 'step-badge';
  byId('deleteBadge').textContent = i18nInstagramText('igReadyCount', [String(result.messages.length)]);
  rebuildDeletionSelection();
}

function rebuildDeletionSelection() {
  if (!workflowState.scan) return;
  const selected = document.querySelector('input[name=range]:checked').value;
  byId('customRange').hidden = selected !== 'custom';
  const days = selected === 'all' || selected === 'custom' ? null : Number(selected);
  const boundary = days ? Date.now() - days * 86400000 : 0;
  workflowState.filtered = workflowState.scan.messages.filter(message => {
    const timestamp = normalizeMessageTime(message);
    if (selected === 'all') return true;
    if (selected === 'custom') {
      const from = byId('dateFrom').value ? new Date(`${byId('dateFrom').value}T00:00:00`).getTime() : -Infinity;
      const to = byId('dateTo').value ? new Date(`${byId('dateTo').value}T23:59:59.999`).getTime() : Infinity;
      return timestamp && timestamp >= from && timestamp <= to;
    }
    return timestamp && timestamp < boundary;
  });
  byId('customCount').textContent = selected === 'custom' ? workflowState.filtered.length : bucketMessagesByAge(workflowState.scan.messages).all;
  byId('deleteButton').textContent = workflowState.filtered.length === 0
    ? i18nInstagramText('igNothingInRange')
    : selected === 'all' ? i18nInstagramText('igUnsendAll') : i18nInstagramText('igUnsendCount', [String(workflowState.filtered.length)]);
  byId('deleteButton').disabled = workflowState.filtered.length === 0;
}

function restoreInventoryJob(job) {
  if (job.label) paintThreadIdentity(job);
  if (job.status === 'running') {
    workflowState.running = 'ig-inventory-pass';
    byId('inventoryLaunch').disabled = true;
    byId('inventoryAbort').disabled = false;
    byId('scanActions').hidden = false;
    byId('inventoryMeter').hidden = false;
    paintInventoryProgress({ phase: job.progress?.pages ? 'scanning' : 'resolving', ...(job.progress || {}) });
    return;
  }
  if (job.result?.messages) {
    applyInventoryResult({ ...job.result, threadId: job.threadId, label: job.label, users: job.users, group: job.group });
    if (job.status === 'stopped') { byId('scanLabel').textContent = i18nInstagramText('igScanStopped'); byId('scanBar').style.width = `${Math.min(95, 20 + (job.result.pages || 0) * 4)}%`; }
    if (job.status === 'error') { byId('scanLabel').textContent = job.error || i18nInstagramText('igScanFailed'); }
  }
}

async function launchInventoryPass() {
  const scannedRawId = workflowState.status?.conversation?.rawId || null;
  byId('inventoryLaunch').disabled = true; byId('inventoryMeter').hidden = false; byId('scanResult').hidden = true;
  byId('inventoryAbort').disabled = false;
  byId('scanActions').hidden = false;
  workflowState.running = 'ig-inventory-pass';
  byId('scanLabel').textContent = i18nInstagramText('igFindingConversation');
  const result = await dispatchPanelRequest('ig-inventory-pass');
  byId('inventoryLaunch').disabled = false;
  byId('inventoryAbort').disabled = true;
  byId('scanActions').hidden = true;
  workflowState.running = null;
  if (!scannedRawId || workflowState.status?.conversation?.rawId !== scannedRawId) return;
  if (result.error && !result.messages?.length) {
    byId('inventoryMeter').hidden = false;
    byId('scanLabel').textContent = result.error;
    byId('scanPercent').textContent = '';
    byId('scanBar').style.width = '100%';
    return;
  }
  applyInventoryResult(result);
  if (result.error) byId('scanLabel').textContent = result.error;
  else if (result.stopped) byId('scanLabel').textContent = i18nInstagramText('igScanStopped');
}

function paintInventoryProgress(message) {
  if (message.phase === 'resolving') {
    byId('scanLabel').textContent = i18nInstagramText('igFindingConversation');
    byId('scanPercent').textContent = '';
    byId('scanBar').style.width = '12%';
    return;
  }
  if (message.phase === 'resolved') { paintThreadIdentity(message); byId('scanLabel').textContent = i18nInstagramText('igScanningConversation', [message.label]); return; }
  byId('scanLabel').textContent = i18nInstagramText('igScanningPage', [String(message.pages)]);
  byId('scanPercent').textContent = i18nInstagramText('igScanCounts', [String(message.total || 0), String(message.mine || 0)]);
  byId('scanBar').style.width = `${Math.min(92, 8 + message.pages * 2)}%`;
  if ((message.total || 0) > 300 && !heavyThreadOfferShown) {
    heavyThreadOfferShown = true;
    byId('heavyThreadOffer').hidden = false;
  }
}

function confirmKnownQueuePurge() {
  pendingDeleteMode = 'scanned';
  const count = workflowState.filtered.length;
  const minutes = Math.ceil(count * 3.5 / 60);
  byId('dialogTitle').textContent = i18nInstagramText('igConfirmUnsendTitle', [String(count)]);
  byId('dialogText').textContent = i18nInstagramText('igConfirmUnsendText', [workflowState.scan.label || i18nInstagramText('igConversation'), String(minutes)]);
  byId('confirmDialog').textContent = i18nInstagramText('igUnsendCount', [String(count)]);
  byId('dialog').hidden = false;
}

function confirmStreamingPurge() {
  pendingDeleteMode = 'streaming';
  byId('dialogTitle').textContent = i18nInstagramText('igDeleteWithoutScanningConfirm');
  byId('dialogText').textContent = i18nInstagramText('igDeleteWithoutScanningWarning');
  byId('confirmDialog').textContent = i18nInstagramText('igStartDeletingNow');
  byId('dialog').hidden = false;
}

async function launchStreamingPurge() {
  const access = await synchronizeEntitlement();
  if (!access.unlimited && access.remaining <= 0) {
    byId('dialog').hidden = true;
    presentUpgradeOffer(true);
    return;
  }
  byId('dialog').hidden = true;
  byId('inventoryLaunch').disabled = true;
  byId('livePurgeLaunch').disabled = true;
  byId('heavyThreadOffer').hidden = true;
  byId('purgeMeter').hidden = false;
  byId('purgeAbort').disabled = false;
  byId('purgeAbort').hidden = false;
  byId('purgeResume').disabled = true;
  byId('purgeResume').hidden = true;
  byId('deleteActions').hidden = false;
  byId('deleteLabel').textContent = i18nInstagramText('igScanningAndDeleting');
  byId('deletePercent').textContent = '';
  byId('deleteBar').style.width = '12%';
  setStep('scanCard', 'done');
  setStep('deleteCard', 'active');
  workflowState.running = 'ig-purge-pass';
  resumePurgeMode = 'streaming';
  paintEntitlementMeter();
  const result = await dispatchPanelRequest('cms.instagram.purge.streaming.start');
  workflowState.running = null;
  byId('purgeAbort').disabled = true;
  byId('purgeAbort').hidden = true;
  byId('purgeResume').disabled = !result.stopped;
  byId('purgeResume').hidden = !result.stopped;
  byId('deleteActions').hidden = !result.stopped;
  if (result.error) byId('deleteLabel').textContent = result.error;
  else if (result.limitReached) byId('deleteLabel').textContent = i18nInstagramText('igDailyLimitReached');
  else if (result.stopped) byId('deleteLabel').textContent = i18nInstagramText('stopped');
  else byId('deleteLabel').textContent = i18nInstagramText('igUnsendComplete');
  if (result.limitReached) presentUpgradeOffer(true);
  enqueueMilestone(result.jobId, result.deleted || 0);
  await synchronizeInstagramPanel();
}

async function launchKnownQueuePurge() {
  if (pendingDeleteMode === 'streaming') return launchStreamingPurge();
  const access = await synchronizeEntitlement();
  if (!access.unlimited && access.remaining <= 0) {
    byId('dialog').hidden = true;
    presentUpgradeOffer(true);
    return;
  }
  const deletedRawId = workflowState.status?.conversation?.rawId || null;
  byId('dialog').hidden = true;
  byId('deleteButton').disabled = true; byId('purgeMeter').hidden = false;
  byId('purgeAbort').disabled = false;
  byId('purgeAbort').hidden = false;
  byId('purgeResume').disabled = true;
  byId('purgeResume').hidden = true;
  byId('deleteActions').hidden = false;
  byId('filters').disabled = true;
  byId('oldestFirst').disabled = true;
  workflowState.running = 'ig-purge-pass';
  resumePurgeMode = 'scanned';
  paintEntitlementMeter();
  const result = await dispatchPanelRequest({ type: 'ig-purge-pass', threadId: workflowState.scan.threadId, messages: workflowState.filtered, oldestFirst: byId('oldestFirst').checked });
  byId('purgeAbort').disabled = true;
  byId('purgeAbort').hidden = true;
  byId('filters').disabled = false;
  byId('oldestFirst').disabled = false;
  workflowState.running = null;
  paintEntitlementMeter();
  if (!deletedRawId || workflowState.status?.conversation?.rawId !== deletedRawId) return;
  if (result.error) {
    byId('deleteLabel').textContent = result.error;
    byId('deleteActions').hidden = true;
    rebuildDeletionSelection();
    return;
  }
  byId('deleteLabel').textContent = result.limitReached ? i18nInstagramText('igDailyLimitReached') : result.stopped ? i18nInstagramText('stopped') : result.rateLimited ? i18nInstagramText('igRateLimited') : i18nInstagramText('igUnsendComplete');
  if (result.limitReached) presentUpgradeOffer(true);
  if (Array.isArray(result.deletedItemIds) && workflowState.scan) {
    const deleted = new Set(result.deletedItemIds);
    workflowState.scan.messages = workflowState.scan.messages.filter(message => !deleted.has(message.itemId));
    applyInventoryResult({ ...workflowState.scan, total: Number(byId('totalCount').textContent) || 0 });
  }
  byId('deleteButton').disabled = workflowState.filtered.length === 0;
  const canResume = Boolean(result.stopped && workflowState.filtered.length);
  byId('purgeResume').disabled = !canResume;
  byId('purgeResume').hidden = !canResume;
  byId('deleteActions').hidden = !canResume;
  enqueueMilestone(result.jobId, result.deleted || 0);
}

function paintPurgeProgress(message) {
  const percent = message.total ? Math.round(message.current / message.total * 100) : null;
  byId('purgeMeter').hidden = false;
  byId('purgeAbort').disabled = false;
  byId('purgeAbort').hidden = false;
  byId('purgeResume').disabled = true;
  byId('purgeResume').hidden = true;
  byId('deleteActions').hidden = false;
  byId('deleteLabel').textContent = message.needsTab
    ? i18nInstagramText('igTabClosed')
    : message.cooldown ? i18nInstagramText('igCooldown') : message.streaming ? i18nInstagramText('igStreamingProgress', [String(message.scanned || 0), String(message.deleted || 0)]) : `Unsending · ${message.current || 0}/${message.total || 0}`;
  byId('deletePercent').textContent = percent === null ? i18nInstagramText('igLoadingOlder') : `${percent}%`;
  byId('deleteBar').style.width = percent === null ? `${Math.min(90, 12 + (message.pages || 0) * 4)}%` : `${percent}%`;
  byId('deleteStats').textContent = i18nInstagramText('igDeleteStats', [String(message.deleted || 0), String(message.failed || 0)]);
  enqueueMilestone(message.jobId, message.deleted || 0);
  paintEntitlementMeter();
  if (message.limitReached) presentUpgradeOffer(true);
}

function restorePurgeJob(job) {
  if (!job.progress) return;
  if (job.parentScan?.result?.messages) {
    const removed = new Set(job.result?.deletedItemIds || []);
    const messages = job.parentScan.result.messages.filter(message => !removed.has(message.itemId));
    applyInventoryResult({ ...job.parentScan.result, messages, threadId: job.parentScan.threadId, rawId: job.parentScan.rawId,
      label: job.parentScan.label, users: job.parentScan.users, group: job.parentScan.group });
  } else {
    workflowState.scan = { threadId: job.threadId, messages: job.messages || [], label: job.label || 'Conversation' };
    if (job.streaming) {
      setStep('scanCard', 'done');
      setStep('deleteCard', 'active');
      if (job.status === 'running') {
        byId('inventoryLaunch').disabled = true;
        byId('livePurgeLaunch').disabled = true;
      }
    }
  }
  resumePurgeMode = job.streaming ? 'streaming' : 'scanned';
  paintPurgeProgress(job.progress);
  const isRunning = job.status === 'running';
  const canResume = (job.status === 'stopped' || job.status === 'interrupted')
    && (job.streaming || workflowState.filtered.length > 0);
  byId('purgeAbort').disabled = !isRunning;
  byId('purgeAbort').hidden = !isRunning;
  byId('purgeResume').disabled = !canResume;
  byId('purgeResume').hidden = !canResume;
  byId('deleteActions').hidden = !(isRunning || canResume);
  byId('filters').disabled = job.status === 'running';
  byId('oldestFirst').disabled = job.status === 'running';
  if (job.status !== 'running') {
    workflowState.running = null;
    byId('deleteLabel').textContent = job.status === 'done' ? i18nInstagramText('igUnsendComplete') : job.error || i18nInstagramText('stopped');
    if (canResume) byId('deletePercent').textContent = '';
    enqueueMilestone(job.jobId, job.result?.deleted || job.progress?.deleted || 0);
  }
}

byId('inventoryLaunch').addEventListener('click', launchInventoryPass);
byId('livePurgeLaunch').addEventListener('click', confirmStreamingPurge);
byId('acceptLivePurge').addEventListener('click', async () => {
  await dispatchPanelRequest('cms.instagram.inventory.stop');
  for (let attempt = 0; attempt < 20; attempt++) {
    const status = await dispatchPanelRequest('cms.instagram.session.read').catch(() => null);
    if (status?.job?.status !== 'running') break;
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  confirmStreamingPurge();
});
byId('reloadButton').addEventListener('click', async () => { await dispatchPanelRequest('cms.instagram.tab.reload'); byId('reloadButton').disabled = true; setTimeout(synchronizeInstagramPanel, 1800); });
byId('filters').addEventListener('change', rebuildDeletionSelection);
byId('dateFrom').addEventListener('input', rebuildDeletionSelection);
byId('dateTo').addEventListener('input', rebuildDeletionSelection);
byId('deleteButton').addEventListener('click', confirmKnownQueuePurge);
byId('cancelDialog').addEventListener('click', () => { byId('dialog').hidden = true; });
byId('confirmDialog').addEventListener('click', launchKnownQueuePurge);
byId('inventoryAbort').addEventListener('click', async () => { byId('inventoryAbort').disabled = true; await dispatchPanelRequest('cms.instagram.inventory.stop'); });
byId('purgeAbort').addEventListener('click', async () => { byId('purgeAbort').disabled = true; await dispatchPanelRequest('cms.instagram.purge.stop'); });
byId('purgeResume').addEventListener('click', () => {
  if (resumePurgeMode === 'streaming') confirmStreamingPurge();
  else if (workflowState.filtered.length) confirmKnownQueuePurge();
});
byId('milestoneDismiss').addEventListener('click', async () => {
  byId('milestoneDialog').hidden = true;
  celebrationOpen = false;
  presentMilestoneQueue();
});
byId('milestoneReview').addEventListener('click', async () => {
  byId('milestoneDialog').hidden = true;
  celebrationOpen = false;
  await rememberReviewClick();
  await dispatchPanelRequest({ type: 'cms.feedback.review.open', platform: 'instagram' });
  presentMilestoneQueue();
});
byId('igReviewEntry').addEventListener('click', async () => {
  await rememberReviewClick();
  await dispatchPanelRequest({ type: 'cms.feedback.review.open', platform: 'instagram' });
});
byId('igCompanionOffer').addEventListener('click', () => dispatchPanelRequest({ type: 'cms.companion.open', platform: 'instagram' }));
byId('accessBadge').addEventListener('click', () => presentUpgradeOffer(false));
byId('upgradeButton').addEventListener('click', () => presentUpgradeOffer(false));
byId('closeUpgrade').addEventListener('click', () => { byId('upgradeDialog').hidden = true; });
byId('purchaseButton').addEventListener('click', async () => { await dispatchPanelRequest('cms.commerce.checkout.open'); monitorInstagramLicense(); });
byId('unlockButton').addEventListener('click', async () => {
  const key = byId('licenseInput').value.trim();
  if (!key) return;
  byId('unlockButton').disabled = true;
  byId('licenseMessage').textContent = i18nInstagramText('checkingLicense');
  const access = await synchronizeEntitlement(true, key);
  byId('unlockButton').disabled = false;
  byId('licenseMessage').textContent = access.unlimited ? i18nInstagramText('licenseActivated') : i18nInstagramText('licenseInvalid');
  if (access.unlimited) setTimeout(() => { byId('upgradeDialog').hidden = true; }, 700);
});
chrome.runtime.onMessage.addListener(message => {
  if (message.type === 'cms.context.active.changed') {
    if (!message.tab?.active) return;
    if (message.tab.platform !== 'instagram') {
      location.replace(message.tab.platform === 'facebook' ? 'facebook.html' : 'home.html');
    } else {
      synchronizeInstagramPanel();
    }
    return;
  }
  // Progress from a job that was just stopped may arrive one event late. Do
  // not let it repopulate steps after the visible tab has already moved away.
  if (message.type === 'cms.instagram.inventory.progress' && workflowState.running === 'ig-inventory-pass') paintInventoryProgress(message);
  if (message.type === 'cms.instagram.purge.progress' && workflowState.running === 'ig-purge-pass') paintPurgeProgress(message);
  if (message.type === 'cms.instagram.thread.changed') paintThreadSelection(message.conversation);
  if (message.type === 'cms.entitlement.state.changed' && message.access?.platform === 'instagram') {
    accessState = message.access;
    paintEntitlementMeter();
    if (!accessState.unlimited && accessState.used >= accessState.limit) presentUpgradeOffer(true);
  }
});
installLocaleText();
paintCompanionOffer();
synchronizeInstagramPanel();
synchronizeEntitlement();
// A cheap fallback for Chrome versions that don't reliably deliver tab events
// to an already-open side panel.
setInterval(synchronizeInstagramPanel, 2000);
