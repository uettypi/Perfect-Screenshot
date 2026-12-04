/** Offscreen 文档：逐片拼接，编码并保存截图。 */
import { putShot } from '../lib/db.js';

const MAX_CANVAS_PX = 180000000;
let session = null;
const urlTimers = new Map();

function scheduleRevoke(url, delay) {
  clearTimeout(urlTimers.get(url));
  const revoke = () => {
    URL.revokeObjectURL(url);
    urlTimers.delete(url);
  };
  if (delay > 0) urlTimers.set(url, setTimeout(revoke, delay));
  else revoke();
}

function begin(msg) {
  if (!Number.isSafeInteger(msg.width) || !Number.isSafeInteger(msg.height) ||
      msg.width < 1 || msg.height < 1) throw new Error('画布尺寸无效');
  disposeSession();
  const format = msg.format === 'jpeg' || msg.format === 'jpg' ? 'jpeg' : 'png';
  const sideLimit = format === 'jpeg' ? 65500 : 65535;
  const k = Math.min(1, sideLimit / Math.max(msg.width, msg.height),
    Math.sqrt(MAX_CANVAS_PX / (msg.width * msg.height)));
  const width = Math.max(1, Math.round(msg.width * k));
  const height = Math.max(1, Math.min(Math.round(msg.height * k), Math.floor(MAX_CANVAS_PX / width)));
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('无法创建 2D 画布');
  ctx.fillStyle = msg.background || '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  session = {
    canvas, ctx, format, scaleX: canvas.width / msg.width, scaleY: canvas.height / msg.height,
    quality: msg.quality ?? 0.92, name: msg.name || '', tiles: 0, parts: [],
  };
  return { width: canvas.width, height: canvas.height, k };
}

async function drawTile(msg) {
  const s = session;
  const data = msg.dataUrl ?? s.parts.join('');
  s.parts = [];
  const blob = await (await fetch(data)).blob();
  const bmp = await createImageBitmap(blob);
  try {
    if (s !== session) throw new Error('拼接会话已结束');
    const sx = Math.max(0, Math.round(msg.sx ?? 0));
    const sy = Math.max(0, Math.round(msg.sy ?? 0));
    const sw = Math.min(bmp.width - sx, Math.round(msg.sw ?? bmp.width));
    const sh = Math.min(bmp.height - sy, Math.round(msg.sh ?? bmp.height));
    if (sw <= 0 || sh <= 0) throw new Error('截图切片超出原图范围');

    // 两片共用同一个取整后的边界，避免降采样后出现白线。
    const x = msg.x ?? 0;
    const y = msg.y ?? 0;
    const dx = Math.round(x * s.scaleX);
    const dy = Math.round(y * s.scaleY);
    const dw = Math.round((x + (msg.w ?? sw)) * s.scaleX) - dx;
    const dh = Math.round((y + (msg.h ?? sh)) * s.scaleY) - dy;
    if (!dw || !dh) return { skipped: true };
    s.ctx.drawImage(bmp, sx, sy, sw, sh, dx, dy, dw, dh);
    return { drawn: true, tiles: ++s.tiles };
  } finally {
    bmp.close();
  }
}

async function makeThumbnail(canvas) {
  const side = Math.min(canvas.width, canvas.height);
  const preview = new OffscreenCanvas(92, 92);
  preview.getContext('2d').drawImage(canvas, (canvas.width - side) / 2, 0, side, side, 0, 0, 92, 92);
  return preview.convertToBlob({ type: 'image/jpeg', quality: 0.78 });
}

async function finish() {
  const s = session;
  session = null;
  let rec;
  try {
    if (!s.tiles || s.ctx.isContextLost()) throw new Error('没有可保存的截图内容');
    const type = 'image/' + s.format;
    const blob = await s.canvas.convertToBlob({ type, quality: s.quality });
    rec = {
      id: 'shot_' + crypto.randomUUID(), blob, width: s.canvas.width, height: s.canvas.height,
      bytes: blob.size, type: blob.type, ts: Date.now(), name: s.name, tiles: s.tiles,
      thumbnail: await makeThumbnail(s.canvas).catch(() => null),
    };
  } finally {
    s.canvas.width = s.canvas.height = 1;
  }
  await putShot(rec);
  const url = URL.createObjectURL(rec.blob);
  // Worker 意外退出时，持有 URL 的文档仍能回收它。
  scheduleRevoke(url, 2 * 60 * 60 * 1000);
  return { id: rec.id, url, width: rec.width, height: rec.height, bytes: rec.bytes, type: rec.type };
}

async function handle(msg) {
  switch (msg.op) {
    case 'begin': return begin(msg);
    case 'part':
      if (!session) throw new Error('拼接会话未开始');
      if (msg.first) session.parts = [];
      session.parts.push(msg.data);
      return {};
    case 'tile':
      if (!session) throw new Error('拼接会话未开始');
      return drawTile(msg);
    case 'finish':
      if (!session) throw new Error('拼接会话未开始');
      return finish();
    case 'abort':
      disposeSession();
      return {};
    case 'revoke':
      if (urlTimers.has(msg.url)) scheduleRevoke(msg.url, msg.delay);
      return {};
    case 'ping': return { pong: true, session: !!session };
    default: throw new Error('未知操作：' + msg.op);
  }
}

function disposeSession() {
  if (session) session.canvas.width = session.canvas.height = 1;
  session = null;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return;
  handle(msg).then(
    r => sendResponse({ ok: true, ...r }),
    e => sendResponse({ ok: false, error: String(e?.message || e) }),
  );
  return true;
});
