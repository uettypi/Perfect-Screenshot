/**
 * chrome.debugger（CDP）会话封装。
 * 之所以用 CDP 而不是 captureVisibleTab：Page.captureScreenshot 支持
 * captureBeyondViewport，可以在**不滚动**（因此不会触发吸顶、懒加载重排）
 * 的情况下一次性渲染出视口之外的全部内容。
 */

let attachedTab = null;
let interruption = null;

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === attachedTab) {
    attachedTab = null;
    interruption = reason === 'target_closed' ? '截图标签页已关闭' : '调试连接已中断，截图已取消';
  }
});

export function isAttached(tabId) {
  return attachedTab != null && (tabId == null || attachedTab === tabId);
}

export function getInterruption() {
  return interruption;
}

export async function attach(tabId) {
  interruption = null;
  if (attachedTab === tabId) return;
  if (attachedTab != null) throw new Error('已有其他截图正在占用调试接口');
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    throw new Error('无法连接调试接口（' + (e.message || e) + '）。若 DevTools 开着，先关掉它。');
  }
  attachedTab = tabId;
}

export async function send(tabId, method, params) {
  if (!isAttached(tabId)) throw new Error(interruption || '调试接口已断开');
  try {
    return await chrome.debugger.sendCommand({ tabId }, method, params || {});
  } catch (e) {
    throw new Error(interruption || ('CDP ' + method + ' 失败：' + (e.message || e)));
  }
}

export async function detach(tabId) {
  if (!isAttached(tabId)) return;
  attachedTab = null;
  try { await chrome.debugger.detach({ tabId }); } catch {}
}
