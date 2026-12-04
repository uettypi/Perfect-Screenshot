/**
 * Service Worker：消息路由、进度广播、单飞锁、下载与预览页。
 */

import { DEFAULTS, getSettings, normalizeSettings, setSettings } from './settings.js';
import { runCapture } from './pipeline.js';
import { closeOffscreen, revokeUrl } from './offscreen-client.js';

let busy = false;
let busyTabId = null;
let lastProgress = { phase: 'idle', text: '就绪', pct: 0, ts: Date.now() };
let badgeTimer;
let closing;
const progressKey = 'ps-last-capture';

// MV3 后台会休眠。只在任务开始和结束时记录状态，供下次打开面板时读取。
const ready = (async () => {
  const entry = (await chrome.storage.session.get(progressKey))[progressKey];
  if (entry?.phase === 'start') {
    lastProgress = { phase: 'error', text: '上次截图已中断，请重新截取。', pct: 0, ts: Date.now() };
    await rememberProgress();
  } else if (entry) {
    lastProgress = entry;
  }
  setBadge('');
})().catch(() => {});

function rememberProgress() {
  return chrome.storage.session.set({ [progressKey]: lastProgress }).catch(() => {});
}

/* ------------------------------------------------------------------ */
/*  进度广播                                                           */
/* ------------------------------------------------------------------ */
function report(phase, text, pct) {
  lastProgress = { phase: phase, text: text, pct: typeof pct === 'number' ? pct : null, ts: Date.now() };
  try {
    chrome.runtime.sendMessage({ type: 'ps:progress', state: lastProgress }).catch(() => {});
  } catch (e) {}
  if (phase === 'done') setBadge('OK', '#137333');
  else if (phase === 'error') setBadge('!', '#d93025');
  else if (phase === 'warning') setBadge('!', '#b06000');
  else if (phase === 'fallback') setBadge('...', '#b06000');
  else setBadge('...', '#1a73e8');
}

function setBadge(text, color) {
  try {
    chrome.action.setBadgeText({ text: text || '' }).catch(() => {});
    if (color) chrome.action.setBadgeBackgroundColor({ color }).catch(() => {});
  } catch (e) {}
}

function clearBadgeSoon(ms) {
  clearTimeout(badgeTimer);
  badgeTimer = setTimeout(() => setBadge(''), ms);
}

/* ------------------------------------------------------------------ */
/*  文件名                                                             */
/* ------------------------------------------------------------------ */
function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

function extOf(type) {
  return type === 'image/jpeg' ? 'jpg' : 'png';
}

function fileStem(name) {
  let stem = (name || '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim().replace(/^\.+|[. ]+$/g, '');
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem)) stem = '_' + stem;
  // 单个路径分量通常最多 255 字节，给尺寸和扩展名留出空间。
  const chars = Array.from(stem);
  const encoder = new TextEncoder();
  let bytes = 0;
  let i = 0;
  while (i < chars.length && (bytes += encoder.encode(chars[i]).length) <= 180) i++;
  return chars.slice(0, i).join('') || 'perfect-screenshot-' + stamp();
}

/* ------------------------------------------------------------------ */
/*  截图主流程                                                         */
/* ------------------------------------------------------------------ */
async function capture(tabId, overrides) {
  await ready;
  if (busy) {
    return { ok: false, busy: true, state: lastProgress, error: '上一张还在处理中，请稍候…' };
  }
  busy = true;
  busyTabId = tabId;
  clearTimeout(badgeTimer);
  report('start', '准备中…', 0);

  try {
    await rememberProgress();
    await closing;
    const settings = normalizeSettings(overrides, await getSettings());
    settings.name = fileStem(settings.name);

    const result = await runCapture(tabId, settings, report);

    /* 自动保存 */
    let savedAs = null;
    const warnings = [];
    if (settings.autoSave) {
      try {
        /* 直接保存到浏览器默认下载目录，不建子文件夹 */
        const filename = settings.name + '-' + result.width + 'x' + result.height + '.' + extOf(result.type);
        await chrome.downloads.download({
          url: result.url,
          filename: filename,
          saveAs: !!settings.saveAs,
          conflictAction: 'uniquify',
        });
        savedAs = filename;
      } catch (e) {
        warnings.push('自动下载未启动：' + String((e && e.message) || e));
      }
    }

    /* 打开预览页 */
    if (settings.autoOpenViewer) {
      try {
        const viewer = chrome.runtime.getURL('src/viewer/viewer.html') + '#' + encodeURIComponent(result.id);
        await chrome.tabs.create({ url: viewer, active: true });
      } catch (e) {
        warnings.push('打开预览失败：' + String((e && e.message) || e));
      }
    }

    await revokeUrl(result.url, 60000);
    const message = '已截取 ' + result.width + ' × ' + result.height + ' px' +
      (savedAs ? '，已开始下载' : '') + (warnings.length ? '。' + warnings.join('。') : '');
    report(warnings.length ? 'warning' : 'done', message, 100);
    clearBadgeSoon(warnings.length ? 8000 : 5000);
    return { ...result, ok: true, savedAs, warnings, message };
  } catch (err) {
    const msg = String((err && err.message) || err);
    report('error', msg);
    clearBadgeSoon(8000);
    return { ok: false, error: msg };
  } finally {
    busy = false;
    busyTabId = null;
    await rememberProgress();
  }
}

/* ------------------------------------------------------------------ */
/*  消息                                                               */
/* ------------------------------------------------------------------ */
async function activeTabId() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id;
}

const handlers = new Map([
  ['ps:start', async (msg) => capture(msg.tabId ?? await activeTabId(), msg.opts)],
  ['ps:state', async () => {
    await ready;
    return { ok: true, busy, tabId: busyTabId, state: lastProgress };
  }],
  ['ps:settings-get', async () => ({ ok: true, settings: await getSettings() })],
  ['ps:settings-set', async (msg) => ({ ok: true, settings: await setSettings(msg.patch) })],
  ['ps:close-offscreen', async () => {
    if (busy) return { ok: false, error: '截图进行中，无法关闭后台画布。' };
    if (!closing) closing = closeOffscreen().finally(() => { closing = null; });
    await closing;
    return { ok: true };
  }],
]);

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target === 'offscreen') return;
  const handler = handlers.get(msg?.type);
  if (!handler) return;
  handler(msg).then(sendResponse, (err) => sendResponse({ ok: false, error: String(err?.message || err) }));
  return true;
});

/* ------------------------------------------------------------------ */
/*  快捷键                                                             */
/* ------------------------------------------------------------------ */
chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== 'capture-perfect') return;
  try {
    await capture(tab?.id ?? await activeTabId(), null);
  } catch (err) {
    if (!busy) {
      report('error', String(err?.message || err), 0);
      clearBadgeSoon(8000);
    }
  }
});

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === 'install') {
    try {
      await chrome.tabs.create({ url: chrome.runtime.getURL('src/viewer/viewer.html#welcome') });
    } catch (e) {}
  }
});

export { DEFAULTS };
