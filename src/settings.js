/**
 * 默认设置与读写。
 * mode:
 *   auto   —— 先尝试「展开模式」，失败自动回落「滚动拼接」
 *   expand —— 只走展开模式（质量最高，依赖 chrome.debugger）
 *   scroll —— 只走滚动拼接（真实滚动，兼容虚拟列表，速度较慢）
 */
export const DEFAULTS = {
  mode: 'auto',
  scale: 'auto',        // 'auto' 跟随屏幕 DPR，也可 1 / 2 / 3
  format: 'png',        // png | jpeg
  quality: 0.92,
  settle: 320,          // 每次注入后的稳定等待（ms）
  rounds: 4,            // 展开轮次（内层 → 外层需要多轮）
  aggressive: true,     // 强力解除高度/最大高度/flex 限制
  horizontal: false,    // 是否同时展开横向滚动与超宽内容
  openDetails: true,    // 展开 <details>
  lazyTour: true,       // 截图前做一遍滚动巡视，唤醒懒加载
  lazySteps: 40,
  lazyPause: 90,
  delay: 520,           // 滚动拼接模式下每屏之间的等待（captureVisibleTab 限 2 次/秒）
  preExpand: false,     // 滚动拼接前是否先展开滚动容器
  keepExpanded: false,  // 截完不还原页面（默认还原）
  autoSave: true,       // 自动下载
  autoOpenViewer: true, // 自动打开结果预览页
  saveAs: false,        // 下载时弹「另存为」
  maxPixels: 120000000, // 单张图最大像素数，超出自动降采样
  debug: false,
};

const KEY = 'ps-settings-v1';

export function normalizeSettings(values = {}, base = DEFAULTS) {
  const next = { ...base };
  if (!values || typeof values !== 'object') return next;
  for (const key of Object.keys(DEFAULTS)) {
    if (!Object.hasOwn(values, key)) continue;
    const value = values[key];
    if (key === 'mode') {
      if (['auto', 'expand', 'scroll'].includes(value)) next.mode = value;
    } else if (key === 'format') {
      if (['png', 'jpeg'].includes(value)) next.format = value;
    } else if (key === 'scale') {
      if (value === 'auto') next.scale = value;
      else if (typeof value === 'number' || typeof value === 'string') {
        const scale = Number(value);
        if (Number.isFinite(scale) && scale > 0) next.scale = scale;
      }
    } else if (typeof DEFAULTS[key] === 'boolean') {
      if (typeof value === 'boolean') next[key] = value;
    } else if (key === 'quality') {
      if (Number.isFinite(value) && value >= 0 && value <= 1) next.quality = value;
    } else {
      const min = ['rounds', 'maxPixels', 'lazySteps'].includes(key) ? 1 : 0;
      if (Number.isSafeInteger(value) && value >= min && value <= 0x7fffffff) next[key] = value;
    }
  }
  if (Object.hasOwn(values, 'name') && typeof values.name === 'string') next.name = values.name;
  return next;
}

async function readSettings() {
  const got = await chrome.storage.sync.get(KEY);
  return normalizeSettings(got[KEY]);
}

// 所有写入都经过后台，按到达顺序合并，防止并发读改写丢掉另一个字段。
let pending = Promise.resolve();
export function getSettings() {
  return pending.then(readSettings);
}

export function setSettings(patch) {
  const update = pending.then(async () => {
    const next = normalizeSettings(patch, await readSettings());
    await chrome.storage.sync.set({ [KEY]: next });
    return next;
  });
  pending = update.catch(() => {});
  return update;
}
