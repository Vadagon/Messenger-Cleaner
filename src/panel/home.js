const $ = id => document.getElementById(id);

document.documentElement.lang = chrome.i18n.getUILanguage().split('-')[0];
document.querySelectorAll('[data-i18n]').forEach(element => {
  const message = chrome.i18n.getMessage(element.dataset.i18n);
  if (message) element.textContent = message;
});

function routePanelForTab(tab) {
  const platform = tab?.platform || 'home';
  if (platform === 'facebook' || platform === 'instagram') {
    location.replace(`${platform}.html`);
  }
}

async function synchronizeHomeRoute() {
  const response = await chrome.runtime.sendMessage({ type: 'cms.context.active.read' }).catch(() => null);
  routePanelForTab(response?.tab);
}

document.querySelectorAll('[data-platform]').forEach(button => {
  button.addEventListener('click', async () => {
    const platform = button.dataset.platform;
    button.disabled = true;

    try {
      const result = await chrome.runtime.sendMessage({ type: 'cms.navigation.platform.open', platform });
      if (!result?.ok) throw new Error(result?.error || `Could not open ${platform}.`);
      // Route from the actual active tab. The user may have switched tabs while
      // the new page was opening, so the clicked platform is not authoritative.
      await synchronizeHomeRoute();
    } catch (error) {
      console.error(error);
      button.disabled = false;
    }
  });
});

chrome.runtime.onMessage.addListener(message => {
  if (message.type === 'cms.context.active.changed' && message.tab?.active) {
    routePanelForTab(message.tab);
  }
});

synchronizeHomeRoute();
