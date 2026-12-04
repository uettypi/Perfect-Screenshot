/**
 * 截图流水线。
 *
 * 展开模式（默认，质量最高）：
 *   0. 滚动巡视 → 唤醒懒加载
 *   1. 多轮注入 psExpand：DOM 深度倒序（内 → 外）逐个撕开滚动容器 / 裁切容器
 *   2. 每轮后注入 psApplyFrames：子框架上报的内容高度 → 把 <iframe> 撑高
 *      → 再回到第 1 步把外层容器继续撑开（真正的"从内到外"）
 *   3. psUnstick：position:fixed 就地在文档坐标固定，避免每片重复
 *   4. psWaitAssets：字体 / 图片 / 两帧绘制
 *   5. psMeasure：拿到整页尺寸
 *   6. CDP Page.captureScreenshot + captureBeyondViewport 分片抓取
 *   7. offscreen 画布逐片拼接 → PNG/JPEG → IndexedDB
 *   8. psRestore：精确还原页面
 *
 * 滚动拼接模式（兜底 / 虚拟列表友好）：
 *   captureVisibleTab 逐屏抓取，按真实滚动偏移拼合，自动裁掉重叠与吸顶元素。
 */

import { attach, detach, send, isAttached, getInterruption } from './cdp.js';
import {
  psExpand, psApplyFrames, psMeasure, psWaitAssets, psLazyTour,
  psUnstick, psRestore, psPrepareStitch, psScrollTo, psHideSticky,
} from './frames.js';
import { stitchBegin, stitchTile, stitchFinish, stitchAbort, revokeUrl } from './offscreen-client.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms | 0)));

/* ------------------------------------------------------------------ */
/*  注入工具                                                           */
/* ------------------------------------------------------------------ */
/* 注入调用一律加看门狗：任何一个框架卡住都不能让整张截图挂死 */
async function withTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + ' 超时')), ms);
    })]);
  } finally { clearTimeout(timer); }
}

class CaptureInterrupted extends Error {}

async function currentFrames(page, allFrames) {
  const { tabId } = page;
  const probe = { target: { tabId, allFrames }, func: () => true };
  let frames;
  try {
    frames = await withTimeout(chrome.scripting.executeScript(probe), 25000, '读取页面框架');
  } catch (err) {
    if (allFrames) return currentFrames(page, false);
    throw new CaptureInterrupted('截图页面已关闭、已跳转或不允许注入脚本：' + err.message);
  }
  const main = frames.find(f => f.frameId === 0);
  if (!main?.documentId || (page.documentId && page.documentId !== main.documentId)) {
    throw new CaptureInterrupted('截图期间页面已跳转');
  }
  page.documentId = main.documentId;
  return frames;
}

function execute(page, documentIds, func, args = [], timeout = 25000) {
  return withTimeout(chrome.scripting.executeScript({
    target: { tabId: page.tabId, documentIds }, func, args,
  }), timeout, func.name);
}

async function injectAll(page, func, args, timeout) {
  const frames = await currentFrames(page, true);
  const results = await Promise.allSettled(frames.map(async ({ frameId, documentId }) => {
    try {
      if (func === psExpand && !page.prepared.has(documentId)) {
        page.prepared.add(documentId);
        await execute(page, [documentId], psPrepareStitch, [{ expand: true }]);
      }
      if (func === psPrepareStitch) page.prepared.add(documentId);
      const [entry] = await execute(page, [documentId], func, args, timeout);
      if (!entry || entry.result?.ok === false || entry.error) {
        throw new Error(entry?.result?.error || entry?.error?.message || '脚本未能完成：' + func.name);
      }
      return entry;
    } catch (err) {
      if (frameId === 0) throw err;
      return null; // 子框架可能已从页面移除
    }
  }));
  const failure = results.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  return results.map(result => result.value).filter(Boolean);
}

async function injectMain(page, func, args, timeout) {
  const [entry] = await execute(page, [page.documentId], func, args, timeout);
  if (!entry?.result || entry.result.ok === false) throw new Error(entry?.result?.error || '截图页面未能完成：' + func.name);
  return entry.result;
}

async function restore(page) {
  // 先还原所有 iframe 盒子的尺寸，再还原框架内部的滚动位置。
  for (const stage of ['layout', 'scroll']) {
    await Promise.all([...page.prepared].map(id => execute(page, [id], psRestore, [stage]).catch(() => {})));
  }
  page.prepared.clear();
}

async function activateTarget(page) {
  const { tabId } = page;
  const { windowId } = await chrome.tabs.get(tabId);
  const [previous] = await chrome.tabs.query({ active: true, windowId });
  let switchedAway = false;
  const onActivated = active => {
    if (active.windowId === windowId && active.tabId !== tabId) switchedAway = true;
  };
  await chrome.tabs.update(tabId, { active: true });
  chrome.tabs.onActivated.addListener(onActivated);
  return {
    windowId,
    async check() {
      const tab = await chrome.tabs.get(tabId);
      if (switchedAway || !tab.active || tab.windowId !== windowId) {
        throw new CaptureInterrupted('截图期间已切换标签页，截图已取消');
      }
      await currentFrames(page, false);
    },
    async release() {
      chrome.tabs.onActivated.removeListener(onActivated);
      if (!switchedAway && previous?.id != null && previous.id !== tabId) {
        const current = await chrome.tabs.query({ active: true, windowId }).catch(() => []);
        if (current[0]?.id === tabId) await chrome.tabs.update(previous.id, { active: true }).catch(() => {});
      }
    },
  };
}

// 启用或解除调试时浏览器提示条会改变视口，后台标签重新激活时还会恢复绘制。
async function waitForViewport(page, target) {
  const deadline = Date.now() + 3000;
  let stableSince = 0;
  let previous;
  while (Date.now() < deadline) {
    await target.check();
    const current = await injectMain(page, () => [
      innerWidth, innerHeight, visualViewport.width, visualViewport.height, devicePixelRatio,
    ]);
    if (!previous || current.some((value, i) => value !== previous[i])) {
      stableSince = Date.now();
      previous = current;
    } else if (Date.now() - stableSince >= 350) return;
    await sleep(80);
  }
  throw new Error('浏览器视口尺寸持续变化，请稍后重试截图');
}

function sumField(results, field) {
  let n = 0;
  for (const r of results) {
    const v = r && r.result && r.result[field];
    if (typeof v === 'number') n += v;
  }
  return n;
}

/* captureVisibleTab 有 2 次/秒的硬限制，撞上就退回重试 */
async function grabVisible(winId, checkTarget) {
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    try {
      await checkTarget();
      return await withTimeout(chrome.tabs.captureVisibleTab(winId, { format: 'png' }), 15000, '抓取可见区域');
    } catch (e) {
      lastErr = e;
      const msg = String((e && e.message) || e);
      if (!/MAX_CAPTURE_VISIBLE_TAB|quota/i.test(msg)) break;
      await sleep(560);
    }
  }
  throw lastErr || new Error('抓取可见区域失败');
}

/* ------------------------------------------------------------------ */
/*  主入口                                                             */
/* ------------------------------------------------------------------ */
export async function runCapture(tabId, opts, report) {
  if (tabId == null) throw new Error('没有找到可用的标签页');
  report = report || (() => {});

  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (e) {
    throw new Error('标签页不存在');
  }
  const url = (tab && tab.url) || '';
  if (/^(chrome|edge|about|devtools|chrome-extension|chrome-untrusted|view-source):/i.test(url)) {
    throw new Error('浏览器内部页面（' + url.split(':')[0] + ':）不允许截图，请换普通网页。');
  }

  const mode = opts.mode === 'expand' || opts.mode === 'scroll' ? opts.mode : 'auto';

  const page = { tabId, documentId: null, prepared: new Set() };
  await currentFrames(page, false);
  await injectAll(page, psRestore, ['layout']);
  await injectAll(page, psRestore, ['scroll']);

  if (mode === 'scroll') return scrollAndCapture(page, opts, report);

  try {
    return await expandAndCapture(page, opts, report);
  } catch (err) {
    if (getInterruption()) throw new CaptureInterrupted(getInterruption());
    if (mode === 'auto' && !(err instanceof CaptureInterrupted)) {
      await currentFrames(page, false);
      report('fallback', '展开模式未完成（' + String((err && err.message) || err) + '），改用滚动拼接…');
      return scrollAndCapture(page, opts, report);
    }
    throw err;
  }
}

/* ================================================================== */
/*  展开模式                                                           */
/* ================================================================== */
async function expandAndCapture(page, opts, report) {
  const { tabId } = page;
  let complete = false;
  const started = Date.now();
  let attachedHere = false;
  let target;
  let scrollbarsHidden = false;

  try {
    report('attach', '连接调试接口…');
    await attach(tabId);
    attachedHere = true;
    target = await activateTarget(page);
    await target.check();
    try { await send(tabId, 'Page.enable'); } catch (e) {}
    await injectAll(page, psPrepareStitch, [{ expand: true }]);

    /* ---- 0. 懒加载巡视 ---- */
    if (opts.lazyTour) {
      report('lazy', '滚动巡视，唤醒懒加载内容…');
      await injectAll(page, psLazyTour, [{ maxSteps: opts.lazySteps, pause: opts.lazyPause }],
        25000 + Math.min(opts.lazySteps, 300) * opts.lazyPause);
      await sleep(120);
    }
    await injectAll(page, psWaitAssets, [{ timeout: 4000 }]);

    /* ---- 1+2. 多轮：从内到外展开 → 子框架撑高 iframe → 再展开 ---- */
    for (let round = 1; round <= Math.max(1, opts.rounds); round++) {
      await target.check();
      report('expand', '从内到外展开滚动容器（第 ' + round + ' 轮）…');
      const res = await injectAll(page, psExpand, [{
        aggressive: opts.aggressive,
        horizontal: opts.horizontal,
        openDetails: opts.openDetails,
      }]);
      const expanded = sumField(res, 'expanded');
      const fixed = sumField(res, 'fixed');
      const cv = sumField(res, 'contentVisibility');

      await sleep(opts.settle);

      const applied = await injectAll(page, psApplyFrames, [{ horizontal: opts.horizontal, sizes: res.map(r => r.result) }]);
      const changedFrames = sumField(applied, 'changed');

      report(
        'expand',
        '第 ' + round + ' 轮：展开容器 ' + expanded + ' 个，解滚动锁 ' + fixed +
        ' 个，撑高框架 ' + changedFrames + ' 个' + (cv ? '，恢复渲染 ' + cv + ' 处' : '')
      );

      if (round >= 2 && expanded === 0 && changedFrames === 0 && fixed === 0 && cv === 0) {
        report('expand', '布局已稳定，共 ' + round + ' 轮');
        break;
      }
      await sleep(opts.settle);
    }

    /* ---- 3. 解固定 ---- */
    report('unstick', '解固定头部 / 悬浮层…');
    const unstuck = await injectAll(page, psUnstick, []);
    report('unstick', '已就地固定 ' + sumField(unstuck, 'unstuck') + ' 个元素');

    /* ---- 4. 等资源 ---- */
    report('assets', '等待字体与图片…');
    await injectAll(page, psWaitAssets, [{ timeout: 4000 }]);
    await sleep(Math.max(80, opts.settle));

    /* ---- 4.9 隐藏滚动条并重新测量 ----
       否则每一片的底部都会带上一条横向滚动条，拼出来就是一排横纹；
       隐藏后视口宽度会变，所以必须重新量一次。 */
    report('assets', '隐藏滚动条并重新测量…');
    try {
      await send(tabId, 'Emulation.setScrollbarsHidden', { hidden: true });
      scrollbarsHidden = true;
    } catch (e) {}
    /* ---- 5. 等待激活和调试提示条引起的视口变化结束，再测量最终布局 ---- */
    await waitForViewport(page, target);
    const size = await injectMain(page, psMeasure, [{ horizontal: opts.horizontal }]);
    if (!size || !size.w || !size.h) throw new Error('无法测量页面尺寸（页面可能已跳转）');

    /* ---- 5.1 计算输出倍率（受像素预算约束） ---- */
    const budget = opts.maxPixels || 120000000;
    const targetDpr = opts.scale === 'auto' || opts.scale == null ? size.dpr || 1 : Number(opts.scale) || 1;
    const dpr = pickScale(size.w, size.h, targetDpr, budget);

    const W = Math.max(1, Math.round(size.w));
    const H = Math.max(1, Math.round(size.h));
    const outW = Math.max(1, Math.round(W * dpr));
    const outH = Math.max(1, Math.round(H * dpr));

    report('capture', '整页尺寸 ' + W + ' × ' + H + ' CSS px，输出 ' + outW + ' × ' + outH + ' px');

    /* ---- 6. 分片抓取 + 7. 拼接 ----
       重要：captureBeyondViewport 不会光栅化视口之外的 iframe / canvas / video
       （跨进程帧在视口外抓出来就是一块白）。所以页面里存在这类"活"元素时，
       必须把每一片真的滚进视口，从合成表面上抓。 */
    const rtl = size.minX < 0;
    const minX = opts.horizontal ? size.minX : 0;
    const hasLiveFrames = size.liveFrames > 0 || rtl;
    const maxTile = Math.max(1, Math.floor(3600 / dpr));
    const sliceCss = Math.min(maxTile, hasLiveFrames ? size.vh : H);
    const sliceWidth = Math.min(maxTile, hasLiveFrames ? size.vw : W);
    const cols = Math.ceil(W / sliceWidth);
    const tiles = Math.ceil(H / sliceCss) * cols;
    const layout = await send(tabId, 'Page.getLayoutMetrics');
    const zoom = layout.cssVisualViewport?.zoom || 1;
    report(
      'capture',
      '整页 ' + W + ' × ' + H + ' CSS px，输出 ' + outW + ' × ' + outH + ' px，分 ' + tiles + ' 片' +
      (hasLiveFrames ? '（含内嵌框架，逐片滚入视口抓取）' : '（一次性脱离视口渲染）')
    );

    await stitchBegin({
      width: outW,
      height: outH,
      format: opts.format,
      quality: opts.quality,
      name: opts.name || '',
      background: '#ffffff',
    });

    try {
      for (let i = 0; i < tiles; i++) {
        const x = (i % cols) * sliceWidth;
        const y = Math.floor(i / cols) * sliceCss;
        const w = Math.min(sliceWidth, W - x);
        const h = Math.min(sliceCss, H - y);
        let data = null;

        await target.check();
        let viewport;
        if (hasLiveFrames) {
          viewport = await injectMain(page, psScrollTo, [y, minX + x]);
          await sleep(140);
        }

        try {
          const shot = await withTimeout(send(tabId, 'Page.captureScreenshot', {
            format: 'png',
            fromSurface: true,
            captureBeyondViewport: !hasLiveFrames,
            optimizeForSpeed: false,
            ...(rtl ? {} : { clip: {
              x: x * zoom, y: y * zoom, width: w * zoom, height: h * zoom, scale: dpr / size.dpr,
            } }),
          }), 15000, '截取切片');
          data = 'data:image/png;base64,' + shot.data;
        } catch (e) {
          throw new Error('第 ' + (i + 1) + ' 片截取失败：' + String((e && e.message) || e));
        }

        await target.check();
        if (getInterruption()) throw new CaptureInterrupted(getInterruption());
        const xPx = Math.round(x * dpr);
        const yPx = Math.round(y * dpr);
        const wPx = Math.round((x + w) * dpr) - xPx;
        const hPx = Math.round((y + h) * dpr) - yPx;
        if (wPx > 0 && hPx > 0) {
          const crop = rtl ? {
            sx: Math.max(0, Math.round((x + minX - viewport.x) * size.dpr)),
            sy: Math.max(0, Math.round((y - viewport.y) * size.dpr)),
            sw: Math.round(w * size.dpr), sh: Math.round(h * size.dpr),
          } : {};
          await stitchTile({ dataUrl: data, ...crop, x: xPx, y: yPx, w: wPx, h: hPx });
        }

        report('capture', '抓取 ' + Math.min(H, y + h) + ' / ' + H + ' px（' + (i + 1) + '/' + tiles + '）',
          Math.round(((i + 1) / tiles) * 100));
      }

      const result = await stitchFinish();
      complete = true;
      report('finalize', '完成：' + result.width + ' × ' + result.height + ' px，' +
        (result.bytes / 1048576).toFixed(2) + ' MB');

      return {
        ok: true,
        mode: 'expand',
        id: result.id,
        url: result.url,
        width: result.width,
        height: result.height,
        bytes: result.bytes,
        type: result.type,
        pages: tiles,
        cssWidth: W,
        cssHeight: H,
        dpr: result.width === outW ? dpr : result.width / W,
        ms: Date.now() - started,
      };
    } catch (e) {
      await stitchAbort();
      throw e;
    }
  } catch (err) {
    // 如果用户在布局或抓片失败时切走，自动模式也应结束，避免重新激活该页。
    if (target && !(err instanceof CaptureInterrupted)) await target.check();
    throw err;
  } finally {
    /* ---- 8. 还原页面 ---- */
    if (attachedHere) {
      try {
        if (scrollbarsHidden) await withTimeout(send(tabId, 'Emulation.setScrollbarsHidden', { hidden: false }), 2000, '恢复滚动条');
      } catch (e) {}
      if (!complete || !opts.keepExpanded) await restore(page);
      if (isAttached(tabId)) await detach(tabId);
      if (target) await target.release();
    }
  }
}

/* ================================================================== */
/*  滚动拼接模式                                                       */
/* ================================================================== */
class ViewportChanged extends Error {}

async function scrollAndCapture(page, opts, report) {
  const started = Date.now();
  const target = await activateTarget(page);
  try {
    // 缩放和调试提示条收起可能先后改变视口。尺寸变化时丢弃整个旧画布；
    // 最多允许这两次重抓，窗口持续调整时将错误交还给面板。
    for (let restarts = 0; ; restarts++) {
      try {
        return await captureScrollPass(page, opts, report, target, started);
      } catch (err) {
        if (!(err instanceof ViewportChanged) || restarts >= 2) throw err;
        await target.check();
        report('prepare', '浏览器视口尺寸已变化，正在按新尺寸重新拼接…');
      }
    }
  } finally {
    await target.release();
  }
}

async function captureScrollPass(page, opts, report, target, started) {
  let stitching = false;
  try {
    await target.check();
    report('prepare', '准备滚动拼接…');
    if (opts.preExpand) {
      await injectAll(page, psPrepareStitch, [{ expand: true }]);
      await injectAll(page, psWaitAssets, [{ timeout: 3000 }]);
      for (let round = 0; round < opts.rounds; round++) {
        const res = await injectAll(page, psExpand, [opts]);
        await sleep(opts.settle);
        await injectAll(page, psApplyFrames, [{ horizontal: opts.horizontal, sizes: res.map(r => r.result) }]);
        await sleep(opts.settle);
      }
      await injectAll(page, psWaitAssets, [{ timeout: 3000 }]);
    }
    page.prepared.add(page.documentId);
    await waitForViewport(page, target);
    const info = await injectMain(page, psPrepareStitch, []);
    const { vw, vh } = info;
    const width = opts.horizontal ? info.w : vw;
    const minX = opts.horizontal ? info.minX : 0;
    const height = info.h;
    const targetDpr = opts.scale === 'auto' ? info.dpr : Number(opts.scale) || info.dpr;
    const dpr = pickScale(width, height, targetDpr, opts.maxPixels);
    const outW = Math.max(1, Math.round(width * dpr));
    const outH = Math.max(1, Math.round(height * dpr));
    report('prepare', '页面 ' + width + ' × ' + height + ' CSS px，输出 ' + outW + ' × ' + outH + ' px');
    await stitchBegin({ width: outW, height: outH, format: opts.format, quality: opts.quality,
      name: opts.name || '', background: '#ffffff' });
    stitching = true;
    let shots = 0;
    for (let y = 0; y < height; y += vh) {
      for (let x = 0; x < width; x += vw) {
        await target.check();
        const pos = await injectMain(page, psScrollTo, [y, minX + x]);
        if (shots === 1) await injectMain(page, psHideSticky, []);
        await sleep(Math.max(520, opts.delay || 0));
        await target.check();
        const dataUrl = await grabVisible(target.windowId, target.check);
        await target.check();
        const actual = await injectMain(page, () => ({
          x: window.scrollX, y: window.scrollY, vw: innerWidth, vh: innerHeight, dpr: devicePixelRatio,
        }));
        const w = Math.min(vw, width - x);
        const h = Math.min(vh, height - y);
        const sx = minX + x - actual.x;
        const sy = y - actual.y;
        if (actual.vw !== vw || actual.vh !== vh || actual.dpr !== info.dpr) {
          throw new ViewportChanged('截图期间视口从 ' + vw + ' × ' + vh + ' 变为 ' + actual.vw + ' × ' + actual.vh + '，请重试');
        }
        if (Math.abs(actual.x - pos.x) > 1 || Math.abs(actual.y - pos.y) > 1 ||
            sx < -1 || sy < -1 || sx + w > vw + 1 || sy + h > vh + 1) {
          throw new Error('页面滚动位置发生变化，无法覆盖目标区域（' + x + '，' + y + '），请重试截图');
        }

        const dx = Math.round(x * dpr);
        const dy = Math.round(y * dpr);
        const dw = Math.round((x + w) * dpr) - dx;
        const dh = Math.round((y + h) * dpr) - dy;
        if (dw && dh) {
          const srcX = Math.round(Math.max(0, sx) * info.dpr);
          const srcY = Math.round(Math.max(0, sy) * info.dpr);
          await stitchTile({ dataUrl, sx: srcX, sy: srcY,
            sw: Math.round((sx + w) * info.dpr) - srcX, sh: Math.round((sy + h) * info.dpr) - srcY,
            x: dx, y: dy, w: dw, h: dh });
        }
        shots++;
        const count = Math.ceil(width / vw) * Math.ceil(height / vh);
        report('capture', '拼接第 ' + shots + ' / ' + count + ' 屏', Math.round(100 * shots / count));
      }
    }

    const result = await stitchFinish();
    stitching = false;
    report('finalize', '图像已生成，正在还原页面…');
    return { ...result, ok: true, mode: 'scroll', pages: shots, cssWidth: width, cssHeight: height,
      dpr: result.width === outW ? dpr : result.width / width, ms: Date.now() - started };
  } finally {
    if (stitching) await stitchAbort().catch(() => {});
    await restore(page);
  }
}

/* 尺寸最终取整会增加像素数，用实际输出面积判定预算。 */
function pickScale(w, h, target, budget = 120000000) {
  const fits = scale => Math.max(1, Math.round(w * scale)) * Math.max(1, Math.round(h * scale)) <= budget;
  if (fits(target)) return target;
  let lo = 0;
  let hi = Math.min(target, Math.sqrt(budget / (w * h)));
  if (fits(hi)) return hi;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (fits(mid)) lo = mid;
    else hi = mid;
  }
  return lo;
}

export { revokeUrl };
