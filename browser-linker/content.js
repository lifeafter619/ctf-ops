'use strict';
// This function is serialized into the isolated world; never accept executable page instructions.
function extractChallenge(profile, expectedOrigin, action = 'read') {
  if (location.origin !== expectedOrigin) throw new Error('Selected tab left the authorized origin');
  const text = (selector, fallback, limit) => {
    const node = selector ? document.querySelector(selector) : fallback;
    return (node?.innerText || node?.textContent || '').trim().slice(0, limit);
  };
  const links = selector => {
    const output = [], seen = new Set();
    for (const a of document.querySelectorAll(selector)) {
      if (!a.href || !/^https?:\/\//.test(a.href) || seen.has(a.href)) continue;
      seen.add(a.href); output.push({ url: a.href, name: (a.download || a.textContent || '').trim().slice(0, 120) });
      if (output.length >= 100) break;
    }
    return output;
  };
  if (action === 'list') return links(profile.listSelector || 'a[href]').filter(a => new URL(a.url).origin === expectedOrigin);
  const dynamic = [...document.querySelectorAll('button')].slice(0, 300).some(b => /(?:创建|启动|开启|销毁|延长|续期).{0,12}(?:靶机|实例|容器)|(?:create|start|renew|destroy).{0,12}(?:instance|container)/i.test(b.textContent || ''));
  return { detectedDynamic: dynamic, sourceId: text(profile.idSelector, null, 4096) || location.href, url: location.href,
    title: text(profile.titleSelector, null, 500) || document.title.slice(0, 500),
    desc: text(profile.descSelector, document.body, 262144), target: text(profile.targetSelector, null, 4096),
    attachments: profile.fileSelector ? links(profile.fileSelector) : [] };
}
if (typeof module !== 'undefined') module.exports = { extractChallenge };
