/**
 * ============================================================
 *  注入函数集（被 chrome.scripting.executeScript 序列化后注入）
 * ============================================================
 *  重要：这些函数会被 toString() 序列化后注入到页面（隔离世界）里执行，
 *  所以函数体内 **不能引用本模块的任何外部变量**。每个函数必须完全自包含。
 *
 *  设计要点（"从内到外展开"）：
 *   1. DOM 深度倒序处理：先展开最深处的滚动容器，再逐级向外；
 *      内层一变高，外层 scrollHeight 立刻变大，同一轮里外层判断才准确。
 *   2. 同时收集 shadow DOM（open）内的滚动容器。
 *   3. 子框架把自身内容尺寸 postMessage 给父框架，父框架据此把 <iframe>
 *      撑到内容高度并继续向外展开 —— 这就是"框架的滚动也展开"。
 *   4. 所有被改动的元素都把原始 style 属性存起来，psRestore 一次性精确还原。
 */

/* ------------------------------------------------------------------ */
/*  1. 展开：从内到外                                                  */
/* ------------------------------------------------------------------ */
export function psExpand(opts) {
  opts = opts || {};
  const st = window.__ps_state_v1;
  if (!st) return { ok: false, error: '页面已更换' };
  const record = st.record;

  const out = {
    ok: true,
    scanned: 0,
    expanded: 0,
    fixed: 0,
    contentVisibility: 0,
    details: 0,
    w: 0,
    h: 0,
    top: true,
    error: null,
  };

  try {
    /* ---------- 1.1 冻结动画 / 平滑滚动 / 光标（避免截图撕裂） ---------- */
    if (!st.styleEl || !st.styleEl.isConnected) {
      const s = document.createElement('style');
      s.id = '__ps_freeze_style';
      s.textContent = [
        '*,*::before,*::after{',
        'animation-duration:0.001s!important;animation-delay:0s!important;',
        'transition-duration:0.001s!important;transition-delay:0s!important;',
        'scroll-behavior:auto!important;caret-color:transparent!important;}',
        'html{scroll-behavior:auto!important;}',
      ].join('');
      (document.head || document.documentElement).appendChild(s);
      st.styleEl = s;
    }

    const items = st.walk();
    if (opts.openDetails !== false) {
      // 同名 details 互斥。先暂存并解除分组，才能同时展开全部面板。
      for (const { el } of items) {
        if (el.localName === 'details' && el.hasAttribute('name')) st.setAttr(el, 'name', null);
      }
      for (const { el } of items) {
        if (el.localName === 'details' && !el.open) {
          st.setAttr(el, 'open', '');
          out.details++;
        }
      }
    }
    out.scanned = items.length;

    /* --------------------------------------------------------------
       1.5 只读扫描：找出所有"装着被裁掉内容"的容器，并按 DOM 深度分组。
       先读后写（而不是边读边写），可以把强制重排次数从「元素个数」降到
       「深度层数」，大页面（上万节点）从数十秒降到几百毫秒。

       判定：
       - scrollableY：overflow:auto/scroll 且内容高于可视区 → 真滚动容器
       - clippedY   ：overflow:hidden/clip 且内容高于可视区 → 被裁切的容器
       尺寸为 0 / 过小的元素跳过（屏幕阅读器专用、动画残片等）
       -------------------------------------------------------------- */
    const SKIP = { SCRIPT: 1, STYLE: 1, LINK: 1, META: 1, HEAD: 1, TITLE: 1, BASE: 1, NOSCRIPT: 1 };
    const cvFix = [];
    const byDepth = new Map();
    let maxDepth = 0;
    const horizontalWanted = opts.horizontal === true;

    for (const { el, depth } of items) {
      if (!el.isConnected) continue;
      if (SKIP[el.tagName]) continue;

      let cs;
      try { cs = getComputedStyle(el); } catch (e) { continue; }
      if (!cs || cs.display === 'none') continue;

      /* content-visibility:auto 会让视口外内容不渲染 —— 必须打开 */
      if (cs.contentVisibility && cs.contentVisibility !== 'visible') {
        cvFix.push(el);
        continue;
      }

      const ch = el.clientHeight;
      const cw = el.clientWidth;
      if (ch <= 0 || cw <= 0) continue;

      const oy = cs.overflowY;
      const ox = cs.overflowX;
      const sh = el.scrollHeight;
      const sw = el.scrollWidth;

      const scrollableY = (oy === 'auto' || oy === 'scroll' || oy === 'overlay') && sh > ch + 2;
      const clippedY =
        (oy === 'hidden' || oy === 'clip') &&
        sh > ch + 4 &&
        ch > 8 && cw > 8 &&
        cs.textOverflow !== 'ellipsis';
      const scrollableX = (ox === 'auto' || ox === 'scroll' || ox === 'overlay') && sw > cw + 2;
      const clippedX = (ox === 'hidden' || ox === 'clip') && sw > cw + 8 && cw > 8;

      const needY = scrollableY || (opts.aggressive !== false && clippedY);
      const needX = horizontalWanted && (scrollableX || (opts.aggressive !== false && clippedX));
      if (!needY && !needX) continue;

      if (!byDepth.has(depth)) byDepth.set(depth, []);
      byDepth.get(depth).push({ el: el, oy: oy, ox: ox, needY: needY, needX: needX, cs: cs });
      if (depth > maxDepth) maxDepth = depth;
    }

    /* 统一打开 content-visibility：视口外内容不渲染会在截图里变成空白 */
    for (let i = 0; i < cvFix.length; i++) {
      record(cvFix[i]);
      cvFix[i].style.setProperty('content-visibility', 'visible', 'important');
      cvFix[i].style.setProperty('contain-intrinsic-size', 'auto', 'important');
      out.contentVisibility++;
    }
    if (cvFix.length) {
      /* 强制一次性重排，让后续读数基于新布局 */
      void document.documentElement.offsetHeight;
    }

    /* --------------------------------------------------------------
       1.6 从内到外应用：深度倒序，逐层「先批量读、再批量写」
       -------------------------------------------------------------- */

    for (let d = maxDepth; d >= 0; d--) {
      const group = byDepth.get(d);
      if (!group || !group.length) continue;

      /* 这一层全部候选的实时尺寸一次读完（此前内层已经展开） */
      const fresh = [];
      for (let i = 0; i < group.length; i++) {
        let sh = 0, ch = 0, sw = 0, cw = 0;
        try {
          sh = group[i].el.scrollHeight;
          ch = group[i].el.clientHeight;
          sw = group[i].el.scrollWidth;
          cw = group[i].el.clientWidth;
        } catch (e) {}
        fresh.push({ sh: sh, ch: ch, sw: sw, cw: cw });
      }

      for (let i = 0; i < group.length; i++) {
        const c = group[i];
        const m = fresh[i];
        const el = c.el;
        if (!el.isConnected) continue;

        /* 内层展开后可能已经不再裁切，重新确认一次 */
        const stillY = c.needY && m.ch > 0 && m.sh > m.ch + 2;
        const stillX = c.needX && m.cw > 0 && m.sw > m.cw + 2;
        if (!stillY && !stillX) continue;

        record(el);
        el.scrollTo?.({ top: stillY ? 0 : el.scrollTop, left: stillX ? 0 : el.scrollLeft, behavior: 'instant' });

        /* 竖向：让内容溢出可见，并解除高度约束 */
        if (stillY) {
          el.style.setProperty('overflow-y', 'visible', 'important');
          if (horizontalWanted && (c.oy === 'hidden' || c.oy === 'clip')) {
            el.style.setProperty('overflow', 'visible', 'important');
          }
          el.style.setProperty('max-height', 'none', 'important');
          const hVal = c.cs.height;
          if (hVal && hVal !== 'auto' && hVal !== '0px') {
            el.style.setProperty('height', 'auto', 'important');
          }
          if (opts.aggressive !== false) {
            const extra = c.cs.boxSizing === 'border-box'
              ? (parseFloat(c.cs.borderTopWidth) || 0) + (parseFloat(c.cs.borderBottomWidth) || 0)
              : -((parseFloat(c.cs.paddingTop) || 0) + (parseFloat(c.cs.paddingBottom) || 0));
            el.style.setProperty('min-height', Math.ceil(m.sh + extra) + 'px', 'important');
            /* 绝对定位 + top/bottom 同时给定 → 高度被锁死，解开 bottom */
            if (c.cs.position === 'absolute' || c.cs.position === 'fixed') {
              if (c.cs.bottom !== 'auto') el.style.setProperty('bottom', 'auto', 'important');
            }
            /* 弹性项目被 flex 压死时，放开基准尺寸 */
            if (c.cs.display.indexOf('flex') === 0) {
              if (c.cs.flexGrow === '0' && c.cs.flexShrink === '0' && c.cs.flexBasis !== 'auto') {
                el.style.setProperty('flex-basis', 'auto', 'important');
              }
            }
          }
        }

        /* 横向：可选 */
        if (stillX) {
          el.style.setProperty('overflow-x', 'visible', 'important');
          el.style.setProperty('max-width', 'none', 'important');
          el.style.setProperty('min-width', m.sw + 'px', 'important');
          if (c.cs.width && c.cs.width !== 'auto') {
            el.style.setProperty('width', 'auto', 'important');
          }
        }

        out.expanded++;
        /* 内层变高后，把父链路一起撑开，避免内容被后续兄弟节点覆盖 */
        st.growAncestors(el);
      }
    }

    /* ---------- 1.6 解开文档级滚动锁（弹窗打开时常见 body{overflow:hidden}） ---------- */
    const rootEl = document.documentElement;
    const bodyEl = document.body;
    [rootEl, bodyEl].forEach(function (el) {
      if (!el) return;
      let cs;
      try { cs = getComputedStyle(el); } catch (e) { return; }
      const hiddenY = cs.overflowY === 'hidden' || cs.overflowY === 'clip' || cs.overflow === 'hidden';
      if (!hiddenY) return;
      const over = (el === rootEl ? rootEl.scrollHeight : bodyEl.scrollHeight) - (el === rootEl ? rootEl.clientHeight : bodyEl.clientHeight);
      if (over <= 4) return;
      record(el);
      el.style.setProperty('overflow', 'visible', 'important');
      el.style.setProperty('height', 'auto', 'important');
      if (cs.maxHeight && cs.maxHeight !== 'none') el.style.setProperty('max-height', 'none', 'important');
      out.fixed++;
    });

    // 浏览器的滚动边界已考虑裁切祖先。被裁掉的后代不能用于推算文档高度。
    const scroller = document.scrollingElement || rootEl;
    out.frameKey = st.frameKey;
    out.w = Math.max(scroller.scrollWidth, window.innerWidth);
    out.h = Math.max(scroller.scrollHeight, window.innerHeight);

    /* ---------- 1.8 向父框架上报自身内容尺寸（供父级撑高 iframe） ---------- */
    if (window.parent && window.parent !== window) {
      try {
        window.parent.postMessage({ __ps_frame: st.frameKey }, '*');
      } catch (e) {}
    }
  } catch (err) {
    out.ok = false;
    out.error = String((err && err.message) || err);
  }

  return out;
}

/* ------------------------------------------------------------------ */
/*  2. 把子框架的 iframe 撑到内容高度（由内向外）                       */
/* ------------------------------------------------------------------ */
export function psApplyFrames(opts) {
  opts = opts || {};
  const st = window.__ps_state_v1;
  if (!st || !st.reports || !st.reports.size) return { ok: true, changed: 0, total: 0 };

  const record = st.record;
  const frames = st.walk().map(({ el }) => el).filter(el => el.localName === 'iframe' || el.localName === 'frame');
  const sizes = new Map((opts.sizes || []).map(size => [size.frameKey, size]));
  let changed = 0;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    let win = null;
    try { win = f.contentWindow; } catch (e) { win = null; }
    if (!win) continue;

    const rep = sizes.get(st.reports.get(win));
    if (!rep || rep.h < 1) continue;

    const css = getComputedStyle(f);
    const borderBox = css.boxSizing === 'border-box';
    const px = prop => parseFloat(css[prop]) || 0;
    const extraH = borderBox ? f.offsetHeight - f.clientHeight + px('paddingTop') + px('paddingBottom') : 0;
    const extraW = borderBox ? f.offsetWidth - f.clientWidth + px('paddingLeft') + px('paddingRight') : 0;
    const targetH = Math.ceil(rep.h + extraH);
    const targetW = Math.ceil(rep.w + extraW);
    const needH = targetH > px('height') + 0.5;
    const needW = opts.horizontal === true && targetW > px('width') + 0.5;

    if (!needH && !needW) continue;

    record(f);
    if (needH) f.style.setProperty('height', targetH + 'px', 'important');
    if (needW) f.style.setProperty('width', targetW + 'px', 'important');
    f.style.setProperty('max-height', 'none', 'important');
    if (opts.horizontal === true) f.style.setProperty('max-width', 'none', 'important');
    if (needH) st.growAncestors(f);
    changed++;
  }
  return { ok: true, changed: changed, total: frames.length };
}

/* ------------------------------------------------------------------ */
/*  3. 解固定：把 position:fixed 就地在文档坐标上钉死                    */
/*     （否则无视口高截图时它会重复出现在每一片里）                      */
/* ------------------------------------------------------------------ */
export function psUnstick() {
  const st = window.__ps_state_v1;
  if (!st) return { ok: false };

  const record = st.record;
  const all = st.walk();
  let n = 0;

  for (let i = 0; i < all.length; i++) {
    const el = all[i].el;
    let cs;
    try { cs = getComputedStyle(el); } catch (e) { continue; }
    if (cs.position !== 'fixed' && cs.position !== 'sticky') continue;
    if (cs.position === 'fixed' && el.offsetParent) continue;

    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;

    record(el);
    if (cs.position === 'fixed') {
      /* 关键：fixed 元素常常是 left:0;right:0 撑满视口，改成 absolute 后
         若只给 left 而不给宽度，会退化成"收缩到内容宽度"的窄条。
         所以这里用测量到的实际尺寸把它钉死。 */
      const width = el.offsetWidth || r.width;
      const height = el.offsetHeight || r.height;
      el.style.setProperty('position', 'absolute', 'important');
      el.style.setProperty('top', '0px', 'important');
      el.style.setProperty('left', '0px', 'important');
      el.style.setProperty('right', 'auto', 'important');
      el.style.setProperty('bottom', 'auto', 'important');
      el.style.setProperty('width', width + 'px', 'important');
      el.style.setProperty('height', height + 'px', 'important');
      el.style.setProperty('box-sizing', 'border-box', 'important');
      el.style.setProperty('margin', '0px', 'important');
      const zero = el.getBoundingClientRect();
      el.style.setProperty('left', (r.left - zero.left) + 'px', 'important');
      el.style.setProperty('top', (r.top - zero.top) + 'px', 'important');
    } else {
      /* sticky 在文档坐标里本来就在流内，改成 relative 防止吸附 */
      el.style.setProperty('position', 'relative', 'important');
      el.style.setProperty('inset', 'auto', 'important');
    }
    n++;
  }
  return { ok: true, unstuck: n };
}

/* ------------------------------------------------------------------ */
/*  4. 等待字体 / 图片 / 帧渲染完成                                     */
/* ------------------------------------------------------------------ */
export async function psWaitAssets(opts) {
  opts = opts || {};
  const timeout = opts.timeout || 4000;
  const t0 = Date.now();

  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const st = window.__ps_state_v1;
  if (!st) return { ok: false, error: '截图页面已更换' };
  const images = [];
  let forced = 0;
  for (const { el } of st.walk()) {
    if (el.localName !== 'img' && el.localName !== 'source') continue;
    if (el.localName === 'img') images.push(el);
    if (el.loading === 'lazy') {
      st.setAttr(el, 'loading', 'eager');
      forced++;
    }
    if (el.dataset.srcset && !el.getAttribute('srcset')) {
      st.setAttr(el, 'srcset', el.dataset.srcset);
      forced++;
    }
    const source = el.dataset.src || el.dataset.original || el.dataset.lazySrc;
    const current = el.getAttribute('src');
    if (source && (!current || /^data:image\/gif/i.test(current))) {
      st.setAttr(el, 'src', source);
      forced++;
    }
  }
  // decode 同时等待下载和解码。共用一个超时，避免为每张图遗留定时器或监听器。
  let timer;
  try {
    await Promise.race([
      Promise.allSettled([document.fonts?.ready, ...images.map(img => img.decode())]),
      new Promise(resolve => { timer = setTimeout(resolve, timeout); }),
    ]);
  } finally { clearTimeout(timer); }

  /* 让浏览器把两帧画完。
     注意：后台标签页 / headless 里 requestAnimationFrame 可能永远不触发，
     必须用定时器兜底，否则整个截图流程会挂死在这里。 */
  await Promise.race([
    new Promise(function (r) {
      try {
        requestAnimationFrame(function () { requestAnimationFrame(r); });
      } catch (e) { r(0); }
    }),
    sleep(150),
  ]);

  return { ok: true, forced: forced, ms: Date.now() - t0 };
}

/* ------------------------------------------------------------------ */
/*  5. 懒加载巡视：真实滚动一遍，唤醒 IntersectionObserver 内容          */
/* ------------------------------------------------------------------ */
export async function psLazyTour(opts) {
  opts = opts || {};
  const pause = opts.pause ?? 90;
  const maxSteps = Math.min(opts.maxSteps || 40, 300);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const state = window.__ps_state_v1;
  const startX = window.scrollX;
  const startY = window.scrollY;
  const vh = window.innerHeight || 800;
  const step = Math.max(200, Math.round(vh * 0.85));

  let y = 0;
  let lastH = -1;
  let stable = 0;
  let steps = 0;

  while (steps < maxSteps) {
    if (window.__ps_state_v1 !== state || state.restored) return { ok: false };
    window.scrollTo({ left: 0, top: y, behavior: 'instant' });
    await sleep(pause);
    const h = document.documentElement.scrollHeight;
    steps++;
    if (h === lastH) stable++;
    else { stable = 0; lastH = h; }
    if (y + vh >= h && stable >= 2) break;
    y += step;
    if (y > h + vh) break;
  }

  if (window.__ps_state_v1 === state) window.scrollTo({ left: startX, top: startY, behavior: 'instant' });
  await sleep(30);
  return { ok: true, steps: steps, h: document.documentElement.scrollHeight };
}

/* ------------------------------------------------------------------ */
/*  6. 测量（返回最终整页尺寸，供 CDP 分片使用）                        */
/* ------------------------------------------------------------------ */
export function psMeasure(opts) {
  opts = opts || {};
  const root = document.scrollingElement || document.documentElement;
  const w = opts.horizontal ? Math.max(root.scrollWidth, window.innerWidth) : window.innerWidth;
  const h = Math.max(root.scrollHeight, window.innerHeight);
  const all = window.__ps_state_v1.walk();

  /* 视口之外不会被光栅化的"活"元素：内嵌框架、canvas、video 等。
     它们的存在决定抓取方式必须改成"逐片滚入视口"。 */
  let liveFrames = 0;
  try {
    const cand = all.map(({ el }) => el).filter(el => el.matches('iframe,frame,object,embed,video,canvas'));
    for (let i = 0; i < cand.length; i++) {
      const r = cand[i].getBoundingClientRect();
      if (r.width > 0 && r.height > 0) liveFrames++;
    }
  } catch (e) {}

  return {
    ok: true,
    w: w,
    h: h,
    liveFrames: liveFrames,
    minX: window.__ps_state_v1.minX(),
    dpr: window.devicePixelRatio || 1,
    vw: window.innerWidth,
    vh: window.innerHeight,
    scrollY: window.scrollY,
    scrollX: window.scrollX,
  };
}

/* ------------------------------------------------------------------ */
/*  7. 还原：撤销全部改动（默认在截图后调用）                            */
/* ------------------------------------------------------------------ */
export function psRestore(stage) {
  const st = window.__ps_state_v1;
  if (!st) return { ok: true, restored: 0 };
  function restoreStyle(el, style) {
    if (style == null) {
      // Chromium 延迟同步 CSSOM，直接删除可能在下一次读取时再次产生 style=""。
      el.getAttribute('style');
      el.removeAttribute('style');
    } else el.setAttribute('style', style);
  }
  // 1.0 在还原后仍保留状态对象。仅在 scrollSaved 为真时恢复旧滚动位置。
  if (!st.styles) {
    delete window.__ps_state_v1;
    for (const { el, style } of st.recs || []) {
      restoreStyle(el, style);
      delete el.__psRec;
    }
    for (const el of st.details || []) el.open = false;
    st.spacer?.remove();
    st.styleEl?.remove();
    const stitch = window.__ps_stitch;
    if (stitch?.styleEl) {
      stitch.styleEl.remove();
      for (const el of document.querySelectorAll('[data-ps-hide="1"]')) el.removeAttribute('data-ps-hide');
    }
    delete window.__ps_stitch;
    if (st.scrollSaved && st.origScroll) {
      window.scrollTo({ left: st.origScroll.x, top: st.origScroll.y, behavior: 'instant' });
    }
    return { ok: true, restored: st.recs?.length || 0 };
  }
  if (!st.restored) {
    window.removeEventListener('message', st.receive);
    st.styleEl?.remove();
    st.scrollStyle?.remove();
    for (const [el, style] of st.styles) restoreStyle(el, style);
    // 按逆序还原 open 再恢复 name，避免 details 的互斥规则干扰原始状态。
    for (const [el, key, previous] of st.attrs.reverse()) {
      if (previous === null) el.removeAttribute(key);
      else el.setAttribute(key, previous);
    }
    st.restored = true;
  }
  if (stage === 'layout') return { ok: true, restored: st.styles.size };
  delete window.__ps_state_v1;
  for (const [el, x, y] of st.offsets) {
    el.scrollTo?.({ left: x, top: y, behavior: 'instant' });
  }
  window.scrollTo({ left: st.origScroll.x, top: st.origScroll.y, behavior: 'instant' });
  return { ok: true, restored: st.styles.size };
}

/* 所有注入函数在该文档的同一隔离世界共享本次截图的状态。 */
export function psPrepareStitch(options = {}) {
  let st = window.__ps_state_v1;
  if (!st) {
    st = window.__ps_state_v1 = {
      styles: new Map(), attrs: [], offsets: [], reports: new Map(),
      frameKey: Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-'),
      origScroll: { x: window.scrollX, y: window.scrollY },
      minX() {
        const root = document.scrollingElement || document.documentElement;
        const css = getComputedStyle(root);
        const negative = css.writingMode === 'horizontal-tb' ? css.direction === 'rtl' : css.writingMode.endsWith('-rl');
        return negative ? Math.min(0, root.clientWidth - root.scrollWidth) : 0;
      },
      walk() {
        const items = [];
        if (!document.documentElement) return items;
        const stack = [{ el: document.documentElement, depth: 0 }];
        while (stack.length) {
          const item = stack.pop();
          items.push(item);
          for (const parent of [item.el, item.el.shadowRoot]) {
            for (let el = parent?.lastElementChild; el; el = el.previousElementSibling) {
              stack.push({ el, depth: item.depth + 1 });
            }
          }
        }
        return items;
      },
      record(el) {
        if (!st.styles.has(el)) st.styles.set(el, el.getAttribute('style'));
      },
      setAttr(el, name, value) {
        if (el.getAttribute(name) === value) return;
        st.attrs.push([el, name, el.getAttribute(name)]);
        if (value === null) el.removeAttribute(name);
        else el.setAttribute(name, value);
      },
    };
    /* 展开一个内层容器后，它的父链路往往还锁着固定高度（例如 .row{height:420px}
       里面塞了一个滚动区）。这时内层内容会"溢出"到后面的兄弟节点底下，被兄弟
       覆盖掉 —— 截图看起来就是内容丢了。所以每次展开完，要把祖先链一起撑开。 */
    st.growAncestors = function (start) {
      let p = start.assignedSlot || start.parentElement;
      if (!p && start.getRootNode) p = start.getRootNode().host || null;
      while (p) {
        if (p === document.body || p === document.documentElement) break;
        let pcs;
        try { pcs = getComputedStyle(p); } catch (e) { break; }
        if (!pcs || pcs.display === 'none') break;

        const sh = p.scrollHeight;
        const ch = p.clientHeight;
        const locked =
          pcs.height !== 'auto' || pcs.maxHeight !== 'none' ||
          pcs.overflowY === 'hidden' || pcs.overflowY === 'clip';
        if (sh > ch + 2 && locked) {
          const extra = pcs.boxSizing === 'border-box'
            ? (parseFloat(pcs.borderTopWidth) || 0) + (parseFloat(pcs.borderBottomWidth) || 0)
            : -((parseFloat(pcs.paddingTop) || 0) + (parseFloat(pcs.paddingBottom) || 0));
          st.record(p);
          p.style.setProperty('min-height', Math.ceil(sh + extra) + 'px', 'important');
          p.style.setProperty('max-height', 'none', 'important');
          if (pcs.overflowY !== 'visible') p.style.setProperty('overflow-y', 'visible', 'important');
        }
        p = p.assignedSlot || p.parentElement || (p.getRootNode && p.getRootNode().host) || null;
      }
    };

    if (options.expand) {
      for (const { el } of st.walk()) {
        if (el.localName === 'iframe' && el.loading === 'lazy') st.setAttr(el, 'loading', 'eager');
        if (el !== document.scrollingElement && (el.scrollLeft || el.scrollTop)) {
          st.offsets.push([el, el.scrollLeft, el.scrollTop]);
        }
      }
      st.receive = e => {
        const key = e.data?.__ps_frame;
        if (typeof key === 'string' && key.length < 64 && e.source) st.reports.set(e.source, key);
      };
      window.addEventListener('message', st.receive);
    }
    const style = document.createElement('style');
    style.textContent = 'html,body{scroll-behavior:auto!important;scroll-snap-type:none!important;overflow-anchor:none!important;scrollbar-width:none!important}html::-webkit-scrollbar,body::-webkit-scrollbar{display:none!important}';
    (document.head || document.documentElement).append(style);
    st.scrollStyle = style;
  }
  window.scrollTo({ left: 0, top: 0, behavior: 'instant' });
  const root = document.scrollingElement || document.documentElement;
  return {
    ok: true, vw: window.innerWidth, vh: window.innerHeight, dpr: window.devicePixelRatio || 1,
    w: Math.max(root.scrollWidth, window.innerWidth), h: Math.max(root.scrollHeight, window.innerHeight), minX: st.minX(),
  };
}

export function psScrollTo(y, x = 0) {
  if (!window.__ps_state_v1) throw new Error('截图页面已更换');
  window.scrollTo({ top: y, left: x, behavior: 'instant' });
  return { ok: true, y: window.scrollY, x: window.scrollX };
}

export function psHideSticky() {
  const st = window.__ps_state_v1;
  if (!st) throw new Error('截图页面已更换');
  for (const { el } of st.walk()) {
    const pos = getComputedStyle(el).position;
    if (pos !== 'fixed' && pos !== 'sticky') continue;
    if (pos === 'fixed' && el.offsetParent) continue;
    st.record(el);
    if (pos === 'fixed') {
      el.style.setProperty('visibility', 'hidden', 'important');
    } else {
      // 后续区段中的 sticky 标题仍应在其正常文档位置出现。
      el.style.setProperty('position', 'relative', 'important');
      el.style.setProperty('inset', 'auto', 'important');
    }
  }
  return { ok: true };
}
