chrome.action.onClicked.addListener(tab => {
  if (/^https?:\/\//.test(tab.url || '')) chrome.tabs.create({ url: chrome.runtime.getURL('panel.html') + '?tab=' + tab.id });
});
