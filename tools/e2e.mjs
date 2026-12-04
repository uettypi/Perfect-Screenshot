/**
 * 端到端冒烟测试：真的把插件装进 Chrome，用测试页跑一遍完整截图流程。
 *
 *   node tools/e2e.mjs
 *
 * 流程：
 *   1. 起本地 HTTP 服务提供 tools/testpage/{outer,inner}.html
 *      （outer 用 127.0.0.1、inner 用 localhost → 构成跨域 iframe）
 *   2. 启动 headless Chrome，用 CDP Extensions.loadUnpacked 装插件
 *      （Chrome 137+ 正式版已禁用 --load-extension）
 *   3. 打开 popup 页当作"扩展上下文"，从那里发 ps:start
 *   4. 校验：返回成功、整页高度覆盖内层展开结果、PNG 头尺寸一致、
 *      页面被精确还原、滚动拼接模式也能跑
 *   5. 产物落到 tools/e2e-out/
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(HERE, '..');
const TESTDIR = path.join(HERE, 'testpage');
const OUTDIR = process.env.PS_E2E_OUT || path.join(HERE, 'e2e-out');
function findChrome() {
  if (process.env.PS_CHROME) return process.env.PS_CHROME;
  const candidates = [
    ...[process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
      .filter(Boolean).map(dir => path.join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe')),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ];
  const chrome = candidates.find(file => fs.existsSync(file));
  if (!chrome) throw new Error('未找到 Chrome，请设置 PS_CHROME 为浏览器程序路径。');
  return chrome;
}

const log = (...a) => console.log('[e2e]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ */
/*  迷你 CDP 客户端                                                    */
/* ------------------------------------------------------------------ */
class CDP {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    ws.addEventListener('close', () => {
      for (const request of this.pending.values()) request.reject(new Error('浏览器连接已关闭'));
      this.pending.clear();
    });
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (!msg.id) return;
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result);
    });
  }

  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', () => rej(new Error('CDP 连接失败: ' + url)), { once: true });
    });
    return new CDP(ws);
  }

  send(method, params, sessionId, timeout = 240000) {
    const id = ++this.seq;
    const payload = { id, method, params: params || {} };
    if (sessionId) payload.sessionId = sessionId;
    this.ws.send(JSON.stringify(payload));
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('CDP 超时: ' + method));
      }, timeout);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
    });
  }

  close() { try { this.ws.close(); } catch {} }
}

/* ------------------------------------------------------------------ */
/*  本地服务                                                           */
/* ------------------------------------------------------------------ */
function startServer() {
  return new Promise((resolve, reject) => {
    const outerSrc = fs.readFileSync(path.join(TESTDIR, 'outer.html'), 'utf8');
    const server = http.createServer((req, res) => {
      const name = path.basename((req.url || '/').split('?')[0] || 'outer.html') || 'outer.html';
      const port = server.address().port;
      if (name === 'outer.html') {
        const body = outerSrc.replace('__INNER__', 'http://localhost:' + port + '/inner.html');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(body);
        return;
      }
      if (name !== 'inner.html') { res.writeHead(404); res.end(); return; }
      fs.readFile(path.join(TESTDIR, 'inner.html'), (err, buf) => {
        if (err) { res.writeHead(404); res.end('not found'); return; }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(buf);
      });
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function waitFor(fn, timeout = 25000, interval = 250, label = '') {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error('等待超时: ' + label);
    await sleep(interval);
  }
}

/* ------------------------------------------------------------------ */
/*  断言                                                               */
/* ------------------------------------------------------------------ */
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail || '' });
  log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  -> ' + detail : ''));
}

/* ------------------------------------------------------------------ */
/*  主流程                                                             */
/* ------------------------------------------------------------------ */
async function main() {
  const executable = findChrome();
  fs.mkdirSync(OUTDIR, { recursive: true });

  const server = await startServer();
  const port = server.address().port;
  const pageUrl = 'http://127.0.0.1:' + port + '/outer.html';
  log('测试页:', pageUrl);

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-e2e-'));

  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    '--user-data-dir=' + userDataDir,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-features=Translate,MediaRouter,OptimizationHints',
    '--enable-unsafe-extension-debugging',
    '--force-device-scale-factor=1',
    '--window-size=1440,900',
    pageUrl,
  ];

  log('启动 Chrome（headless=new）…');
  const chrome = spawn(executable, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let launchError;
  chrome.once('error', err => { launchError = err; });
  const closed = new Promise(resolve => chrome.once('close', resolve));
  let chromeErr = '';
  chrome.stderr.on('data', d => { chromeErr = (chromeErr + d.toString()).slice(-32000); });

  const cleanup = async () => {
    if (cdp) {
      await cdp.send('Browser.close', {}, undefined, 2000).catch(() => {});
      cdp.close();
    }
    if (chrome.exitCode == null) {
      await Promise.race([closed, sleep(1000)]);
      if (chrome.exitCode == null) chrome.kill();
    }
    await closed;
    server.close();
    try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); }
    catch (err) { log('无法清理测试配置目录:', err.message); }
  };

  let cdp = null;
  let fatalErr = null;
  try {
    const info = await waitFor(async () => {
      if (launchError) throw launchError;
      if (chrome.exitCode !== null) throw new Error('Chrome 提前退出，状态码 ' + chrome.exitCode);
      const portFile = path.join(userDataDir, 'DevToolsActivePort');
      if (!fs.existsSync(portFile)) return null;
      const debugPort = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]);
      if (!debugPort) return null;
      const r = await fetch('http://127.0.0.1:' + debugPort + '/json/version').catch(() => null);
      if (!r || !r.ok) return null;
      return r.json();
    }, 30000, 300, 'DevTools 端口');
    log('浏览器:', info['Browser']);

    cdp = await CDP.connect(info.webSocketDebuggerUrl);
    await cdp.send('Target.setDiscoverTargets', { discover: true });

    /* ---- 装插件 ---- */
    let extId = null;
    try {
      const loaded = await cdp.send('Extensions.loadUnpacked', { path: ROOT }, undefined, 60000);
      extId = loaded && loaded.id;
      log('Extensions.loadUnpacked ->', extId);
    } catch (e) {
      log('Extensions.loadUnpacked 失败:', String((e && e.message) || e).slice(0, 300));
    }
    check('扩展安装成功', !!extId, String(extId));
    if (!extId) throw new Error('扩展未安装');

    await sleep(1200);

    /* ---- SW 是否启动 ---- */
    const targets1 = (await cdp.send('Target.getTargets')).targetInfos;
    const swT = targets1.find((t) => (t.url || '').includes(extId) && t.type === 'service_worker');
    check('Service Worker 已启动', !!swT, swT ? swT.url : JSON.stringify(targets1.map((t) => t.type + ' ' + t.url)).slice(0, 400));

    /* ---- 打开 popup 当扩展上下文 ---- */
    const popupTarget = await cdp.send('Target.createTarget', {
      url: 'chrome-extension://' + extId + '/src/popup/popup.html',
    });
    const popupSession = (await cdp.send('Target.attachToTarget', { targetId: popupTarget.targetId, flatten: true })).sessionId;
    await cdp.send('Runtime.enable', {}, popupSession);
    await sleep(900);

    const evaluate = async (expression, sessionId, timeout) => {
      const r = await cdp.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      }, sessionId || popupSession, timeout || 240000);
      if (r.exceptionDetails) {
        const ex = r.exceptionDetails;
        throw new Error('页面异常: ' + ((ex.exception && ex.exception.description) || ex.text));
      }
      return r.result.value;
    };

    const extAlive = await evaluate('typeof chrome !== "undefined" && !!chrome.runtime && !!chrome.runtime.id ? chrome.runtime.id : "no"');
    check('popup 扩展上下文可用', extAlive === extId, String(extAlive));

    /* ---- 找到测试页 tab ---- */
    const tabInfo = await evaluate(`(async () => {
      const tabs = await chrome.tabs.query({});
      const t = tabs.find((x) => (x.url || '').includes('outer.html'));
      return t ? { id: t.id, url: t.url } : { urls: tabs.map((x) => x.url) };
    })()`);
    check('找到测试页标签', !!(tabInfo && tabInfo.id), JSON.stringify(tabInfo).slice(0, 300));
    if (!tabInfo || !tabInfo.id) throw new Error('没有测试页标签');
    const pageEval = fn => evaluate(`chrome.scripting.executeScript({
      target: { tabId: ${tabInfo.id} }, func: ${fn}
    }).then(results => results[0].result)`);
    const initial = await pageEval(() => {
      document.querySelector('.clip').setAttribute('style', '');
      document.getElementById('frame').setAttribute('style', 'border-radius: 6px');
      document.getElementById('inner').scrollTop = 72;
      document.getElementById('panel').scrollTop = 125;
      window.scrollTo({ top: 305, behavior: 'instant' });
      return { y: window.scrollY, panel: document.getElementById('panel').scrollTop,
        panelStyle: document.getElementById('panel').getAttribute('style'),
        clipStyle: document.querySelector('.clip').getAttribute('style'),
        frameStyle: document.getElementById('frame').getAttribute('style'),
        inner: document.getElementById('inner').scrollTop };
    });

    /* ================= 第一遍：展开模式 ================= */
    /* 先看看跨域 iframe 到底能不能注入 */
    const framesInfo = await evaluate(`(async () => {
      try {
        const r = await chrome.scripting.executeScript({
          target: { tabId: ${tabInfo.id}, allFrames: true },
          func: () => ({ href: location.href, h: document.documentElement.scrollHeight })
        });
        return { count: r.length, frames: r.map((x) => ({ frameId: x.frameId, res: x.result })) };
      } catch (e) { return { error: String((e && e.message) || e) }; }
    })()`);
    log('帧注入情况:', JSON.stringify(framesInfo));
    check('跨域 iframe 可注入（allFrames）', !!(framesInfo && framesInfo.count >= 2),
      JSON.stringify(framesInfo).slice(0, 300));

    log('开始截图（展开模式）…');
    const t0 = Date.now();

    /* 不阻塞等待：把 Promise 挂到 window 上，然后用 popup 的状态栏轮询进度 */
    await evaluate(`(() => {
      window.__psLog = [];
      window.__psResult = null;
      window.__psError = null;
      window.__psDone = false;
      chrome.runtime.onMessage.addListener((m) => {
        if (m && m.type === 'ps:progress') window.__psLog.push(m.state);
      });
      chrome.runtime.sendMessage({
        type: 'ps:start',
        tabId: ${tabInfo.id},
        opts: {
          mode: 'expand', lazyTour: true, autoSave: false, autoOpenViewer: false,
          settle: 260, rounds: 3, scale: 1, format: 'png', name: 'e2e-expand'
        }
      }).then((r) => { window.__psResult = r; window.__psDone = true; })
        .catch((e) => { window.__psError = String((e && e.message) || e); window.__psDone = true; });
      return 'started';
    })()`);

    let polled = null;
    const deadline = Date.now() + 180000;
    let lastLine = '';
    while (Date.now() < deadline) {
      await sleep(1500);
      const st = await evaluate(`(() => ({
        done: window.__psDone,
        result: window.__psResult,
        error: window.__psError,
        ui: (document.getElementById('status-text') || {}).textContent,
        phase: (document.getElementById('status') || {}).dataset ? (document.getElementById('status') || {}).dataset.phase : '',
        log: (window.__psLog || []).slice(-6).map((s) => (s.phase || '') + ': ' + (s.text || ''))
      }))()`, null, 15000);
      const line = (st.ui || '') + ' | ' + ((st.log || []).slice(-1)[0] || '');
      if (line !== lastLine) {
        log('  进度[' + (st.phase || '?') + ']', st.ui || '');
        if (st.log && st.log.length) log('    ' + st.log[st.log.length - 1]);
        lastLine = line;
      }
      if (st.done) { polled = st; break; }
    }

    if (!polled) throw new Error('截图 180s 未返回（最后状态：' + lastLine + '）');
    const res = polled.result;
    log('结果:', JSON.stringify({ ok: res && res.ok, w: res && res.width, h: res && res.height, cssH: res && res.cssHeight, err: res && res.error }));
    log('耗时:', (Date.now() - t0) + 'ms');
    if (polled.error) log('sendMessage 异常:', polled.error);

    check('截图返回成功', res && res.ok === true, (res && res.error) || '');
    if (!res || !res.ok) throw new Error('截图失败：' + ((res && res.error) || '未知'));

    check('走的是展开模式', res.mode === 'expand', String(res.mode));
    check('输出宽度合理', res.width >= 1200, res.width + 'px');

    const cssH = res.cssHeight || res.height;
    check('整页高度覆盖内层展开结果（>=5800）', cssH >= 5800, cssH + ' CSS px');
    check('整页高度没有离谱膨胀（<=8000）', cssH <= 8000, cssH + ' CSS px');

    /* ---- 取回 PNG 并校验 ---- */
    const b64 = await evaluate(`(async () => {
      const mod = await import(chrome.runtime.getURL('src/lib/db.js'));
      const shot = await mod.getShot(${JSON.stringify(res.id)});
      if (!shot) return null;
      const buf = new Uint8Array(await shot.blob.arrayBuffer());
      let bin = '';
      const CH = 0x8000;
      for (let i = 0; i < buf.length; i += CH) bin += String.fromCharCode.apply(null, buf.subarray(i, i + CH));
      return btoa(bin);
    })()`);

    if (!b64) {
      check('结果能从 IndexedDB 读回', false, '取不到 blob');
    } else {
      const png = Buffer.from(b64, 'base64');
      const file = path.join(OUTDIR, 'expand.png');
      fs.writeFileSync(file, png);
      const sigOk = png.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      const w = sigOk ? png.readUInt32BE(16) : -1;
      const h = sigOk ? png.readUInt32BE(20) : -1;
      check('结果是合法 PNG', sigOk, png.length + ' 字节');
      check('PNG 头尺寸与返回值一致', w === res.width && h === res.height, w + 'x' + h + ' vs ' + res.width + 'x' + res.height);
      log('已保存:', file);

      /* ---- 像素级校验：内容是否真的都在图里 ---- */
      const PY = process.env.PS_PYTHON || 'python';
      const vr = spawnSync(PY, [path.join(HERE, 'verify-image.py'), file], { encoding: 'utf8' });
      const outline = ((vr.stdout || '') + (vr.stderr || '')).trim();
      if (outline) for (const line of outline.split('\n')) log('  ' + line.trim());
      check('像素级校验全部通过', vr.status === 0, vr.error?.message || 'exit=' + vr.status);
    }

    /* ---- 页面是否被精确还原 ---- */
    const pageT = (await cdp.send('Target.getTargets')).targetInfos.find((t) => (t.url || '').includes('outer.html'));
    const pageSession = (await cdp.send('Target.attachToTarget', { targetId: pageT.targetId, flatten: true })).sessionId;
    await cdp.send('Runtime.enable', {}, pageSession);
    const restored = await evaluate(`(() => {
      const panel = document.getElementById('panel');
      const clip = document.querySelector('.clip');
      const fr = document.getElementById('frame');
      const cs = (el) => getComputedStyle(el);
      return {
        panelStyle: panel.getAttribute('style'),
        clipStyle: clip.getAttribute('style'),
        frameStyle: fr.getAttribute('style'),
        closedDetails: document.getElementById('closed-details').open,
        openDetails: document.getElementById('open-details').open,
        loading: document.getElementById('lazy-image').getAttribute('loading'),
        lazySrc: document.getElementById('lazy-image').getAttribute('src'),
        panelScroll: panel.scrollTop,
        innerScroll: document.getElementById('inner').scrollTop,
        panelH: cs(panel).height,
        clipH: cs(clip).height,
        frameH: cs(fr).height,
        panelOverflow: cs(panel).overflowY,
        clipOverflow: cs(clip).overflow,
        spacer: !!document.getElementById('__ps_spacer'),
        freeze: !!document.getElementById('__ps_freeze_style'),
        scrollY: window.scrollY
      };
    })()`, pageSession);
    check('滚动容器样式已还原，保留缺失与空属性的区别',
      restored.panelStyle === initial.panelStyle && restored.clipStyle === initial.clipStyle,
      JSON.stringify([initial.panelStyle, restored.panelStyle, initial.clipStyle, restored.clipStyle]));
    check('滚动容器高度复原到 420px / 150px', restored.panelH === '420px' && restored.clipH === '150px',
      restored.panelH + ' / ' + restored.clipH);
    check('overflow 复原为 auto / hidden', restored.panelOverflow === 'auto' && restored.clipOverflow === 'hidden',
      restored.panelOverflow + ' / ' + restored.clipOverflow);
    check('iframe 原有内联样式已还原', restored.frameStyle === initial.frameStyle, String(restored.frameStyle));
    check('iframe 高度复原到 320px', restored.frameH === '320px', restored.frameH);
    check('折叠面板恢复各自开合状态', !restored.closedDetails && restored.openDetails);
    check('图片恢复懒加载属性', restored.loading === 'lazy' && restored.lazySrc === null);
    check('页面与嵌套容器恢复原滚动位置', restored.scrollY === initial.y &&
      restored.panelScroll === initial.panel && restored.innerScroll === initial.inner, JSON.stringify(restored));
    check('注入的辅助节点已移除', restored.spacer === false && restored.freeze === false, JSON.stringify({ s: restored.spacer, f: restored.freeze }));

    /* ================= 第二遍：滚动拼接 ================= */
    log('开始截图（滚动拼接模式）…');
    const beforeScroll = await pageEval(() => {
      window.scrollTo({ top: 509, behavior: 'instant' });
      return { y: scrollY, h: document.scrollingElement.scrollHeight };
    });
    const res2 = await evaluate(`(async () => {
      return await chrome.runtime.sendMessage({
        type: 'ps:start',
        tabId: ${tabInfo.id},
        opts: { mode: 'scroll', autoSave: false, autoOpenViewer: false, scale: 1.5, format: 'jpeg', name: 'e2e-scroll', delay: 320 }
      });
    })()`);
    const okScroll = res2 && res2.ok === true;
    check('滚动拼接模式可用', okScroll, (res2 && res2.error) || ((res2 && res2.width) + 'x' + (res2 && res2.height)));
    if (okScroll && res2.id) {
      check('滚动模式按指定 1.5× 输出', res2.height === Math.round(beforeScroll.h * 1.5), String(res2.height));
      check('连续截图恢复本次开始时的滚动位置', (await pageEval(() => scrollY)) === beforeScroll.y);
      const b64b = await evaluate(`(async () => {
        const mod = await import(chrome.runtime.getURL('src/lib/db.js'));
        const shot = await mod.getShot(${JSON.stringify(res2.id)});
        if (!shot) return null;
        const buf = new Uint8Array(await shot.blob.arrayBuffer());
        let bin = '';
        const CH = 0x8000;
        for (let i = 0; i < buf.length; i += CH) bin += String.fromCharCode.apply(null, buf.subarray(i, i + CH));
        return btoa(bin);
      })()`);
      if (b64b) {
        const f = path.join(OUTDIR, 'scroll.jpg');
        fs.writeFileSync(f, Buffer.from(b64b, 'base64'));
        const size = fs.statSync(f).size;
        check('滚动拼接产物非空白', size > 20000, size + ' 字节');
        log('已保存:', f);
      } else {
        check('JPEG 能从历史记录读回', false);
      }
      // 末屏常与上一屏重叠。抽样底部红色标记，同时验证倍率换算和裁切偏移。
      const bottom = await evaluate(`(async () => {
        const { getShot } = await import(chrome.runtime.getURL('src/lib/db.js'));
        const { blob } = await getShot(${JSON.stringify(res2.id)});
        const bmp = await createImageBitmap(blob);
        try {
          const c = new OffscreenCanvas(1, 1);
          const ctx = c.getContext('2d');
          ctx.drawImage(bmp, Math.floor(bmp.width / 2), bmp.height - 48, 1, 1, 0, 0, 1, 1);
          return [...ctx.getImageData(0, 0, 1, 1).data];
        } finally { bmp.close(); }
      })()`);
      check('非原生倍率的 JPEG 包含底部标记', bottom[0] > 180 && bottom[1] < 90 && bottom[2] < 80, String(bottom));
    }

    /* ================= 下载路径：不能建子文件夹 ================= */
    log('测试自动保存的文件名…');
    const dlDir = fs.mkdtempSync(path.join(userDataDir, 'ps-dl-'));
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dlDir });

    const dl = await evaluate(`(async () => {
      const res = await chrome.runtime.sendMessage({
        type: 'ps:start',
        tabId: ${tabInfo.id},
        opts: { mode: 'scroll', autoSave: true, autoOpenViewer: true, scale: 2, format: 'jpeg',
                name: 'e2e-download', delay: 520, maxPixels: 3000000 }
      });
      let items = [];
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 400));
        items = await chrome.downloads.search({ limit: 5, orderBy: ['-startTime'] });
        if (items.length && items[0].state === 'complete') break;
      }
      const it = items[0] || null;
      if (it) { try { await chrome.downloads.erase({ id: it.id }); } catch (e) {} }
      return {
        ok: res && res.ok, savedAs: res && res.savedAs, err: res && res.error,
        id: res?.id, width: res?.width, height: res?.height, cssHeight: res?.cssHeight,
        filename: it && it.filename, state: it && it.state
      };
    })()`, null, 180000);

    if (dl && dl.ok) {
      check('像素预算内保留页面全部高度', dl.width * dl.height <= 3000000 && dl.cssHeight === beforeScroll.h,
        dl.width + 'x' + dl.height + ' / CSS 高 ' + dl.cssHeight);
      const dir = dl.filename ? path.dirname(dl.filename) : '';
      check('自动保存成功', dl.state === 'complete', String(dl.state));
      check('文件直接落在下载目录（无子文件夹）',
        !!dir && path.normalize(dir) === path.normalize(dlDir),
        'dir="' + dir + '"  期望="' + dlDir + '"');
      check('保存路径里不含 PerfectScreenshot 子目录',
        !/PerfectScreenshot/i.test(String(dl.filename || dl.savedAs || '')),
        String(dl.filename || dl.savedAs));
      /* CDP 的下载拦截会把文件改名成 GUID，所以只能断言我们传给 chrome.downloads 的
         相对路径本身：必须没有任何目录分隔符，文件名带尺寸和扩展名 */
      check('传给下载接口的路径是纯文件名（无目录）',
        !!dl.savedAs && !/[\\/]/.test(dl.savedAs), String(dl.savedAs));
      check('文件名带尺寸且扩展名正确',
        /^e2e-download-\d+x\d+\.jpg$/.test(String(dl.savedAs || '')), String(dl.savedAs));
      check('磁盘上确实多了一个文件',
        fs.readdirSync(dlDir).length === 1, JSON.stringify(fs.readdirSync(dlDir)));
      const viewerUrl = 'chrome-extension://' + extId + '/src/viewer/viewer.html#' + encodeURIComponent(dl.id);
      const viewer = (await cdp.send('Target.getTargets')).targetInfos.find(t => t.url === viewerUrl);
      check('自动预览打开当前结果', !!viewer);
      if (viewer) {
        const session = (await cdp.send('Target.attachToTarget', { targetId: viewer.targetId, flatten: true })).sessionId;
        const imageWidth = await waitFor(() => evaluate("document.getElementById('shot')?.naturalWidth", session),
          5000, 100, '预览图片解码');
        check('预览页从历史记录显示对应图片', imageWidth === dl.width, String(imageWidth));
      }
    } else {
      check('自动保存链路可用', false, (dl && dl.err) || '未返回');
    }

    /* 极宽且带画布的页面需要横向滚动才能抓全。只修改本次测试的临时页面。 */
    await evaluate(`chrome.tabs.setZoom(${tabInfo.id}, 1.25)`);
    await pageEval(() => {
      document.body.replaceChildren();
      document.body.style.cssText = 'margin:0; position:relative; width:2150px; height:1000px; background:white';
      const marker = document.createElement('canvas');
      marker.width = marker.height = 100;
      marker.style.cssText = 'position:absolute; bottom:0; right:0';
      const ctx = marker.getContext('2d');
      ctx.fillStyle = '#217e55';
      ctx.fillRect(0, 0, 100, 100);
      const details = document.createElement('details');
      details.id = 'keep-test';
      details.textContent = '展开状态';
      document.body.append(marker, details);
    });
    const captureCorner = (mode, left, keepExpanded, scale = 1) => evaluate(`(async () => {
        const result = await chrome.runtime.sendMessage({
          type: 'ps:start', tabId: ${tabInfo.id},
          opts: { mode: '${mode}', horizontal: true, keepExpanded: ${keepExpanded}, lazyTour: false, autoSave: false,
            autoOpenViewer: false, format: 'png', scale: ${scale} }
        });
        if (!result.ok) return result;
        const { getShot } = await import(chrome.runtime.getURL('src/lib/db.js'));
        const bmp = await createImageBitmap((await getShot(result.id)).blob);
        try {
          const ctx = new OffscreenCanvas(1, 1).getContext('2d');
          ctx.drawImage(bmp, ${left ? '50' : 'bmp.width - 50'}, bmp.height - 50, 1, 1, 0, 0, 1, 1);
          return { width: bmp.width, height: bmp.height, rgb: [...ctx.getImageData(0, 0, 1, 1).data] };
        } finally { bmp.close(); }
      })()`);
    const greenCorner = image => image.rgb?.slice(0, 3).join(',') === '33,126,85';
    for (const mode of ['expand', 'scroll']) {
      const wide = await captureCorner(mode, false, mode === 'expand');
      check(mode + ' 在浏览器 125% 缩放下覆盖横向末屏的画布像素', wide.width === 2150 && wide.height === 1000 &&
        greenCorner(wide), JSON.stringify(wide));
      check(mode + ' 遵从本次保留展开选项',
        (await pageEval(() => document.getElementById('keep-test').open)) === (mode === 'expand'));
    }
    await pageEval(() => {
      document.documentElement.dir = 'rtl';
      const marker = document.querySelector('canvas');
      marker.style.left = '0';
      marker.style.right = 'auto';
    });
    for (const mode of ['expand', 'scroll']) {
      const rtl = await captureCorner(mode, true, false);
      check(mode + ' 保留从右向左页面的左下角', rtl.width === 2150 && greenCorner(rtl), JSON.stringify(rtl));
    }
    await pageEval(() => {
      document.documentElement.dir = 'ltr';
      const marker = document.createElement('div');
      marker.style.cssText = 'position:absolute;bottom:0;right:0;background:#217e55;width:100px;height:100px';
      document.body.style.height = '3200px';
      document.querySelector('canvas').replaceWith(marker);
    });
    const staticShot = await captureCorner('expand', false, false, 1.5);
    check('静态长页按 1.5× 分片渲染并保留右下角', staticShot.width === 3225 && staticShot.height === 4800 &&
      greenCorner(staticShot), JSON.stringify(staticShot));
    await evaluate(`chrome.tabs.setZoom(${tabInfo.id}, 1)`);

    /* ================= 参数校验 ================= */
    const merged = await evaluate(`(async () => {
      const send = (patch) => chrome.runtime.sendMessage({ type: 'ps:settings-set', patch });
      await Promise.all([send({ format: 'jpeg' }), send({ scale: 2 })]);
      await send({ scale: -1, rounds: -1 });
      return (await chrome.runtime.sendMessage({ type: 'ps:settings-get' })).settings;
    })()`);
    check('并发保存选项保留各自改动，异常值不会覆盖有效设置',
      merged.format === 'jpeg' && merged.scale === 2 && merged.rounds > 0);

    // 由真实面板按钮发起任务，在首次 CDP 抓片时报错，覆盖回退、还原和最终状态。
    const worker = (await cdp.send('Target.getTargets')).targetInfos
      .find(t => t.type === 'service_worker' && t.url.startsWith('chrome-extension://' + extId + '/'));
    const workerSession = (await cdp.send('Target.attachToTarget', { targetId: worker.targetId, flatten: true })).sessionId;
    await evaluate(`(() => {
      const original = chrome.debugger.sendCommand;
      chrome.debugger.sendCommand = function (...args) {
        if (args[1] === 'Page.captureScreenshot') {
          chrome.debugger.sendCommand = original;
          throw new Error('E2E capture failure');
        }
        return original.apply(chrome.debugger, args);
      };
    })()`, workerSession);
    const startingOffset = await pageEval(() => {
      window.scrollTo({ left: 180, top: 105, behavior: 'instant' });
      return { x: scrollX, y: scrollY };
    });
    await evaluate(`(async () => {
      await chrome.tabs.update(${tabInfo.id}, { active: true });
      window.__psLog.length = 0;
      for (const [id, value] of Object.entries({ mode:'auto', format:'png', scale:'1',
        lazyTour:false, autoSave:false, autoOpenViewer:false, horizontal:false })) {
        const field = document.getElementById(id);
        if (field.type === 'checkbox') field.checked = value;
        else field.value = value;
        field.dispatchEvent(new Event('change'));
      }
      document.getElementById('go').click();
    })()`);
    const fallback = await waitFor(() => evaluate(`(() => {
      const log = window.__psLog;
      if (!log.length || document.getElementById('go').disabled) return null;
      const phase = document.getElementById('status').dataset.phase;
      if (!['done','warning','error'].includes(phase)) return null;
      return { phase, phases: log.map(s => s.phase), message: document.getElementById('status-text').textContent };
    })()`), 40000, 200, '面板自动回退');
    check('面板按钮在展开抓片失败后回退并完成', fallback.phase === 'done' && fallback.phases.includes('fallback'),
      fallback.message);
    const afterFallback = await pageEval(() => ({ x: scrollX, y: scrollY }));
    check('回退后恢复原本的水平和垂直滚动位置',
      afterFallback.x === startingOffset.x && afterFallback.y === startingOffset.y, JSON.stringify(afterFallback));

    // 第一片已经写入、第二片刚刚采样时，通过浏览器 API 改变环境。
    // 在 worker 里同步触发，避免后台测试页因节流而在整个任务结束后才收到进度消息。
    const onSecondTile = async (action) => {
      await evaluate(`(() => {
        let captures = 0;
        const original = chrome.tabs.captureVisibleTab;
        chrome.tabs.captureVisibleTab = async function (...args) {
          const data = await original.apply(chrome.tabs, args);
          if (++captures === 2) {
            chrome.tabs.captureVisibleTab = original;
            await (${action});
          }
          return data;
        };
      })()`, workerSession);
    };
    await onSecondTile(`chrome.tabs.setZoom(${tabInfo.id}, 1.25)`);
    const resized = await evaluate(`(async () => {
      const { listShotSummaries } = await import(chrome.runtime.getURL('src/lib/db.js'));
      const before = (await listShotSummaries()).length;
      try {
        const result = await chrome.runtime.sendMessage({ type: 'ps:start', tabId: ${tabInfo.id},
          opts: { mode:'scroll', horizontal:false, scale:1, autoSave:false, autoOpenViewer:false } });
        const [{ result: viewWidth }] = await chrome.scripting.executeScript({
          target: { tabId: ${tabInfo.id} }, func: () => innerWidth
        });
        return { ok: result.ok, error: result.error, width: result.width, viewWidth, height: result.cssHeight,
          changed: (await chrome.tabs.getZoom(${tabInfo.id})) === 1.25, added: (await listShotSummaries()).length - before };
      } finally {
        await chrome.tabs.setZoom(${tabInfo.id}, 1);
      }
    })()`);
    check('滚动拼接中途改变视口会按新尺寸完整重抓且只保存一次',
      resized.ok && resized.changed && resized.width === resized.viewWidth && resized.height === 3200 &&
      resized.added === 1, JSON.stringify(resized));

    const popupTabId = await evaluate('chrome.tabs.getCurrent().then(tab => tab.id)');
    await onSecondTile(`chrome.tabs.update(${popupTabId}, { active: true })`);
    const interrupted = await evaluate(`(async () => {
      const result = await chrome.runtime.sendMessage({ type: 'ps:start', tabId: ${tabInfo.id},
        opts: { mode:'scroll', horizontal:true, autoSave:false, autoOpenViewer:false } });
      return { ok: result.ok, error: result.error, stillActive: (await chrome.tabs.get(${popupTabId})).active };
    })()`);
    check('滚动过程中切换标签会取消截图并保留用户选中的标签',
      interrupted.ok === false && interrupted.stillActive && /切换标签页/.test(interrupted.error), JSON.stringify(interrupted));

    const badRes = await evaluate(`(async () => {
      return await chrome.runtime.sendMessage({ type: 'ps:start', tabId: 999999, opts: {} });
    })()`);
    check('无效标签页给出明确错误', badRes && badRes.ok === false, (badRes && badRes.error) || '');
  } catch (e) {
    fatalErr = e;
  } finally {
    const failed = results.filter((r) => !r.ok);
    log('---------------------------------------');
    log('共 ' + results.length + ' 项，失败 ' + failed.length + ' 项');
    for (const f of failed) log('  x ' + f.name + ' :: ' + f.detail);
    if (fatalErr) log('致命错误: ' + ((fatalErr && fatalErr.stack) || fatalErr));
    if (chromeErr) {
      const lines = chromeErr.split('\n').filter((l) => /ERROR/.test(l) && !/DevTools listening/.test(l));
      if (lines.length) log('Chrome stderr（前 8 行）:\n' + lines.slice(0, 8).join('\n'));
    }
    await cleanup();
    process.exit(fatalErr ? 2 : (failed.length ? 1 : 0));
  }
}

main().catch((e) => {
  console.error('[e2e] 致命错误:', (e && e.stack) || e);
  process.exit(2);
});
