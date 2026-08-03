const $ = id => document.getElementById(id);

function showPanelForActiveTab(tab) {
  const platform = tab?.platform || 'home';
  if (platform === 'facebook' || platform === 'instagram') {
    location.replace(`${platform}.html`);
  }
}

async function syncWithActiveTab() {
  const response = await chrome.runtime.sendMessage({ type: 'GET_ACTIVE_TAB' }).catch(() => null);
  showPanelForActiveTab(response?.tab);
}

document.querySelectorAll('[data-platform]').forEach(button => {
  button.addEventListener('click', async () => {
    const platform = button.dataset.platform;
    button.disabled = true;

    try {
      const result = await chrome.runtime.sendMessage({ type: 'OPEN_PLATFORM', platform });
      if (!result?.ok) throw new Error(result?.error || `Could not open ${platform}.`);
      // Route from the actual active tab. The user may have switched tabs while
      // the new page was opening, so the clicked platform is not authoritative.
      await syncWithActiveTab();
    } catch (error) {
      console.error(error);
      button.disabled = false;
    }
  });
});

chrome.runtime.onMessage.addListener(message => {
  if (message.type === 'ACTIVE_TAB_CHANGED' && message.tab?.active) {
    showPanelForActiveTab(message.tab);
  }
});

syncWithActiveTab();
